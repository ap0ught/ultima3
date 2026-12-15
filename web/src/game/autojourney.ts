/**
 * autojourney.ts
 *
 * Level-2 autoplay (surface/town journeys; 2B drives dungeons in
 * autodungeon.ts, 2C chains the milestones in autoplay.ts): a turn-level
 * driver that walks the party across the
 * surface (and around a town) with the actual game commands, enters places,
 * and runs a town routine — sell spares, heal, buy supplies and food,
 * auto-upgrade equipment, level up at Lord British. It is the first slice
 * of the full autoplay py-exodus has (its controller.py/planner.py), built
 * on this port's own seams: navigate.ts for movement, commands.move for
 * steps, endTurn for the turn the game itself would pass, and the shops'
 * Auto upgrade / Auto sell spares buttons for equipment.
 *
 * Starting and stopping, by design:
 * - The driver is stateless between calls. `world.autoJourney` (a session
 *   flag, never saved) is the start/stop switch: turn it on after any
 *   amount of manual play and the next call takes over from wherever the
 *   party stands, in whatever state it is in; turn it off (or supply
 *   `shouldStop`) and the driver stops at the next turn boundary — never
 *   mid-prompt, never mid-transaction — leaving the party exactly there
 *   for manual play to resume. Re-running after manual play re-derives
 *   everything (plans, needs, due level-ups) from the live world.
 * - It refuses to start inside a fight (`'stopped'`): finish the current
 *   interaction first, then it can take over at the next command prompt.
 * - Wired into the Game loop: `Game.run` runs a journey instead of waiting
 *   for a key while the flag is on (the Pause menu's Auto journey entry
 *   picks the destination), and main.ts clears the flag on any manual
 *   keypress — the pressed key stays queued and is read next as an
 *   ordinary manual command. Auto-combat stays the player's own toggle,
 *   as in py-exodus.
 *
 * Dungeons and shrines are driven by their own loops (autodungeon.ts,
 * autoplay.ts's Ambrosia leg): entering one returns from `enter` and the
 * caller owns those loops, as in game.ts — this file only travels.
 */

import type { World } from './world.ts';
import type { GameIO, MenuOption, MenuPlacement, SpellFlash, AdjustRow, CommandScope } from './io.ts';
import type { Appearance } from './appearance.ts';
import { move, moveDelta, enter, counterWithMerchant, board, exit as leaveCraft, PartyShape, type Entered } from './commands.ts';
import { endTurn, type TurnHooks } from './turn.ts';
import { attackToward, transactToward, unlockToward } from './interact.ts';
import { navFirstStep, navPath, navStepAside, terrainOpen } from './navigate.ts';
import { autoSellPlan, autoUpgradePlan } from './shops.ts';
import { levelUpDue } from './player.ts';
import { getChest } from './actions.ts';
import { Location, FOOD_MAX } from './party.ts';
import { MapValue, Shape } from './tiles.ts';

export type JourneyResult = 'arrived' | 'unreachable' | 'stopped' | 'dead' | 'hurt';

export interface JourneyOptions {
  maxSteps?: number;
  /** Extra stop signal (e.g. a manual takeover key), checked with the flag between turns. */
  shouldStop?: () => boolean;
  /** Real-time pacing between steps (ms), for a driver the player watches; 0 in tests. */
  paceMs?: number;
  /**
   * Loot chest tiles stepped on (and the chest a bumped monster leaves) by
   * detour, when every living member is at 60%+ health — a trap could hurt
   * the opener. Default true; pass false for journeys that must not stop.
   * Each square is harvested at most once per journey.
   */
  harvestChests?: boolean;
  /**
   * Stop 'hurt' before stepping while any living member is under this % of
   * max HP (batch-measured: fights entered below 50% kill at ~64% per fight
   * vs ~2% at full, from chained engagements). Off by default; travel legs
   * in the planner pass 50, grind hunts 70 (break to prepare).
   */
  stopWhenHurtBelow?: number;
  /**
   * Where this journey is ultimately headed (capture hint): pirate capture
   * prefers pirates sailing the destination's own water component —
   * Ambrosia's lakes are disconnected, and a frigate captured in the wrong
   * lake cannot sail out of it.
   */
  destHint?: { x: number; y: number };
}

const keyOf = (x: number, y: number) => `${x},${y}`;
const stopped = (world: World, opts: JourneyOptions) => !world.autoJourney || opts.shouldStop?.() === true;

/**
 * Manual takeover (main.ts): any manual keypress while auto-journey runs
 * clears the flag and tells the page; the driver then stops at its next
 * turn boundary. The pressed key itself usually stays queued for the next
 * manual prompt — subject to the keyboard queue's own staleness window
 * (input.ts drops presses older than 300 ms), so a takeover during a long
 * fight may simply resume manual play at the next prompt. A keypress while
 * the journey is merely armed in the Pause menu (not yet running) is not a
 * takeover: the picker is still open and its keys are menu keys. Returns
 * whether it took over.
 */
export function takeOverAutoJourney(world: World): boolean {
  // Armed is not running: the Pause picker sets autoJourney while its menu
  // is still open, and the keypresses that pick, navigate or Resume there
  // must not disarm the journey they just started. Only a keypress while
  // Game.runAutoJourney is actually driving counts as a takeover.
  if (!world.autoJourney || !world.autoJourneyRunning) return false;
  world.autoJourney = false;
  world.onAutoJourneyChange?.();
  return true;
}

/**
 * Auto-journey pacing, cycled from the Pause menu (key S): how long the
 * driver waits between steps while the player watches. Session-only (like
 * autoJourney itself): never saved, so a resumed game starts at normal.
 * Live [/] key adjustments are not offered in v1: any manual keypress is a
 * takeover (main.ts clears autoJourney), so the keys would be eaten as one.
 */
export type AutoSpeed = 'slow' | 'normal' | 'fast' | 'instant';
export const AUTO_SPEEDS: readonly AutoSpeed[] = ['slow', 'normal', 'fast', 'instant'];
export const AUTO_PACE_MS: Record<AutoSpeed, number> = { slow: 400, normal: 160, fast: 40, instant: 0 };
export function nextAutoSpeed(speed: AutoSpeed): AutoSpeed {
  return AUTO_SPEEDS[(AUTO_SPEEDS.indexOf(speed) + 1) % AUTO_SPEEDS.length];
}
export function prevAutoSpeed(speed: AutoSpeed): AutoSpeed {
  return AUTO_SPEEDS[(AUTO_SPEEDS.indexOf(speed) + AUTO_SPEEDS.length - 1) % AUTO_SPEEDS.length];
}
/**
 * Live speed keys during a run: ']' faster, '[' slower, without takeover.
 * Only while a journey is actually running and not in combat (in combat
 * [ ] are the snap-target shoulders). Returns true when the key was consumed
 * as a speed adjustment (the caller must not also dispatch it as a command).
 */
export function adjustAutoSpeed(world: World, key: string): boolean {
  if (!world.autoJourneyRunning || world.combat || (key !== '[' && key !== ']')) return false;
  world.autoSpeed = key === ']' ? nextAutoSpeed(world.autoSpeed) : prevAutoSpeed(world.autoSpeed);
  return true;
}
export function autoSpeedLabel(speed: AutoSpeed): string {
  return speed.charAt(0).toUpperCase() + speed.slice(1);
}

export type AutoJourneySelection = { kind: 'off' } | { kind: 'autoplay' } | { kind: 'town' } | { kind: 'place'; name: string };

/** Where an armed auto journey is headed (World.autoJourneyDestination; session state, never saved). */
export type AutoJourneyDestination = { kind: 'town' } | { kind: 'autoplay' } | { kind: 'place'; name: string };

/**
 * The destination picker's index arithmetic, pure for testing: entries are
 * Off, Full autoplay, [Town routine here], then the places in order.
 * Cancel (picked < 0) is null: no change.
 */
export function autoJourneySelection(picked: number, inTown: boolean, places: { name: string }[]): AutoJourneySelection | null {
  if (picked < 0) return null;
  if (picked === 0) return { kind: 'off' };
  if (picked === 1) return { kind: 'autoplay' };
  if (inTown && picked === 2) return { kind: 'town' };
  const place = places[picked - (inTown ? 3 : 2)];
  return place ? { kind: 'place', name: place.name } : null;
}

/**
 * Travel from wherever the party stands to the nearest square satisfying
 * `goal` on the current 2D map, one real turn at a time: a `commands.move`
 * step (bump interactions handled as the Game loop handles them: a monster
 * bump attacks, a person/counter/door bump is noted and re-planned around —
 * a door is unlocked if a key is at hand), then the turn's own `endTurn`.
 * Replans every turn through navigate.ts with a tabu of recent squares,
 * sidesteps when a wanderer blocks the way, and passes up to 40 turns when
 * no route or sidestep exists (wind, a crowd) before giving up as
 * 'unreachable'. A step that changes the current map (leaving a town,
 * crossing the whirlpool) ends the leg as 'stopped' for the caller to re-plan.
 */
export async function journeyToGoal(
  world: World,
  io: GameIO,
  goal: (x: number, y: number) => boolean,
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyResult> {
  if (world.combat) return 'stopped';
  const maxSteps = opts.maxSteps ?? 1000;
  const startMapId = world.current.id;
  const recent: string[] = [];
  const blocked = new Set<string>();
  const bumpCounts = new Map<string, number>();
  const harvestChests = opts.harvestChests ?? true;
  const harvested = new Set<string>();
  let detour: { x: number; y: number } | null = null;
  let fieldIo: GameIO | null = null;
  const onChestTile = (x: number, y: number) => {
    const v = world.getXYVal(x, y);
    return v >= MapValue.Chest && v <= MapValue.Chest + 3;
  };
  const effectiveGoal = (x: number, y: number) => (detour ? x === detour.x && y === detour.y : goal(x, y));
  let bumpGiveUp = false;
  let passes = 0;
  let noProgress = 0;
  let asideRun = 0;
  for (let step = 0; step < maxSteps; step++) {
    if (world.done || stopped(world, opts)) return 'stopped';
    if (world.resurrecting || ![0, 1, 2, 3].some((m) => world.memberAlive(m))) return 'dead';
    if (world.combat) return 'stopped';
    // A detour whose chest was walked off by a later monster (its tileUnder
    // restored over the chest) is spent: resume the real goal. A monster
    // standing on the square keeps the detour — fighting it re-leaves the chest.
    if (detour && !onChestTile(detour.x, detour.y) && world.monsters.at(detour.x, detour.y) < 0) detour = null;
    // A fight the monster started (during endTurn) leaves its chest on a
    // square beside the party with no bump to notice: claim it from here.
    if (harvestChests && !detour) {
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nx = world.constrain(world.x + dx);
        const ny = world.constrain(world.y + dy);
        if (onChestTile(nx, ny) && !harvested.has(keyOf(nx, ny))) {
          detour = { x: nx, y: ny };
          break;
        }
      }
    }
    // Chest harvest (surface): a chest tile underfoot — pre-placed, or the
    // detour square a bumped monster left its chest on — is opened once per
    // journey, unless someone alive is below 60% health for its trap.
    if (harvestChests && onChestTile(world.x, world.y) && !harvested.has(keyOf(world.x, world.y))) {
      harvested.add(keyOf(world.x, world.y));
      const alive = [0, 1, 2, 3].filter((m) => world.memberAlive(m));
      const sound = alive.length > 0 && alive.every((m) => world.member(m).hitPoints * 5 >= world.member(m).maxHitPoints * 3);
      if (sound) {
        fieldIo ??= makeFieldPolicyIo(world, io);
        await getChest(world, fieldIo, 0, 'command');
      }
      if (detour && detour.x === world.x && detour.y === world.y) detour = null;
      continue; // loop top re-checks stop/dead/combat after the opening
    }
    if (effectiveGoal(world.x, world.y)) return 'arrived';
    if (
      opts.stopWhenHurtBelow !== undefined &&
      [0, 1, 2, 3].some(
        (m) => world.memberAlive(m) && world.member(m).hitPoints * 100 < world.member(m).maxHitPoints * opts.stopWhenHurtBelow!,
      )
    )
      return 'hurt';
    recent.push(keyOf(world.x, world.y));
    if (recent.length > 8) recent.shift();
    const tabu = new Set([...recent.slice(0, -1), ...blocked]);
    const navOpts = { tabu, avoidEdges: world.inTownOrCastle };
    let dirName = navFirstStep(world, effectiveGoal, navOpts);
    const viaAside = !dirName;
    if (!dirName) dirName = navStepAside(world, navOpts);
    // Aboard ship a sidestep is tacking along a coast, not being stuck:
    // confined seas with fleets about need far more patience than a footpath.
    const aboardShip = world.party.shape === PartyShape.Frigate;
    if (!dirName) {
      if (++passes > (aboardShip ? 120 : 40)) return 'unreachable';
      await endTurn(world, io, hooks);
      io.redrawMap(); // the loop internalizes Game.run's per-turn redraw; without it the view freezes while stepping
      if (opts.paceMs) await io.pause(opts.paceMs);
      if (world.current.id !== startMapId) return 'stopped'; // entered/left a place mid-journey: caller re-plans
      continue;
    }
    passes = 0;
    if (viaAside) {
      if (++asideRun > (aboardShip ? 60 : 12)) return 'unreachable';
    } else asideRun = 0;
    const before = { x: world.x, y: world.y };
    const bump = await move(world, io, dirName);
    const delta = moveDelta(dirName);
    const target = { x: world.constrain(before.x + delta.dx), y: world.constrain(before.y + delta.dy) };
    if (bump?.kind === 'monster') {
      io.print('Attack\n');
      await attackToward(world, io, bump.dx, bump.dy, true);
      // The fight leaves a chest on the monster's square (attackMonster):
      // detour to loot it before resuming the real goal. Step onto it now,
      // before this turn's endTurn monster movement walks the chest away
      // (a monster stepping off the square restores its grass under-tile).
      if (harvestChests && !world.resurrecting && onChestTile(target.x, target.y) && !harvested.has(keyOf(target.x, target.y))) {
        detour = target;
        await move(world, io, dirName);
      }
    } else if (bump?.kind === 'door') {
      await unlockToward(world, io, bump.dx, bump.dy);
      const n = (bumpCounts.get(keyOf(target.x, target.y)) ?? 0) + 1;
      bumpCounts.set(keyOf(target.x, target.y), n);
      if (n >= 3) bumpGiveUp = true; // a keyless door will not open by trying again
    } else if (bump) {
      blocked.add(keyOf(target.x, target.y));
      const n = (bumpCounts.get(keyOf(target.x, target.y)) ?? 0) + 1;
      bumpCounts.set(keyOf(target.x, target.y), n);
      if (n >= 3) bumpGiveUp = true;
    }
    if (!bump && world.x === before.x && world.y === before.y) {
      // No step happened: against the wind, or the way is shut. Tabu the square and tack/wait.
      blocked.add(keyOf(target.x, target.y));
      if (++noProgress > 40) return 'unreachable';
    } else noProgress = 0;
    if (world.resurrecting) return 'dead';
    if (world.done || world.party.location === Location.Dungeon) return world.done ? 'stopped' : 'unreachable';
    await endTurn(world, io, hooks);
    if (world.resurrecting) return 'dead';
    io.redrawMap(); // paint each step before pacing (see the pass branch above)
    if (opts.paceMs) await io.pause(opts.paceMs);
    if (world.current.id !== startMapId) return 'stopped'; // entered/left a place mid-journey: caller re-plans
    if (bumpGiveUp) return 'unreachable';
  }
  return 'unreachable';
}

/** Travel to (dest.x, dest.y): `journeyToGoal` at that one square. */
export async function journeyTo(
  world: World,
  io: GameIO,
  dest: { x: number; y: number },
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyResult> {
  return journeyToGoal(world, io, (x, y) => x === dest.x && y === dest.y, hooks, opts);
}

/**
 * Walk out of the town or castle the party stands in: to the nearest edge,
 * whose end-of-turn steps the party back onto Sosaria at the door square.
 * 'arrived' once on the surface (already there counts). The surface legs of
 * the planner start here, because prepareAtTown leaves the party inside.
 */
export async function walkOutOfTown(world: World, io: GameIO, hooks: TurnHooks, opts: JourneyOptions = {}): Promise<JourneyResult> {
  if (!world.inTownOrCastle) return 'arrived';
  const edge = world.x <= world.y ? { x: 0, y: world.y } : { x: world.x, y: 0 };
  const exit = await journeyTo(world, io, edge, hooks, opts);
  if (exit === 'arrived') await endTurn(world, io, hooks); // the turn at the edge that takes the party out
  if (world.onSurface) return 'arrived';
  return exit === 'stopped' && !world.autoJourney ? 'stopped' : exit;
}

export interface PlaceSquare {
  id: number;
  name: string;
  x: number;
  y: number;
}

/** Every enterable place's square on Sosaria (misc.locationX/Y), for a destination picker. */
export function journeyPlaces(world: World): PlaceSquare[] {
  const places: PlaceSquare[] = [];
  for (const [id, name] of world.resources.mapNames.entries()) {
    if (id < 400 || id > 418) continue;
    const index = Array.from({ length: 32 }, (_, i) => i).find((i) => (i > 18 ? 403 + i : 400 + i) === id);
    if (index === undefined) continue;
    places.push({ id, name, x: world.resources.misc.locationX[index], y: world.resources.misc.locationY[index] });
  }
  return places;
}

/** A place's square on Sosaria, by a start of its name; null when there is none. */
export function placeSquare(world: World, name: string): PlaceSquare | null {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const q = slug(name);
  return journeyPlaces(world).find((p) => slug(p.name).startsWith(q) || slug(p.name).startsWith('dungeon' + q)) ?? null;
}

export interface JourneyToPlace {
  result: JourneyResult;
  entered: Entered | null;
  place: { id: number; name: string; x: number; y: number } | null;
}

/**
 * Travel to a named place's Sosaria square and Enter it there — towns and
 * castles are entered; a dungeon is reported (`entered: 'dungeon'`) but NOT
 * entered (the party is left standing on its portal square for the caller
 * to enter and drive, autodungeon.ts). From inside a town or castle: if
 * this is that very place, already arrived (entered reports it); otherwise
 * leave by the nearest edge first (the turn that steps out ends the town
 * leg, which journeyTo reports as 'stopped' on the map change), then on.
 */
export async function journeyToPlace(
  world: World,
  io: GameIO,
  name: string,
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyToPlace> {
  const place = placeSquare(world, name);
  if (!place) return { result: 'unreachable', entered: null, place: null };
  if (world.inTownOrCastle) {
    if (world.current.id === place.id) {
      return { result: 'arrived', entered: world.party.location === Location.Town ? 'town' : 'castle', place };
    }
    const exit = await walkOutOfTown(world, io, hooks, opts);
    if (exit !== 'arrived') return { result: exit, entered: null, place };
  }
  let result: JourneyResult;
  if (world.party.shape === PartyShape.Frigate) {
    result = await journeyByShip(world, io, place, hooks, opts);
  } else {
    result = await journeyTo(world, io, place, hooks, opts);
    if (result === 'unreachable') result = await journeyByShip(world, io, place, hooks, opts);
  }
  if (result !== 'arrived') return { result, entered: null, place };
  if (world.getXYVal(world.x, world.y) >> 1 === Shape.Dungeon) return { result, entered: 'dungeon', place };
  return { result, entered: enter(world, io), place };
}

/**
 * Board a frigate: walk to the nearest frigate square on this map and Board
 * it (a horse is dismounted first, where it stands). 'arrived' once aboard.
 */
export async function boardFrigate(world: World, io: GameIO, hooks: TurnHooks, opts: JourneyOptions = {}): Promise<JourneyResult> {
  if (world.party.shape === PartyShape.Frigate) return 'arrived';
  if (world.party.shape === PartyShape.Horse) leaveCraft(world, io);
  if (world.party.shape !== PartyShape.OnFoot) return 'unreachable';
  const onFrigate = (x: number, y: number) => world.getXYVal(x, y) === MapValue.Frigate;
  for (let round = 0; round < 2; round++) {
    // Only walk to a frigate tile a path actually reaches: wandering toward an
    // unreachable (or absent) one spends turns in a pirate's cannon range.
    if (navPath(world, onFrigate)) {
      const r = await journeyToGoal(world, io, onFrigate, hooks, opts);
      if (r === 'stopped' || r === 'dead') return r;
      if (r === 'arrived') {
        board(world, io);
        const shapeNow: number = world.party.shape;
        if (shapeNow === PartyShape.Frigate) return 'arrived';
      }
    }
    // No unmanned frigate is reachable on foot (Sosaria starts with none):
    // fall back to capturing a pirate's, as a player without a ship must.
    const cap = await capturePirate(world, io, hooks, opts);
    if (cap !== 'unreachable') return cap;
  }
  return 'unreachable';
}

/** Turns a pirate may take to sail in at one waiting square (spawns are ~1 in 19 turns; sail-ins far fewer). */
const PIRATE_WAIT_TURNS = 150;
/** Frozen turns (no movement, no attack) after which a waiting square is given up for the next. */
const PIRATE_FROZEN_TURNS = 12;
/** Waiting squares tried, nearest a pirate first. */
const PIRATE_SPOTS = 12;

/**
 * Capture a frigate from a pirate: wait at a coast square, let it sail in
 * (ship help sends one to a shipless Sosaria party; Ambrosia's are on its
 * map already), and board the frigate its fight leaves behind. Where it
 * sails in depends on where the party waits — greedy heading freezes it
 * against some shores and brings it in against others — so several coast
 * squares are tried, nearest a pirate first, each until it comes in, is
 * boarded, or has plainly frozen out of reach. 'arrived' once aboard.
 */
async function capturePirate(world: World, io: GameIO, hooks: TurnHooks, opts: JourneyOptions = {}): Promise<JourneyResult> {
  if (world.party.shape !== PartyShape.OnFoot) return 'unreachable';
  const size = world.current.size;
  const wraps = world.party.location === Location.Sosaria || world.party.location === Location.Ambrosia;
  const wrapDelta = (from: number, to: number) => {
    let d = to - from;
    if (d > size / 2) d -= size;
    if (d < -size / 2) d += size;
    return d;
  };
  const pirates = () => {
    const out: { slot: number; x: number; y: number }[] = [];
    for (let i = 0; i < 32; i++)
      if (world.monsters.type(i) === MapValue.Pirate) out.push({ slot: i, x: world.monsters.x(i), y: world.monsters.y(i) });
    return out;
  };
  const tryBoard = async (): Promise<JourneyResult | null> => {
    if (!navPath(world, (x, y) => world.getXYVal(x, y) === MapValue.Frigate)) return null;
    const r = await journeyToGoal(world, io, (x, y) => world.getXYVal(x, y) === MapValue.Frigate, hooks, opts);
    if (r === 'stopped' || r === 'dead') return r;
    if (r !== 'arrived') return null;
    board(world, io);
    const shapeNow: number = world.party.shape;
    return shapeNow === PartyShape.Frigate ? 'arrived' : 'unreachable';
  };
  // Coast squares reachable on foot, nearest a pirate first (plain distance when none is out).
  const spots: { x: number; y: number; walk: number }[] = [];
  {
    const dist = new Map<string, number>([[`${world.x},${world.y}`, 0]]);
    const queue: [number, number][] = [[world.x, world.y]];
    while (queue.length) {
      const [x, y] = queue.shift()!;
      const d = dist.get(`${x},${y}`)!;
      if (
        [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ].some(([dx, dy]) => world.getXYVal(x + dx, y + dy) === MapValue.Water)
      )
        spots.push({ x, y, walk: d });
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        let nx = x + dx;
        let ny = y + dy;
        if (wraps) {
          nx = ((nx % size) + size) % size;
          ny = ((ny % size) + size) % size;
        } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const k = `${nx},${ny}`;
        if (dist.has(k) || !terrainOpen(world, nx, ny, false)) continue;
        dist.set(k, d + 1);
        queue.push([nx, ny]);
      }
    }
    const near = pirates();
    // Destination-aware ordering: pirates in the destination's own water
    // component first (disconnected lakes would trap a wrong-lake frigate).
    const waterComponent = (sx: number, sy: number): Set<string> => {
      const seen = new Set<string>([`${sx},${sy}`]);
      const q: [number, number][] = [[sx, sy]];
      while (q.length) {
        const [x, y] = q.shift()!;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          let nx = x + dx;
          let ny = y + dy;
          if (wraps) {
            nx = ((nx % size) + size) % size;
            ny = ((ny % size) + size) % size;
          } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const k = `${nx},${ny}`;
          if (seen.has(k) || world.getXYVal(nx, ny) !== MapValue.Water) continue;
          seen.add(k);
          q.push([nx, ny]);
        }
      }
      return seen;
    };
    let destComp: Set<string> | null = null;
    if (opts.destHint) {
      // The destination's beach waters: every water square beside land the
      // destination can be walked to from (same field journeyByShip sails
      // to). A pirate in any of those lakes can complete the crossing; one
      // in a disconnected lake cannot, however near he sails.
      const land = (x: number, y: number): boolean => {
        const v = world.getXYVal(x, y);
        if (v === MapValue.MoonGate) return false;
        if (v === MapValue.Shrine || v === MapValue.LetterI) return true;
        return v < MapValue.Whirlpool && v !== MapValue.Water && v !== MapValue.Mountains;
      };
      const reach = new Set<string>([`${opts.destHint.x},${opts.destHint.y}`]);
      const q: [number, number][] = [[opts.destHint.x, opts.destHint.y]];
      while (q.length) {
        const [x, y] = q.shift()!;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          let nx = x + dx;
          let ny = y + dy;
          if (wraps) {
            nx = ((nx % size) + size) % size;
            ny = ((ny % size) + size) % size;
          } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const k = `${nx},${ny}`;
          if (reach.has(k) || !land(nx, ny)) continue;
          reach.add(k);
          q.push([nx, ny]);
        }
      }
      destComp = new Set<string>();
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          if (world.getXYVal(x, y) !== MapValue.Water) continue;
          const beachSide = [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ].some(([dx, dy]) => reach.has(`${x + dx},${y + dy}`));
          if (beachSide) for (const k of waterComponent(x, y)) destComp.add(k);
        }
      if (!destComp.size) destComp = null;
    }
    const pirateKey = (p: { x: number; y: number }) => (destComp && !destComp.has(`${p.x},${p.y}`) ? 10000 : 0);
    spots.sort((a, b) => {
      const score = (s: { x: number; y: number; walk: number }) =>
        near.length ? Math.min(...near.map((p) => pirateKey(p) + Math.abs(wrapDelta(s.x, p.x)) + Math.abs(wrapDelta(s.y, p.y)))) : s.walk;
      return score(a) - score(b) || a.walk - b.walk;
    });
  }
  for (const spot of spots.slice(0, PIRATE_SPOTS)) {
    if (world.done || stopped(world, opts)) return 'stopped';
    if (world.resurrecting || ![0, 1, 2, 3].some((m) => world.memberAlive(m))) return 'dead';
    const boarded = await tryBoard();
    if (boarded) return boarded;
    const arrived = await journeyTo(world, io, spot, hooks, opts);
    if (arrived === 'stopped' || arrived === 'dead') return arrived;
    if (arrived !== 'arrived') continue;
    let lastAt = new Map<number, string>();
    let frozen = 0;
    for (let turn = 0; turn < PIRATE_WAIT_TURNS; turn++) {
      if (world.done || stopped(world, opts)) return 'stopped';
      if (world.resurrecting || ![0, 1, 2, 3].some((m) => world.memberAlive(m))) return 'dead';
      if (world.combat) return 'stopped';
      const got = await tryBoard();
      if (got) return got;
      const near = pirates();
      const moved = near.some((p) => lastAt.get(p.slot) !== `${p.x},${p.y}`);
      frozen = near.length && !moved ? frozen + 1 : 0;
      lastAt = new Map(near.map((p) => [p.slot, `${p.x},${p.y}`]));
      if (near.length && frozen >= PIRATE_FROZEN_TURNS) break; // frozen out of reach from here: try the next shore
      const m = world.monsters;
      let attacked = false;
      for (const p of near) {
        const dx = wrapDelta(world.x, p.x);
        const dy = wrapDelta(world.y, p.y);
        const dist1 = Math.abs(dx) + Math.abs(dy);
        if (dist1 === 1) {
          await attackToward(world, io, dx, dy, true); // the fight leaves its frigate behind
          attacked = true;
          break;
        }
        if (dist1 <= 6) {
          // Within cannon range but land between: step beside it, then attack next turn.
          await journeyToGoal(world, io, (x, y) => Math.abs(wrapDelta(x, m.x(p.slot))) + Math.abs(wrapDelta(y, m.y(p.slot))) === 1, hooks, {
            ...opts,
            maxSteps: 30,
          });
          attacked = true;
          break;
        }
      }
      if (attacked) {
        if (world.resurrecting) return 'dead';
        if (world.done || stopped(world, opts)) return 'stopped';
        continue;
      }
      await endTurn(world, io, hooks);
      if (world.resurrecting) return 'dead';
      if (opts.paceMs) await io.pause(opts.paceMs);
      if (world.party.location === Location.Sosaria && world.current.id !== world.surface.id) return 'stopped';
    }
  }
  return 'unreachable';
}

/**
 * Reach (dest.x, dest.y) by sea: board a frigate, sail to a water square
 * beside the destination, leave the ship there, and walk the last step
 * ashore. The frigate stays behind on the beach square, as a player's would.
 */
export async function journeyByShip(
  world: World,
  io: GameIO,
  dest: { x: number; y: number },
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyResult> {
  const boarded = await boardFrigate(world, io, hooks, { ...opts, destHint: dest });
  if (boarded !== 'arrived') return boarded;
  // A water destination (e.g. the serpent stand south of SnakeTop) is sailed
  // to directly and disembarked on: the foot-distance beach logic below
  // would otherwise accept the boarding square itself as a beach.
  if (world.getXYVal(dest.x, dest.y) === MapValue.Water) {
    let sailed: JourneyResult = 'unreachable';
    for (let attempt = 0; attempt < 6; attempt++) {
      sailed = await journeyToGoal(world, io, (x, y) => x === dest.x && y === dest.y, hooks, opts);
      if (sailed === 'arrived' || sailed === 'stopped' || sailed === 'dead' || sailed === 'hurt') break;
      for (let t = 0; t < 64; t++) {
        if (world.done || stopped(world, opts)) return 'stopped';
        if (world.resurrecting) return 'dead';
        await endTurn(world, io, hooks);
        if (world.resurrecting) return 'dead';
        if (opts.paceMs) await io.pause(opts.paceMs);
      }
    }
    if (sailed !== 'arrived') return sailed;
    leaveCraft(world, io);
    return world.party.shape === PartyShape.OnFoot ? 'arrived' : 'unreachable';
  }
  // The beach is not beside the destination (inland towns have no water
  // beside them): it is a water square beside land the destination can be
  // walked to from. Foot distances to dest over land terrain (monsters
  // ignored: they move) say which land that is.
  const size = world.current.size;
  const wraps = world.party.location === Location.Sosaria;
  const at = (x: number, y: number) => y * size + x;
  const land = (x: number, y: number): boolean => {
    const v = world.getXYVal(x, y);
    if (v === MapValue.MoonGate) return false;
    if (v === MapValue.Shrine || v === MapValue.LetterI) return true; // doors unlock on the walk in
    return v < MapValue.Whirlpool && v !== MapValue.Water && v !== MapValue.Mountains;
  };
  const neighbours = (x: number, y: number): [number, number][] => {
    const out: [number, number][] = [];
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      let nx = x + dx;
      let ny = y + dy;
      if (wraps) {
        nx = ((nx % size) + size) % size;
        ny = ((ny % size) + size) % size;
      } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      out.push([nx, ny]);
    }
    return out;
  };
  const dist = new Map<number, number>([[at(dest.x, dest.y), 0]]);
  const queue: [number, number][] = [[dest.x, dest.y]];
  while (queue.length) {
    const [x, y] = queue.shift()!;
    const d = dist.get(at(x, y))!;
    for (const [nx, ny] of neighbours(x, y)) {
      if (dist.has(at(nx, ny)) || !land(nx, ny)) continue;
      dist.set(at(nx, ny), d + 1);
      queue.push([nx, ny]);
    }
  }
  const beach = (x: number, y: number) =>
    world.getXYVal(x, y) === MapValue.Water && neighbours(x, y).some(([nx, ny]) => dist.has(at(nx, ny)));
  if (!dist.size) return 'unreachable';
  // A headwind blocks the direct course and a confined sea leaves no room to
  // tack: the journey gives up, but the wind rerolls every 32 turns. Wait it
  // out aboard and sail again rather than abandoning the crossing.
  let sailed: JourneyResult = 'unreachable';
  for (let attempt = 0; attempt < 6; attempt++) {
    sailed = await journeyToGoal(world, io, beach, hooks, opts);
    if (sailed === 'arrived' || sailed === 'stopped' || sailed === 'dead') break;
    for (let t = 0; t < 64; t++) {
      if (world.done || stopped(world, opts)) return 'stopped';
      if (world.resurrecting) return 'dead';
      await endTurn(world, io, hooks);
      if (world.resurrecting) return 'dead';
      if (opts.paceMs) await io.pause(opts.paceMs);
    }
  }
  if (sailed !== 'arrived') return sailed;
  leaveCraft(world, io);
  if (world.party.shape !== PartyShape.OnFoot) return 'unreachable';
  return journeyTo(world, io, dest, hooks, opts);
}

/**
 * Sail through the whirlpool to the other world (Sosaria to Ambrosia, or
 * home again): board a frigate, sail onto the whirlpool square (it drifts
 * with the idle ticks, and the goal is re-read every turn), and let the
 * turn's own whirlpool hook carry the party over. 'arrived' once the map
 * has changed; the ship is lost in the crossing, as it is for a player.
 */
export async function sailWhirlpool(world: World, io: GameIO, hooks: TurnHooks, opts: JourneyOptions = {}): Promise<JourneyResult> {
  if (!world.onSurface && world.party.location !== Location.Ambrosia) return 'unreachable';
  const startMapId = world.current.id;
  if (world.party.location === Location.Ambrosia) {
    // Ambrosia's whirlpool is a tile of its own map ringed by water, so the
    // way home is by ship: capture a frigate (its pirates sail in), sail
    // onto the tile, and let the turn carry them home.
    let whirlpoolTile: { x: number; y: number } | undefined;
    for (let i = 0; i < world.current.tiles.length; i++)
      if (world.current.tiles[i] === MapValue.Whirlpool)
        whirlpoolTile = { x: i % world.current.size, y: Math.floor(i / world.current.size) };
    const boarded = await boardFrigate(world, io, hooks, { ...opts, destHint: whirlpoolTile });
    if (boarded !== 'arrived') return boarded;
    const r = await journeyToGoal(world, io, (x, y) => world.getXYVal(x, y) === MapValue.Whirlpool, hooks, opts);
    if (world.current.id !== startMapId) return 'arrived'; // carried through mid-journey
    if (r === 'arrived') await endTurn(world, io, hooks);
    if (world.current.id !== startMapId) return 'arrived';
    return r === 'arrived' ? 'unreachable' : r;
  }
  const boarded = await boardFrigate(world, io, hooks, opts);
  if (boarded !== 'arrived') return boarded;
  // Sosaria's whirlpool has no tile until the idle ticks draw it there
  // (whirlpoolTick, in game.ts's wait loop — which a driver never waits
  // through, so the tile never appears under it). Sail to the whirlpool's
  // square, re-read each turn as it drifts, and put the tile under the
  // party as a tick would: the turn's own whirlpool hook does the crossing.
  const atWhirlpool = () => world.x === world.whirlpool.x && world.y === world.whirlpool.y;
  if (!atWhirlpool()) {
    const r = await journeyToGoal(world, io, (x, y) => x === world.whirlpool.x && y === world.whirlpool.y, hooks, opts);
    if (world.current.id !== startMapId) return 'arrived'; // a drawn tile carried them through mid-journey
    if (r !== 'arrived') return r;
  }
  world.putXYVal(MapValue.Whirlpool, world.x, world.y);
  await endTurn(world, io, hooks);
  return world.current.id !== startMapId ? 'arrived' : 'unreachable';
}

export interface CounterStand {
  x: number;
  y: number;
  /** Direction from the stand square toward the counter (and the merchant beyond it). */
  dx: number;
  dy: number;
}

/**
 * The square to stand on to Transact with a shop of `shopNumber` (the party's
 * Y & 7 at the counter, shops.ts): two squares before a merchant, with the
 * counter between, found from the monster table and counterWithMerchant.
 */
export function findCounterStand(world: World, shopNumber: number): CounterStand | null {
  const m = world.monsters;
  const size = world.current.size;
  for (let slot = 0; slot < 32; slot++) {
    if (m.type(slot) !== MapValue.Merchant) continue;
    const mx = m.x(slot);
    const my = m.y(slot);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const stand = { x: mx - 2 * dx, y: my - 2 * dy };
      if (stand.x < 0 || stand.y < 0 || stand.x >= size || stand.y >= size) continue;
      if ((stand.y & 0x07) !== shopNumber) continue;
      if (!counterWithMerchant(world, stand.x + dx, stand.y + dy, dx, dy)) continue;
      if (!terrainOpen(world, stand.x, stand.y, false)) continue;
      return { ...stand, dx, dy };
    }
  }
  return null;
}

/** Stand beside a creature of `type` (Lord British), with the direction from the stand toward them. */
export function findPersonBeside(world: World, type: number): (CounterStand & { slot: number }) | null {
  const m = world.monsters;
  const size = world.current.size;
  for (let slot = 0; slot < 32; slot++) {
    if (m.type(slot) !== type) continue;
    const px = m.x(slot);
    const py = m.y(slot);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const stand = { x: px + dx, y: py + dy };
      if (stand.x < 0 || stand.y < 0 || stand.x >= size || stand.y >= size) continue;
      if (m.at(stand.x, stand.y) >= 0) continue;
      if (!terrainOpen(world, stand.x, stand.y, false)) continue;
      return { ...stand, dx: -dx, dy: -dy, slot };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The town routine's policy IO: answers the shops' semantic prompts from
// party state (mode, auto buttons, healer/guild/grocer needs), delegating
// everything else — printing included — to the real IO with its own `this`.
// ---------------------------------------------------------------------------

interface PolicyState {
  shopMode: 'B' | 'S';
  autoPressed: boolean;
  foodTarget: number;
  keysTarget: number;
  torchesTarget: number;
  powdersTarget: number;
  gemsTarget: number;
}

export function healerNeed(world: World): string | null {
  const members = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0);
  if (members.some((m) => world.member(m).status === 'A')) return '4'; // Recalling
  if (members.some((m) => world.member(m).status === 'D')) return '3'; // Resurrection
  if (members.some((m) => world.member(m).status === 'P')) return '1'; // Curing
  // Heal below 70%: the grind retreats at the same line (autoplay.ts), so a
  // routine that only mends below half sends hunters back out still hurt.
  if (members.some((m) => world.memberAlive(m) && world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 7)) return '2'; // Healing
  return null;
}

const HEALER_COST: Record<string, number> = { '1': 100, '2': 200, '3': 500, '4': 900 };

function guildChoice(world: World, state: PolicyState): string {
  if (world.party.keys < state.keysTarget && world.party.gold >= 50) return 'K';
  if (world.party.torches < state.torchesTarget && world.party.gold >= 30) return 'T';
  if (world.party.powders < state.powdersTarget && world.party.gold >= 90) return 'P';
  if (world.party.gems < state.gemsTarget && world.party.gold >= 75) return 'G';
  return 'N';
}

export function grocerAmount(world: World, target: number): number {
  const want = Math.max(0, target - world.party.food);
  return Math.max(0, Math.min(want, world.party.gold, FOOD_MAX - world.party.food));
}

/**
 * The shared delegate base for every policy IO (town, dungeon, planner):
 * every GameIO member arrow-bound to the real io, so `this` is always the
 * real screen even for methods a policy does not override. (The old
 * Object.create(io) wrappers fell through to the prototype with the policy
 * as `this` for unlisted methods — reads worked via inheritance, writes
 * shadowed onto the wrapper.) The GameIO return type makes completeness
 * compile-checked: add a member to GameIO and this literal stops compiling.
 * showsMenus/lastSource are copied by value at construction, as before.
 */
export function delegateIo(io: GameIO): GameIO {
  return {
    print: (t) => io.print(t),
    printMessage: (n) => io.printMessage(n),
    prompt: () => io.prompt(),
    waitKey: () => io.waitKey(),
    waitKeyOrTimeout: (ms) => io.waitKeyOrTimeout(ms),
    flushKeys: () => io.flushKeys(),
    queueKeys: (keys) => io.queueKeys(keys),
    waitCommand: (scope: CommandScope, timeoutMs?: number) => io.waitCommand(scope, timeoutMs),
    chooseMember: (only?: number[], preferred?: number, spell?: boolean) => io.chooseMember(only, preferred, spell),
    chooseDirection: (allowNone: boolean, allowDiagonal: boolean) => io.chooseDirection(allowNone, allowDiagonal),
    aimSnap: () => io.aimSnap(),
    chooseOption: (options: MenuOption[], echo: 'none' | 'key' | 'line', place?: MenuPlacement) => io.chooseOption(options, echo, place),
    chooseListed: (options: MenuOption[], echo: 'none' | 'key' | 'line', title: string) => io.chooseListed(options, echo, title),
    showsMenus: io.showsMenus,
    lastSource: io.lastSource,
    showSettings: () => io.showSettings(),
    showPause: () => io.showPause(),
    showJournal: () => io.showJournal(),
    showMap: () => io.showMap(),
    showText: (title: string, text: string[]) => io.showText(title, text),
    chooseFromList: (options: MenuOption[], place?: MenuPlacement) => io.chooseFromList(options, place),
    allocatePoints: (labels: string[], total: number, min: number, max: number, place: MenuPlacement) =>
      io.allocatePoints(labels, total, min, max, place),
    adjustRows: (
      rows: AdjustRow[],
      start: number[],
      place: MenuPlacement,
      changed: (values: number[]) => void,
      surprise?: () => number[],
      actions?: { label: string; act: (values: number[]) => Promise<void> }[],
    ) => io.adjustRows(rows, start, place, changed, surprise, actions),
    inputText: (maxChars: number, numbersOnly: boolean, words?: string[]) => io.inputText(maxChars, numbersOnly, words),
    sound: (n) => io.sound(n),
    music: (t) => io.music(t),
    fadeMusic: (t) => io.fadeMusic(t),
    redrawMap: () => io.redrawMap(),
    flashTiles: () => io.flashTiles(),
    flashSpell: (kind: SpellFlash, member: number, sound: string) => io.flashSpell(kind, member, sound),
    flashMember: (m) => io.flashMember(m),
    flashMembers: (ms) => io.flashMembers(ms),
    highlightMember: (m, on) => io.highlightMember(m, on),
    updateStats: (f?: boolean) => io.updateStats(f),
    showWind: () => io.showWind(),
    showMoons: () => io.showMoons(),
    clearTiles: () => io.clearTiles(),
    showImage: (n) => io.showImage(n),
    showMiniMap: () => io.showMiniMap(),
    showMiniDungeon: () => io.showMiniDungeon(),
    playEnding: () => io.playEnding(),
    pause: (ms) => io.pause(ms),
    showTitle: () => io.showTitle(),
    showGameFrame: () => io.showGameFrame(),
    showSheet: () => io.showSheet(),
    customisable: () => io.customisable(),
    drawCharacter: (classLetter: string, sex: string, look: Appearance | null, x: number, y: number, cells: number) =>
      io.drawCharacter(classLetter, sex, look, x, y, cells),
    clearBottom: () => io.clearBottom(),
    textAt: (x: number, y: number, text: string) => io.textAt(x, y, text),
    centreText: (y: number, text: string) => io.centreText(y, text),
    inputTextAt: (x: number, y: number, maxChars: number, numbersOnly: boolean) => io.inputTextAt(x, y, maxChars, numbersOnly),
  };
}

function policyIo(world: World, io: GameIO, state: PolicyState): GameIO {
  const policy = delegateIo(io) as unknown as Record<string, unknown>;
  const firstLiving = () => [0, 1, 2, 3].find((m) => world.memberAlive(m)) ?? 0;
  Object.assign(policy, {
    chooseMember: async (only?: number[], preferred?: number) => (only?.length ? only[0] + 1 : (preferred ?? firstLiving()) + 1),
    chooseOption: async (options: MenuOption[], echo: 'none' | 'key' | 'line', place?: Parameters<GameIO['chooseOption']>[2]) => {
      const keys = options.map((o) => o.key);
      if (keys.includes('B') && keys.includes('S') && options.some((o) => o.label === 'Buy')) return state.shopMode;
      if (options.some((o) => o.label.startsWith('Curing'))) return healerNeed(world) ?? '0';
      if (options.some((o) => /^(Keys|Torches|Powders|Gems) \(/.test(o.label))) return guildChoice(world, state);
      if (keys.includes('Y') && keys.includes('N')) return 'Y';
      return io.chooseOption(options, echo, place);
    },
    chooseListed: async (options: MenuOption[], echo: 'none' | 'key' | 'line', title: string) => {
      if ((title === 'Buy' || title === 'Sell') && !state.autoPressed) {
        state.autoPressed = true;
        return '!';
      }
      if (title === 'Buy' || title === 'Sell') return ' ';
      return io.chooseListed(options, echo, title);
    },
    inputText: async (maxChars: number, numbersOnly: boolean, words?: string[]) =>
      numbersOnly ? String(grocerAmount(world, state.foodTarget)) : io.inputText(maxChars, numbersOnly, words),
  });
  return policy as unknown as GameIO;
}

/**
 * The field policy IO for journey-time prompts outside shops (chest
 * opening): the town policy wrapper with zeroed shop targets, so its
 * chooseMember honours the caller's preferred/only (the nimblest opener for
 * a chest) and everything else delegates to the real IO.
 */
export function makeFieldPolicyIo(world: World, io: GameIO): GameIO {
  return policyIo(world, io, {
    shopMode: 'B',
    autoPressed: false,
    foodTarget: 0,
    keysTarget: 0,
    torchesTarget: 0,
    powdersTarget: 0,
    gemsTarget: 0,
  });
}

export interface TownRoutineOptions extends JourneyOptions {
  /** Rations to top the party's food up to at the grocer. */
  foodTarget?: number;
  keysTarget?: number;
  torchesTarget?: number;
  /** Powders/gems are bought only to an explicit target; keys and torches are the routine's defaults. */
  powdersTarget?: number;
  gemsTarget?: number;
}

export interface TownRoutineResult {
  actions: string[];
  stopped: boolean;
}

/**
 * The town routine, from wherever the party stands in a town or castle:
 * sell spare gear, mend at the healer, stock keys/torches/powders/gems at
 * the guild, fill food at the grocer, auto-upgrade equipment, and take
 * level-ups from Lord British. Every stage re-derives its needs from the
 * live party (so a manual run that already shopped makes it a no-op), and
 * the stop flag is honoured between stages and between journeys. Returns
 * what it did, in words.
 */
export async function townRoutine(world: World, io: GameIO, hooks: TurnHooks, opts: TownRoutineOptions = {}): Promise<TownRoutineResult> {
  const result: TownRoutineResult = { actions: [], stopped: false };
  if (world.combat || !world.inTownOrCastle) return { actions: result.actions, stopped: true };
  const state: PolicyState = {
    shopMode: 'B',
    autoPressed: false,
    foodTarget: opts.foodTarget ?? 100,
    keysTarget: opts.keysTarget ?? 5,
    torchesTarget: opts.torchesTarget ?? 10,
    powdersTarget: opts.powdersTarget ?? 0,
    gemsTarget: opts.gemsTarget ?? 0,
  };
  const policy = policyIo(world, io, state);
  const isStopped = () => stopped(world, opts);

  const visitShop = async (shopNumber: number, mode: 'B' | 'S', label: string): Promise<boolean> => {
    if (isStopped()) {
      result.stopped = true;
      return false;
    }
    const stand = findCounterStand(world, shopNumber);
    if (!stand) {
      result.actions.push(`${label}: no counter found`);
      return false;
    }
    const arrived = await journeyTo(world, io, stand, hooks, opts);
    if (arrived !== 'arrived') {
      result.actions.push(`${label}: could not reach the counter (${arrived})`);
      if (arrived === 'stopped') result.stopped = true;
      return false;
    }
    state.shopMode = mode;
    state.autoPressed = false;
    await transactToward(world, policy, stand.dx, stand.dy);
    result.actions.push(label);
    return true;
  };

  // Sell spares first, in both equipment shops: gold for the rest.
  if (autoSellPlan(world, true).length) await visitShop(3, 'S', 'sold spare weapons');
  if (!result.stopped && autoSellPlan(world, false).length) await visitShop(4, 'S', 'sold spare armour');

  // The healer, while anyone needs curing, healing, resurrecting or recalling and the gold lasts.
  for (let attempt = 0; attempt < 8 && !result.stopped; attempt++) {
    const need = healerNeed(world);
    if (!need || world.party.gold < HEALER_COST[need]) break;
    const goldBefore = world.party.gold;
    if (!(await visitShop(2, 'B', 'healer'))) break;
    if (world.party.gold === goldBefore && healerNeed(world) === need) break;
  }

  // Resurrection reserve: while a raising is owed and unaffordable, later
  // stages must not spend the gold away — the healer above goes first, and
  // fight earnings top the reserve up between routines.
  const raisingOwed = [0, 1, 2, 3].reduce((sum, m) => {
    if (world.party.memberSlot(m) < 0) return sum;
    const s = world.member(m).status;
    return sum + (s === 'A' ? HEALER_COST['4'] : s === 'D' ? HEALER_COST['3'] : 0);
  }, 0);
  const reserveHeld = raisingOwed > 0 && world.party.gold < raisingOwed;

  // Guild supplies, then food.
  if (
    !result.stopped &&
    !reserveHeld &&
    (world.party.keys < state.keysTarget ||
      world.party.torches < state.torchesTarget ||
      world.party.powders < state.powdersTarget ||
      world.party.gems < state.gemsTarget)
  ) {
    await visitShop(5, 'B', 'guild supplies');
  }
  // Food is survival before reserve: a starving party pinned at half health
  // earns nothing to top the reserve up. Below 100 rations the grocer goes anyway.
  if (!result.stopped && (!reserveHeld || world.party.food < 100) && grocerAmount(world, state.foodTarget) > 0)
    await visitShop(1, 'B', 'bought food');

  // Auto-upgrade equipment, weapons then armour.
  if (!result.stopped && !reserveHeld && autoUpgradePlan(world, true).length) await visitShop(3, 'B', 'auto-upgraded weapons');
  if (!result.stopped && !reserveHeld && autoUpgradePlan(world, false).length) await visitShop(4, 'B', 'auto-upgraded armour');

  // Lord British's level-ups, one audience per member due.
  const lbSlot = Array.from({ length: 32 }, (_, i) => i).find((i) => world.monsters.type(i) === MapValue.LordBritish);
  if (!result.stopped && lbSlot !== undefined) {
    for (let audience = 0; audience < 24; audience++) {
      const due = [0, 1, 2, 3].filter((m) => world.memberAlive(m) && levelUpDue(world.member(m)));
      if (!due.length || isStopped()) {
        if (isStopped()) result.stopped = true;
        break;
      }
      const stand = findPersonBeside(world, MapValue.LordBritish);
      if (!stand) break;
      const arrived = await journeyTo(world, io, stand, hooks, opts);
      if (arrived !== 'arrived') {
        if (arrived === 'stopped') result.stopped = true;
        break;
      }
      const before = due.length;
      await transactToward(world, policy, stand.dx, stand.dy);
      const after = [0, 1, 2, 3].filter((m) => world.memberAlive(m) && levelUpDue(world.member(m))).length;
      if (after < before) result.actions.push('Lord British: level raised');
      else break;
    }
  }
  if (isStopped()) result.stopped = true;
  return result;
}
