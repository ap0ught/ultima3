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

import type { World, MilestoneId } from './world.ts';
import { hasAllExotics, exoticCount, type ResurrectionReserveMode } from './world.ts';
import { serialize, restore, milestoneSave, type SaveData } from './save.ts';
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
  pacePause,
  type JourneyOptions,
  type JourneyResult,
} from './autojourney.ts';
import { runAutoDungeon } from './autodungeon.ts';
import { otherCommand, enterShrine, statLimit } from './interact.ts';
import { endTurn, exitToSurface, type TurnHooks } from './turn.ts';
import { levelUpDue, PlayerOffset, MarkBit } from './player.ts';
import { wrapWords } from './updateOffer.ts';
import { healPlan, quickHeal, spellBooks } from './spells.ts';
import { fieldResurrectCaster } from './autocombat.ts';
import { MapId } from '../data/resources.ts';
import { enter, move } from './commands.ts';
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
export type AutoplayOutcome = 'won' | 'stopped' | 'stalled' | 'dead' | 'failed';

export interface AutoplayOptions extends JourneyOptions {
  /** Gold to spend across all shrine visits on this run. */
  shrineBudgetGold?: number;
  /** Rations to top the party's food up to at the grocer (town routine). */
  foodTarget?: number;
  /** Guild stock targets (town routine); the grind buys leaner while levelling. */
  keysTarget?: number;
  torchesTarget?: number;
  /**
   * Retry another town when a prepare leaves the party keyless (no keys in,
   * none bought, purse able to pay): for legs whose route crosses locked
   * doors - Ambrosia's shrine roads - where a keyless party cannot proceed.
   * Off elsewhere: the extra town travel costs clean-cohort lives (measured
   * 48 -> 58 deaths when every prepare retried).
   * RECORDED DEBT (peel phase): with the flag on for Ambrosia prepares the
   * canonical clean cohort reads 52 deaths vs the 48 baseline - seed 3
   * retried for keys in the card phase and was later wiped by a Serpent
   * pack. The ladder gain (18/20 seeds past Ambrosia) is kept, the guard is
   * not relaxed: repay this before any clean-win claim.
   */
  preferGuildTown?: boolean;
  /** Progress trace sink (batch runner, diagnostics): grind rounds and fight starts. */
  onProgress?: (line: string) => void;
  /** Resurrection-reserve policy override (default: World.resurrectionReserveMode, 'off'). */
  resurrectionReserve?: ResurrectionReserveMode;
  /** Exotics post-death retry escalation predicate (default 'topoff100' after the looping-seed A/B). */
  exoticsRetryEscalation?: ExoticsRetryEscalation;
  /** Backoff arming source: hurt outcomes arm too ('deathOrHurt', default) or deaths only. */
  exoticsRetryArming?: 'deathOrHurt' | 'deathOnly';
  /**
   * Exotics grind gate: living average max HP to reach before the leg
   * (default EXOTICS_AVG_MAX_HP). The old some-member > 150 gate let one
   * standout end the grind and sent the rest of the party in soft.
   */
  exoticsAvgMaxHp?: number;
  /** Terminal dungeon give-up: hand off to manual play (default) or return promptly for batch runners. */
  dungeonHandOff?: boolean;
  /**
   * Retry the last milestone when the party is crippled: one survivor and
   * dead members it cannot raise (no field caster, not enough gold). Batch
   * runners set this; the browser keeps playing on.
   */
  retryWhenCrippled?: boolean;
  /** Called as each leg's goal is planned: incremental history that survives a thrown bound or crash. */
  onGoal?: (goal: AutoplayGoalId) => void;
}

type LegResult = 'ok' | 'stopped' | 'stalled' | 'dead' | 'failed' | 'hurt';
const legOf = (r: JourneyResult): LegResult =>
  r === 'arrived' ? 'ok' : r === 'hurt' ? 'hurt' : r === 'stopped' ? 'stopped' : r === 'dead' ? 'dead' : 'failed';

const aliveMembers = (world: World) => [0, 1, 2, 3].filter((m) => world.memberAlive(m));
const everyAliveHas = (world: World, bit: number) => {
  const alive = aliveMembers(world);
  return alive.length > 0 && alive.every((m) => (world.member(m).marks & bit) !== 0);
};
/** Exotic weapons/armour in all: equipped, plus the pooled bag's. One per living member is the goal.
 * (hasAllExotics itself lives in world.ts, shared with shops liquidation.) */

/**
 * Free-equip pass before Exodus' castle (no purchases, no town trip):
 * every living member readies/wears the pooled Exotics when the bag holds
 * them. Digging pools exotics in the bag, and the entry-first castle path
 * skips prepare — without this a party can enter with swords/bows readied
 * and whiff every castle swing (only exotics damage there). Idempotent.
 */
export function equipExoticsFromBag(world: World): void {
  for (const m of aliveMembers(world)) {
    const p = world.member(m);
    if (p.bytes[PlayerOffset.WeaponReadied] !== 15 && world.party.gear(true, 15) > 0 && world.canUse(p, true, 15)) {
      world.equip(p, true, 15);
    }
    if (p.bytes[PlayerOffset.ArmourWorn] !== 7 && world.party.gear(false, 7) > 0 && world.canUse(p, false, 7)) {
      world.equip(p, false, 7);
    }
  }
}
const cardsHeld = (world: World) =>
  [0, 1, 2, 3].reduce((bits, i) => bits | (aliveMembers(world).some((m) => (world.member(m).marks & (1 << i)) !== 0) ? 1 << i : 0), 0);

/**
 * Ambrosia stat unlock: every living caster's relevant casting stat at the
 * area-spell threshold 50 (wizard-book INT, cleric-book WIS; multi-book
 * casters need both — manaCap halves both stats for them, so 50 is the
 * literal spec, not a cap-50 promise). Measured rationale: the cheapest
 * area spell (Noxum) costs 50 mana, unreachable below stat 50 at the
 * regen cap (spells.manaCap). Non-casters carry no target.
 */
export function castersReady(world: World): boolean {
  const casters = aliveMembers(world).filter((m) => {
    const b = spellBooks(world, m);
    return b.wizard || b.cleric;
  });
  if (!casters.length) return false;
  return casters.every((m) => {
    const b = spellBooks(world, m);
    const p = world.member(m);
    if (b.wizard && p.intelligence < 50) return false;
    if (b.cleric && p.wisdom < 50) return false;
    return true;
  });
}

/** Gold the remaining stat unlock costs at the shrines (100gp per point). */
export function ambrosiaStatGoldNeeded(world: World): number {
  let points = 0;
  for (const m of aliveMembers(world)) {
    const b = spellBooks(world, m);
    const p = world.member(m);
    if (b.wizard) points += Math.max(0, 50 - p.intelligence);
    if (b.cleric) points += Math.max(0, 50 - p.wisdom);
  }
  return points * 100;
}

export const MILESTONE_ORDER: MilestoneId[] = ['kings', 'exotics', 'ambrosia', 'marks', 'serpent', 'exodus'];

export const MILESTONE_NAMES: Record<MilestoneId, string> = {
  kings: 'Mark of Kings',
  exotics: 'Exotic Arms',
  ambrosia: 'Ambrosia Cards',
  marks: 'The Marks',
  serpent: 'Crossing the Serpent',
  exodus: 'Exodus Destroyed',
};

/** Whether milestone `id` is complete in live state (derived, never planner variables). */
export function milestoneAchieved(world: World, id: MilestoneId): boolean {
  switch (id) {
    case 'kings':
      return everyAliveHas(world, MarkBit.Kings);
    case 'exotics':
      return hasAllExotics(world);
    case 'ambrosia':
      return cardsHeld(world) === 0x0f && castersReady(world);
    case 'marks':
      return everyAliveHas(world, MarkBit.Fire) && everyAliveHas(world, MarkBit.Force) && everyAliveHas(world, MarkBit.Snake);
    case 'serpent':
      return world.journal.serpentParted;
    case 'exodus':
      return world.party.exodusDestroyed;
  }
}

/**
 * Capture the shallowest achieved-but-uncaptured milestone as a restartable
 * checkpoint (serialize + session mirror + live persistence hook). Cheat
 * guard: while any cheat toggle is on, captures nothing (a pinned purse or
 * one-hit state baked into a "legit" checkpoint would poison restarts) —
 * silent skip, by design. Idempotent per session: a second call with no new
 * milestone returns null. Restoring an earlier checkpoint clears later ids
 * (clearMilestonesAfter), so recapture after restore is consistent.
 */
export function captureMilestone(world: World): { id: MilestoneId; data: SaveData } | null {
  if (world.activeCheatLabels().length) return null;
  const id = MILESTONE_ORDER.find((m) => !world.milestoneCaptured.has(m) && milestoneAchieved(world, m));
  if (!id) return null;
  const data = serialize(world);
  world.milestoneCaptured.add(id);
  world.milestoneSaves[id] = data;
  world.onMilestoneCaptured?.(id, data);
  return { id, data };
}

/** Drop every milestone after `id` (session mirror + captured set; storage clearing is the caller's via milestoneSave.clear). */
export function clearMilestonesAfter(world: World, id: MilestoneId): void {
  for (const later of MILESTONE_ORDER.slice(MILESTONE_ORDER.indexOf(id) + 1)) {
    delete world.milestoneSaves[later];
    world.milestoneCaptured.delete(later);
  }
}

/** Restore milestone `id` into the world, clearing later milestones. False when no slot/mirror entry exists. */
export function restoreMilestoneSave(world: World, id: MilestoneId): boolean {
  const stored = milestoneSave.readData(id) ?? world.milestoneSaves[id];
  if (!stored || !restore(world, stored)) return false;
  world.lastCard = 0x1e; // the save carries no card cursor; restored Exodus starts at the first slot
  clearMilestonesAfter(world, id);
  world.milestoneCaptured.add(id);
  world.milestoneSaves[id] = serialize(world);
  return true;
}

/** Pause-menu selection arithmetic: digit keys 1.. match the listed captured milestones in order. */
export function milestoneByKey(captured: MilestoneId[], key: string): MilestoneId | null {
  const n = Number(key);
  if (!Number.isInteger(n) || n < 1) return null;
  return captured[n - 1] ?? null;
}

/** The first incomplete milestone, read from live party state alone. */
export function nextAutoplayGoal(world: World): AutoplayGoalId {
  if (world.party.exodusDestroyed) return 'done';
  if (!everyAliveHas(world, MarkBit.Kings)) return 'kings';
  if (!hasAllExotics(world)) return 'exotics';
  if (cardsHeld(world) !== 0x0f || !castersReady(world)) return 'ambrosia'; // cards AND the stat unlock (repeated entries)
  if (!everyAliveHas(world, MarkBit.Fire) || !everyAliveHas(world, MarkBit.Force) || !everyAliveHas(world, MarkBit.Snake)) return 'marks';
  if (!world.journal.serpentParted) return 'serpent';
  return 'exodus';
}

const isStopped = (world: World, opts: AutoplayOptions) => !world.autoJourney || opts.shouldStop?.() === true;

/** Towns in the order a prepare tries them: the one the party stands in first,
 * then foot-nearest by path length (Manhattan-nearest when no path exists, or
 * from inside a town where the surface cannot be pathed). */
function orderedTowns(world: World): { name: string; len: number | null; dist: number }[] {
  const places = journeyPlaces(world);
  const here = world.inTownOrCastle ? places.find((p) => p.id === world.current.id) : undefined;
  const from = here ?? { x: world.x, y: world.y };
  const size = here ? world.surface.size : world.current.size;
  const d = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
  // Inside a town the current map is the town's, so place squares read on the
  // surface copy instead (they are Sosaria coordinates).
  const tileAt = (x: number, y: number) => (here ? world.surface.tiles[y * world.surface.size + x] : world.getXYVal(x, y));
  const towns: { name: string; len: number | null; dist: number }[] = [];
  for (const p of places) {
    if (tileAt(p.x, p.y) >> 1 !== Shape.Town) continue;
    const path = here ? null : navPath(world, (x, y) => x === p.x && y === p.y);
    towns.push({ name: p.name, len: path ? path.length : null, dist: d(from.x, p.x) + d(from.y, p.y) });
  }
  towns.sort((a, b) => (a.name === here?.name ? -1 : b.name === here?.name ? 1 : (a.len ?? 1e9) - (b.len ?? 1e9) || a.dist - b.dist));
  return towns;
}

/** Prepare in the nearest town (or the one we stand in): the town routine, by journey if needed.
 * (Py-exodus stocks per-member — food targets rising 150→400 each,
 * TORCHES_DEEP_TRIP=30 — where ours pools: food 400 total, deep torches 12,
 * measured against our purse; see the prepare call site in runAutoplay.) */
export async function prepareAtTown(world: World, io: GameIO, hooks: TurnHooks, opts: AutoplayOptions): Promise<LegResult> {
  if (isStopped(world, opts)) return 'stopped';
  // A prepare is the trip TO the healer: the severe-surface-attrition guard
  // (which stops ordinary travel legs before the next fight) must not trap a
  // critically hurt party in the field with no way to town. Gate the
  // push-through on having gold to spend at the town: with an empty purse
  // the trip cannot heal or restock, and measured seed 17 only lost its
  // Ambrosia run to the extra travel (gold 0 at the trapped prepare).
  // stopWhenHurtBelow 0 is the explicit push-through mode journeyToGoal
  // already uses for the same healer-run case.
  const prepareOpts: AutoplayOptions = world.plannerGold() > 0 ? { ...opts, stopWhenHurtBelow: 0 } : opts;
  // Ultima IV compass: trade any flowers for compass hearts with Sherry.
  if (world.current.id === MapId.LordBritishCastle && world.party.flowers > 0) {
    const n = world.party.flowers;
    world.party.flowers = 0;
    world.party.compassHearts = Math.min(99, world.party.compassHearts + n);
    if (opts.onProgress) opts.onProgress(`Sherry: traded ${n} flower(s) for compass hearts`);
  }
  // Level-ups are Lord British's alone: after the town routine, detour to his
  // castle when anyone is due (a failed detour journey only defers the rise).
  const maybeLordBritish = async (): Promise<LegResult> => {
    if (!aliveMembers(world).some((m) => levelUpDue(world.member(m)))) return 'ok';
    if (world.current.id === MapId.LordBritishCastle) return 'ok';
    // Ultima IV compass heart: skip the journey and teleport straight to
    // Castle British when one is carried.
    if (world.party.compassHearts > 0) {
      world.party.compassHearts -= 1;
      world.enterMap(MapId.LordBritishCastle);
      world.party.location = Location.Castle;
      world.x = 32;
      world.y = 62;
      if (opts.onProgress) opts.onProgress('compass heart: teleported to Castle British');
      return 'ok';
    }
    const out = await journeyToPlace(world, io, 'lordbritish', hooks, prepareOpts);
    const leg = legOf(out.result);
    if (leg === 'stopped' || leg === 'dead') return leg;
    if (leg === 'ok' && (out.entered === 'town' || out.entered === 'castle')) {
      const r = await townRoutine(world, io, hooks, opts);
      return r.stopped ? 'stopped' : 'ok';
    }
    return 'ok';
  };
  // One town routine, judged for the key source: 'keyless' means the party
  // had no keys at all, bought none, and the purse could have paid. Zero keys
  // is the hard blocker (a locked door cannot be passed); with any key the
  // party can still open a door. Measured on the ladder: LCB Towne's guild is
  // sealed off (its keeper never mans the open counters), so a prepare there
  // left the party entering Ambrosia with 0 keys and no way through the
  // locked door on the shrine road.
  const tour = async (): Promise<'ok' | 'stopped' | 'keyless'> => {
    const keysBefore = world.party.keys;
    const goldBefore = world.plannerGold();
    const r = await townRoutine(world, io, hooks, opts);
    if (r.stopped) return 'stopped';
    if (keysBefore === 0 && world.party.keys === 0 && (opts.keysTarget ?? 5) > 0 && goldBefore >= 50) return 'keyless';
    return 'ok';
  };
  // A key run is cross-country travel; a wounded party should heal first and
  // try next iteration instead (clean-cohort debt: seed 3 retried at
  // hp[36,37,36,84] and was wiped walking to the second town). The noHurt
  // ladder never drops HP, so this gate cannot fire there.
  const healthyForKeys = () => aliveMembers(world).every((m) => world.member(m).hitPoints * 10 >= world.member(m).maxHitPoints * 7);
  // Bounded town retry when a prepare could not buy keys: two towns actually
  // toured (an unreachable one does not use up the budget), excluding the one
  // just tried, over at most four journey attempts.
  const retryTowns = async (exclude: string | null): Promise<LegResult> => {
    let toured = 0;
    let attempts = 0;
    for (const t of orderedTowns(world)) {
      if (t.name === exclude) continue;
      if (toured >= 2 || attempts >= 4 || !healthyForKeys()) break;
      attempts++;
      if (isStopped(world, opts)) return 'stopped';
      const out = await journeyToPlace(world, io, t.name, hooks, prepareOpts);
      const leg = legOf(out.result);
      if (leg === 'stopped' || leg === 'dead') return leg;
      if (leg !== 'ok' || out.entered !== 'town') continue;
      toured++;
      const r = await tour();
      if (r === 'stopped') return 'stopped';
      if (r !== 'keyless') return 'ok';
    }
    return 'ok';
  };
  if (world.inTownOrCastle) {
    const r = await tour();
    if (r === 'stopped') return 'stopped';
    if (r === 'keyless' && opts.preferGuildTown) {
      const here = journeyPlaces(world).find((p) => p.id === world.current.id)?.name ?? null;
      const retried = await retryTowns(here);
      if (retried === 'stopped' || retried === 'dead') return retried;
    }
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
  const needsGuildSupplies =
    (world.party.keys < (opts.keysTarget ?? 5) || world.party.torches < (opts.torchesTarget ?? 10)) && world.plannerGold() >= 30;
  const isSealedGuildTown = (name: string | undefined) => {
    if (!name) return false;
    const place = journeyPlaces(world).find((p) => p.name === name);
    return place?.id === MapId.FirstTown; // LCB Towne: guild keeper never mans counters
  };
  let best = bestTown ?? (levelUpDueAny ? bestCastle : null);
  if (needsGuildSupplies && isSealedGuildTown(best?.name)) {
    // Prefer a guild-capable town when we need keys/torches and LCB is sealed.
    let altTown: { name: string; len: number } | null = null;
    let altNearest: { name: string; dist: number } | null = null;
    for (const p of journeyPlaces(world)) {
      const tile = world.getXYVal(p.x, p.y) >> 1;
      if (tile !== Shape.Town) continue;
      if (p.id === MapId.FirstTown) continue;
      const path = navPath(world, (x, y) => x === p.x && y === p.y);
      const size = world.current.size;
      const d = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
      const dist = d(world.x, p.x) + d(world.y, p.y);
      if (path && (!altTown || path.length < altTown.len)) altTown = { name: p.name, len: path.length };
      if (!altNearest || dist < altNearest.dist) altNearest = { name: p.name, dist };
    }
    best = altTown ?? best;
    if (needsGuildSupplies && isSealedGuildTown(nearestTown?.name) && altNearest) nearestTown = altNearest;
  }
  // No foot route (aboard ship, say): journeyToPlace sails to the nearest town instead.
  const targetName = best?.name ?? nearestTown?.name ?? nearestCastle?.name;
  if (!targetName) return 'failed';
  const out = await journeyToPlace(world, io, targetName, hooks, prepareOpts);
  const leg = legOf(out.result);
  if (leg !== 'ok') return leg;
  if (out.entered === 'town' || out.entered === 'castle') {
    const r = await tour();
    if (r === 'stopped') return 'stopped';
    if (r === 'keyless' && out.entered === 'town' && opts.preferGuildTown) {
      const retried = await retryTowns(targetName);
      if (retried === 'stopped' || retried === 'dead') return retried;
    }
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
 * noFight cheat: no combat/XP, so the HP gate is unreachable and the
 * danger it guards against is absent.
 */
export function ambrosiaProceedable(world: World): boolean {
  if (world.cheats.noFight) return aliveMembers(world).length > 0;
  return aliveMembers(world).some((m) => world.member(m).maxHitPoints >= 300);
}

/** Every living member at or past the max-HP threshold a leg wants before it sets out. */
export function partyReady(world: World, wantMaxHp: number): boolean {
  const alive = aliveMembers(world);
  return alive.length > 0 && alive.every((m) => world.member(m).maxHitPoints >= wantMaxHp);
}

/** Mean max hit points over the living party (0 with none). */
export function partyAverageMaxHp(world: World): number {
  const alive = aliveMembers(world);
  return alive.length ? alive.reduce((s, m) => s + world.member(m).maxHitPoints, 0) / alive.length : 0;
}

/** The party as a whole is ready: the living average is at or past the threshold, not one standout. */
export function partyAverageReady(world: World, wantMaxHp: number): boolean {
  const alive = aliveMembers(world);
  return alive.length > 0 && partyAverageMaxHp(world) >= wantMaxHp;
}

/**
 * Monster types the hunt never deliberately chases at low level: the
 * fireball shooters (Dragon, Pirate) plus the cohort's measured party killers
 * (Wizard, Serpent, Balron, Daemon - seeds 2, 7 and 9 were wiped by the first
 * two). Intercepts on the road still happen; this only stops the hunt from
 * seeking them. A party past level 8 may chase anything.
 */
export function huntDangerous(type: number, lowLevel: boolean): boolean {
  if (!lowLevel) return false;
  return (
    type === MapValue.Dragon ||
    type === MapValue.Pirate ||
    type === MapValue.Wizard ||
    type === MapValue.Serpent ||
    type === MapValue.Balron ||
    type === MapValue.Daemon
  );
}

/**
 * XP worth of a monster type, indexed exactly as the combat award does
 * (monsterShape = type >> 1, then >> 1 again): an Orc is 3, a Balron 20.
 */
export function monsterXpValue(world: World, type: number): number {
  return world.resources.misc.experience[(type >> 2) & 0x0f] ?? 0;
}

/**
 * Area payoff of one grind round: the XP earned there per average party
 * level. Level in the denominator is what makes it honest at both ends - a
 * single rich kill can produce a rise for a low-level party (small divisor),
 * while a swarm of cheap kills does not fool a high-level one (large
 * divisor); the game's own xpPenalty already discounts a high total when the
 * XP bonus is on. Zero XP is zero payoff; an empty party divides by 1.
 */
export function areaPayoff(roundXp: number, levels: number[]): number {
  const avg = levels.length ? levels.reduce((s, l) => s + l, 0) / levels.length : 1;
  return roundXp / Math.max(1, avg);
}

/**
 * Whether the hunt may seek rich prey: the whole living party at >=90% HP and
 * the living average at the max-HP floor that means it can absorb a real
 * fight. Cheap Orc-first hunting is the fallback while hurt or fragile (an Orc
 * is 3 XP, a Balron 20, but a Balron pack would end a 100-HP party).
 */
export function huntRichPreyAllowed(world: World, minAverageMaxHp = 200): boolean {
  const alive = aliveMembers(world);
  if (!alive.length) return false;
  const healthy = alive.every((m) => world.member(m).hitPoints * 10 >= world.member(m).maxHitPoints * 9);
  return healthy && partyAverageMaxHp(world) >= minAverageMaxHp;
}

/**
 * Exotics entry: the living average at the max-HP gate AND every living member
 * at the level-1 top-off line (>=90% HP). The max-HP gate is about levels; the
 * leg is fought with current HP, and entering it hurt is the retry loop feeding
 * the same pack table (traced: retries at minHP 36-50% after the top-off bounds
 * out, each one a guaranteed hurt). Clean cohort seeds 1-10: deepest goal
 * ambrosia 4 (was 3) at the same 15 deaths, no seed shallower.
 */
export function exoticsEntryReady(world: World, avgMaxHp = EXOTICS_AVG_MAX_HP): boolean {
  if (world.cheats.noFight) return true;
  return partyAverageReady(world, avgMaxHp) && retryBackoffReady(world, 1);
}

/**
 * Default living-average max HP before the Exotics leg. A/B on the 5-cheat
 * cohort (seeds 1-10): averages 150/175/200 won 0/10; 225 won 2/10 (and
 * 0/10 on seeds 11-20), 250 won 2/10. The sample cannot separate 225 from
 * 250; the old some-member > 150 gate let one standout end the grind.
 */
export const EXOTICS_AVG_MAX_HP = 225;

/** Party has survivors, but dead members no field caster can raise and the purse cannot pay for. */
function crippledWithoutRescue(world: World): { down: number; cost: number } | null {
  const down = [0, 1, 2, 3].filter(
    (m) => world.party.memberSlot(m) >= 0 && (world.member(m).status === 'D' || world.member(m).status === 'A'),
  ).length;
  if (!down) return null;
  const cost = resurrectionReserve(world, false, 'auto'); // 0 when a field caster can raise them
  if (cost <= 0 || world.plannerGold() >= cost) return null;
  return { down, cost };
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
  // Dry-round escalation: monster greedy heading wedges spawns against
  // terrain (and slots fill with them), so a fixed radius can starve —
  // measured batch seed 1: 30+ rounds at xp+0 waiting for a march that
  // never comes. Each xp-less round widens the hunt ground (+6, cap 38;
  // +12/cap64 A/B'd on seeds 11-30: same progress, one more death) until
  // seeking by path finds the wedged packs again; any XP gained resets.
  let dryRounds = 0;
  let reanchoredThisStreak = false;
  // Area payoff: the XP a round actually earned here, per average party
  // level. Dividing by level means one big kill counts for a low-level party
  // (it can produce a rise) while a swarm of cheap kills does not fool a
  // high-level one; the game's own xpPenalty already discounts a high total
  // when the XP bonus is on. Stay and widen while it pays; after a sustained
  // dead streak move to a different region (bounded).
  const PAYOFF_FLOOR = 5;
  const RELOCATE_AFTER = 8;
  const MAX_RELOCATIONS = 3;
  let lowPayoffRounds = 0;
  let relocations = 0;
  // Move on: walk (or sail) to a far reachable tile, not a few squares away.
  // Deterministic target, harvest off, hurt-stopped; bounded attempts.
  const relocate = async (): Promise<'moved' | 'failed' | LegResult> => {
    const size = world.current.size;
    const wrap = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
    for (let attempt = 0; attempt < 8; attempt++) {
      const offset = (relocations * 977 + attempt * 131) % (size * size);
      let target: { x: number; y: number } | null = null;
      for (let i = 0; i < size * size; i++) {
        const r = (offset + i) % (size * size);
        const x = r % size;
        const y = Math.floor(r / size);
        const d = wrap(x, anchor.x) + wrap(y, anchor.y);
        if (d < 24 || d > 44) continue;
        if (!terrainOpen(world, x, y, false)) continue;
        if (world.monsters.at(x, y) >= 0) continue;
        if (navPath(world, (px, py) => px === x && py === y) === null) continue;
        target = { x, y };
        break;
      }
      if (!target) return 'failed';
      const tx = target.x;
      const ty = target.y;
      const r = await journeyToGoal(world, io, (x, y) => x === tx && y === ty, hooks, {
        ...opts,
        maxSteps: 300,
        stopWhenHurtBelow: 70,
        harvestChests: false,
      });
      if (r === 'stopped') return 'stopped';
      if (r === 'dead') return 'dead';
      if (r === 'arrived') return 'moved';
    }
    return 'failed';
  };
  for (let round = 0; round < 45; round++) {
    if (ready(world)) return 'ok';
    if (isStopped(world, opts)) return 'stopped';
    if (aliveMembers(world).length === 0 || world.resurrecting) return 'dead';
    // A survivor with unraisable dead members earns nothing: stop the round
    // so the caller can retry its last milestone (batch) instead of grinding
    // a lone member into the ground.
    if (opts.retryWhenCrippled && crippledWithoutRescue(world)) return 'failed';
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
        keysTarget: Math.max(opts.keysTarget ?? 0, 5),
        torchesTarget: Math.max(opts.torchesTarget ?? 0, 10),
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
    // Patrol from town: hunts stay within the (escalating) patrol radius of
    // the anchor (py-exodus patrols beside Castle British with rest
    // cycles), instead of seeking monsters map-wide into spawn country and
    // chained fights far from the healer. Monsters march to the party
    // regardless — until they wedge, which the escalation answers.
    // Anchor stays at the prepare town's doorstep: rounds that start in the
    // field keep the last anchor instead of re-anchoring wherever the last
    // hunt ended (measured ratchet: the patrol centre crept 39 squares west
    // after the orcs over 3 rounds in the patrol test scene).
    if (preWalk.inTown) anchor = { x: world.returnX, y: world.returnY };
    const radiusNow = Math.min(PATROL_RADIUS + Math.max(dryRounds, lowPayoffRounds) * 6, 38);
    const withinPatrol = (x: number, y: number) => {
      const size = world.current.size;
      const d = (a: number, b: number) => Math.min(Math.abs(a - b), size - Math.abs(a - b));
      return d(x, anchor.x) + d(y, anchor.y) <= radiusNow;
    };
    // Hunt by seeking Orcs: measured, an Orc pack costs a full-HP party
    // 5-16 HP against 41-72 for Thieves, so Orcs are the XP that does not
    // kill the party earning it (other types still intercept en route).
    // Legs seek a square beside one (bumping it fights, as on any journey);
    // others march in during the travel turns regardless.
    // py-exodus grind rule (_DRAGON_CHASE_LEVEL=8): don't deliberately chase
    // dragons while anyone is below level 8. Extended to Pirate (fireball,
    // #1 cohort killer) — type/level gate, grind-chase only (travel fights
    // still intercept en route). Not the inert HP-vs-XP selectivity knob.
    const lowLevelGrind = aliveMembers(world).some((m) => world.member(m).level < 8);
    const grindDangerous = (t: number) => huntDangerous(t, lowLevelGrind);
    const besideMonster = (x: number, y: number) => {
      if (!withinPatrol(x, y)) return false;
      const m = world.monsters;
      for (let i = 0; i < 32; i++) {
        if (m.type(i) !== MapValue.Orc) continue;
        if (Math.abs(m.x(i) - x) + Math.abs(m.y(i) - y) <= 1) return true;
      }
      return false;
    };
    // Fallback prey when no Orc is on the patrol ground: any monster type
    // (measured starvation: all 32 slots held non-Orcs wedged behind
    // terrain, and the Orc-only hunt idled at xp+0 for 45 rounds).
    const besideAnyMonster = (x: number, y: number) => {
      if (!withinPatrol(x, y)) return false;
      const m = world.monsters;
      for (let i = 0; i < 32; i++) {
        const t = m.type(i);
        if (t === 0 || grindDangerous(t)) continue;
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
        await pacePause(io, opts.paceMs);
      }
      if (aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 7)) break;
      // A previous leg's nav detour (danger/tabu costs) can overshoot the
      // diamond: walk back inside before hunting again, so rounds begin —
      // and the trace shows — on patrol ground. Hunt/chest journeys keep
      // chest harvest (bumped-orc loot funds the grind) but bound DETOUR
      // steps to the diamond via harvestRadius: unbounded detour chains
      // walked the party clean out of patrol to the orc stack at (8,20),
      // chest by chest (measured), while no harvest at all starved the
      // purse (batch seed 1: gold frozen at 38, deaths unaffordable).
      if (!withinPatrol(world.x, world.y)) {
        const back = await journeyToGoal(world, io, (x, y) => withinPatrol(x, y), hooks, {
          ...opts,
          maxSteps: 40,
          stopWhenHurtBelow: 70,
          harvestChests: false,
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
      let anyNear = false;
      for (let i = 0; i < 32 && !(orcNear && anyNear); i++) {
        const t = world.monsters.type(i);
        if (t === 0 || grindDangerous(t)) continue;
        const near = wrapD(world.monsters.x(i), anchor.x) + wrapD(world.monsters.y(i), anchor.y) <= radiusNow + 1;
        if (!near) continue;
        anyNear = true;
        if (t === MapValue.Orc) orcNear = true;
      }
      // XP-per-risk prey: while the whole party is healthy and strong enough
      // to absorb a real fight, seek the richest safe monster in the patrol
      // ground instead of the cheapest one (an Orc is 3 XP, a Balron 20).
      // Hurt or fragile, fall back to the cheap-fight hunt that keeps the
      // party alive.
      let prey: { x: number; y: number; xp: number } | null = null;
      if (huntRichPreyAllowed(world)) {
        for (let i = 0; i < 32; i++) {
          const t = world.monsters.type(i);
          if (t === 0 || grindDangerous(t)) continue;
          const mx = world.monsters.x(i);
          const my = world.monsters.y(i);
          if (!withinPatrol(mx, my)) continue;
          const xp = monsterXpValue(world, t);
          if (!prey || xp > prey.xp) prey = { x: mx, y: my, xp };
        }
      }
      const besidePrey = (x: number, y: number) => {
        if (!prey || !withinPatrol(x, y)) return false;
        return Math.abs(prey.x - x) + Math.abs(prey.y - y) <= 1;
      };
      const huntGoal = prey ? besidePrey : orcNear ? besideMonster : anyNear ? besideAnyMonster : null;
      let hunt = huntGoal
        ? await journeyToGoal(world, io, huntGoal, hooks, {
            ...opts,
            maxSteps: 60,
            stopWhenHurtBelow: 70,
            harvestRadius: { x: anchor.x, y: anchor.y, radius: radiusNow },
            stopOutside: { x: anchor.x, y: anchor.y, radius: radiusNow },
          })
        : 'unreachable';
      // Orcs are preferred (cheaper fights) but an Orc "near" by manhattan
      // distance can be unreachable on foot (water/terrain split, e.g. Fawn's
      // coastal peninsula). Fall back to any reachable monster instead of
      // asiding/idling forever.
      if (hunt === 'unreachable' && (prey || (orcNear && anyNear))) {
        hunt = await journeyToGoal(world, io, besideAnyMonster, hooks, {
          ...opts,
          maxSteps: 60,
          stopWhenHurtBelow: 70,
          harvestRadius: { x: anchor.x, y: anchor.y, radius: radiusNow },
          stopOutside: { x: anchor.x, y: anchor.y, radius: radiusNow },
        });
      }
      if (hunt === 'stopped') return 'stopped';
      if (hunt === 'dead') return 'dead';
      if (hunt === 'hurt') break; // below the fight line mid-leg: round ends, prepare mends
      if (hunt === 'arrived') {
        // Beside the monster but not yet fighting: pass a turn so it gets its
        // attack (an instantly-arrived leg otherwise spins without turns passing).
        await endTurn(world, io, hooks);
        if (world.resurrecting) return 'dead';
        await pacePause(io, opts.paceMs);
      } else if (hunt === 'unreachable') {
        // No monster foot-reachable on this whole land component (e.g. Fawn's
        // 4-tile peninsula: a monster is "near" by manhattan but across water,
        // so both Orc-preferred and any-monster hunts aside-loop forever).
        // Relocate by ship to a land tile adjacent to a reachable monster, then
        // re-anchor there and resume grinding.
        const besideAnyGlobal = (x: number, y: number) => {
          for (let i = 0; i < 32; i++) {
            const t = world.monsters.type(i);
            if (t === 0 || grindDangerous(t)) continue;
            const mx = world.monsters.x(i);
            const my = world.monsters.y(i);
            if (Math.abs(mx - x) + Math.abs(my - y) <= 1) return true;
          }
          return false;
        };
        const globalReachable = navPath(world, besideAnyGlobal, { allowMovable: true, ignoreDanger: false });
        if (!globalReachable && world.onSurface) {
          // Pick a concrete adjacent-to-monster land tile as ship destination.
          let dest: { x: number; y: number } | null = null;
          let bestD = Infinity;
          for (let i = 0; i < 32; i++) {
            const t = world.monsters.type(i);
            if (t === 0 || grindDangerous(t)) continue;
            const mx = world.monsters.x(i);
            const my = world.monsters.y(i);
            for (const [dx, dy] of [
              [1, 0],
              [-1, 0],
              [0, 1],
              [0, -1],
            ] as const) {
              const ax = (mx + dx + world.current.size) % world.current.size;
              const ay = (my + dy + world.current.size) % world.current.size;
              if (!terrainOpen(world, ax, ay, false)) continue;
              const d =
                Math.min(Math.abs(ax - world.x), world.current.size - Math.abs(ax - world.x)) +
                Math.min(Math.abs(ay - world.y), world.current.size - Math.abs(ay - world.y));
              if (d < bestD) {
                bestD = d;
                dest = { x: ax, y: ay };
              }
            }
          }
          if (dest) {
            const reloc = await journeyByShip(world, io, dest, hooks, { ...opts, maxSteps: 400, stopWhenHurtBelow: 70 });
            if (reloc === 'stopped') return 'stopped';
            if (reloc === 'dead') return 'dead';
            if (reloc === 'hurt') break; // hurt on the way: end the hunt so the next round prepares
            if (reloc === 'arrived') {
              anchor = { x: world.x, y: world.y };
              dryRounds = 0;
              reanchoredThisStreak = true;
              continue;
            }
          }
        }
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
              // Harvest ON here: the goal tile is itself a chest within the
              // patrol ground, and journeyToGoal's harvest is what consumes
              // it — with harvest off the party "arrives" on its own tile
              // forever, passing no turns at all (measured: 45 rounds frozen
              // at (43,7) in batch seed 1). Detours stay diamond-bound.
              {
                ...opts,
                maxSteps: 60,
                harvestRadius: { x: anchor.x, y: anchor.y, radius: radiusNow },
                stopOutside: { x: anchor.x, y: anchor.y, radius: radiusNow },
              },
            )
          : 'unreachable';
        if (chest === 'stopped') return 'stopped';
        if (chest === 'dead') return 'dead';
        if (chest === 'arrived') {
          idleLegs = 0;
          // Pass a turn (as hunt-arrived does): a chest journey that arrives
          // on its own tile without consuming it (harvest unsound below 60%)
          // would otherwise spin legs forever passing no turns at all.
          await endTurn(world, io, hooks);
          if (world.resurrecting) return 'dead';
          await pacePause(io, opts.paceMs);
        } else {
          if (++idleLegs > 3) break;
          for (let t = 0; t < 20; t++) await endTurn(world, io, hooks);
        }
      } else idleLegs = 0;
    }
    const aliveNow = aliveMembers(world);
    const xpNow = totalXp();
    const roundXp = xpNow - xpAtRoundStart;
    const gainedXp = roundXp > 0;
    const levelNow = aliveNow.length ? aliveNow.reduce((sum, m) => sum + world.member(m).level, 0) / aliveNow.length : 1;
    const payoff = areaPayoff(
      roundXp,
      aliveNow.map((m) => world.member(m).level),
    );
    if (payoff >= PAYOFF_FLOOR) lowPayoffRounds = 0;
    else lowPayoffRounds += 1;
    if (opts.onProgress) {
      const maxHps = aliveNow.map((m) => world.member(m).maxHitPoints);
      const minPct = aliveNow.length
        ? Math.min(...aliveNow.map((m) => Math.floor((world.member(m).hitPoints * 100) / Math.max(1, world.member(m).maxHitPoints))))
        : 0;
      opts.onProgress(
        `grind round ${round + 1}: xp+${roundXp} (total ${xpNow}) payoff ${payoff.toFixed(1)} (level ${levelNow.toFixed(1)}, low ${lowPayoffRounds}, moves-on ${relocations}) maxHP ${Math.min(...maxHps)}-${Math.max(...maxHps)} alive ${aliveNow.length} minHP ${minPct}% gold ${world.plannerGold()} at ${world.x},${world.y} map${world.current.id}`,
      );
    }
    if (gainedXp) dryRounds = 0;
    else dryRounds += 1;
    xpAtRoundStart = xpNow;
    // Re-anchor after sustained dry rounds at the cap radius: the diamond
    // edge can strand the party 1 square from its prey (hunt 'hurt' via
    // stopOutside every round — measured seed 13, xp+0 for 30+ rounds at
    // one square with Orcs just past the edge). Move the patrol ground to
    // where the party actually stands, once per dry streak, keeping the
    // cap radius so the rescue hunt's own path stays inside the diamond.
    if (lowPayoffRounds >= RELOCATE_AFTER && relocations < MAX_RELOCATIONS) {
      const moved = await relocate();
      relocations++;
      lowPayoffRounds = 0;
      dryRounds = 0;
      reanchoredThisStreak = false;
      if (moved === 'stopped') return 'stopped';
      if (moved === 'dead') return 'dead';
      if (moved === 'moved') anchor = { x: world.x, y: world.y };
      if (opts.onProgress)
        opts.onProgress(`grind move-on ${moved === 'moved' ? `to ${world.x},${world.y}` : moved} (relocation ${relocations})`);
    } else if (!gainedXp && dryRounds >= 4 && !reanchoredThisStreak) {
      // Local rescue first: the diamond edge can strand the party 1 square
      // from its prey (hunt 'hurt' via stopOutside every round). Move the
      // patrol ground to where the party stands, keeping the radius.
      anchor = { x: world.x, y: world.y };
      reanchoredThisStreak = true;
      if (opts.onProgress) opts.onProgress(`grind re-anchor at ${world.x},${world.y} (dry rounds at cap radius)`);
    } else if (gainedXp) reanchoredThisStreak = false;
  }
  return ready(world) ? 'ok' : 'failed';
}

/**
 * Gold the party should hold against a resurrection (healer prices: 500gp
 * resurrect, 900gp recall — shops.ts). Spell first, gold second: a member
 * the battlefield path can already raise (funded cleric-book caster, WIS
 * for Anju) costs mana, not gold, and the town healer in prepare already
 * spends when affordable — so the reserve only counts members neither path
 * can reach right now, plus a standing 500gp contingency once anyone has
 * died this run (measured death spiral: upgrades+food drained the starter
 * purse to 38gp, then a bad hunt's deaths were unaffordable to mend).
 */
export function resurrectionReserve(
  world: World,
  diedThisRun: boolean,
  mode: ResurrectionReserveMode = world.resurrectionReserveMode,
): number {
  if (mode === 'off') return 0;
  if (typeof mode === 'number') return Math.max(0, Math.floor(mode)); // flat hold-back amount
  const inParty = (m: number) => world.party.memberSlot(m) >= 0;
  const ashesUnfieldable =
    [0, 1, 2, 3].some((m) => inParty(m) && world.member(m).status === 'A') && fieldResurrectCaster(world, 31) === null;
  if (ashesUnfieldable) return 900;
  const deadUnfieldable =
    [0, 1, 2, 3].some((m) => inParty(m) && world.member(m).status === 'D') && fieldResurrectCaster(world, 29) === null;
  if (deadUnfieldable) return 500;
  return diedThisRun ? 500 : 0;
}

/** Escalated grind predicates for the second Exotics retry (A/B'd on looping seeds 5,7,8,13,15,19). */
export type ExoticsRetryEscalation = 'all200' | 'some300' | 'topoff100';

/** Backoff level from accumulated retry harm: 0 none, 1 first death/hurt, 2 second+ (capped). */
export function retryBackoffLevel(deaths: number, hurts: number): number {
  return Math.min(2, deaths + hurts);
}

/**
 * Is the party ready to (re-)attempt the Exotics digs at this backoff level?
 * Level 0 is the plain gate (some member >150 maxHP). Level 1 (after a death
 * or hurt outcome on an Exotics attempt) requires a >=90% top-off first —
 * the loop-top prepare only heals to the 70% healer line, which re-fed the
 * same pirate pack table at the same RNG phase (canonical cohort: Pirate/
 * fireball 21 deaths). Level 2 escalates the grind predicate per
 * `escalation` (default all200) on top of the top-off. Note the in-code
 * warning at the exotics gate: an all-300 INITIAL gate measured worse
 * (8/10 dead) — post-death escalation is a different population (already
 * past 150 and topped off), but the A/B decides.
 */
export function retryBackoffReady(world: World, level: number, escalation: ExoticsRetryEscalation = 'topoff100'): boolean {
  const alive = aliveMembers(world);
  if (!alive.length) return false;
  // noFight blocks combat XP so the 150-maxHP gate is unreachable; don't deadlock retries.
  if (!world.cheats.noFight && !alive.some((m) => world.member(m).maxHitPoints > 150)) return false;
  if (level <= 0) return true;
  const hpOk = (pct: number) => alive.every((m) => world.member(m).hitPoints * 100 >= world.member(m).maxHitPoints * pct);
  if (level === 1) return hpOk(90);
  switch (escalation) {
    case 'some300':
      return alive.some((m) => world.member(m).maxHitPoints >= 300) && hpOk(90);
    case 'topoff100':
      return hpOk(100);
    default:
      return alive.every((m) => world.member(m).maxHitPoints >= 200) && hpOk(90);
  }
}

/**
 * Top the purse up to `reserve` before a leg: bounded grind rounds (sell
 * spares happen in its prepares, chest-seek + Orc hunts inside its rounds),
 * stopping the moment the reserve is met. Bounds exhausted returns
 * 'failed' — the caller proceeds with the leg anyway and says so.
 */
export async function farmResurrectionReserve(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  reserve: number,
): Promise<LegResult> {
  return grindUntilReady(world, io, hooks, opts, (w) => w.plannerGold() >= reserve);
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
      handOff: opts.dungeonHandOff,
    });
    exitToSurface(world, io, hooks);
    // Marks survive a wipe-and-resurrect (probe: Snake HP600 seed1 branded
    // all four, wiped climbing out, resurrected at the gate with marks
    // intact): the leg's goal is the marks, so count it achieved.
    if ((outcome === 'dead' || world.resurrecting) && everyAliveHas(world, bit) && aliveMembers(world).length) return 'ok';
    if (outcome === 'dead' || world.resurrecting) return 'dead';
    if (outcome === 'stalled') return 'stalled';
    if (outcome === 'stopped') return 'stopped';
  }
  return everyAliveHas(world, bit) ? 'ok' : 'failed';
}

/**
 * One Snake level-1 gold raid: travel to the Snake, drive L1 looting every
 * chest (Appar Unem-first inside the driver), climb out. The measured-best
 * gold source for shrine funding (21 chest cells on L1 at ~59gp mean loot
 * vs sparse surface chest tiles; weakest encounter tier) — see the raid
 * mode in autodungeon.ts. Bounded by the caller (trip count + gold target).
 */
async function raidSnakeLeg(world: World, io: GameIO, hooks: TurnHooks, opts: AutoplayOptions): Promise<LegResult> {
  const out = await journeyToPlace(world, io, 'snake', hooks, opts);
  const leg = legOf(out.result);
  if (leg !== 'ok') return leg;
  if (out.entered !== 'dungeon') return 'failed';
  enter(world, io);
  const outcome = await runAutoDungeon(world, io, {
    raid: true,
    shouldStop: opts.shouldStop,
    paceMs: opts.paceMs,
    handOff: opts.dungeonHandOff,
  });
  exitToSurface(world, io, hooks);
  if (outcome === 'dead' || world.resurrecting) return 'dead';
  if (outcome === 'stalled') return 'stalled';
  if (outcome === 'stopped') return 'stopped';
  return 'ok';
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
  /** Cards held when last counted (ambrosia retry bound: reset on gain). */
  ambrosiaCardsSeen: number;
  /** Consecutive ambrosia legs that banked no new card (entry/bail retries). */
  ambrosiaNoProgress: number;
  /** Stat-unlock need (gold) when last counted: a DECREASE is progress too. */
  ambrosiaStatNeedSeen?: number;
}

function autoplayPolicyIo(world: World, io: GameIO, state: AutoPolicyState): GameIO {
  const policy = delegateIo(io) as unknown as Record<string, unknown>;
  const firstLiving = () => [0, 1, 2, 3].find((m) => world.memberAlive(m)) ?? 0;
  // Shrine donations target the stat unlock only: INT shrines raise the
  // lowest-INT wizard-book caster, WIS shrines the lowest-WIS cleric-book
  // caster; STR/DEX shrines (no unlock target) donate nothing. Measured
  // against the old lowest-of-anyone policy, which spent purse on fighters'
  // STR/DEX while casters stayed below the area-spell threshold.
  const shrineTarget = (): number | null => {
    const which = world.x & 3;
    const want = which === 2 ? 'wizard' : which === 3 ? 'cleric' : null;
    if (!want) return null;
    const cands = aliveMembers(world).filter((m) => spellBooks(world, m)[want]);
    if (!cands.length) return null;
    const offset = [18, 19, 20, 21][which];
    return cands.reduce((a, b) => (world.member(b).bytes[offset] < world.member(a).bytes[offset] ? b : a));
  };
  const shrineMember = () => shrineTarget() ?? firstLiving();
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
        const target = shrineTarget();
        if (target === null) return '0'; // no unlock target at this shrine: donate nothing
        const which = world.x & 3;
        const p = world.member(target);
        const races = world.resources.strings.Races.map((r) => r[0]);
        const cap = statLimit(Math.max(0, races.indexOf(p.race)), which);
        const stat = p.bytes[[18, 19, 20, 21][which]];
        const digit = Math.max(
          0,
          Math.min(9, Math.floor(state.shrineBudget / 100), Math.floor(world.plannerGold() / 100), Math.min(99, cap) - stat),
        );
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
  // Flat 1800 across all entries (py-exodus budgets per-entry from its
  // planner, AMBROSIA_SHRINE_BUDGET in planner.py; measured, ours suffices).
  shrineBudget: opts.shrineBudgetGold ?? 1800,
  ambrosiaCardsSeen: 0,
  ambrosiaNoProgress: 0,
  ambrosiaStatNeedSeen: -1,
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
  // Exotics sites are on Sosaria; prepareAtTown leaves the party inside a
  // town/castle and (with supplies cheat) food never hits 0, so the
  // food-branch walk-out below would be skipped. Leave now so we path on
  // the Sosaria map, not the town map.
  if (world.inTownOrCastle) {
    const out0 = legOf(await walkOutOfTown(world, io, hooks, opts));
    if (out0 !== 'ok') return out0;
  }
  // Never walk to a dig site on an empty larder: long travel (capture
  // waits, sea crossings) eats the pooled food en route, and starvation
  // damage is a death cause of its own — re-prepare (grocer) first when
  // empty, so the leg either proceeds fed or reports honestly (measured:
  // NOHURT diagnostic seed 1 starved at food 0 mid-travel to the digs).
  if (world.party.food <= 0) {
    const prepared = await prepareAtTown(world, io, hooks, opts);
    if (prepared !== 'ok') return prepared;
    const out2 = legOf(await walkOutOfTown(world, io, hooks, opts));
    if (out2 !== 'ok') return out2;
  }
  // Exotics dig sites (33,3 weapon, 19,44 armour) sit on small Sosaria
  // islands with no foot route from the mainland: a foot journey burns the
  // 12-step aside budget, scrambles position, then falls back to ship anyway.
  // Detect foot-unreachable sites up front and sail directly (journeyByShip
  // sails to an adjacent beach, disembarks, and walks the last land step).
  const footReachable = navPath(world, (x, y) => x === site.x && y === site.y) !== null;
  let r = footReachable ? await journeyTo(world, io, site, hooks, opts) : await journeyByShip(world, io, site, hooks, opts);
  if (footReachable && r === 'unreachable') r = await journeyByShip(world, io, site, hooks, opts);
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

/**
 * Terrain-only foot reachability (8-dir, monster tiles read through to what
 * stands under them): sealed shrines (water/mountains all round) vs shrines
 * whose snapshot route is merely monster-blocked right now. Decides the
 * ambrosiaLeg attempt order only — journeys themselves stay adaptive.
 */
function terrainReachable(world: World, target: { x: number; y: number }): boolean {
  const size = world.current.size;
  const wraps = world.party.location === Location.Ambrosia || world.party.location === Location.Sosaria;
  const tileAt = (x: number, y: number) => {
    const slot = world.monsters.at(x, y);
    return slot >= 0 ? world.monsters.tileUnder(slot) : world.getXYVal(x, y);
  };
  const land = (x: number, y: number) => {
    const v = tileAt(x, y);
    if (v === MapValue.MoonGate) return false;
    if (v === MapValue.Shrine || v === MapValue.LetterI) return true;
    return v < MapValue.Whirlpool && v !== MapValue.Water && v !== MapValue.Mountains && v !== MapValue.Frigate;
  };
  if (world.x === target.x && world.y === target.y) return true;
  const seen = new Set<string>([`${world.x},${world.y}`]);
  const q: [number, number][] = [[world.x, world.y]];
  while (q.length) {
    const [x, y] = q.shift()!;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ] as const) {
      let nx = x + dx;
      let ny = y + dy;
      if (wraps) {
        nx = ((nx % size) + size) % size;
        ny = ((ny % size) + size) % size;
      } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const k = `${nx},${ny}`;
      if (seen.has(k) || !land(nx, ny)) continue;
      if (nx === target.x && ny === target.y) return true;
      seen.add(k);
      q.push([nx, ny]);
    }
  }
  return false;
}

/** Ambrosia: sail through, SEARCH a card at each shrine, buy stats there within budget, sail home. */
export async function ambrosiaLeg(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
): Promise<LegResult> {
  // Travel hurt-stop: Ambrosia's template monsters (dragons, balrons,
  // pincher packs on the shrine roads) wipe parties that chain fights at
  // partial HP — the 07 tour measured exactly that (member 0 dead before
  // the fourth shrine with no stop). The only field heal is Sanctu
  // (+10-30 per 10 mana, cleric mana capped at WIS 25 on the fixture party,
  // Great Heal's 50 unaffordable), so no fixed line is recoverable alone:
  // shrine legs graduate 50→35→25→15→8 (below), entry/home use the
  // caller's line (home forced to 8 at the return, measured).
  const stopPct = opts.stopWhenHurtBelow ?? 50;
  const legOpts: AutoplayOptions = { ...opts, stopWhenHurtBelow: stopPct };
  // Ultima IV compass: gather a flower in Ambrosia (one per visit) for Sherry.
  if (world.party.flowers < world.party.size) {
    world.party.flowers = Math.min(99, world.party.flowers + 1);
    if (opts.onProgress) opts.onProgress('flower gathered in Ambrosia');
  }
  // Bounded partial progress: a leg that banks no new card but ends with
  // cards held (and the party home) returns 'ok' so the planner re-prepares
  // and retries the entry — the whirlpool sail itself can fail on one wind
  // phase (measured seed 13: entry 3 unreachable with two cards banked).
  // Four consecutive card-less legs exhaust the bound and fail honestly.
  state.shrineBudget = opts.shrineBudgetGold ?? 1800; // per whirlpool entry (the stat unlock costs more than one flat budget)
  const cardsNow = [0, 1, 2, 3].filter((i) => (cardsHeld(world) & (1 << i)) !== 0).length;
  if (cardsNow > state.ambrosiaCardsSeen) {
    state.ambrosiaCardsSeen = cardsNow;
    state.ambrosiaNoProgress = 0;
  }
  // Stat donations are progress too: the shrine tour's INT/WIS funding lowers
  // the unlock need, and only a card used to reset the retry bound - so a tour
  // that kept donating still ran noProgress to 4 and ended (casters parked at
  // 43 = two 9-point visits). A decrease resets; no decrease never does, so a
  // run of legs with neither card nor stat progress still ends honestly.
  const statNeedNow = ambrosiaStatGoldNeeded(world);
  const statSeen = state.ambrosiaStatNeedSeen ?? -1;
  if (statSeen >= 0 && statNeedNow < statSeen) state.ambrosiaNoProgress = 0;
  state.ambrosiaStatNeedSeen = statNeedNow;
  const partialProgressOk = (): LegResult => {
    if (cardsHeld(world) === 0) return 'failed';
    return ++state.ambrosiaNoProgress >= 4 ? 'failed' : 'ok';
  };
  // Leaving town at the tour line would deadlock a party the town failed
  // to mend (37% measured): town exit is a short finishing walk, capped
  // at 25% here; the whirlpool sail keeps the caller's line.
  const outLeg = legOf(await walkOutOfTown(world, io, hooks, { ...legOpts, stopWhenHurtBelow: Math.min(stopPct, 25) }));
  if (outLeg !== 'ok') return outLeg;
  if (world.party.location !== Location.Ambrosia) {
    const r = await sailWhirlpool(world, io, hooks, legOpts);
    const leg = legOf(r);
    if (leg === 'stopped' || leg === 'dead') return leg;
    // Hurt on the entry sail: party still home — the planner mends and
    // retries (hurtStreak owns that bound), do not burn no-progress.
    if (leg !== 'ok') return leg === 'hurt' ? 'hurt' : partialProgressOk();
  }
  const policy = autoplayPolicyIo(world, io, state);
  // Field-heal between shrine legs (Sanctu via the quick cast, as the
  // Exodus INSERT leg does between panels): no healer on Ambrosia, and a
  // hurt stop mid-tour must mend here or not at all.
  // Field heal: Sanctu while mana lasts. Below the stop line with no
  // affordable heal there is a deadlock (hurt-stop forbids stepping, mana
  // regen needs turns) — break it by waiting only until the next Sanctu is
  // affordable (bounded: mana regens +1 a turn, so ≤25 turns from empty).
  // A long open-ended wait was measured worse (80 idle turns on a
  // dragon-shore beach wiped the party, 07 probe at (36,8)): this waits
  // for one spell, not for full recovery.
  const fieldHeal = async (targetPct = 25): Promise<LegResult> => {
    let waited = 0;
    for (let iter = 0; iter < 60; iter++) {
      const alive = aliveMembers(world);
      if (!alive.length || world.resurrecting) return 'dead';
      const below90 = alive.some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 9);
      const belowTarget = alive.some((m) => world.member(m).hitPoints * 100 < world.member(m).maxHitPoints * targetPct);
      if (!below90 && !belowTarget) break;
      if (healPlan(world) !== null) {
        await quickHeal(world, io);
        waited = 0;
      } else if (belowTarget && alive.some((m) => spellBooks(world, m).cleric) && ++waited <= 25) {
        await endTurn(world, io, hooks);
      } else break;
      await pacePause(io, opts.paceMs);
    }
    return aliveMembers(world).length === 0 || world.resurrecting ? 'dead' : 'ok';
  };
  // One shrine per whirlpool entry (py-exodus does repeated Ambrosia
  // entries interleaved with town healing): a single-entry tour measured
  // bleeding the fixture party to death across four shrine roads with no
  // healer to recover at (07 probe: member 0 dead on the home capture).
  // The planner re-evaluates the ambrosia goal from cardsHeld each
  // iteration and re-prepares in town between legs, so returning home
  // after one shrine is the loop's normal rhythm, not a failure.
  // Bail home on shrine-leg failure: returning 'hurt'/'failed' while still
  // ON Ambrosia strands the planner (its re-prepare cannot reach a town
  // from here — measured seed 2 of the ambbatch probe: hurt at 70 HP in the
  // west forest, prepare failed, run over). Sail home first (no hurt-stop:
  // boarding legs deadlock below any line), then report the original leg.
  // A user takeover ('stopped') never sails: the driver is off.
  const bailHome = async (fallback: LegResult): Promise<LegResult> => {
    if (fallback === 'stopped' || world.party.location !== Location.Ambrosia) return fallback;
    // Viability gate: sailing into a capture fight at a few HP trades a
    // stranded-but-alive party for a wipe (measured seed 2: bail at ~70 HP
    // got all hands killed on the home capture). Below 15% for any living
    // member, stay put and report the leg — a human (or a later retry with
    // healed state) can still rescue a stranded party; not a dead one.
    if (aliveMembers(world).some((m) => world.member(m).hitPoints * 100 < world.member(m).maxHitPoints * 15)) return fallback;
    const healed = await fieldHeal();
    if (healed === 'dead') return 'dead';
    const r = await sailWhirlpool(world, io, hooks, { ...legOpts, stopWhenHurtBelow: 0 });
    if (legOf(r) === 'dead') return 'dead';
    // Partial progress counts: a card banked on an earlier entry means the
    // planner's re-derived ambrosia goal loops instead of aborting the run
    // on one entry's failed shrine attempt (measured: NOHURT diagnostic
    // seeds 2-5 stalled at (2,62) with Love banked). Zero cards held still
    // reports the failure honestly; repeated card-less bails exhaust the
    // retry bound (partialProgressOk) instead of looping forever.
    // Hurt-exhaustion is NOT partial progress: it sails home and returns
    // 'hurt' so the planner's mend-and-retry rhythm (hurtStreak bound)
    // owns the retry instead of burning the no-progress counter.
    if (world.party.location !== Location.Ambrosia) return fallback === 'hurt' ? 'hurt' : partialProgressOk();
    return fallback;
  };
  const bitOf = (x: number) => 1 << (x & 3);
  const heldByAlive = (bit: number) => aliveMembers(world).some((m) => (world.member(m).marks & bit) !== 0);
  // A shrine is worth a visit while it holds an unbanked card OR its attribute
  // still has an unlock target: once every card is held the tour must keep
  // funding INT/WIS to the 50 castersReady line, or the Ambrosia goal can
  // never complete (measured on the noHurt/all-assists ladder: stuck at the
  // whirlpool with 5k+ gold and casters INT5/WIS25, INT25/WIS5 unchanged
  // across 180 entries).
  const statNeeded = (x: number): boolean => {
    const which = x & 3;
    if (which !== 2 && which !== 3) return false;
    const races = world.resources.strings.Races.map((r) => r[0]);
    const offset = [18, 19, 20, 21][which];
    return aliveMembers(world).some((m) => {
      const books = spellBooks(world, m);
      if (!(which === 2 ? books.wizard : books.cleric)) return false;
      const p = world.member(m);
      const stat = p.bytes[offset];
      const cap = statLimit(Math.max(0, races.indexOf(p.race)), which);
      return stat < 50 && stat < cap;
    });
  };
  const shrineTiles = findTiles(world, MapValue.Shrine);
  const unheldShrines = shrineTiles.filter((s) => !heldByAlive(bitOf(s.x)));
  const statShrines = shrineTiles.filter((s) => heldByAlive(bitOf(s.x)) && statNeeded(s.x));
  // Cards first, exactly as before; stat-only shrines only once no card shrine
  // is left unheld (or the tour would spend entries on donations while cards
  // wait, and the 12-entry card tour runs out).
  const shrines = unheldShrines.length ? unheldShrines : statShrines;
  let leg: LegResult = 'ok';
  if (shrines.length) {
    // Nearest remaining shrine by foot distance (snapshot navPath length;
    // sealed shrines sort last, in scan order), skipping ones already tried
    // this entry: a target that cannot be reached in practice (the strand:
    // the only route crosses a locked door the party has no key for) must not
    // be retried while another shrine waits.
    const triedShrines = new Set<string>();
    const pickShrine = (): { x: number; y: number } | null => {
      let best: { x: number; y: number } | null = null;
      let bestLen = Number.POSITIVE_INFINITY;
      for (const s of shrines) {
        if (triedShrines.has(`${s.x},${s.y}`)) continue;
        const p = navPath(world, (x, y) => x === s.x && y === s.y);
        const len = p ? p.length : 1e9;
        if (len < bestLen) {
          bestLen = len;
          best = s;
        }
      }
      if (best) triedShrines.add(`${best.x},${best.y}`);
      return best;
    };
    let shrine = pickShrine();
    let switchMode = false;
    // Foot first (adaptive: blockers move, a snapshot-null route often opens
    // mid-journey), then the destination's own lake by ship, then foot once
    // more with whatever the ship attempt stirred loose. A hurt stop heals
    // in the field and retries (bounded) instead of abandoning the entry.
    leg = 'failed';
    // Graduated stop lines: heal-and-retry at 50%, then press on at
    // 35/25/15/8% — Sanctu-only recovery cannot reliably lift a member back
    // over a fixed line (mana cap 25), while pressing on at 0% chains into
    // deaths. Starting at 50% tops up segment-wise on long legs (mana
    // regens during travel turns); the lowest line repeats with heals
    // between attempts. The planner above still gets final 'hurt'.
    // Hard floor at 35%: one shrine per entry is the tour's job, and the
    // 25/15/8 lines traded the party for distance it could not use. Traced:
    // healthy entries (T573/600 ...) wiped on the road after pressing down
    // through those lines; bailHome's home sail needs the party alive.
    const AMBROSIA_FLOOR = 35;
    const stopLines = [50, AMBROSIA_FLOOR, AMBROSIA_FLOOR, AMBROSIA_FLOOR].filter((p) => p <= Math.max(stopPct, AMBROSIA_FLOOR));
    for (let attempt = 0; attempt < stopLines.length; attempt++) {
      const attemptOpts: AutoplayOptions = { ...legOpts, stopWhenHurtBelow: stopLines[attempt] };
      // Top up whenever mana allows (casts pass no turns).
      {
        const healed = await fieldHeal();
        if (healed !== 'ok') return bailHome(healed);
      }
      // Attempt order by terrain reachability (monster-ignoring): a sealed
      // shrine sails first (foot-first there only aside-wanders at the shore
      // into uncontrolled contact — measured on the synthetic scene: three
      // bleeding pirate combats instead of one controlled capture); a
      // terrain-reachable shrine walks first (snapshot routes open as
      // blockers move).
      if (!shrine) {
        leg = 'failed';
        break;
      }
      const reach = terrainReachable(world, shrine);
      const modes = switchMode ? ['ship', 'foot', 'ship'] : reach ? ['foot', 'ship', 'foot'] : ['ship', 'foot', 'ship'];
      let r: JourneyResult = 'unreachable';
      for (const mode of modes) {
        r =
          mode === 'foot'
            ? await journeyTo(world, io, shrine, hooks, { ...attemptOpts, maxSteps: 400 })
            : await journeyByShip(world, io, shrine, hooks, attemptOpts);
        if (r !== 'unreachable') break;
      }
      leg = legOf(r);
      if (leg === 'ok') break;
      if (leg === 'hurt') {
        const healed = await fieldHeal();
        if (healed !== 'ok') return bailHome(healed);
        continue;
      }
      if (r === 'unreachable') {
        // Re-plan from a reachable stand: switch travel mode (the failed mode
        // may be the wrong lake) and take the next shrine; bail only when no
        // target is left.
        switchMode = true;
        shrine = pickShrine();
        if (shrine) continue;
      }
      return bailHome(leg);
    }
    if (leg !== 'ok') return bailHome(leg);
    if (!shrine) return bailHome('failed');
    const bit = bitOf(shrine.x);
    // SEARCH speaker re-picked per shrine (a fixed cardholder who falls
    // mid-entry would speak for nobody): first living member who gains it.
    if (!heldByAlive(bit)) {
      for (const speaker of aliveMembers(world)) {
        state.word = 'SEARCH';
        state.memberOverride = speaker + 1;
        await otherCommand(world, policy);
        state.word = '';
        state.memberOverride = null;
        if (world.resurrecting) return bailHome('dead');
        if ((world.member(speaker).marks & bit) !== 0) break;
      }
    }
    state.shrine = true;
    await enterShrine(world, policy);
    // Keep funding the same shrine while it still has a target and the entry
    // budget can pay: one visit donates at most 900gp (digit 9), so a single
    // visit per entry left every caster at 34 (25+9) forever. The budget
    // (1800/entry) is the real bound, and it resets on the next entry.
    for (let again = 0; again < 2 && state.shrineBudget >= 100 && statNeeded(shrine.x); again++) await enterShrine(world, policy);
    state.shrine = false;
    if (world.resurrecting || aliveMembers(world).length === 0) return bailHome('dead');
    // Mend at the shrine before the sail home (casts pass no turns).
    {
      const healed = await fieldHeal();
      if (healed !== 'ok') return bailHome(healed);
    }
  }
  if (world.party.location === Location.Ambrosia) {
    // Mend before sailing home, then sail with NO hurt-stop: the boarding
    // legs are short finishing moves and home is the only way out — any
    // positive line strands the party when a member sits below it with the
    // cleric's mana spent (measured deadlocks at 25%, 15% and 8%: boarding
    // journeys return 'hurt' before stepping, forever). Autocombat's
    // in-fight heals are the protection on this leg; the town mends after.
    const healed = await fieldHeal();
    if (healed !== 'ok') return healed;
    const r = await sailWhirlpool(world, io, hooks, { ...legOpts, stopWhenHurtBelow: 0 });
    const homeLeg = legOf(r);
    if (homeLeg !== 'ok') return homeLeg;
  }
  return leg;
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
    // A sea stand keeps the party aboard: EVOCARE teleports it across the
    // serpent, and only a party still aboard can sail Exodus' moat to the door.
    if (r === 'unreachable') r = await journeyByShip(world, io, stand, hooks, { ...opts, stayAboard: true });
    leg = legOf(r);
    if (leg === 'stopped' || leg === 'dead') return leg;
    if (leg !== 'ok') continue;
    const policy = autoplayPolicyIo(world, io, state);
    state.word = 'EVOCARE';
    state.memberOverride = speaker + 1;
    await otherCommand(world, policy);
    state.word = '';
    state.memberOverride = null;
    if (world.journal.serpentParted) {
      // EVOCARE teleports 3 tiles across the serpent. The north-side landing
      // (inside the Exodus-castle pocket) can be a 4-dir-isolated water tile
      // (only diagonally connected), which strands 4-dir nav/ship movement;
      // nudge one diagonal water step into the connected pocket.
      const v = world.getXYVal(world.x, world.y);
      if (v === MapValue.Water || v === MapValue.Frigate) {
        const s = world.current.size;
        const wrap = (n: number) => ((n % s) + s) % s;
        const pass = (x: number, y: number) => {
          const t = world.getXYVal(wrap(x), wrap(y));
          return t === MapValue.Water || t === MapValue.Frigate;
        };
        const has4 = [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ].some(([dx, dy]) => pass(world.x + dx, world.y + dy));
        if (!has4) {
          if (!world.diagonalMoves) {
            opts.onProgress?.('serpent landing: 4-dir isolated and diagonal moves are off');
          } else {
            for (const [dx, dy, name] of [
              [1, 1, 'southeast'],
              [1, -1, 'northeast'],
              [-1, 1, 'southwest'],
              [-1, -1, 'northwest'],
            ] as const) {
              if (!pass(world.x + dx, world.y + dy)) continue;
              const bx = world.x;
              const by = world.y;
              // The real movement command, so headwind, terrain and bumps
              // apply; a refused step moves nothing and is not an escape.
              await move(world, io, name);
              if (world.x === bx && world.y === by) continue;
              io.redrawMap();
              await endTurn(world, io, hooks); // the step is a turn, as a player's would be
              if (world.resurrecting) return 'dead';
              break;
            }
          }
        }
      }
      return 'ok';
    }
  }
  return leg === 'ok' ? 'failed' : leg;
}

/** The INSERT sequence in Exodus' castle: Love, Sol, Moons, Death, from the south of each panel.
 * (Py-exodus reference run: CONQUER_EXODUS is ~1,000 steps whole-goal,
 * castle-entry to win 546-588 — ours carries no step budget, only the
 * lastCard resume below.) */
export async function insertExodusCards(
  world: World,
  io: GameIO,
  hooks: TurnHooks,
  opts: AutoplayOptions,
  state: AutoPolicyState,
): Promise<LegResult> {
  equipExoticsFromBag(world); // bagged exotics equipped before the first panel approach (idempotent)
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
    // Diagnostic trace (the ambrosia entry line's analogue): which panel the
    // party is on, how far lastCard has got, and what food is left for the walk.
    opts.onProgress?.(`exodus panel ${i + 1}/4: lastCard ${world.lastCard} at ${world.x},${world.y} food ${world.party.food}`);
    // Field-heal between stands: the castle has no healer, and journeys stop
    // hurt at 50% — Sanctu between panels keeps the insert walk alive.
    // Bounded heal-to-90% with mana-regen waits (the old 6-cast cap deadlocked
    // at the hurt-stop line: casts ran out, journey hurt-stopped forever).
    {
      let healWait = 0;
      for (let iterHeal = 0; iterHeal < 80; iterHeal++) {
        if (!aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 9)) break;
        if (healPlan(world) !== null) {
          await quickHeal(world, io);
          healWait = 0;
        } else if (aliveMembers(world).some((m) => spellBooks(world, m).cleric) && ++healWait <= 25) {
          await endTurn(world, io, hooks);
        } else break;
        if (world.resurrecting) return 'dead';
        await pacePause(io, opts.paceMs);
      }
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
    opts.onProgress?.(
      `exodus panel ${i + 1}/4 done: lastCard ${world.lastCard}${world.party.exodusDestroyed ? ' DESTROYED' : ''} at ${world.x},${world.y} food ${world.party.food}`,
    );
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
  let diedThisRun = false;
  let crippledRetries = 0;
  // Exotics post-death retry backoff (session only): deaths/hurts accumulated
  // across Exotics attempts arm top-off (L1) then escalated grind (L2).
  const exoticsRetry = { deaths: 0, hurts: 0 };
  // Reserve-violation accounting (diagnostic): spends that take plannerGold
  // below the current resurrection reserve target.
  world.party.onGoldDelta = (delta) => {
    if (delta < 0) {
      const r = resurrectionReserve(world, diedThisRun || world.diedThisRunEver, opts.resurrectionReserve);
      if (r > 0 && world.plannerGold() < r) world.reserveViolations++;
    }
  };
  /**
   * A crippled party (survivors, dead members no caster or purse can raise):
   * retry the last milestone (batch), bounded. True when the caller should
   * continue with the changed state.
   */
  const retryCrippled = (): boolean => {
    if (!opts.retryWhenCrippled) return false;
    const crippled = crippledWithoutRescue(world);
    if (!crippled) return false;
    if (crippledRetries < 20 && world.loadLastSave?.()) {
      crippledRetries++;
      opts.onProgress?.(
        `crippled party (${crippled.down} down, ${crippled.cost}gp needed): retried the last milestone (${crippledRetries})`,
      );
      return true;
    }
    return false;
  };
  for (let iter = 0; iter < 40; iter++) {
    if (world.party.exodusDestroyed) return { goals, outcome: 'won' };
    // Milestone checkpoint (loop top: manual play before autoplay also captures).
    const capturedTop = captureMilestone(world);
    if (capturedTop) printGoal(`Milestone saved: ${MILESTONE_NAMES[capturedTop.id]}`);
    // Record the frontier before any leg can throw: a bound or crash then
    // keeps a useful last goal instead of defaulting to 'prepare'.
    opts.onGoal?.(nextAutoplayGoal(world));
    if (isStopped(world, opts)) return { goals, outcome: 'stopped' };
    if (world.resurrecting || aliveMembers(world).length === 0) return { goals, outcome: 'dead' };
    if ([0, 1, 2, 3].some((m) => world.party.memberSlot(m) >= 0 && (world.member(m).status === 'D' || world.member(m).status === 'A')))
      diedThisRun = true;
    // A party with survivors but dead members it cannot raise is effectively
    // wiped: fund the raise (diagnostic) or retry the last milestone (batch),
    // bounded.
    if (retryCrippled()) continue;
    const lastCardAtIterStart = world.lastCard;
    // Exodus entry-first: from the serpent pocket no town is reachable
    // (enclosed bay), but the castle door is next door — preparing first
    // would sail the party around the bay and strand the attempt. Try the
    // entry; only if it is not attained does the normal prepare+leg run.
    if (nextAutoplayGoal(world) === 'exodus' && !world.inExodusCastle()) {
      equipExoticsFromBag(world); // free-equip before the entry-first castle step (prepare is skipped on this path)
      const travelOpts0: AutoplayOptions = { ...opts, stopWhenHurtBelow: opts.stopWhenHurtBelow ?? 50 };
      const out0 = await journeyToPlace(world, io, 'exodus', hooks, travelOpts0);
      const leg0 = legOf(out0.result);
      if (leg0 === 'ok' && (out0.entered === 'town' || out0.entered === 'castle')) {
        world.currentLegName = 'exodus';
        goals.push('exodus');
        opts.onGoal?.('exodus');
        printGoal(goalLine('exodus'));
        const leg = await insertExodusCards(world, io, hooks, travelOpts0, state);
        if (leg === 'ok') {
          const capturedWin = captureMilestone(world);
          if (capturedWin) printGoal(`Milestone saved: ${MILESTONE_NAMES[capturedWin.id]}`);
          return { goals, outcome: 'won' };
        }
        if (leg === 'hurt') {
          // Panel progress resets the streak: in-castle retries that advance
          // lastCard are making headway, not spinning.
          if (world.lastCard > lastCardAtIterStart) hurtStreak = 0;
          else if (++hurtStreak > 3) return { goals, outcome: 'failed' };
          continue;
        }
        return { goals, outcome: leg === 'stopped' ? 'stopped' : leg === 'stalled' ? 'stalled' : leg === 'dead' ? 'dead' : 'failed' };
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
    // Already inside Exodus' castle: do NOT prepare-exit (the beach pocket
    // outside the door cannot be left on foot — measured probe F: repeated
    // journey:passes at (10,56)). Heal in place instead (insertExodusCards'
    // bounded field-heal) and resume from lastCard.
    const inCastleExodus = goalPre === 'exodus' && world.inExodusCastle();
    const prepared = inCastleExodus
      ? ('ok' as LegResult)
      : await prepareAtTown(world, io, hooks, {
          ...opts,
          foodTarget: opts.foodTarget ?? 400,
          torchesTarget: opts.torchesTarget ?? (goalPre === 'marks' || goalPre === 'ambrosia' ? 12 : undefined),
          // Ambrosia's shrine roads cross locked doors and there is no town
          // there: a keyless entry cannot proceed, so walk to a guild town.
          preferGuildTown: goalPre === 'ambrosia',
        });
    if (prepared === 'stopped') return { goals, outcome: 'stopped' };
    if (prepared === 'dead') return { goals, outcome: 'dead' };
    if (prepared !== 'ok' && nextAutoplayGoal(world) !== 'exodus') {
      // Ambrosia with cards already banked: a failed prepare (e.g. the town
      // sail unreachable on one wind phase, party aboard in NW waters —
      // measured seed 13) must not abort the run before the leg is tried.
      // ambrosiaLeg sails/walks itself and its card-less retry bound fails
      // honestly after four fruitless entries.
      if (!(goalPre === 'ambrosia' && cardsHeld(world) !== 0)) return { goals, outcome: 'failed' };
    }
    // Resurrection reserve (spell first, gold second — see resurrectionReserve):
    // prepare already resurrects when affordable; farm only tops the purse
    // back up when a death is unfieldable/unaffordable or contingency applies.
    const reserve = resurrectionReserve(world, diedThisRun, opts.resurrectionReserve);
    if (!inCastleExodus && reserve > 0 && world.plannerGold() < reserve) {
      printGoal(`Gold farm: resurrection reserve ${reserve}gp`);
      const farmed = await farmResurrectionReserve(world, io, hooks, opts, reserve);
      if (farmed === 'stopped') return { goals, outcome: 'stopped' };
      if (farmed === 'dead') return { goals, outcome: 'dead' };
      if (opts.onProgress)
        opts.onProgress(
          `gold farm: ${farmed === 'ok' ? 'reserve met' : 'bounds exhausted'} at ${world.plannerGold()}gp (reserve ${reserve})`,
        );
    }
    const goal = nextAutoplayGoal(world);
    if (goal === 'done') return { goals, outcome: 'won' };
    world.currentLegName = goal;
    goals.push(goal);
    opts.onGoal?.(goal);
    const deathsBeforeAttempt = world.deathLog.length;
    const retryLevel =
      goal === 'exotics' ? retryBackoffLevel(exoticsRetry.deaths, opts.exoticsRetryArming === 'deathOnly' ? 0 : exoticsRetry.hurts) : 0;
    const escalation = opts.exoticsRetryEscalation ?? 'topoff100';
    if (goal === 'exotics' && retryLevel > 0) {
      const aliveNow = aliveMembers(world);
      const minPct = aliveNow.length
        ? Math.min(...aliveNow.map((m) => Math.floor((world.member(m).hitPoints * 100) / Math.max(1, world.member(m).maxHitPoints))))
        : 0;
      const gateMet = aliveNow.some((m) => world.member(m).maxHitPoints > 150);
      if (opts.onProgress)
        opts.onProgress(
          `exotics retry backoff L${retryLevel}: deaths=${exoticsRetry.deaths} hurt=${exoticsRetry.hurts} requires ` +
            `${
              retryLevel === 1
                ? 'top-off >=90%'
                : escalation === 'topoff100'
                  ? 'top-off 100% (no grind escalation)'
                  : `top-off >=90% + escalated grind (${escalation})`
            } (was minHP ${minPct}% gate=${gateMet})`,
        );
      // Bounded top-off: field Sanctu casts, waiting boundedly for mana regen;
      // proceed anyway on exhaustion (logged), as the grind gates do.
      let healWait = 0;
      const topOffLevel = escalation === 'topoff100' ? 2 : 1;
      for (let cast = 0; cast < 8; cast++) {
        if (retryBackoffReady(world, topOffLevel, escalation)) break;
        if (healPlan(world) !== null) {
          await quickHeal(world, io);
          healWait = 0;
        } else if (aliveMembers(world).some((m) => spellBooks(world, m).cleric) && ++healWait <= 25) {
          await endTurn(world, io, hooks);
        } else break;
        if (world.resurrecting) return { goals, outcome: 'dead' };
        await pacePause(io, opts.paceMs);
      }
      if (!retryBackoffReady(world, topOffLevel, escalation) && opts.onProgress)
        opts.onProgress(`exotics retry backoff L${retryLevel}: top-off bounds exhausted, proceeding anyway`);
    }
    // Grind gates, per leg — what each grind is FOR (numbers measured in the
    // seeded batch; see grindUntilReady's trace for per-round progress).
    // Contrast (py-exodus reference run, seeds 0-4): level gates, not HP —
    // Kings at lv[5,5,3,5], marks at lv~11, Exodus at lv25 (final maxHP
    // 2550); ours gates on maxHP because our hunt economy cannot yet reach
    // those levels safely (see the exotics note below):
    // - kings: NO gate. Level-1 parties brand Dardin 20/20 seeds ungated;
    //   a 200 gate made it worse (HP-100 hunts wipe more parties than the
    //   dungeon). Organic dungeon XP + the LB detour in prepareAtTown level
    //   the party between legs instead.
    // - exotics: the living AVERAGE past 225 max HP (A/B on seeds 1-10:
    //   150/175/200 won 0/10, 225 and 250 won 2/10 each; 225 was 0/10 on
    //   11-20). The old some-member > 150 gate let one standout end the
    //   grind and sent the rest in soft. Ship help sends a pirate only when
    //   someone is past 150 (pirates.ts), and the average clears that.
    //   noFight cheat: combat XP cannot be gained and pirateDue is relaxed
    //   for the same reason, so skip the futile XP gate.
    // - ambrosia: ALL at 400. Survival margin for the pirate-capture fight
    //   plus sea-monster ambushes on the shrine sails (a 400-HP party held
    //   ~450 HP of losses across capture+tour in probes; 100-HP parties
    //   wiped in the same fights).
    //   noFight cheat: no combat XP possible, so HP gate is unreachable.
    // - marks/serpent/exodus: ALL at 600. Deeper dungeon encounter tiers
    //   (Fires/Snake branding runs) and Exodus-castle fireball attrition;
    //   extrapolating the 400->800 probe survival curve, 600 is the floor
    //   that kept 800-HP probes alive through Kings+Exotics legs.
    // Bounds exhausted still attempts the leg (Kings evidence); stopped/dead stop.
    const grindReady: ((w: World) => boolean) | null =
      goal === 'kings'
        ? null
        : goal === 'exotics'
          ? retryLevel >= 2 && escalation !== 'topoff100'
            ? (w) => retryBackoffReady(w, 2, escalation)
            : (w) => exoticsEntryReady(w, opts.exoticsAvgMaxHp ?? EXOTICS_AVG_MAX_HP)
          : goal === 'ambrosia'
            ? (w) => w.cheats.noFight || partyReady(w, 400)
            : (w) => partyReady(w, 600);
    if (!inCastleExodus && grindReady && !grindReady(world)) {
      const ground = await grindUntilReady(world, io, hooks, opts, grindReady);
      if (ground === 'stopped') return { goals, outcome: 'stopped' };
      if (ground === 'dead') return { goals, outcome: 'dead' };
      // The grind stopped because the party is crippled: fund the raise
      // (diagnostic) or retry the last milestone rather than send the
      // remains to the leg.
      if (ground === 'failed' && retryCrippled()) continue;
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
      case 'ambrosia': {
        // Fund the stat unlock first: raid Snake L1 until the purse covers
        // the remaining shrine points (bounded trips; the leg proceeds
        // anyway on bound exhaustion, like the grind gates). Between raids
        // mend in the field (Sanctu) or re-prepare when below the line.
        const needed = ambrosiaStatGoldNeeded(world);
        // Card phase first: the tour only visits stat shrines once every card
        // shrine is held, so raiding for stat gold before that just wrecks the
        // party before a one-way entry (measured seed 5: 95-100% -> 26-27% HP
        // over six raids, every entry hurt out with cards 0/4).
        const statPhase = cardsHeld(world) === 0x0f;
        for (let trip = 0; statPhase && needed > 0 && world.plannerGold() < needed && trip < 6; trip++) {
          printGoal(`Gold farm: Snake level 1 raid ${trip + 1}`);
          const r = await raidSnakeLeg(world, io, hooks, travelOpts);
          if (r === 'stopped') return { goals, outcome: 'stopped' };
          if (r === 'stalled') return { goals, outcome: 'stalled' };
          if (r === 'dead') return { goals, outcome: 'dead' };
          if (r !== 'ok') break;
          if (opts.onProgress) opts.onProgress(`snake raid ${trip + 1}: gold ${world.plannerGold()}gp (stat unlock needs ${needed}gp)`);
          if (aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 7)) {
            const prepared = await prepareAtTown(world, io, hooks, travelOpts);
            if (prepared === 'stopped') return { goals, outcome: 'stopped' };
            if (prepared === 'dead') return { goals, outcome: 'dead' };
          } else {
            for (let cast = 0; cast < 6 && healPlan(world) !== null; cast++) {
              if (!aliveMembers(world).some((m) => world.member(m).hitPoints * 10 < world.member(m).maxHitPoints * 9)) break;
              await quickHeal(world, io);
              if (world.resurrecting) return { goals, outcome: 'dead' };
            }
          }
        }
        leg = ambrosiaProceedable(world) ? await ambrosiaLeg(world, io, hooks, travelOpts, state) : 'failed';
        if (opts.onProgress) {
          const casters = aliveMembers(world)
            .filter((m) => {
              const b = spellBooks(world, m);
              return b.wizard || b.cleric;
            })
            .map((m) => {
              const p = world.member(m);
              return `${p.classLetter} INT${p.intelligence}/WIS${p.wisdom}`;
            })
            .join(' ');
          const cardBits = [0, 1, 2, 3].filter((i) => (cardsHeld(world) & (1 << i)) !== 0).length;
          opts.onProgress(
            `ambrosia entry done: leg=${leg} cards ${cardBits}/4 casters[${casters}] gold ${world.plannerGold()}gp unlock-need ${ambrosiaStatGoldNeeded(world)}gp`,
          );
        }
        break;
      }
      case 'marks': {
        // Queue the marks we still need before diving into any dungeon, so
        // the plan is visible up front instead of emerging leg by leg.
        const needed: string[] = [];
        if (!everyAliveHas(world, MarkBit.Fire)) needed.push('Fire');
        if (!everyAliveHas(world, MarkBit.Force)) needed.push('Force');
        if (!everyAliveHas(world, MarkBit.Snake)) needed.push('Snake');
        printGoal(`Marks: queued ${needed.join(', ')} (Fires of Hell, Snake)`);
        if (opts.onProgress) opts.onProgress(`marks queue: ${needed.join(', ')}`);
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
    if (goal === 'exotics') {
      exoticsRetry.deaths += world.deathLog.length - deathsBeforeAttempt;
      if (leg === 'hurt') exoticsRetry.hurts++;
      if (retryLevel > 0 && opts.onProgress)
        opts.onProgress(
          `exotics retry backoff L${retryLevel} complete: deaths=${exoticsRetry.deaths} hurt=${exoticsRetry.hurts} leg=${leg} moves=${world.party.moves}`,
        );
    }
    if (leg === 'hurt') {
      // Stopped hurt mid-leg (travel stop): loop re-prepares (heals) and retries
      // the same goal, bounded so a party that cannot stay alive fails honestly.
      // Panel progress (lastCard advanced) resets the streak — in-castle
      // retries that advance are headway, not spinning.
      if (world.lastCard > lastCardAtIterStart) hurtStreak = 0;
      else if (++hurtStreak > 3) return { goals, outcome: 'failed' };
      continue;
    }
    hurtStreak = 0;
    if (leg === 'stopped') return { goals, outcome: 'stopped' };
    if (leg === 'stalled') return { goals, outcome: 'stalled' };
    if (leg === 'dead') return { goals, outcome: 'dead' };
    if (leg !== 'ok') return { goals, outcome: 'failed' };
    const capturedLeg = captureMilestone(world);
    if (capturedLeg) printGoal(`Milestone saved: ${MILESTONE_NAMES[capturedLeg.id]}`);
  }
  return { goals, outcome: 'failed' };
}
