/**
 * autodungeon.ts
 *
 * Level-2B autoplay: driving a dungeon in first person. Rather than
 * reimplementing the dungeon loop, this drives the real `runDungeon()`
 * through a policy GameIO (the same trick townRoutine uses for shops):
 * the policy's `waitCommand` answers each dungeon prompt from a
 * breadth-first search over (x, y, level, heading) — compass steps in
 * full-map mode, ladder up/down — while every other prompt delegates to
 * the real IO (combat runs on auto-combat's queued keys, chests are opened
 * by the nimblest member, the red-hot rod brands an unmarked member,
 * fountains are declined). The map is read whole (the level layouts are
 * known data, as py-exodus's dungeon navigation also uses them); torches
 * are lit when dark and supplies last.
 * (py-exodus stocks a deep trip at TORCHES_DEEP_TRIP = 30, from its batch
 * p95 burn of 22-24; the planner here stocks 12 for deep trips — see
 * autoplay.ts's prepare stocks.)
 * (Taxonomy: Level-2 surface journeys, 2B here, 2C planner — defined
 * once in autojourney.ts's header, referenced here rather than re-derived.)
 *
 * Start/stop follows autojourney.ts: `world.autoJourney` (and an optional
 * `shouldStop`) is honoured between turns. Turning it off hands manual
 * control back inside the dungeon (the next prompt is the player's, via
 * the Pause menu the stop surfaces); turning it back on resumes driving.
 * A run ends by climbing out — at a target or a taken mark the driver
 * heads for the ladders and exits, leaving the party on the surface side
 * of the door for the caller to place (game.ts return-to-surface flow).
 */

import type { World } from './world.ts';
import { DungeonCell, recordStall } from './world.ts';
import { type GameIO, Key, type MenuOption } from './io.ts';
import { runDungeon } from './dungeon.ts';
import { delegateIo, pacePause, type PaceOption } from './autojourney.ts';
import { Location, GOLD_MAX } from './party.ts';
import { QUICK_CAST_KEY, SAFE_CHEST_KEY } from './context.ts';
import { healPlan, partySurvivesBombTrap, safeChestCaster, spellBooks } from './spells.ts';
import { ROD_BURN } from './whom.ts';

export type AutoDungeonOutcome = 'goal' | 'mark' | 'exited' | 'unreachable' | 'stopped' | 'stalled' | 'dead';

export interface AutoDungeonOptions {
  /** Stop (by climbing out) once the party stands here. */
  target?: { level: number; x: number; y: number };
  /** Stop (by climbing out) once a mark has been taken. */
  mark?: boolean;
  /** With `mark`: stay on the mark branding each living member in turn, until every one bears it. */
  markAll?: boolean;
  /** Only brand mark cells giving this bit (e.g. 0x20 Fire past a nearer 0x10 Force cell in the same dungeon). */
  markBit?: number;
  /**
   * Gold raid (Snake level 1 pattern): loot every reachable chest cell on
   * level 0 (Appar Unem-first via the pending-chest discipline), healing in
   * place when a heal is affordable, climbing out when hurt below the
   * fight line or when no unlooted chest remains reachable. Outcome 'goal'
   * when the raid completes (all reachable L1 chests looted).
   */
  raid?: boolean;
  shouldStop?: () => boolean;
  paceMs?: PaceOption;
  /** Terminal give-up hands the dungeon to manual play (default); batch runs set false to exit and report 'stalled'. */
  handOff?: boolean;
}

const HEAD_X = [0, 1, 0, -1];
const HEAD_Y = [-1, 0, 1, 0];
/** Full-map compass keys by heading (dungeon.ts dispatch in mapMode 'full'). */
const COMPASS_KEYS = ['8', '6', '2', '4'];

export async function runAutoDungeon(world: World, io: GameIO, opts: AutoDungeonOptions = {}): Promise<AutoDungeonOutcome> {
  if (world.party.location !== Location.Dungeon) return 'stopped';
  const d = world.dungeon;
  const isStopped = () => !world.autoJourney || opts.shouldStop?.() === true;
  const marksAtStart = [0, 1, 2, 3].map((m) => world.member(m).marks);
  const looted = new Set<string>();
  // A chest opening in flight: getChest clears the cell before its trap roll,
  // and the bomb trap then returns before the loot, so a failed 'G' leaves no
  // chest to retry on. Track gold across the attempt instead: loot always
  // adds gold (unless the purse is full), so an unchanged purse after the
  // attempt means the trap ate it — restore the cell and try again, bounded.
  let pendingChest: { key: string; goldBefore: number; attempts: number } | null = null;
  let markHealWait = 0; // turns waited for heal-mana while branding was burn-blocked (bounded)
  // No-progress bound: consecutive prompts at the same (level, x, y, mode)
  // with no movement. The Fires stall (map 413 (12,11) L7 Wind, rung1):
  // ignite-before-BFS looped forever — Wind zeroes the torch each turn and
  // the supplies cheat kept the ignite gate open. 260 sits above every
  // legitimate same-cell wait (mark heal-wait <= 200, chest retries <= 3
  // attempts, branding <= party size). Strikes escalate: climb out, then
  // sidestep anywhere, then done (runDungeon exits; outcome 'stopped').
  let stuckKey = '';
  let stuckCount = 0;
  let stuckStrikes = 0;
  const CHEST_ATTEMPTS = 3;
  let mode: 'target' | 'mark' | 'raid' | 'exit' = opts.raid ? 'raid' : opts.mark || opts.markAll ? 'mark' : opts.target ? 'target' : 'exit';
  let manual = false;
  let terminalManual = false;
  let stalled = false;
  let markTaken = false;
  let goalReached = false;
  let unreachable = false;

  const cellAt = (level: number, x: number, y: number) => world.dungeon.tiles[level * 256 + ((y & 15) * 16 + (x & 15))];
  const cellKey = (level: number, x: number, y: number) => `${level},${x},${y}`;

  /** First action key of a shortest route (compass/ladder steps) to a state satisfying `goal`, or null. */
  const bfsFirstKey = (goal: (level: number, x: number, y: number) => boolean): string | null => {
    const run = (allowTraps: boolean): string | null => {
      const encode = (level: number, x: number, y: number, h: number) => ((level * 16 + y) * 16 + x) * 4 + h;
      const start = encode(d.level, world.x, world.y, d.heading);
      const firstKey = new Map<number, string>([[start, '']]);
      const queue: [number, number, number, number][] = [[d.level, world.x, world.y, d.heading]];
      while (queue.length) {
        const [level, x, y, h] = queue.shift()!;
        const state = encode(level, x, y, h);
        const first = firstKey.get(state)!;
        if (goal(level, x, y)) return first || null;
        const cell = cellAt(level, x, y);
        const inDoorway = cell >= 0xa0;
        const moves: { key: string; level: number; x: number; y: number; h: number }[] = [];
        for (let dir = 0; dir < 4; dir++) {
          if (inDoorway && dir !== h && dir !== ((h + 2) & 3)) continue;
          const nx = (x + HEAD_X[dir]) & 15;
          const ny = (y + HEAD_Y[dir]) & 15;
          const next = cellAt(level, nx, ny);
          if (next === DungeonCell.Wall) continue;
          // Floor trap (bomb): stepping on it rolls a disarm and can bomb the whole
          // party (dungeon 415 L0 (7,7) killed 2 in the seed-3 cohort). Route around;
          // the driver holds the full map, as it does for walls. When no trap-free
          // route reaches the goal (e.g. Fires of Hell L4's 1,15 shaft is trap-gated)
          // fall back to allowing traps rather than declaring the goal unreachable.
          if (!allowTraps && next === DungeonCell.Trap) continue;
          moves.push({ key: COMPASS_KEYS[dir], level, x: nx, y: ny, h: dir });
        }
        if (cell <= 127 && cell & DungeonCell.LadderDown && level < 7) moves.push({ key: 'D', level: level + 1, x, y, h });
        if (cell & DungeonCell.LadderUp && level > 0) moves.push({ key: 'K', level: level - 1, x, y, h });
        for (const mv of moves) {
          const ns = encode(mv.level, mv.x, mv.y, mv.h);
          if (firstKey.has(ns)) continue;
          firstKey.set(ns, first || mv.key);
          queue.push([mv.level, mv.x, mv.y, mv.h]);
        }
      }
      return null;
    };
    return run(false) ?? run(true);
  };

  const nextKey = async (scope: string, timeoutMs?: number): Promise<string> => {
    // Inside a fight the dungeon driver has nothing to say: auto-combat's
    // queued macros are read by the real IO's own prompt implementations.
    // (Without this the policy feeds compass keys to combat turns, and the
    // party walks into walls until it wipes — found by autoplay-fuzz.)
    if (world.combat) return (await io.waitCommand(scope as never, timeoutMs)) ?? Key.Space;
    if (manual) {
      if (!terminalManual && !isStopped()) manual = false;
      else return (await io.waitCommand(scope as never, timeoutMs)) ?? Key.Space;
    }
    if (isStopped()) {
      manual = true;
      // A batch run has no player to take over: leave the dungeon so the
      // caller returns promptly instead of passing turns until another bound.
      if (opts.handOff === false) world.dungeon.exit = true;
      return Key.Escape; // runDungeon opens the Pause menu; resume then reads manual keys
    }
    await pacePause(io, opts.paceMs);
    // A mark taken last turn (the encounter ran after the step onto it)?
    if (!opts.markAll && !markTaken && [0, 1, 2, 3].some((m) => world.member(m).marks !== marksAtStart[m])) {
      markTaken = true;
      mode = 'exit';
    }
    const cell = cellAt(d.level, world.x, world.y);
    const hereKey = cellKey(d.level, world.x, world.y);
    // No-progress tracking (see stuckKey declaration): identical prompts
    // at one cell in one mode, watchdogged below at the BFS fallback too.
    const stuckNow = `${d.level},${world.x},${world.y},${mode}`;
    if (stuckNow === stuckKey) stuckCount++;
    else {
      stuckKey = stuckNow;
      stuckCount = 0;
    }
    if (stuckCount > 260) {
      stuckCount = 0;
      stuckStrikes++;
      if (mode !== 'exit') {
        unreachable = true;
        mode = 'exit';
      } else if (stuckStrikes < 3) {
        const away = bfsFirstKey((level, x, y) => !(level === d.level && x === world.x && y === world.y));
        if (away) return away; // sidestep off the cell and re-plan from there
      } else {
        recordStall(world, 'dungeon:no-progress');
        stalled = true;
        manual = true;
        terminalManual = true;
        // Browser runs hand this dungeon to the player; batch runs must return promptly with 'stalled'.
        if (opts.handOff === false) world.dungeon.exit = true;
        return Key.Escape;
      }
    }
    if (pendingChest) {
      if (world.party.gold > pendingChest.goldBefore || world.party.gold >= GOLD_MAX) {
        looted.add(pendingChest.key);
        pendingChest = null;
      } else if (pendingChest.key !== hereKey || pendingChest.attempts >= CHEST_ATTEMPTS) {
        looted.add(pendingChest.key); // walked off it, or the attempts ran out: leave it
        pendingChest = null;
      } else if (safeChestCaster(world) === null && !partySurvivesBombTrap(world)) {
        // No Safe Chest caster and the party cannot survive the worst bomb
        // roll at this depth: skip this chest for good rather than opening
        // it trap-armed (bomb traps were the top killer in diagnostic batch
        // runs; the surface harvest has the same gate in autojourney.ts).
        looted.add(pendingChest.key);
        pendingChest = null;
      } else {
        // The attempt brought no loot (the bomb trap, or a fizzled Safe chest):
        // put the consumed chest back and open it again.
        if ((cell & DungeonCell.Chest) === 0) world.putXYDng(DungeonCell.Chest, world.x, world.y);
        pendingChest.goldBefore = world.party.gold;
        pendingChest.attempts++;
        return safeChestCaster(world) !== null ? SAFE_CHEST_KEY : 'G';
      }
    }
    if (!pendingChest && (cell & DungeonCell.Chest) !== 0 && !looted.has(hereKey)) {
      if (safeChestCaster(world) !== null) {
        pendingChest = { key: hereKey, goldBefore: world.party.gold, attempts: 1 };
        // Appar Unem first when a cleric can cast it: the trap never rolls.
        return SAFE_CHEST_KEY;
      }
      if (partySurvivesBombTrap(world)) {
        pendingChest = { key: hereKey, goldBefore: world.party.gold, attempts: 1 };
        return 'G';
      }
      looted.add(hereKey); // cannot survive the worst bomb roll and no caster: skip it
    }
    // Never ignite on a Wind cell: the encounter blows the torch out the
    // same turn, so ignite-before-BFS loops there forever (Fires (12,11)
    // L7 measured: every rung1 seed stalled at map 413 (12,11) on exactly
    // this, supplies keeping the gate open). Move first (BFS below is
    // darkness-safe — the driver holds the whole map); ignite once ashore.
    if (d.torch === 0 && world.party.torches > 0 && cell !== DungeonCell.Wind) return 'I';
    if (mode === 'target' && opts.target && d.level === opts.target.level && world.x === opts.target.x && world.y === opts.target.y) {
      goalReached = true;
      mode = 'exit';
    }
    if (mode === 'mark' && cell === DungeonCell.Mark && (opts.markBit === undefined || 1 << ((world.x & 3) + 4) === opts.markBit)) {
      const bit = 1 << ((world.x & 3) + 4);
      const unmarkedAlive = [0, 1, 2, 3].filter((m) => world.memberAlive(m) && (world.member(m).marks & bit) === 0);
      // The rod only touches a member who can bear its burn (whom.unmarked:
      // HP > ROD_BURN). Passing forever for a member at/below it — poisoned
      // at 1 HP, regen creep pinned by poison damage — stalls the run (batch
      // seeds 3/16): spell-heal them over the line first, or climb out and
      // let the caller's town prepare mend them for the next attempt.
      // py-exodus gates harder: rod_safe needs HP-50 >= max HP/2, else a
      // heal/wait/exit plan (planner.py rod_plan). Ours relies on the
      // caller's max-HP grind gate instead of a per-touch line.
      const brandable = unmarkedAlive.some((m) => world.member(m).hitPoints > ROD_BURN);
      if (brandable) return Key.Space; // pass: the encounter brands now (one more with markAll)
      if (!unmarkedAlive.length) {
        markTaken = true;
        mode = 'exit';
      } else if (healPlan(world) !== null) {
        markHealWait = 0;
        return QUICK_CAST_KEY; // Sanctu/Great heal the unmarked over the burn
      } else if ([0, 1, 2, 3].some((m) => world.memberAlive(m) && spellBooks(world, m).cleric) && ++markHealWait <= 200)
        return Key.Space; // a cleric lives but is short of mana: pass while it regenerates
      else {
        unreachable = true;
        mode = 'exit';
      }
    }
    if (mode === 'raid') {
      const hurt = [0, 1, 2, 3].some((m) => world.memberAlive(m) && world.member(m).hitPoints * 100 < world.member(m).maxHitPoints * 35);
      if (hurt) {
        if (healPlan(world) !== null) return QUICK_CAST_KEY; // mend in place, raid on
        mode = 'exit'; // too hurt to mend here: climb out (caller heals at town)
      }
    }
    if (mode === 'exit' && d.level === 0 && (cell & DungeonCell.LadderUp) !== 0) return 'K';
    const goal =
      mode === 'raid'
        ? (level: number, x: number, y: number) =>
            level === 0 && cellAt(level, x, y) === DungeonCell.Chest && !looted.has(cellKey(level, x, y))
        : mode === 'target' && opts.target
          ? (level: number, x: number, y: number) => level === opts.target!.level && x === opts.target!.x && y === opts.target!.y
          : mode === 'mark'
            ? (level: number, x: number, y: number) =>
                cellAt(level, x, y) === DungeonCell.Mark &&
                (opts.markBit === undefined || 1 << ((x & 3) + 4) === opts.markBit) &&
                (!opts.markAll || [0, 1, 2, 3].some((m) => world.memberAlive(m) && (world.member(m).marks & (1 << ((x & 3) + 4))) === 0))
            : (level: number, x: number, y: number) => level === 0 && (cellAt(level, x, y) & DungeonCell.LadderUp) !== 0;
    const key = bfsFirstKey(goal);
    if (key) return key;
    if (mode === 'raid') {
      goalReached = true; // every reachable level-0 chest looted (or skipped): raid complete
      mode = 'exit';
      return nextKey(scope, timeoutMs);
    }
    if (mode !== 'exit') {
      unreachable = true;
      mode = 'exit';
      return nextKey(scope, timeoutMs);
    }
    return Key.Space;
  };

  const policy = delegateIo(io) as unknown as Record<string, unknown>;
  Object.assign(policy, {
    waitCommand: (scope: string, timeoutMs?: number) => nextKey(scope, timeoutMs),
    // Raw waits are the Time Lord's pause and the wipe prompt's beat: pass them.
    waitKey: async () => (manual ? io.waitKey() : Key.Space),
    chooseFromList: async (options: MenuOption[]) => (manual ? io.chooseFromList(options) : (options[0]?.key ?? '')),
    // Who? prompts outside combat: honour the caller's preferred/only (chest: nimblest; the rod:
    // an unmarked member), and cancel a bare prompt (the fountain asks again and again —
    // declining is the driver's answer). Inside combat, delegate: auto-combat's queued keys
    // are read by the real IO's own prompt implementations.
    chooseMember: async (only?: number[], preferred?: number) => {
      if (world.combat || manual) return io.chooseMember(only, preferred);
      if (preferred !== undefined && preferred >= 0) return preferred + 1;
      if (only?.length) return only[0] + 1;
      return 0;
    },
    chooseOption: (options: MenuOption[], echo: 'none' | 'key' | 'line', place?: Parameters<GameIO['chooseOption']>[2]) =>
      io.chooseOption(options, echo, place),
    chooseListed: (options: MenuOption[], echo: 'none' | 'key' | 'line', title: string) => io.chooseListed(options, echo, title),
    chooseDirection: (allowNone: boolean, allowDiagonal: boolean) => io.chooseDirection(allowNone, allowDiagonal),
    aimSnap: () => io.aimSnap(),
    inputText: (maxChars: number, numbersOnly: boolean, words?: string[]) => io.inputText(maxChars, numbersOnly, words),
    showPause: () => io.showPause(),
    showJournal: () => io.showJournal(),
    showMap: () => io.showMap(),
    showSettings: () => io.showSettings(),
  });
  const policyIo = policy as unknown as GameIO;

  const prevMapMode = world.mapMode;
  const prevAutoCombat = world.autoCombat;
  world.mapMode = 'full';
  world.autoCombat = true;
  try {
    await runDungeon(world, policyIo);
  } finally {
    world.mapMode = prevMapMode;
    world.autoCombat = prevAutoCombat;
  }
  if (world.resurrecting || world.done) return world.resurrecting ? 'dead' : 'stopped';
  if (stalled) return 'stalled';
  if (manual) return 'stopped';
  if (markTaken) return 'mark';
  if (goalReached) return 'goal';
  if (unreachable) {
    recordStall(world, 'dungeon:unreachable');
    return 'unreachable';
  }
  return 'exited';
}
