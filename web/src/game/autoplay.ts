/**
 * autoplay.ts
 *
 * Level-2C autoplay: the milestone planner that chains the drivers built so
 * far — town routine (autojourney.ts), surface/ship journeys, the dungeon
 * driver (autodungeon.ts), the whirlpool, Ambrosia shrines and cards, the
 * serpent, and the INSERT sequence in Exodus' castle — into a run at
 * winning the game, in py-exodus's Full Autoplay shape (its planner.py
 * goals, re-derived here from this port's own party state).
 *
 * The planner is stateless between legs: `nextAutoplayGoal` reads only the
 * live world (marks, cards, exotics, the serpent's parting, Exodus itself),
 * so it can be started after any amount of manual play and resumes at the
 * first incomplete milestone. It stops between legs (and inside legs, via
 * the drivers' own checks) on `world.autoJourney` / `shouldStop`, exactly
 * as autojourney does. Each leg re-prepares in the nearest town first
 * (sell, heal, supplies, upgrades, level-ups), restocked between trips like py-exodus's
 * restock loops between trips.
 */

import type { World } from './world.ts';
import { type GameIO, type MenuOption } from './io.ts';
import {
  journeyTo,
  journeyToGoal,
  journeyToPlace,
  journeyByShip,
  sailWhirlpool,
  townRoutine,
  walkOutOfTown,
  journeyPlaces,
  delegateIo,
  type JourneyOptions,
  type JourneyResult,
} from './autojourney.ts';
import { runAutoDungeon } from './autodungeon.ts';
import { otherCommand, enterShrine } from './interact.ts';
import { endTurn, exitToSurface, type TurnHooks } from './turn.ts';
import { levelUpDue, PlayerOffset, MarkBit } from './player.ts';
import { wrapWords } from './updateOffer.ts';
import { healPlan, quickHeal, spellBooks } from './spells.ts';
import { MapId } from '../data/resources.ts';
import { enter } from './commands.ts';
import { navPath, terrainOpen } from './navigate.ts';
import { Location } from './party.ts';
import { MapValue, Shape } from './tiles.ts';

export type AutoplayGoalId = 'kings' | 'exotics' | 'ambrosia' | 'marks' | 'serpent' | 'exodus' | 'done';

/** The message-area line naming the current goal (and its destination) as a leg begins. */
export function goalLine(goal: AutoplayGoalId, place?: string): string {
  switch (goal) {
    case 'kings':
      return "Kings: Dardin's Pit";
    case 'exotics':
      return 'Exotics: dig sites';
    case 'ambrosia':
      return 'Ambrosia: the whirlpool';
    case 'marks':
      return `Marks: ${place ?? 'the deep dungeons'}`;
    case 'serpent':
      return 'Serpent: EVOCARE';
    case 'exodus':
      return 'Exodus: the castle';
    default:
      return 'Autoplay done';
  }
}
export type AutoplayOutcome = 'won' | 'stopped' | 'dead' | 'failed';

export interface AutoplayOptions extends JourneyOptions {
  /** Gold to spend across all shrine visits on this run. */
  shrineBudgetGold?: number;
  /** Rations to top the party's food up to at the grocer (town routine). */
  foodTarget?: number;
  /** Guild stock targets (town routine); the grind buys leaner while levelling. */
  keysTarget?: number;
  torchesTarget?: number;
  /** Progress trace sink (batch runner, diagnostics): grind rounds and fight starts. */
  onProgress?: (line: string) => void;
}

type LegResult = 'ok' | 'stopped' | 'dead' | 'failed' | 'hurt';
const legOf = (r: JourneyResult): LegResult =>
  r === 'arrived' ? 'ok' : r === 'hurt' ? 'hurt' : r === 'stopped' ? 'stopped' : r === 'dead' ? 'dead' : 'failed';

const aliveMembers = (world: World) => [0, 1, 2, 3].filter((m) => world.memberAlive(m));
const everyAliveHas = (world: World, bit: number) => {
  const alive = aliveMembers(world);
  return alive.length > 0 && alive.every((m) => (world.member(m).marks & bit) !== 0);
};
/** Exotic weapons/armour in all: equipped, plus the pooled bag's. One per living member is the goal. */
const exoticCount = (world: World, isWeapon: boolean) =>
  aliveMembers(world).filter(
    (m) => world.member(m).bytes[isWeapon ? PlayerOffset.WeaponReadied : PlayerOffset.ArmourWorn] === (isWeapon ? 15 : 7),
  ).length + world.party.gear(isWeapon, isWeapon ? 15 : 7);
const hasAllExotics = (world: World) =>
  exoticCount(world, true) >= aliveMembers(world).length && exoticCount(world, false) >= aliveMembers(world).length;
const cardsHeld = (world: World) =>
  [0, 1, 2, 3].reduce((bits, i) => bits | (aliveMembers(world).some((m) => (world.member(m).marks & (1 << i)) !== 0) ? 1 << i : 0), 0);

/** The first incomplete milestone, read from live party state alone. */
export function nextAutoplayGoal(world: World): AutoplayGoalId {
  if (world.party.exodusDestroyed) return 'done';
  if (!everyAliveHas(world, MarkBit.Kings)) return 'kings';
  if (!hasAllExotics(world)) return 'exotics';
  if (cardsHeld(world) !== 0x0f) return 'ambrosia';
  if (!everyAliveHas(world, MarkBit.Fire) || !everyAliveHas(world, MarkBit.Force) || !everyAliveHas(world, MarkBit.Snake)) return 'marks';
  if (!world.journal.serpentParted) return 'serpent';
  return 'exodus';
}

const isStopped = (world: World, opts: AutoplayOptions) => !world.autoJourney || opts.shouldStop?.() === true;

/** Prepare in the nearest town (or the one we stand in): the town routine, by journey if needed. */
export async function prepareAtTown(world: World, io: GameIO, hooks: TurnHooks, opts: AutoplayOptions): Promise<LegResult> {
  if (isStopped(world, opts)) return 'stopped';
  // Level-ups are Lord British's alone: after the town routine, detour to his
  // castle when anyone is due (a failed detour journey only defers the rise).
  const maybeLordBritish = async (): Promise<LegResult> => {
    if (!aliveMembers(world).some((m) => levelUpDue(world.member(m)))) return 'ok';
    if (world.current.id === MapId.LordBritishCastle) return 'ok';
    const out = await journeyToPlace(world, io, 'lordbritish', hooks, opts);
    const leg = legOf(out.result);
    if (leg === 'stopped' || leg === 'dead') return leg;
    if (leg === 'ok' && (out.entered === 'town' || out.entered === 'castle')) {
      const r = await townRoutine(world, io, hooks, opts);
      return r.stopped ? 'stopped' : 'ok';
    }
    return 'ok';
  };
  if (world.inTownOrCastle) {
    const r = await townRoutine(world, io, hooks, opts);
    if (r.stopped) return 'stopped';
    return maybeLordBritish();
  }
  // Towns before castles: a castle's counters are few (Lord British's has no
  // guild or grocer), so a castle is a prepare stop only when a level-up is
  // due there. Foot-nearest within each kind, Manhattan-nearest as fallback.
  let bestTown: { name: string; len: number } | null = null;
  let bestCastle: { name: string; len: number } | null = null;
  let nearestTown: { name: string; dist: number } | null = null;
  let nearestCastle: { name: string; dist: number } | null = null;
  for (const p of journeyPlaces(world)) {
    const tile = world.getXYVal(p.x, p.y) >> 1;
    if (tile !== Shape.Town && tile !== Shape.Castle) continue;
    const path = navPath(world, (x, y) => x === p.x && y === p.y);
    const size = world.current.size;
    const d = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
    const dist = d(world.x, p.x) + d(world.y, p.y);
    if (tile === Shape.Town) {
      if (path && (!bestTown || path.length < bestTown.len)) bestTown = { name: p.name, len: path.length };
      if (!nearestTown || dist < nearestTown.dist) nearestTown = { name: p.name, dist };
    } else {
      if (path && (!bestCastle || path.length < bestCastle.len)) bestCastle = { name: p.name, len: path.length };
      if (!nearestCastle || dist < nearestCastle.dist) nearestCastle = { name: p.name, dist };
    }
  }
  const levelUpDueAny = aliveMembers(world).some((m) => levelUpDue(world.member(m)));
  const best = bestTown ?? (levelUpDueAny ? bestCastle : null);
  // No foot route (aboard ship, say): journeyToPlace sails to the nearest town instead.
  const targetName = best?.name ?? nearestTown?.name ?? nearestCastle?.name;
  if (!targetName) return 'failed';
  const out = await journeyToPlace(world, io, targetName, hooks, opts);
  const leg = legOf(out.result);
  if (leg !== 'ok') return leg;
  if (out.entered === 'town' || out.entered === 'castle') {
    const r = await townRoutine(world, io, hooks, opts);
    if (r.stopped) return 'stopped';
    return maybeLordBritish();
  }
  return 'failed';
}

/**
 * Ambrosia proceedable: some living member at 300+ max HP. Measured in the
 * batch: HP-200 parties die in Ambrosia (pirate capture + sea fights) 6/6
 * arrivals; the synthetic 400-HP capture survives. Below the line the leg
 * fails fast and honestly instead of feeding the party to the pirates
 * (grind bounds-exhausted proceed-anyway is still right for Kings/dig
 * travel, where HP-100 parties demonstrably brand/dig — Ambrosia's ship
 * fights are the different case).
 */
export function ambrosiaProceedable(world: World): boolean {
  return aliveMembers(world).some((m) => world.member(m).maxHitPoints >= 300);
}

/** Every living member at or past the max-HP threshold a leg wants before it sets out. */
export function partyReady(world: World, wantMaxHp: number): boolean {
  const alive = aliveMembers(world);
  return alive.length > 0 && alive.every((m) => world.member(m).maxHitPoints >= wantMaxHp);
}

/**
 * Level the party by hunting until `ready` (a per-leg goal predicate — see
 * the gate rationale in runAutoplay): prepare in town when hurt, short of
 * food, carrying a dead member, or due a level-up (prepareAtTown detours
 * to Lord British then), otherwise stay in the field — hunt legs seek
 * roaming Orcs (auto-combat, as on any journey), spell-heal between legs,
 * and retreat to town below 70% health (the healer's line). Bounded;
 * 'failed' means the bounds ran out first (callers attempt their leg
 * anyway). Progress toward the goal is traced per round via onProgress:
 * rounds, XP gained that round, max-HP range, lowest HP% — a round that
 * gains no XP and risks a wipe is wasted motion, and the trace says so.
 */
export async function grindUntilReady(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  ready: (world: World) => boolean,
): Promise<LegResult> {
  const totalXp = () => aliveMembers(world).reduce((s, m) => s + world.member(m).bytes[30] * 100 + world.member(m).bytes[31], 0);
  let xpAtRoundStart = totalXp();
  const PATROL_RADIUS = 14;
  let anchor = { x: world.returnX, y: world.returnY };
  for (let round = 0; round < 45; round++) {
    if (ready(world)) return 'ok';
    if (isStopped(world, opts)) return 'stopped';
    if (aliveMembers(world).length === 0 || world.resurrecting) return 'dead';
    // Town only when it buys something: hurt, hungry, a death to mend, or a
    // level-up due (prepareAtTown detours to Lord British for those). Healthy
    // rounds stay in the field — the trip in/out is pure overhead (and food).
    const needsPrepare =
      round === 0 ||
      aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 7) ||
      aliveMembers(world).some((m) => levelUpDue(world.member(m))) ||
      [0, 1, 2, 3].some((m) => world.party.memberSlot(m) >= 0 && (world.member(m).status === 'D' || world.member(m).status === 'A')) ||
      world.party.food < 100;
    if (needsPrepare) {
      const prepared = await prepareAtTown(world, io, hooks, {
        ...opts,
        foodTarget: Math.max(opts.foodTarget ?? 0, 400),
        keysTarget: Math.min(opts.keysTarget ?? 2, 2),
        torchesTarget: Math.min(opts.torchesTarget ?? 3, 3),
      });
      if (prepared === 'stopped' || prepared === 'dead') return prepared;
      if (prepared !== 'ok') return 'failed';
    }
    if (ready(world)) return 'ok';
    // Anchor capture before leaving town: from inside, the doorstep is the
    // entered square (returnX/Y); already in the field, this round's start
    // square (the previous round's patrol ground) is the anchor.
    const preWalk = { x: world.x, y: world.y, inTown: world.inTownOrCastle };
    const out = legOf(await walkOutOfTown(world, io, hooks, opts));
    if (out !== 'ok') return out;
    // Patrol from town: hunts stay within PATROL_RADIUS of the anchor
    // (py-exodus patrols beside Castle British with rest cycles), instead of
    // seeking monsters map-wide into spawn country and chained fights far
    // from the healer. Monsters march to the party regardless.
    anchor = preWalk.inTown ? { x: world.returnX, y: world.returnY } : { x: preWalk.x, y: preWalk.y };
    const withinPatrol = (x: number, y: number) => {
      const size = world.current.size;
      const d = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
      return d(x, anchor.x) + d(y, anchor.y) <= PATROL_RADIUS;
    };
    // Hunt by seeking Orcs: measured, an Orc pack costs a full-HP party
    // 5-16 HP against 41-72 for Thieves, so Orcs are the XP that does not
    // kill the party earning it (other types still intercept en route).
    // Legs seek a square beside one (bumping it fights, as on any journey);
    // others march in during the travel turns regardless.
    const besideMonster = (x: number, y: number) => {
      if (!withinPatrol(x, y)) return false;
      const m = world.monsters;
      for (let i = 0; i < 32; i++) {
        if (m.type(i) !== MapValue.Orc) continue;
        if (Math.abs(m.x(i) - x) + Math.abs(m.y(i) - y) <= 1) return true;
      }
      return false;
    };
    let idleLegs = 0;
    for (let legTurn = 0; legTurn < 36; legTurn++) {
      if (ready(world)) return 'ok';
      if (isStopped(world, opts)) return 'stopped';
      if (aliveMembers(world).length === 0 || world.resurrecting) return 'dead';
      // Spell-heal in the field before the next leg (Sanctu/Great heal via the
      // quick cast): cheaper than a town trip per scratch, mana permitting.
      // Short of mana but a cleric lives: pass turns while it regenerates
      // (bounded) instead of breaking the round to a healer the purse may
      // not afford — the spin this replaces burned 40+ rounds at 61% HP.
      let healWait = 0;
      for (let cast = 0; cast < 6; cast++) {
        if (!aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 9)) break;
        if (healPlan(world) !== null) {
          await quickHeal(world, io);
          healWait = 0;
        } else if (aliveMembers(world).some((m) => spellBooks(world, m).cleric) && ++healWait <= 30) {
          await endTurn(world, io, hooks);
        } else break;
        if (world.resurrecting) return 'dead';
        if (opts.paceMs) await io.pause(opts.paceMs);
      }
      if (aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 7)) break;
      // A previous leg's nav detour (danger/tabu costs) can overshoot the
      // diamond: walk back inside before hunting again, so rounds begin —
      // and the trace shows — on patrol ground.
      if (!withinPatrol(world.x, world.y)) {
        const back = await journeyToGoal(world, io, (x, y) => withinPatrol(x, y), hooks, {
          ...opts,
          maxSteps: 40,
          stopWhenHurtBelow: 70,
        });
        if (back === 'stopped') return 'stopped';
        if (back === 'dead') return 'dead';
        if (back === 'hurt' || !withinPatrol(world.x, world.y)) break;
      }
      // No Orc inside the patrol ground yet: do not send the journey looking
      // (its aside-steps wander); fall through to the chest/idle path and let
      // roaming monsters march to the party instead.
      const size = world.current.size;
      const wrapD = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
      let orcNear = false;
      for (let i = 0; i < 32 && !orcNear; i++) {
        if (world.monsters.type(i) !== MapValue.Orc) continue;
        orcNear = wrapD(world.monsters.x(i), anchor.x) + wrapD(world.monsters.y(i), anchor.y) <= PATROL_RADIUS + 1;
      }
      const hunt = orcNear
        ? await journeyToGoal(world, io, besideMonster, hooks, { ...opts, maxSteps: 60, stopWhenHurtBelow: 70 })
        : 'unreachable';
      if (hunt === 'stopped') return 'stopped';
      if (hunt === 'dead') return 'dead';
      if (hunt === 'hurt') break; // below the fight line mid-leg: round ends, prepare mends
      if (hunt === 'arrived') {
        // Beside the monster but not yet fighting: pass a turn so it gets its
        // attack (an instantly-arrived leg otherwise spins without turns passing).
        await endTurn(world, io, hooks);
        if (world.resurrecting) return 'dead';
        if (opts.paceMs) await io.pause(opts.paceMs);
      } else if (hunt === 'unreachable') {
        // No Orcs roaming within reach: loot a chest tile instead (py-exodus
        // funds early gear from surface chests) — only at near-full health,
        // else pass turns for spawns.
        // Pre-check existence: a chest journey with no chest on the patrol
        // ground only aside-wanders (measured: 12 steps off it).
        let chestNear = false;
        if (aliveMembers(world).every((m) => world.member(m).hitPoints * 10 >= world.member(m).maxHitPoints * 9)) {
          chestLoop: for (let cy = 0; cy < size; cy++) {
            for (let cx = 0; cx < size; cx++) {
              if (!withinPatrol(cx, cy)) continue;
              const v = world.getXYVal(cx, cy);
              if (v >= MapValue.Chest && v <= MapValue.Chest + 3) {
                chestNear = true;
                break chestLoop;
              }
            }
          }
        }
        const chest = chestNear
          ? await journeyToGoal(
              world,
              io,
              (x, y) => {
                if (!withinPatrol(x, y)) return false;
                const v = world.getXYVal(x, y);
                return v >= MapValue.Chest && v <= MapValue.Chest + 3;
              },
              hooks,
              { ...opts, maxSteps: 60 },
            )
          : 'unreachable';
        if (chest === 'stopped') return 'stopped';
        if (chest === 'dead') return 'dead';
        if (chest === 'arrived') idleLegs = 0;
        else {
          if (++idleLegs > 3) break;
          for (let t = 0; t < 20; t++) await endTurn(world, io, hooks);
        }
      } else idleLegs = 0;
    }
    const aliveNow = aliveMembers(world);
    const xpNow = totalXp();
    if (opts.onProgress) {
      const maxHps = aliveNow.map((m) => world.member(m).maxHitPoints);
      const minPct = aliveNow.length
        ? Math.min(...aliveNow.map((m) => Math.floor((world.member(m).hitPoints * 100) / Math.max(1, world.member(m).maxHitPoints))))
        : 0;
      opts.onProgress(
        `grind round ${round + 1}: xp+${xpNow - xpAtRoundStart} (total ${xpNow}) maxHP ${Math.min(...maxHps)}-${Math.max(...maxHps)} alive ${aliveNow.length} minHP ${minPct}% gold ${world.party.gold} at ${world.x},${world.y} map${world.current.id}`,
      );
    }
    xpAtRoundStart = xpNow;
  }
  return ready(world) ? 'ok' : 'failed';
}

/** One dungeon mark leg: travel there, drive it branding every living member, climb out to the surface. */
async function dungeonMarkLeg(
  world: World,
  io: GameIO,
  placeName: string,
  bit: number,
  hooks: TurnHooks,
  opts: AutoplayOptions,
): Promise<LegResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (everyAliveHas(world, bit)) return 'ok';
    if (isStopped(world, opts)) return 'stopped';
    const out = await journeyToPlace(world, io, placeName, hooks, opts);
    const leg = legOf(out.result);
    if (leg !== 'ok') return leg;
    if (out.entered !== 'dungeon') return 'failed';
    enter(world, io); // journeyToPlace reports a dungeon without entering it; the leg enters and drives it
    const outcome = await runAutoDungeon(world, io, {
      mark: true,
      markAll: true,
      markBit: bit,
      shouldStop: opts.shouldStop,
      paceMs: opts.paceMs,
    });
    exitToSurface(world, io, hooks);
    if (outcome === 'dead' || world.resurrecting) return 'dead';
    if (outcome === 'stopped') return 'stopped';
  }
  return everyAliveHas(world, bit) ? 'ok' : 'failed';
}

// ---------------------------------------------------------------------------
// The autoplay policy IO: answers Other/shrine prompts from leg state,
// delegating everything else (printing included) to the real IO.
// ---------------------------------------------------------------------------

interface AutoPolicyState {
  word: string;
  dirKey: string;
  cardLetter: string;
  memberOverride: number | null;
  shrine: boolean;
  shrineBudget: number;
}

function autoplayPolicyIo(world: World, io: GameIO, state: AutoPolicyState): GameIO {
  const policy = delegateIo(io) as unknown as Record<string, unknown>;
  const firstLiving = () => [0, 1, 2, 3].find((m) => world.memberAlive(m)) ?? 0;
  const shrineMember = () => {
    const offset = [18, 19, 20, 21][world.x & 3];
    return aliveMembers(world).reduce((a, b) => (world.member(b).bytes[offset] < world.member(a).bytes[offset] ? b : a), firstLiving());
  };
  Object.assign(policy, {
    chooseMember: async (only?: number[], preferred?: number) => {
      if (world.combat) return io.chooseMember(only, preferred);
      if (state.memberOverride !== null) return state.memberOverride;
      if (state.shrine) return shrineMember() + 1;
      if (preferred !== undefined && preferred >= 0) return preferred + 1;
      if (only?.length) return only[0] + 1;
      return firstLiving() + 1;
    },
    chooseOption: async (options: MenuOption[], echo: 'none' | 'key' | 'line', place?: Parameters<GameIO['chooseOption']>[2]) => {
      if (state.cardLetter && options.some((o) => o.key === state.cardLetter)) return state.cardLetter;
      if (state.shrine && options.some((o) => o.key === '0' && o.label.includes('nothing'))) {
        const offset = [18, 19, 20, 21][world.x & 3];
        const stat = world.member(shrineMember()).bytes[offset];
        const digit = Math.max(0, Math.min(9, Math.floor(state.shrineBudget / 100), Math.floor(world.party.gold / 100), 99 - stat));
        state.shrineBudget -= digit * 100;
        return String(digit);
      }
      if (options.some((o) => o.key === 'Y') && options.some((o) => o.key === 'N')) return 'Y';
      return io.chooseOption(options, echo, place);
    },
    chooseDirection: async () => state.dirKey || (await io.chooseDirection(false, false)),
    inputText: async (maxChars: number, numbersOnly: boolean, words?: string[]) =>
      state.word ? state.word : io.inputText(maxChars, numbersOnly, words),
  });
  return policy as unknown as GameIO;
}

const newPolicyState = (opts: AutoplayOptions): AutoPolicyState => ({
  word: '',
  dirKey: '',
  cardLetter: '',
  memberOverride: null,
  shrine: false,
  shrineBudget: opts.shrineBudgetGold ?? 1800,
});

/** Travel to one dig site and DIG there. Exported for leg-level tests; `digExotics` loops both sites. */
export async function digAtSite(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
  site: { x: number; y: number },
): Promise<LegResult> {
  const out = legOf(await walkOutOfTown(world, io, hooks, opts));
  if (out !== 'ok') return out;
  let r = await journeyTo(world, io, site, hooks, opts);
  if (r === 'unreachable') r = await journeyByShip(world, io, site, hooks, opts);
  const leg = legOf(r);
  if (leg !== 'ok') return leg;
  const policy = autoplayPolicyIo(world, io, state);
  state.word = 'DIG';
  state.memberOverride = aliveMembers(world)[0] + 1;
  await otherCommand(world, policy);
  state.word = '';
  state.memberOverride = null;
  return 'ok';
}

/** Dig up whichever exotics are still missing: (33,3) weapon, (19,44) armour on Sosaria. */
export async function digExotics(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
): Promise<LegResult> {
  const sites: { x: number; y: number; have: () => boolean }[] = [
    { x: 0x21, y: 0x03, have: () => exoticCount(world, true) < aliveMembers(world).length },
    { x: 0x13, y: 0x2c, have: () => exoticCount(world, false) < aliveMembers(world).length },
  ];
  for (const site of sites) {
    // DIG repeats at a site: one opening is one exotic, and the goal is one per living member.
    for (let attempt = 0; site.have() && attempt < 8; attempt++) {
      if (isStopped(world, opts)) return 'stopped';
      const leg = await digAtSite(world, io, hooks, opts, state, site);
      if (leg !== 'ok') return leg;
    }
    if (site.have()) return 'failed';
  }
  return hasAllExotics(world) ? 'ok' : 'failed';
}

function findTiles(world: World, value: number): { x: number; y: number }[] {
  const { size, tiles } = world.current;
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < tiles.length; i++) if (tiles[i] === value) out.push({ x: i % size, y: Math.floor(i / size) });
  return out;
}

/** Ambrosia: sail through, SEARCH a card at each shrine, buy stats there within budget, sail home. */
export async function ambrosiaLeg(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
): Promise<LegResult> {
  const outLeg = legOf(await walkOutOfTown(world, io, hooks, opts));
  if (outLeg !== 'ok') return outLeg;
  if (world.party.location !== Location.Ambrosia) {
    const r = await sailWhirlpool(world, io, hooks, opts);
    const leg = legOf(r);
    if (leg !== 'ok') return leg;
  }
  const policy = autoplayPolicyIo(world, io, state);
  const cardholder = aliveMembers(world)[0] ?? 0;
  const shrines = findTiles(world, MapValue.Shrine);
  for (const shrine of shrines) {
    if (isStopped(world, opts)) return 'stopped';
    // Ambrosia's shrines stand on separate landmasses: sail when no foot path joins them
    // (checked first, so the party does not spend its turns wandering out of cannon range... or into it).
    let r = navPath(world, (x, y) => x === shrine.x && y === shrine.y) ? await journeyTo(world, io, shrine, hooks, opts) : 'unreachable';
    if (r === 'unreachable') r = await journeyByShip(world, io, shrine, hooks, opts);
    const leg = legOf(r);
    if (leg !== 'ok') return leg;
    const bit = 1 << (shrine.x & 3);
    if ((world.member(cardholder).marks & bit) === 0) {
      state.word = 'SEARCH';
      state.memberOverride = cardholder + 1;
      await otherCommand(world, policy);
      state.word = '';
      state.memberOverride = null;
    }
    state.shrine = true;
    await enterShrine(world, policy);
    state.shrine = false;
  }
  if (cardsHeld(world) !== 0x0f) return 'failed';
  if (world.party.location === Location.Ambrosia) {
    const r = await sailWhirlpool(world, io, hooks, opts);
    const leg = legOf(r);
    if (leg !== 'ok') return leg;
  }
  return 'ok';
}

/** EVOCARE at the serpent, with a Snake-marked member speaking the word. */
export async function evocareSerpent(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
): Promise<LegResult> {
  if (world.journal.serpentParted) return 'ok';
  const speaker = aliveMembers(world).find((m) => (world.member(m).marks & MarkBit.Snake) !== 0);
  if (speaker === undefined) return 'failed';
  const out = legOf(await walkOutOfTown(world, io, hooks, opts));
  if (out !== 'ok') return out;
  const stands: { x: number; y: number }[] = [];
  for (const t of findTiles(world, MapValue.SnakeTop)) stands.push({ x: t.x, y: t.y + 1 });
  for (const t of findTiles(world, MapValue.SnakeBottom)) stands.push({ x: t.x, y: t.y - 1 });
  // The south stand is a water square on the real map: reachable only aboard
  // (the crossing lands the frigate party on the far shore, from where the
  // castle beach is a short sail north). Accept water stands for ship legs.
  const open = stands.filter(
    (s) => (terrainOpen(world, s.x, s.y, false) || world.getXYVal(s.x, s.y) === MapValue.Water) && world.monsters.at(s.x, s.y) < 0,
  );
  if (!open.length) return 'failed';
  let leg: LegResult = 'failed';
  for (const stand of open) {
    let r = await journeyTo(world, io, stand, hooks, opts);
    if (r === 'unreachable') r = await journeyByShip(world, io, stand, hooks, opts);
    leg = legOf(r);
    if (leg === 'stopped' || leg === 'dead') return leg;
    if (leg !== 'ok') continue;
    const policy = autoplayPolicyIo(world, io, state);
    state.word = 'EVOCARE';
    state.memberOverride = speaker + 1;
    await otherCommand(world, policy);
    state.word = '';
    state.memberOverride = null;
    if (world.journal.serpentParted) return 'ok';
  }
  return leg === 'ok' ? 'failed' : leg;
}

/** The INSERT sequence in Exodus' castle: Love, Sol, Moons, Death, from the south of each panel. */
export async function insertExodusCards(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
): Promise<LegResult> {
  const panels = findTiles(world, MapValue.Exodus).sort((a, b) => a.x - b.x);
  const letters = ['L', 'S', 'M', 'D'];
  // Resume from the next expected slot (world.lastCard): re-inserting an
  // earlier card after a stopped/hurt retry would be a wrong-card death.
  const startSlot = Math.max(0, Math.min(4, world.lastCard - 0x1e));
  for (let i = startSlot; i < 4; i++) {
    if (world.party.exodusDestroyed) return 'ok';
    if (isStopped(world, opts)) return 'stopped';
    const slotX = 0x1e + i;
    const panel = panels.find((p) => p.x === slotX);
    if (!panel) return 'failed';
    const holder = aliveMembers(world).find((m) => (world.member(m).marks & (1 << i)) !== 0);
    if (holder === undefined) return 'failed';
    const stand = { x: panel.x, y: panel.y + 1 };
    // Field-heal between stands: the castle has no healer, and journeys stop
    // hurt at 50% — Sanctu between panels keeps the insert walk alive.
    for (let cast = 0; cast < 6 && healPlan(world) !== null; cast++) {
      if (!aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 9)) break;
      await quickHeal(world, io);
      if (world.resurrecting) return 'dead';
      if (opts.paceMs) await io.pause(opts.paceMs);
    }
    const leg = legOf(await journeyTo(world, io, stand, hooks, opts));
    if (leg !== 'ok') return leg;
    // The holder may have fallen en route (guards/fireballs): re-pick at the
    // panel and retry the slot until lastCard actually advances — advancing
    // blindly would insert the NEXT card into this slot (fatal wrong order).
    const policy = autoplayPolicyIo(world, io, state);
    for (let attempt = 0; attempt < 3 && world.lastCard === 0x1e + i; attempt++) {
      const holderNow = aliveMembers(world).find((m) => (world.member(m).marks & (1 << i)) !== 0);
      if (holderNow === undefined) return 'failed';
      state.word = 'INSERT';
      state.dirKey = '8'; // north, into the panel
      state.cardLetter = letters[i];
      state.memberOverride = holderNow + 1;
      await otherCommand(world, policy);
      state.word = '';
      state.dirKey = '';
      state.cardLetter = '';
      state.memberOverride = null;
      if (world.resurrecting) return 'dead';
    }
    if (world.lastCard !== 0x1e + i + 1 && !world.party.exodusDestroyed) return 'failed';
  }
  return world.party.exodusDestroyed ? 'ok' : 'failed';
}

export interface AutoplayResult {
  goals: AutoplayGoalId[];
  outcome: AutoplayOutcome;
}

/**
 * Run the milestone planner to a win (or a stop): prepare in town, then the
 * first incomplete goal, re-preparing between legs. Resumable from any
 * manual state; stops between legs and inside them on the flag/shouldStop.
 */
export async function runAutoplay(world: World, io: GameIO, hooks: TurnHooks, opts: AutoplayOptions = {}): Promise<AutoplayResult> {
  const goals: AutoplayGoalId[] = [];
  const state = newPolicyState(opts);
  const printGoal = (line: string) => io.print(`\n${wrapWords(line, 16).join('\n')}\n`);
  let hurtStreak = 0;
  for (let iter = 0; iter < 40; iter++) {
    if (world.party.exodusDestroyed) return { goals, outcome: 'won' };
    if (isStopped(world, opts)) return { goals, outcome: 'stopped' };
    if (world.resurrecting || aliveMembers(world).length === 0) return { goals, outcome: 'dead' };
    // Exodus entry-first: from the serpent pocket no town is reachable
    // (enclosed bay), but the castle door is next door — preparing first
    // would sail the party around the bay and strand the attempt. Try the
    // entry; only if it is not attained does the normal prepare+leg run.
    if (nextAutoplayGoal(world) === 'exodus' && !world.inExodusCastle()) {
      const travelOpts0: AutoplayOptions = { ...opts, stopWhenHurtBelow: opts.stopWhenHurtBelow ?? 50 };
      const out0 = await journeyToPlace(world, io, 'exodus', hooks, travelOpts0);
      const leg0 = legOf(out0.result);
      if (leg0 === 'ok' && (out0.entered === 'town' || out0.entered === 'castle')) {
        goals.push('exodus');
        printGoal(goalLine('exodus'));
        const leg = await insertExodusCards(world, io, hooks, travelOpts0, state);
        if (leg === 'ok') return { goals, outcome: 'won' };
        if (leg === 'hurt') {
          if (++hurtStreak > 3) return { goals, outcome: 'failed' };
          continue;
        }
        return { goals, outcome: leg === 'stopped' ? 'stopped' : leg === 'dead' ? 'dead' : 'failed' };
      }
      if (leg0 === 'stopped') return { goals, outcome: 'stopped' };
      if (leg0 === 'dead') return { goals, outcome: 'dead' };
      // Entry not attained: fall through to prepare + the normal leg below.
    }
    // Prepare stocks by phase (py-exodus planner numbers, scaled to our
    // economy): food 400 pooled as the floor — starvation spirals otherwise
    // starve the grind and dig travel, but 600 (150/member) bankrupts a
    // ~600gp purse at the grocer (measured: deaths 1/10 -> 6/10). Deep trips
    // (marks/ambrosia) carry 12 torches (py p95 burn is 22-24 at 255-turn
    // torches with re-lights on entry; Kings needs ~3-4); 30 bankrupted too.
    const goalPre = nextAutoplayGoal(world);
    const prepared = await prepareAtTown(world, io, hooks, {
      ...opts,
      foodTarget: opts.foodTarget ?? 400,
      torchesTarget: opts.torchesTarget ?? (goalPre === 'marks' || goalPre === 'ambrosia' ? 12 : undefined),
    });
    if (prepared === 'stopped') return { goals, outcome: 'stopped' };
    if (prepared === 'dead') return { goals, outcome: 'dead' };
    if (prepared !== 'ok' && nextAutoplayGoal(world) !== 'exodus') return { goals, outcome: 'failed' };
    const goal = nextAutoplayGoal(world);
    if (goal === 'done') return { goals, outcome: 'won' };
    goals.push(goal);
    // Grind gates, per leg — what each grind is FOR (numbers measured in the
    // seeded batch; see grindUntilReady's trace for per-round progress):
    // - kings: NO gate. Level-1 parties brand Dardin 20/20 seeds ungated;
    //   a 200 gate made it worse (HP-100 hunts wipe more parties than the
    //   dungeon). Organic dungeon XP + the LB detour in prepareAtTown level
    //   the party between legs instead.
    // - exotics: SOME member past 150 max HP. Ship help sends a pirate only
    //   then (pirates.ts pirateDue: every maxHP<=150 blocks), and pirates
    //   are the only frigate source (Sosaria starts with none; capture in
    //   boardFrigate). One LB rise (100->200) anywhere satisfies it. An
    //   all-300 gate was measured and reverted: it forces HP-100 hunts that
    //   wipe parties before the dig (8/10 dead vs 1/10 at this gate); the
    //   survival margin for dig travel comes from hurt-stop + town healing,
    //   not from the level number. Py-exodus digs at ~500 HP after a long
    //   castle-patrol grind our hunt economy cannot yet replicate safely.
    // - ambrosia: ALL at 400. Survival margin for the pirate-capture fight
    //   plus sea-monster ambushes on the shrine sails (a 400-HP party held
    //   ~450 HP of losses across capture+tour in probes; 100-HP parties
    //   wiped in the same fights).
    // - marks/serpent/exodus: ALL at 600. Deeper dungeon encounter tiers
    //   (Fires/Snake branding runs) and Exodus-castle fireball attrition;
    //   extrapolating the 400->800 probe survival curve, 600 is the floor
    //   that kept 800-HP probes alive through Kings+Exotics legs.
    // Bounds exhausted still attempts the leg (Kings evidence); stopped/dead stop.
    const grindReady: ((w: World) => boolean) | null =
      goal === 'kings'
        ? null
        : goal === 'exotics'
          ? (w) => aliveMembers(w).some((m) => w.member(m).maxHitPoints > 150)
          : goal === 'ambrosia'
            ? (w) => partyReady(w, 400)
            : (w) => partyReady(w, 600);
    if (grindReady && !grindReady(world)) {
      const ground = await grindUntilReady(world, io, hooks, opts, grindReady);
      if (ground === 'stopped') return { goals, outcome: 'stopped' };
      if (ground === 'dead') return { goals, outcome: 'dead' };
    }
    // Travel legs stop hurt (alive, resumable) instead of chaining fights at
    // <50% HP into a wipe; town prepares keep the default (off) so routines
    // can still walk to the healer.
    const travelOpts: AutoplayOptions = { ...opts, stopWhenHurtBelow: opts.stopWhenHurtBelow ?? 50 };
    if (goal !== 'marks') printGoal(goalLine(goal)); // marks prints per dungeon below
    let leg: LegResult;
    switch (goal) {
      case 'kings':
        leg = await dungeonMarkLeg(world, io, 'dardin', MarkBit.Kings, hooks, travelOpts);
        break;
      case 'exotics':
        leg = await digExotics(world, io, hooks, travelOpts, state);
        break;
      case 'ambrosia':
        leg = ambrosiaProceedable(world) ? await ambrosiaLeg(world, io, hooks, travelOpts, state) : 'failed';
        break;
      case 'marks': {
        leg = 'ok';
        for (const [bit, place] of [
          [MarkBit.Fire, 'fires'],
          [MarkBit.Force, 'fires'],
          [MarkBit.Snake, 'snake'],
        ] as const) {
          if (everyAliveHas(world, bit)) continue;
          printGoal(goalLine('marks', place === 'fires' ? 'Fires of Hell' : 'Snake'));
          leg = await dungeonMarkLeg(world, io, place, bit, hooks, travelOpts);
          if (leg !== 'ok') break;
        }
        break;
      }
      case 'serpent':
        leg = await evocareSerpent(world, io, hooks, travelOpts, state);
        break;
      case 'exodus': {
        const out = await journeyToPlace(world, io, 'exodus', hooks, travelOpts);
        leg = legOf(out.result);
        if (leg === 'ok' && (out.entered === 'town' || out.entered === 'castle')) {
          leg = await insertExodusCards(world, io, hooks, travelOpts, state);
        } else if (leg === 'ok') leg = 'failed';
        break;
      }
      default:
        leg = 'ok';
    }
    if (leg === 'hurt') {
      // Stopped hurt mid-leg (travel stop): loop re-prepares (heals) and retries
      // the same goal, bounded so a party that cannot stay alive fails honestly.
      if (++hurtStreak > 3) return { goals, outcome: 'failed' };
      continue;
    }
    hurtStreak = 0;
    if (leg === 'stopped') return { goals, outcome: 'stopped' };
    if (leg === 'dead') return { goals, outcome: 'dead' };
    if (leg !== 'ok') return { goals, outcome: 'failed' };
  }
  return { goals, outcome: 'failed' };
}
