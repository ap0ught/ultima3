/**
 * world.ts
 *
 * All mutable game state that is not part of the party or roster records:
 * the current map, its monster table, the party's position, the whirlpool,
 * the moons, the wind, and the timers used by the per-turn logic.
 *
 * The original kept the "current Sosaria" on disk (resource 419) and made an
 * in-memory backup (`PushSosaria`) before entering a town. This port keeps
 * the surface state in `World.surface` at all times. Entering a town loads
 * that town into `World.current`; leaving simply points `current` back at
 * `surface`. The effect is the same and there is nothing to push or pull.
 */

import type { PlayerRecord } from './player.ts';
import { AutoMap, type MapMode } from './automap.ts';
import { type GameResources, MapId, BASERES } from '../data/resources.ts';
import { MonsterTable } from './monsterTable.ts';
import { Party, Location, GOLD_MAX, PARTY_RECORD_SIZE } from './party.ts';
import { Roster, PlayerOffset, PLAYER_RECORD_SIZE, ROSTER_SIZE } from './player.ts';
import { Random } from './random.ts';
import { MapValue } from './tiles.ts';
import { type JournalState, emptyJournal } from './journal.ts';
import type { Appearance } from './appearance.ts';
import type { AutoSpeed, AutoJourneyDestination } from './autojourney.ts';
import { speech } from './talk.ts';

/** A loaded map plus the creatures living on it. */
export interface MapState {
  /** Resource ID (400..421). */
  id: number;
  /** Map edge length: 64 for every surface, town and castle map. */
  size: number;
  /** size * size map values, row major. */
  tiles: Uint8Array;
  monsters: MonsterTable;
  /** NPC dialogue for towns and castles; empty for Sosaria. */
  talk: Uint8Array;
}

/**
 * Session-only cheat toggles (cheats.ts, adapted from py-exodus's F10 menu):
 * monsters never start fights, hit points never drop and poison never lands,
 * mana never drops, and the pooled supplies are never spent. Deliberately
 * not part of a save: not in `SavedSettings` (save.ts) and not among the
 * fields a kept Quick fight commits (quickFights.ts), so a cheated run can
 * never pass as a clean one.
 */
export interface CheatToggles {
  noFight: boolean;
  noHurt: boolean;
  fullMp: boolean;
  supplies: boolean;
  /** Diagnostic: damageMonster always kills (Lord British still immune). */
  oneHit: boolean;
  /** Diagnostic: the gold setter ignores decreases (synced to Party.infiniteGold). */
  infiniteGold: boolean;
}

/** The whirlpool that roams Sosaria. Saved with the surface map. */
export interface Whirlpool {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

/**
 * One creature in a combat arena. Up to eight monsters and four party
 * members. Positions are arena cells 0..10; a member who is not present
 * (dead, or an empty party slot) has x = y = 255.
 */
export interface Combatant {
  x: number;
  y: number;
  /** The arena shape under the creature, restored when it moves or dies. */
  tileUnder: number;
  /** Shape drawn for the creature. */
  shape: number;
  /** Monsters only: hit points, 0 = slot unused. */
  hp: number;
  /** Members only: where they fell, so a revival mid-fight can put them back nearby. */
  diedAt?: { x: number; y: number };
  /** Members only: the arena's starting square, the fallback for a revival. */
  start?: { x: number; y: number };
}

/**
 * Mirrors `BlockExodus()`. The Apple II map has lava either side of Exodus'
 * castle, unreachable on foot without diagonal moves. Without diagonals it
 * stays; with diagonals allowed it becomes mountains, as on the Mac, so the
 * castle can only be reached by sea, past the Great Earth Serpent.
 */
export function blockExodusApproach(map: MapState, diagonalMoves: boolean): void {
  const at = (x: number, y: number) => map.tiles[y * map.size + x];
  if (at(0x0a, 0x35) !== MapValue.Castle || at(0x0b, 0x36) !== MapValue.Water || at(0x0c, 0x35) !== MapValue.Mountains) return;
  const flank = diagonalMoves ? MapValue.Mountains : MapValue.Lava;
  map.tiles[0x35 * map.size + 0x09] = flank;
  map.tiles[0x35 * map.size + 0x0b] = flank;
}

/**
 * Single-byte slips in the shipped maps, put right as a map loads. The
 * resource files are never touched, and neither is the copy in memory the
 * bytes came from: `loadMapState` corrects the slice it hands out, the same
 * way `blockExodusApproach` adjusts Sosaria. Each entry is applied only
 * where the wrong value is still there, so nothing is forced on data that
 * has since been corrected.
 */
const MAP_SLIPS: { id: number; x: number; y: number; wrong: number; right: number }[] = [
  // Death Gulch, the armoury's east wall: a force field where a wall belongs,
  // 0x80 for 0x8C. The party can never reach it (the shop's stock room is
  // sealed), but a force field scrolls, so it flickers in plain view over the
  // counter and reads as a rendering fault.
  { id: 411, x: 20, y: 56, wrong: MapValue.ForceField, right: MapValue.Wall },
];

/** The state of a fight. See combat.ts. */
/**
 * One death, recorded at the hurt() choke point: who, why, how old (party
 * moves lived this life), where. `slot` is the party slot (0..3); `cause` is
 * the specific string the killing site passed to hurt().
 */
/** Per-slot lifetime combat statistics (session + saved; see World.memberStats). */
export interface MemberStats {
  damageTaken: number;
  damageHealed: number;
  damageDealt: number;
  kills: number;
}

export interface Tombstone {
  slot: number;
  name: string;
  classLetter: string;
  race: string;
  level: number;
  maxHitPoints: number;
  /** Mechanism ("Orc hit", "Chest trap (acid)", "Lava"). */
  cause: string;
  /** Who/what did it ("Daemon", "Bomb trap", "Poison") — distinct from cause. */
  killer: string;
  /** Headline deed (first by the ladder in personalMilestones). */
  accomplishment: string;
  /** Every personal milestone achieved this life, ladder-ordered. */
  accomplishments: string[];
  mapId: number;
  place: string;
  /** Stable area key: `map:<id>` or `dungeon:<id>:L<level>` (danger table join). */
  areaKey: string;
  x: number;
  y: number;
  dungeonLevel?: number;
  inCombatMonsterShape: number | null;
  movesAtDeath: number;
  ageMoves: number;
  lifeNumber: number;
  /** Cheat toggles active at the moment of death ([] when clean; labels mirror cheats.ts activeCheats). */
  cheatsActive: string[];
  /** Times this slot had been brought back to life before this death. */
  revivedCount: number;
  /** How the current life started ('Surmandum', 'Healer: Recalling', ...), null for a first life. */
  revivalMethod: string | null;
  /** Lifetime combat totals for this slot at death (actual hp deltas, capped). */
  damageTaken: number;
  damageHealed: number;
  damageDealt: number;
  kills: number;
  /** Inventory snapshot at death (optional: legacy saves have none). */
  inventory?: TombstoneInventory;
}

/**
 * What the party carried when a member died (owner diagnostics: "stalled
 * lighting a torch but had no torches", "died of hunger but had food",
 * "better weapon in bag unequipped"). Bag and supplies are party-pooled
 * in this port, so every tombstone from one wipe shares those; the
 * equipped weapon/armour and mana are the dead member's own — that
 * difference is the point. betterInBag flags are computed at capture
 * with the shops' upgrade comparison (canUse + weaponValue), duplicated
 * small here with values mirrored from shops.ts/cards.ts SHOOTS.
 */
export interface TombstoneInventory {
  equippedWeapon: number;
  equippedArmour: number;
  /** Pooled bag counts by weapon index 0..15 at death. */
  bagWeapons: number[];
  /** Pooled bag counts by armour index 0..7 at death. */
  bagArmour: number[];
  supplies: { gold: number; foodHundredths: number; keys: number; gems: number; powders: number; torches: number; flowers: number; compassHearts: number };
  /** The dead member's mana at death. */
  mana: number;
  /** A strictly better usable weapon sat in the bag (shops isUpgrade logic). */
  betterWeaponInBag: boolean;
  betterArmourInBag: boolean;
}

/** Exotic weapons/armour in all: equipped, plus the pooled bag's. (Moved from autoplay.ts.) */
export function exoticCount(world: World, isWeapon: boolean): number {
  const base = isWeapon ? PlayerOffset.WeaponReadied : PlayerOffset.ArmourWorn;
  const living = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0 && world.memberAlive(m));
  const equipped = living.filter((m) => world.member(m).bytes[base] === (isWeapon ? 15 : 7)).length;
  return equipped + world.party.gear(isWeapon, isWeapon ? 15 : 7);
}

/** One exotic weapon AND armour per living member, equipped or bagged (post-exotics liquidation gate). */
export function hasAllExotics(world: World): boolean {
  const living = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0 && world.memberAlive(m)).length;
  return exoticCount(world, true) >= living && exoticCount(world, false) >= living && living > 0;
}

/** Snapshot the party inventory for a death/stall record (deep-copied counts). */
export function captureInventory(world: World, slot: number): TombstoneInventory {
  const p = world.member(slot);
  const equippedWeapon = p.bytes[PlayerOffset.WeaponReadied];
  const equippedArmour = p.bytes[PlayerOffset.ArmourWorn];
  const bagWeapons = Array.from({ length: 16 }, (_, i) => world.party.gear(true, i));
  const bagArmour = Array.from({ length: 8 }, (_, i) => world.party.gear(false, i));
  // Mirrors shops.ts weaponValue (index*2 + shoots bonus; SHOOTS in cards.ts).
  const weaponValue = (index: number): number => index * 2 + ([3, 5, 9, 13].includes(index) ? 1 : 0);
  const betterWeaponInBag = bagWeapons.some((n, i) => n > 0 && world.canUse(p, true, i) && weaponValue(i) > weaponValue(equippedWeapon));
  const betterArmourInBag = bagArmour.some((n, i) => n > 0 && world.canUse(p, false, i) && i > equippedArmour);
  return {
    equippedWeapon,
    equippedArmour,
    bagWeapons,
    bagArmour,
    supplies: {
      gold: world.party.gold,
      foodHundredths: world.party.foodHundredths,
      keys: world.party.keys,
      gems: world.party.gems,
      powders: world.party.powders,
      torches: world.party.torches,
      flowers: world.party.flowers,
      compassHearts: world.party.compassHearts,
    },
    mana: p.mana,
    betterWeaponInBag,
    betterArmourInBag,
  };
}

/** Compact one-line inventory state for batch seed lines (stalls, failures, deaths). */
export function inventorySummary(world: World): string {
  const eq = [0, 1, 2, 3]
    .filter((m) => world.party.memberSlot(m) >= 0)
    .map((m) => {
      const p = world.member(m);
      return `${p.classLetter}${p.bytes[PlayerOffset.WeaponReadied]}/${p.bytes[PlayerOffset.ArmourWorn]}`;
    })
    .join(' ');
  return (
    `gold${world.party.gold} food${world.party.food} keys${world.party.keys} gems${world.party.gems} ` +
    `powders${world.party.powders} torches${world.party.torches} eq[${eq}]`
  );
}

export interface InventoryDiagnostics {
  /** Deaths (with inventory) whose pooled torches were 0. */
  zeroTorches: number;
  /** Of those, deaths underground. */
  zeroTorchesInDungeon: number;
  /** Starvation-cause deaths with foodHundredths > 0 (logging-bug flag; expect 0). */
  starvationWithFood: number;
  /** Deaths carrying a strictly-better usable weapon in the bag. */
  betterWeaponUnequipped: number;
  /** Deaths carrying a strictly-better usable armour in the bag. */
  betterArmourUnequipped: number;
  /** Deaths with dagger readied and no spare dagger in the bag (throw dry). */
  daggerDry: number;
  /** Tombstones carrying an inventory snapshot. */
  withInventory: number;
}

/**
 * Death vs stall semantics (owner rule): a CHARACTER death is a tombstone
 * (saved, Pause page, counts against the party). A STALL is a run-death
 * for analysis only — the driver gave up on an attempt (journey/dungeon
 * bound tripped, batch wait bound). Stalls live in the session-only
 * stallLog, are never saved, and never count as a character death: in
 * live play the human equivalent is a takeover (Pause menu, manual
 * control), which is not a failure record at all. Batch reporting reads
 * both logs side by side (deaths per 1000 moves beside stalls per 1000).
 */
/** Milestone checkpoint ids, shallowest first (capture order). */
export type MilestoneId = 'kings' | 'exotics' | 'ambrosia' | 'marks' | 'serpent' | 'exodus';

/** Resurrection-reserve policy: 'off' (no hold-back), 'auto' (dynamic 900/500 logic), or a flat gp amount. */
export type ResurrectionReserveMode = 'off' | 'auto' | number;

export interface StallRecord {
  /** Which bound/locus tripped: journey:passes, journey:aside, journey:no-progress, journey:bump-gave-up, journey:maxSteps, dungeon:unreachable, dungeon:no-progress, batch:wait-bound, batch:moves-bound. */
  reason: string;
  /** Planner leg/goal label at the time (World.currentLegName), or the batch's nextAutoplayGoal for wait-bound aborts. */
  goal: string | null;
  areaKey: string;
  place: string;
  x: number;
  y: number;
  dungeonLevel?: number;
  /** Dungeon cell name under the party when in a dungeon (e.g. 'Wind' — the Fires (12,11) regression watch). */
  cell?: string;
  movesAtStall: number;
  inventory: TombstoneInventory;
  cheatsActive: string[];
}

/** Record one driver give-up (dedup: callers record once per giving-up call). */
export function recordStall(world: World, reason: string, goal?: string | null): StallRecord {
  const slot = [0, 1, 2, 3].find((m) => world.memberAlive(m)) ?? 0;
  const mapId = world.current.id;
  const placeName = world.resources.mapNames.get(mapId) ?? `Map ${mapId}`;
  const rec: StallRecord = {
    reason,
    goal: goal ?? world.currentLegName,
    areaKey: world.currentAreaKey(),
    place: world.party.location === Location.Dungeon ? `${placeName} L${world.dungeon.level}` : placeName,
    x: world.x,
    y: world.y,
    dungeonLevel: world.party.location === Location.Dungeon ? world.dungeon.level : undefined,
    cell:
      world.party.location === Location.Dungeon
        ? (Object.entries(DungeonCell).find(([, v]) => v === world.getXYDng(world.x, world.y))?.[0] ?? undefined)
        : undefined,
    movesAtStall: world.party.moves,
    inventory: captureInventory(world, slot),
    cheatsActive: world.activeCheatLabels(),
  };
  world.stallLog.push(rec);
  return rec;
}

/** Counts over stall records (batch end-block; clean/cheat split via cheatsActive). */
export function aggregateStalls(records: StallRecord[]): {
  total: number;
  clean: number;
  cheat: number;
  byReason: Map<string, number>;
  byArea: Map<string, number>;
} {
  const byReason = new Map<string, number>();
  const byArea = new Map<string, number>();
  let clean = 0;
  let cheat = 0;
  for (const r of records) {
    byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1);
    byArea.set(r.areaKey, (byArea.get(r.areaKey) ?? 0) + 1);
    if (r.cheatsActive.length) cheat++;
    else clean++;
  }
  return { total: records.length, clean, cheat, byReason, byArea };
}

/** Owner-diagnostic counts over tombstone inventories (computed at death; see TombstoneInventory). */
export function aggregateInventoryDiagnostics(tombstones: Tombstone[]): InventoryDiagnostics {
  const out: InventoryDiagnostics = {
    zeroTorches: 0,
    zeroTorchesInDungeon: 0,
    starvationWithFood: 0,
    betterWeaponUnequipped: 0,
    betterArmourUnequipped: 0,
    daggerDry: 0,
    withInventory: 0,
  };
  for (const t of tombstones) {
    const inv = t.inventory;
    if (!inv) continue;
    out.withInventory++;
    if (inv.supplies.torches === 0) {
      out.zeroTorches++;
      if (t.areaKey.startsWith('dungeon:')) out.zeroTorchesInDungeon++;
    }
    if (/starv/i.test(t.cause) && inv.supplies.foodHundredths > 0) out.starvationWithFood++;
    if (inv.betterWeaponInBag) out.betterWeaponUnequipped++;
    if (inv.betterArmourInBag) out.betterArmourUnequipped++;
    if (inv.equippedWeapon === 1 && inv.bagWeapons[1] === 0) out.daggerDry++;
  }
  return out;
}

/**
 * A member's personal milestones at death, ladder-ordered (headline = first):
 * Destroyed Exodus > Crossed the Serpent > all Four Marks > a Mark (deepest
 * first: Snake > Fire > Force > Kings) > all four Cards > a Card (deepest:
 * Death > Moons > Sol > Love) > Exotic weapon equipped > Exotic armour worn
 * > level 25 > level N. Cards/marks read the member's own marks byte;
 * exotics count only personally readied/worn (the pooled bag does not).
 */
export function personalMilestones(world: World, p: PlayerRecord): string[] {
  const list: string[] = [];
  if (world.party.exodusDestroyed) list.push('Destroyed Exodus');
  if (world.journal.serpentParted) list.push('Crossed the Great Earth Serpent');
  const marks = p.bytes[PlayerOffset.Marks];
  const markDefs = [
    { bit: 0x40, label: 'Snake' },
    { bit: 0x20, label: 'Fire' },
    { bit: 0x10, label: 'Force' },
    { bit: 0x80, label: 'Kings' },
  ];
  const heldMarks = markDefs.filter((m) => (marks & m.bit) !== 0);
  if (heldMarks.length === 4) list.push('Bore all Four Marks');
  for (const m of heldMarks) list.push(`Bore the Mark of ${m.label}`);
  const cardDefs = [
    { bit: 0x08, label: 'Death' },
    { bit: 0x04, label: 'Moons' },
    { bit: 0x02, label: 'Sol' },
    { bit: 0x01, label: 'Love' },
  ];
  const heldCards = cardDefs.filter((c) => (marks & c.bit) !== 0);
  if (heldCards.length === 4) list.push('Held all four Cards');
  for (const c of heldCards) list.push(`Held the ${c.label} Card`);
  if (p.bytes[PlayerOffset.WeaponReadied] === 15) list.push('Equipped the Exotic Weapon');
  if (p.bytes[PlayerOffset.ArmourWorn] === 7) list.push('Wore the Exotic Armour');
  if (p.level >= 25) list.push('Reached level 25');
  else if (p.level >= 2) list.push(`Reached level ${p.level}`);
  return list;
}

export type LevelBand = '1-4' | '5-9' | '10-19' | '20+';

export function levelBand(level: number): LevelBand {
  return level >= 20 ? '20+' : level >= 10 ? '10-19' : level >= 5 ? '5-9' : '1-4';
}

export interface AreaDangerRow {
  areaKey: string;
  /** CLEAN deaths (no cheat active at death) — the headline rate numerator. */
  deaths: number;
  /** Cheat-assisted deaths in this area, excluded from the rates above. */
  cheatDeaths: number;
  moves: number;
  fights: number;
  deathsPer1000Moves: number;
  deathsPer100Fights: number;
  avgAgeMoves: number;
  /** Clean deaths < 5: rates are noise; raw counts still shown beside them. */
  smallN: boolean;
  /** CLEAN stalls (driver give-ups, no cheat active) — run-deaths beside character deaths. */
  stalls: number;
  cheatStalls: number;
  stallsPer1000Moves: number;
  bands: Partial<Record<LevelBand, { deaths: number; avgAgeMoves: number }>>;
}

/**
 * Per-area danger from accumulated exposure stats + tombstones (batch
 * reporting; pure). Rates are raw CLEAN deaths/exposure — no smoothing;
 * cheat-assisted deaths are counted separately (`cheatDeaths`) and never
 * pollute the headline rates (denominator moves/fights are all moves,
 * cheat or not — per-turn cheat exposure is not separable, noted here).
 * smallN flags areas with <5 clean deaths. Sorted by deaths-per-1000-moves.
 */
export function aggregateAreaDanger(
  groups: {
    seed: number;
    tombstones: Tombstone[];
    stalls?: StallRecord[];
    areaStats: Record<string, { moves: number; fights: number; deaths: number }>;
  }[],
): AreaDangerRow[] {
  const rows = new Map<
    string,
    {
      moves: number;
      fights: number;
      cleanDeaths: number;
      cheatDeaths: number;
      cleanStalls: number;
      cheatStalls: number;
      ages: number[];
      bands: Map<LevelBand, number[]>;
    }
  >();
  const rowFor = (key: string) => {
    let r = rows.get(key);
    if (!r)
      rows.set(
        key,
        (r = { moves: 0, fights: 0, cleanDeaths: 0, cheatDeaths: 0, cleanStalls: 0, cheatStalls: 0, ages: [], bands: new Map() }),
      );
    return r;
  };
  for (const g of groups) {
    for (const [key, s] of Object.entries(g.areaStats)) {
      const r = rowFor(key);
      r.moves += s.moves;
      r.fights += s.fights;
      // Stats deaths are all-deaths; the clean/cheat split comes from tombstones below.
    }
    for (const t of g.tombstones) {
      const r = rowFor(t.areaKey);
      if (t.cheatsActive && t.cheatsActive.length) {
        r.cheatDeaths++;
        continue;
      }
      r.cleanDeaths++;
      r.ages.push(t.ageMoves);
      const band = levelBand(t.level);
      r.bands.set(band, [...(r.bands.get(band) ?? []), t.ageMoves]);
    }
    for (const s of g.stalls ?? []) {
      const r = rowFor(s.areaKey);
      if (s.cheatsActive.length) r.cheatStalls++;
      else r.cleanStalls++;
    }
  }
  const out: AreaDangerRow[] = [...rows.entries()].map(([areaKey, r]) => ({
    areaKey,
    deaths: r.cleanDeaths,
    cheatDeaths: r.cheatDeaths,
    moves: r.moves,
    fights: r.fights,
    deathsPer1000Moves: r.moves > 0 ? (r.cleanDeaths * 1000) / r.moves : 0,
    deathsPer100Fights: r.fights > 0 ? (r.cleanDeaths * 100) / r.fights : 0,
    stalls: r.cleanStalls,
    cheatStalls: r.cheatStalls,
    stallsPer1000Moves: r.moves > 0 ? (r.cleanStalls * 1000) / r.moves : 0,
    avgAgeMoves: r.ages.length ? Math.round(r.ages.reduce((a, b) => a + b, 0) / r.ages.length) : 0,
    smallN: r.cleanDeaths < 5,
    bands: Object.fromEntries(
      [...r.bands.entries()].map(([b, ages]) => [
        b,
        { deaths: ages.length, avgAgeMoves: Math.round(ages.reduce((a, x) => a + x, 0) / ages.length) },
      ]),
    ),
  }));
  out.sort((a, b) => b.deathsPer1000Moves - a.deathsPer1000Moves || b.deaths - a.deaths);
  return out;
}

/** Aggregate counts over tombstones (batch reporting; pure). */
export function aggregateTombstones(all: (Tombstone & { seed: number })[]): {
  total: number;
  avgAgeMoves: number;
  byCause: Map<string, number[]>;
  byKiller: Map<string, number[]>;
  byPlace: Map<string, number>;
} {
  const byCause = new Map<string, number[]>();
  const byKiller = new Map<string, number[]>();
  const byPlace = new Map<string, number>();
  for (const t of all) {
    byCause.set(t.cause, [...(byCause.get(t.cause) ?? []), t.seed]);
    byKiller.set(t.killer, [...(byKiller.get(t.killer) ?? []), t.seed]);
    byPlace.set(t.place, (byPlace.get(t.place) ?? 0) + 1);
  }
  return {
    total: all.length,
    avgAgeMoves: all.length ? Math.round(all.reduce((s, t) => s + t.ageMoves, 0) / all.length) : 0,
    byCause,
    byKiller,
    byPlace,
  };
}

export interface CombatState {
  /** 11x11 arena shapes (same numbering as the viewport). */
  tiles: Uint8Array;
  monsters: Combatant[];
  members: Combatant[];
  /** Shape of the monster type being fought (map value / 2). */
  monsterShape: number;
  /** Variant 0..2 of that type. */
  monsterVariant: number;
  /** Where the party was before combat (`Party[3]`), restored on victory. */
  previousLocation: number;
  /** How the fight ended (set before `combat()` returns); undefined while it is still running. */
  outcome?: 'victory' | 'stalemate' | 'wiped' | 'resurrecting';
  /** Member whose turn it is, 0..3. */
  activeMember: number;
  /**
   * Member whose turn it is, or -1. The UI outlines them; the Apple II
   * blinked the figure instead (`cHide`).
   */
  markedMember: number;
  /** When the mark was set (performance.now()) and how long the member has to act, ms; 0 once they have chosen. */
  markedAt: number;
  markedFor: number;
  /** When the outline's fade was frozen (a menu opened, so the turn can no longer expire), or 0. */
  markedFrozenAt: number;
  /**
   * How long the members' turns have passed by themselves, one after another, with no key pressed: the time they
   * were given, ms (this port). A minute of it and the fight pauses (combat.ts `waitForCombatKey`).
   */
  idleMs: number;
  /** Snap targets (snap.ts): the foe each member last struck or chose, by monster index, or -1. */
  snapChosen?: number[];
  /** The foe marked as the snap target of the turn being asked for, or -1 (the UI draws its mark). */
  snapShown?: number;
  /** What the mark is for: a snap attack, or a bolt spell being aimed (spells.ts aimBolt), drawn in a spell's colours. */
  snapKind?: 'attack' | 'spell';
  /** A blow or shot just missed: the turn's outline shows a dim grey a moment (combat.ts, the Ultima V port's). */
  missFlash?: boolean;
  /** Whether this fight's tip has been given (snap.ts combatTip: one a fight). */
  tipGiven?: boolean;
  /** Auto-combat round counter (1-based once fighting starts) and its readable trace lines. */
  round: number;
  trace: string[];
}

/**
 * Stop a combat turn's outline where it is while something holds the game
 * up (the Pause menu), so the turn cannot expire behind it. The returned
 * function starts the fade again from where it stopped, giving the member
 * back the whole hold. A turn with no countdown, or one already frozen by
 * the command menu, is left alone and the release does nothing.
 */
export function holdCombatMark(c: CombatState | null | undefined, now: () => number = () => performance.now()): () => void {
  const fading = c && c.markedFor > 0 && !c.markedFrozenAt ? c : null;
  if (fading) fading.markedFrozenAt = now();
  return () => {
    if (!fading || !fading.markedFrozenAt) return;
    fading.markedAt += now() - fading.markedFrozenAt;
    fading.markedFrozenAt = 0;
  };
}

/** State while inside a dungeon. */
export interface DungeonState {
  /** 8 levels x 16 x 16 cells. */
  tiles: Uint8Array;
  /** 0..7 */
  level: number;
  /** 0 north, 1 east, 2 south, 3 west. */
  heading: number;
  /** Turns of light remaining; 0 means darkness. (`gTorch`) */
  torch: number;
  /** Set when the party is leaving the dungeon. (`gExitDungeon`) */
  exit: boolean;
}

/** Dungeon cell values. The high bits mark walls; low bits are features. */
export const DungeonCell = {
  Open: 0x00,
  TimeLord: 0x01,
  Fountain: 0x02,
  Wind: 0x03,
  Trap: 0x04,
  Mark: 0x05,
  Gremlins: 0x06,
  Writing: 0x08,
  LadderUp: 0x10,
  LadderDown: 0x20,
  Chest: 0x40,
  Wall: 0x80,
  SecretDoor: 0xa0,
  Door: 0xc0,
} as const;

/** How starvation bites: see World.starvation. */
export type Starvation = 'none' | 'mild' | 'classic';
export const STARVATION_MODES: Starvation[] = ['none', 'mild', 'classic'];

/** The rules chosen for a game: see World.rules. */
export type Rules = 'modern' | 'classic' | 'story' | 'remastered';
export const RULES: Rules[] = ['modern', 'classic', 'story', 'remastered'];

/** The turn timer: see World.timer. */
export type Timer = 'slow' | 'fast' | 'off';
export const TIMER_MODES: Timer[] = ['slow', 'fast', 'off'];

export class World {
  readonly rng: Random;
  readonly party: Party;
  readonly roster: Roster;

  /** Persistent overworld state. */
  surface: MapState;
  /** The map the party is on right now: `surface`, or a town/castle/dungeon. */
  current: MapState;
  whirlpool: Whirlpool = { x: 2, y: 0x3e, dx: 1, dy: 1 };
  /** Idle ticks until the whirlpool next moves. (`gWhirlCtr`) */
  whirlpoolTimer = 4;

  /** Party position on `current`. (`xpos`, `ypos` in the C source.) */
  x = 0;
  y = 0;

  /**
   * Where to reappear on Sosaria after leaving a town or castle.
   * (`zp[0xE3]`, `zp[0xE4]` in the C source.)
   */
  returnX = 0;
  returnY = 0;

  /**
   * Moon phases. `moonTimer` counts turns until the next phase change;
   * `moonPhase` is 0..7. Index 0 is Trammel (changes every 12 turns), index 1
   * is Felucca (every 4 turns). Felucca selects which moongate is open.
   */
  moonTimer: [number, number] = [12, 4];
  moonPhase: [number, number] = [4, 4];

  /**
   * Moongates the party has come out of (gate numbers 0..7), this port:
   * View map marks each with the moon that opens it. Saved with the game.
   */
  gatesKnown: number[] = [];
  /** Per-character death log, this port (Pause → Tombstones; saved with the game). */
  deathLog: Tombstone[] = [];
  /** Session-only stall incidents (driver give-ups; NOT saved — see StallRecord). */
  stallLog: StallRecord[] = [];
  /** Captured milestone saves this session (id -> SaveData); persisted to localStorage slots by main (save.ts milestoneSave). */
  milestoneSaves: Partial<Record<MilestoneId, import('./save.ts').SaveData>> = {};
  /** Milestones already captured this session (idempotence; restore clears later ones — see autoplay clearMilestonesAfter). */
  milestoneCaptured: Set<MilestoneId> = new Set();
  /** Live-game hook: persist a freshly captured milestone (main wires localStorage). */
  onMilestoneCaptured: ((id: MilestoneId, data: import('./save.ts').SaveData) => void) | null = null;
  /** Resurrection-reserve policy (session/planner variable, NOT a saved setting): 'off' default — see resurrectionReserve in autoplay.ts. */
  resurrectionReserveMode: ResurrectionReserveMode = 'off';
  /** Party moves at the start of each party slot's current life (age = moves − this). */
  lifeStartMoves: number[] = [0, 0, 0, 0];
  /** Deaths per party slot so far (drives Tombstone.lifeNumber). */
  deathCounts: number[] = [0, 0, 0, 0];
  /** Lifetime per-slot combat statistics (actual hp deltas; saved optionally). */
  memberStats: MemberStats[] = [
    { damageTaken: 0, damageHealed: 0, damageDealt: 0, kills: 0 },
    { damageTaken: 0, damageHealed: 0, damageDealt: 0, kills: 0 },
    { damageTaken: 0, damageHealed: 0, damageDealt: 0, kills: 0 },
    { damageTaken: 0, damageHealed: 0, damageDealt: 0, kills: 0 },
  ];
  /** Revivals per party slot so far (drives Tombstone.revivedCount; saved). */
  revivedCounts: number[] = [0, 0, 0, 0];
  /** How each slot's current life started (saved; see markLifeBegin). */
  lastRevivalMethod: (string | null)[] = [null, null, null, null];
  /**
   * Exposure denominators per area (session-only, deliberately NOT saved):
   * moves/fights/deaths per areaKey, for the batch danger table. Trial
   * (quick-fight) copies deep-copy this record; an accepted fight commits
   * it (quickFights.ts KEPT) so trial moves and fights count in real stats.
   */
  areaStats: Record<string, { moves: number; fights: number; deaths: number }> = {};
  /** Journey efficiency counters (session diagnostics; batch reads them). */
  journeyStats = { steps: 0, planned: 0, passes: 0, asides: 0, noProgress: 0 };
  /** Per-journey overhead samples under the current planner leg name. */
  legOverheads: { name: string; planned: number; actual: number }[] = [];
  /** Planner leg currently travelling (runAutoplay sets it; null outside legs). */
  currentLegName: string | null = null;
  /** Set when the player presses Pause/Escape during auto-journey: breaks out to the Pause menu without disarming auto-journey. */
  pauseRequested: boolean = false;
  /** Set when the auto-journey destination changes mid-run: breaks out so the new destination is picked up. */
  autoJourneyRestartRequested: boolean = false;
  /** The autoplay's current thought / reasoning line (updated in real time by runAutoplay). */
  autoplayThought: string | null = null;
  /** Last shop interaction (type + brief description), for the debug dashboard. */
  lastShopEvent: string | null = null;
  /** Current combat summary (null when not in combat), for the debug dashboard. */
  combatSummary: string | null = null;
  /** Last combat action (who attacked whom with what), for the debug dashboard. */
  lastCombatAction: string | null = null;
  /** Last 5 combat actions, for the debug dashboard. */
  lastCombatActions: string[] = [];
  /** Per-member target (monster index) in the current combat, for the debug dashboard. */
  combatMemberTargets: number[] = [];
  /** Per-monster target (member index) in the current combat, for the debug dashboard. */
  combatMonsterTargets: number[] = [];
  /** Total combat rounds fought (CombatState.round summed at combat end). */
  fightRoundsTotal = 0;
  /** Gold spends that took plannerGold below the resurrection reserve. */
  reserveViolations = 0;
  /** Anyone died yet this run (noteMemberDeath sets it; planner reserve contingency). */
  diedThisRunEver = false;
  /** Where the riderless horse set stands (map id + square), when dismounted; null while boarded/never bought. Session-only diagnostic state. */
  horseAt: { map: number; x: number; y: number } | null = null;
  /** Whether this game has pointed to Tips (Game.run, on a new game's first turn); a game from an older save has. */
  tipsNudged = true;

  /** Wind: 0 calm, 1 north, 2 east, 3 south, 4 west. Blocks ships sailing into it. */
  windDirection = 0;
  windTimer = 0;
  /** Whether wind is simulated at all (a LairWare preference; the Apple II original had it). */
  windEnabled = true;

  /** Turn counters used by `ageChars()`. `gTime[0]` and `gTime[1]` in the C source. */
  ageTimer: [number, number] = [10, 9];

  /** Turns remaining during which monsters do not move (Negate Time). */
  timeNegate = 0;

  /** Alternates each turn while riding or sailing, halving monster movement. (`zp[0xCD]`) */
  private mountToggle = 0;

  /** Whether the party marker on horseback faces east. Cosmetic only. */
  horseFacingEast = false;

  /** Set when the game should stop (quit to menu). `gDone` in the C source. */
  done = false;

  /** Set while the party is being resurrected, so nested loops unwind. (`gResurrect`) */
  resurrecting = false;

  /**
   * Set when the player backs out of a command at one of its prompts (B or
   * Escape at "Who?", a direction or a list) before it did anything: the
   * loop that ran the command reads it with takeCancelled() and asks for
   * another instead of spending the turn. This port; the original spent it.
   */
  commandCancelled = false;

  /** Whether the last command was backed out of (see commandCancelled), clearing the flag. */
  takeCancelled(): boolean {
    const cancelled = this.commandCancelled;
    this.commandCancelled = false;
    return cancelled;
  }

  /**
   * Combat in progress, or null. Set by combat.ts; the viewport draws the
   * arena instead of the map while it is set.
   */
  combat: CombatState | null = null;

  /** Dungeon state while `party.location === Location.Dungeon`. */
  dungeon: DungeonState = {
    tiles: new Uint8Array(2048),
    level: 0,
    heading: 0,
    torch: 0,
    exit: false,
  };

  /**
   * A spell ball or cannon shot being drawn over the map or arena, or null.
   * The original wrote the ball shape into the tile buffer and remembered
   * the terrain under it; keeping it separate is simpler. Coordinates are
   * map coordinates outside combat and arena cells during combat.
   */
  ball: {
    x: number;
    y: number;
    shape: number;
    /** 0 or absent while the ball flies; 1..3 for the frames of a hit (the "HIT" tile, or the burst). */
    hit?: number;
  } | null = null;

  /** Which card slot Exodus expects next (0x1E..0x21). (`lastCard`) */
  lastCard = 0x1e;
  /** The dungeon auto-map: cells seen so far. Replaced by `main.ts` with one that persists. */
  autoMap: AutoMap = new AutoMap();
  /** How the auto-map shows in dungeons (a display setting, remembered with the others). */
  mapMode: MapMode = 'off';
  /** Called when the map mode changes, so the page can remember it. */
  onMapModeChange: (() => void) | null = null;
  /** Set by Appar Unem / Steal so chests do not trigger traps. (`m5BDC`, inverted) */
  chestTrapsArmed = true;

  constructor(
    public readonly resources: GameResources,
    seed?: number,
  ) {
    this.rng = new Random(seed);
    this.party = new Party(new Uint8Array(PARTY_RECORD_SIZE));
    this.roster = new Roster(new Uint8Array(PLAYER_RECORD_SIZE * ROSTER_SIZE));
    this.surface = this.loadMapState(MapId.Sosaria);
    this.current = this.surface;
  }

  // -------------------------------------------------------------------------
  // Map access. These mirror GetXYVal / PutXYVal / MapConstrain.
  // -------------------------------------------------------------------------

  get mapSize(): number {
    return this.current.size;
  }

  /** Wrap a coordinate onto the map. Sosaria wraps like a torus. */
  constrain(v: number): number {
    const n = this.current.size;
    return ((v % n) + n) % n;
  }

  /**
   * Read the map value at (x, y), wrapping around the edges. Off the edge of
   * a town, castle or dungeon the original reported grass so the party could
   * walk out. That case is handled by the caller checking `x === 0` etc.,
   * because the wrapped read still returns the far edge here as it did in C.
   */
  getXYVal(x: number, y: number): number {
    const { size, tiles } = this.current;
    const value = tiles[this.constrain(y) * size + this.constrain(x)];
    if (this.party.location !== Location.Sosaria && (x < 0 || x >= size || y < 0 || y >= size)) {
      return MapValue.Grass;
    }
    return value;
  }

  putXYVal(value: number, x: number, y: number): void {
    const { size, tiles } = this.current;
    tiles[this.constrain(y) * size + this.constrain(x)] = value;
  }

  get monsters(): MonsterTable {
    return this.current.monsters;
  }

  get onSurface(): boolean {
    return this.party.location === Location.Sosaria;
  }

  /** True inside a town or castle (the maps you leave by walking off the edge). */
  get inTownOrCastle(): boolean {
    const l = this.party.location;
    return l === Location.Town || l === Location.Castle;
  }

  // -------------------------------------------------------------------------
  // Loading maps
  // -------------------------------------------------------------------------

  /**
   * Build a fresh MapState from the pristine resources. Mirrors the parts of
   * `LoadUltimaMap()` that apply to surface, town and castle maps.
   *
   * A MAPS resource is: 1 byte edge length (0 means 256), then size*size
   * values. Sosaria carries four extra bytes: whirlpool x, y, dx, dy.
   */
  loadMapState(id: number): MapState {
    const raw = this.resources.maps.get(id);
    if (!raw) throw new Error(`no map resource ${id}`);
    const size = raw[0] === 0 ? 256 : raw[0];
    const tiles = raw.slice(1, 1 + size * size);

    const monsterBytes = this.resources.monsters.get(id) ?? new Uint8Array(256);
    const monsters = new MonsterTable(monsterBytes.slice());

    const talk = this.resources.talk.get(id) ?? new Uint8Array(256);

    if (id === MapId.Sosaria && raw.length >= 1 + size * size + 4) {
      const t = 1 + size * size;
      // dx/dy are signed bytes.
      this.whirlpool = { x: raw[t], y: raw[t + 1], dx: (raw[t + 2] << 24) >> 24, dy: (raw[t + 3] << 24) >> 24 };
    }
    for (const slip of MAP_SLIPS) {
      if (slip.id !== id) continue;
      const at = slip.y * size + slip.x;
      if (tiles[at] === slip.wrong) tiles[at] = slip.right;
    }

    const state = { id, size, tiles, monsters, talk: talk.slice() };
    if (id === MapId.Sosaria) blockExodusApproach(state, this.diagonalMoves);
    // Ultima IV feature (NES remaster): Sherry, the person with a flower,
    // stands in Castle British and trades flowers from Ambrosia for compass
    // hearts. Placed in an empty slot at load time so no map data changes.
    if (id === MapId.LordBritishCastle) {
      const slot = state.monsters.freeSlot();
      if (slot >= 0) {
        state.monsters.setType(slot, MapValue.Jester);
        state.monsters.setTileUnder(slot, MapValue.Floor);
        state.monsters.setPosition(slot, 32, 60);
        state.monsters.setHp(slot, 0x00); // stationary, talk index 0 (handled specially)
        state.monsters.setVariant(slot, 0);
      }
    }
    return state;
  }

  /** Enter a town or castle: the current map becomes a fresh copy of it. */
  enterMap(id: number): void {
    this.current = this.loadMapState(id);
    this.trail = []; // everyone stands on the door square until they walk
  }

  /**
   * Enter a dungeon. A dungeon MAPS resource is 2048 bytes: eight 16x16
   * levels. Dungeons also have a TLKS resource holding the "misty writing"
   * for each level, which is exposed through `current.talk`.
   */
  enterDungeon(id: number): void {
    const raw = this.resources.maps.get(id);
    if (!raw || raw.length < 2048) throw new Error(`no dungeon resource ${id}`);
    this.dungeon.tiles.set(raw.subarray(0, 2048));
    this.dungeon.level = 0;
    this.dungeon.heading = 1;
    this.dungeon.torch = 0;
    this.dungeon.exit = false;
    const talk = this.resources.talk.get(id) ?? new Uint8Array(256);
    this.current = { id, size: 16, tiles: this.dungeon.tiles, monsters: new MonsterTable(new Uint8Array(256)), talk: talk.slice() };
  }

  /** Dungeon cell at (x, y) on the current level, wrapping at 16. (`GetXYDng`) */
  getXYDng(x: number, y: number): number {
    return this.dungeon.tiles[this.dungeon.level * 256 + ((y + 16) & 0x0f) * 16 + ((x + 16) & 0x0f)];
  }

  putXYDng(value: number, x: number, y: number): void {
    this.dungeon.tiles[this.dungeon.level * 256 + (y & 0x0f) * 16 + (x & 0x0f)] = value;
  }

  /** Return to the overworld. */
  returnToSurface(): void {
    this.current = this.surface;
  }

  /**
   * Restore Sosaria to its pristine state (new game, or after resurrection). Mirrors `ResetSosaria()`. `ships`
   * (pirates.ts shipsToKeep, with ship help) are put back on it where they lay, on water no creature holds.
   */
  resetSosaria(ships: { x: number; y: number }[] = []): void {
    this.surface = this.loadMapState(MapId.Sosaria);
    if (this.party.location === Location.Sosaria) this.current = this.surface;
    const { tiles, size, monsters } = this.surface;
    for (const { x, y } of ships) {
      if (tiles[y * size + x] === MapValue.Water && monsters.at(x, y) < 0) tiles[y * size + x] = MapValue.Frigate;
    }
  }

  /** Resource ID for the location table entry, mirroring `Enter()`: entries above 18 are Ambrosia's. */
  static mapIdForLocation(placeIndex: number): number {
    return placeIndex > 18 ? BASERES + placeIndex + 3 : BASERES + placeIndex;
  }

  // -------------------------------------------------------------------------
  // Party helpers
  // -------------------------------------------------------------------------

  /** Roster records of the up-to-four party members, in marching order. */
  members() {
    const out = [];
    for (let m = 0; m < 4; m++) {
      const slot = this.party.memberSlot(m);
      if (slot >= 0) out.push(this.roster.get(slot));
    }
    return out;
  }

  /** Roster record of member 0..3, even when that position is empty (slot 0 is then returned, as in C). */
  member(m: number) {
    return this.roster.get(Math.max(0, this.party.memberSlot(m)));
  }

  /**
   * Gold and food are pooled for the whole party in this port. Members'
   * own purses (the Apple II fields) are emptied into the pool when a party
   * is formed, and shared out again when it is dispersed, so roster
   * characters outside the party keep what they had.
   */
  poolPurses(): void {
    for (let m = 0; m < 4; m++) {
      if (this.party.memberSlot(m) < 0) continue;
      const p = this.member(m);
      this.party.gold += p.gold;
      this.party.foodHundredths += p.bytes[32] * 10000 + p.bytes[33] * 100 + p.bytes[34];
      p.gold = 0;
      p.bytes[32] = p.bytes[33] = p.bytes[34] = 0;
    }
    this.party.resetGoldCounters(); // pooled starting gold is not earned gold
  }

  /** The reverse of `poolPurses()`: split the pool evenly among the members (each holds at most 9999). */
  splitPool(): void {
    const members = [0, 1, 2, 3].filter((m) => this.party.memberSlot(m) >= 0);
    if (members.length === 0) return;
    const goldEach = Math.min(9999, Math.floor(this.party.gold / members.length));
    const foodEach = Math.min(9999, Math.floor(this.party.food / members.length));
    for (const m of members) {
      const p = this.member(m);
      p.gold = goldEach;
      p.bytes[32] = Math.floor(foodEach / 100);
      p.bytes[33] = foodEach % 100;
      p.bytes[34] = 0;
    }
    this.party.gold = 0;
    this.party.foodHundredths = 0;
  }

  /**
   * Weapons and armour belong to the party (this port): move each member's
   * bag into the party's, leaving them only what they have readied and
   * worn. The Apple II counted the item in hand among the member's stock;
   * here it is out of the bag.
   */
  poolGear(): void {
    for (let m = 0; m < 4; m++) {
      if (this.party.memberSlot(m) < 0) continue;
      const p = this.member(m);
      for (const isWeapon of [true, false]) {
        const base = isWeapon ? 48 : 40;
        const last = isWeapon ? 15 : 7;
        for (let i = 1; i <= last; i++) {
          let n = p.bytes[base + i];
          if (p.bytes[base] === i && n > 0) n--; // the one in use stays with the member
          this.party.setGear(isWeapon, i, this.party.gear(isWeapon, i) + n);
          p.bytes[base + i] = 0;
        }
      }
    }
  }

  /**
   * The reverse of `poolGear()`, for dispersing: each member keeps what they
   * have readied and worn, and the bag is dealt out one item at a time,
   * first to members whose class can use the item, else to anyone.
   */
  splitGear(): void {
    const members = [0, 1, 2, 3].filter((m) => this.party.memberSlot(m) >= 0);
    if (members.length === 0) return;
    for (const isWeapon of [true, false]) {
      const base = isWeapon ? 48 : 40;
      const last = isWeapon ? 15 : 7;
      for (const m of members) {
        const p = this.member(m);
        if (p.bytes[base] > 0) p.bytes[base + p.bytes[base]] = 1;
      }
      for (let i = 1; i <= last; i++) {
        const able = members.filter((m) => this.canUse(this.member(m), isWeapon, i));
        const takers = able.length ? able : members;
        let next = 0;
        for (let n = this.party.gear(isWeapon, i); n > 0; n--) {
          const p = this.member(takers[next++ % takers.length]);
          p.bytes[base + i] = Math.min(99, p.bytes[base + i] + 1);
        }
      }
    }
    this.party.clearGear();
  }

  /** Gems, keys, powders and torches belong to the party (this port): gather the members' into the party record. */
  poolSupplies(): void {
    for (let m = 0; m < 4; m++) {
      if (this.party.memberSlot(m) < 0) continue;
      const p = this.member(m);
      this.party.gems += p.gems;
      this.party.keys += p.keys;
      this.party.powders += p.powders;
      this.party.torches += p.torches;
      p.bytes[37] = p.bytes[38] = p.bytes[39] = 0;
      p.torches = 0;
    }
  }

  /** The reverse of `poolSupplies()`, for dispersing: dealt out one at a time round the members. */
  splitSupplies(): void {
    const members = [0, 1, 2, 3].filter((m) => this.party.memberSlot(m) >= 0);
    if (members.length === 0) return;
    const deal = (total: number, offset: number) => {
      for (let i = 0; i < total; i++) {
        const p = this.member(members[i % members.length]);
        p.bytes[offset] = Math.min(99, p.bytes[offset] + 1);
      }
    };
    deal(this.party.gems, 37);
    deal(this.party.keys, 38);
    deal(this.party.powders, 39);
    deal(this.party.torches, 15);
    this.party.clearSupplies();
  }

  /** Whether a member's class may ready the weapon / wear the armour. Exotics suit everyone. (`weaponUseTable`) */
  canUse(p: PlayerRecord, isWeapon: boolean, index: number): boolean {
    if (index === 0) return true;
    if (index === (isWeapon ? 15 : 7)) return true;
    const careers = String.fromCharCode(...this.resources.misc.careerTable);
    const classIndex = Math.max(0, careers.indexOf(p.classLetter));
    const table = isWeapon ? this.resources.misc.weaponUseTable : this.resources.misc.armourUseTable;
    return 65 + index < table[classIndex];
  }

  /**
   * Ready a weapon or wear armour from the bag: the old item goes back in,
   * the new one comes out. Returns false when the bag has none (0, hands or
   * skin, is always available).
   */
  equip(p: PlayerRecord, isWeapon: boolean, index: number): boolean {
    const base = isWeapon ? 48 : 40;
    const old = p.bytes[base];
    if (index === old) return true;
    if (index > 0 && this.party.gear(isWeapon, index) < 1) return false;
    if (old > 0) this.party.setGear(isWeapon, old, this.party.gear(isWeapon, old) + 1);
    if (index > 0) this.party.setGear(isWeapon, index, this.party.gear(isWeapon, index) - 1);
    p.bytes[base] = index;
    return true;
  }

  /** Put found or bought gear in the bag (capped at 99 of a kind, as `AddItem()` capped a member's). */
  addGear(isWeapon: boolean, index: number, amount = 1): void {
    this.party.setGear(isWeapon, index, this.party.gear(isWeapon, index) + amount);
  }

  /** Add gold to the pool. Returns false if any was lost to the cap. */
  addGold(amount: number): boolean {
    const before = this.party.gold;
    this.party.gold = before + amount;
    return this.party.gold === before + amount;
  }

  /** Add whole rations to the pool. Returns false if any were lost to the cap. */
  addFood(rations: number): boolean {
    const before = this.party.foodHundredths;
    this.party.foodHundredths = before + rations * 100;
    return this.party.foodHundredths === before + rations * 100;
  }

  /**
   * One member's meal: a tenth of a ration from the pool. Returns true when
   * the pool is empty and the member goes hungry. (`eatFood` on the Apple II
   * did this per member.)
   */
  eatFromPool(): boolean {
    if (this.cheats.supplies) return false; // the SUPPLIES cheat: the pool never runs out
    if (this.party.foodHundredths < 10) {
      this.party.foodHundredths = 0;
      return true;
    }
    this.party.foodHundredths -= 10;
    return false;
  }

  /**
   * Spend one pooled supply (a gem, key, powder or torch). Returns false
   * when the party has none. With the SUPPLIES cheat on nothing is spent
   * and the spend always succeeds; selling still subtracts, as it should.
   */
  spendSupply(kind: 'gems' | 'keys' | 'powders' | 'torches'): boolean {
    if (this.cheats.supplies) return true;
    if (this.party[kind] < 1) return false;
    this.party[kind]--;
    return true;
  }

  /**
   * Take hit points from a member: the one choke point for damage, so the
   * NOHURT cheat and Save at a death (below) see every wound whatever its
   * source (a blow, a trap, lava, poison, starving). Returns true when the
   * member died, as `PlayerRecord.subtractHitPoints` does.
   */
  hurt(p: PlayerRecord, amount: number, cause = 'health loss', killer = cause): boolean {
    if (amount <= 0 || this.cheats.noHurt || p.status === 'D') return false; // a corpse takes no second death blow
    const wasCorpse = p.status === 'A'; // ashes: a further blow re-kills nothing (no second tombstone)
    const hpBefore = p.hitPoints;
    const died = p.subtractHitPoints(amount);
    const slot = this.slotOfRecord(p);
    if (slot >= 0) this.memberStats[slot].damageTaken += hpBefore - p.hitPoints; // actual loss (overkill capped by remaining hp)
    if (died && !wasCorpse) this.noteMemberDeath(p, cause, killer);
    return died;
  }

  /** Party slot (0..3) for a member record view, by shared buffer identity; -1 when not in the party. */
  slotOfRecord(p: PlayerRecord): number {
    return [0, 1, 2, 3].find((m) => this.member(m).bytes === p.bytes) ?? -1;
  }

  /**
   * Heal by `amount`, counting only the ACTUAL hp gained (overheal at the
   * cap counts 0). The one helper every healing site goes through so
   * lifetime damageHealed needs no per-site counters.
   */
  healActual(p: PlayerRecord, amount: number): number {
    const before = p.hitPoints;
    p.addHitPoints(amount);
    const gained = p.hitPoints - before;
    const slot = this.slotOfRecord(p);
    if (gained > 0 && slot >= 0) this.memberStats[slot].damageHealed += gained;
    return gained;
  }

  /**
   * A life begins for this slot: reset its age clock. With a revival method
   * (Surmandum, healer, wipe return, cheat restore) the revival count goes
   * up and the method is recorded for the next tombstone; without one
   * (new game / form party) the slot's revival history resets.
   */
  markLifeBegin(slot: number, method?: string): void {
    if (slot < 0 || slot >= 4) return;
    this.lifeStartMoves[slot] = this.party.moves;
    if (method) {
      this.revivedCounts[slot] = (this.revivedCounts[slot] ?? 0) + 1;
      this.lastRevivalMethod[slot] = method;
    } else {
      this.revivedCounts[slot] = 0;
      this.lastRevivalMethod[slot] = null;
    }
  }

  /** Cheat toggle labels active right now (mirrors cheats.ts activeCheats; kept inline to avoid an import cycle). */
  activeCheatLabels(): string[] {
    const labels: [string, boolean][] = [
      ['No fights', this.cheats.noFight],
      ['No hurt', this.cheats.noHurt],
      ['Full magic', this.cheats.fullMp],
      ['Supplies', this.cheats.supplies],
      ['One-hit kills', this.cheats.oneHit],
      ['Infinite gold', this.cheats.infiniteGold],
    ];
    return labels.filter(([, on]) => on).map(([label]) => label);
  }

  /**
   * Faithful-decisions mode (diagnostic ladder runs): planners judge
   * affordability against RAW record mana (regen-capped) while FULLMP still
   * makes payment inexhaustible in payForSpell — choice set identical to
   * legit play, resource never empties. Session-only, default off.
   */
  cheatFaithfulDecisions = false;
  /** Casts paid under FULLMP whose cost exceeded the caster's raw mana cap. */
  cheatAmplifiedCasts = 0;

  /** A member's effective mana: 99 under FULLMP (unless faithful), else the record's. */
  manaOf(m: number): number {
    return this.cheats.fullMp && !this.cheatFaithfulDecisions ? 99 : this.member(m).mana;
  }

  /** Gold planners should judge affordability by: the shadow purse in faithful infinite-gold mode, else the real purse. */
  plannerGold(): number {
    return this.cheatFaithfulDecisions && this.cheats.infiniteGold && this.party.shadowGold !== null
      ? this.party.shadowGold
      : this.party.gold;
  }

  /** Single sync point for the infinite-gold pin (cheat toggle + batch diagnostics). */
  setInfiniteGold(on: boolean): void {
    if (on === this.cheats.infiniteGold) return;
    this.cheats.infiniteGold = on;
    this.party.infiniteGold = on;
    if (on) {
      const before = this.party.gold;
      this.party.gold = GOLD_MAX;
      if (this.cheatFaithfulDecisions) this.party.shadowGold = before; // shadow only tracks in faithful mode
    } else {
      this.party.shadowGold = null; // real gold stays wherever the pin left it (at max)
    }
  }

  /** Poison a healthy member, unless NOHURT is on. Returns true when it took. */
  poison(p: PlayerRecord): boolean {
    if (this.cheats.noHurt || p.status !== 'G') return false;
    p.status = 'P';
    return true;
  }

  /**
   * A member has just died. With Save at a death on (a per-game setting,
   * default off), the page saves the game with the death in it -- unless
   * the death was a wipe, which keeps "Try again from last save" (death.ts)
   * its unspoiled door save. A save taken this way restores on Sosaria
   * (save.ts serialize/restore), as every save here does.
   */
  private noteMemberDeath(p: PlayerRecord, cause: string, killer: string): void {
    this.diedThisRunEver = true;
    const slot = this.slotOfRecord(p);
    if (slot >= 0) {
      this.deathCounts[slot] = (this.deathCounts[slot] ?? 0) + 1;
      const mapId = this.current.id;
      const placeName = this.resources.mapNames.get(mapId) ?? `Map ${mapId}`;
      const accomplishments = personalMilestones(this, p);
      const areaKey = this.currentAreaKey();
      this.areaStat(areaKey).deaths++;
      this.deathLog.push({
        slot,
        name: p.name,
        classLetter: p.classLetter,
        race: p.race,
        level: p.level,
        maxHitPoints: p.maxHitPoints,
        cause,
        killer,
        accomplishment: accomplishments[0] ?? 'No great deeds',
        accomplishments,
        mapId,
        // A fight in the dungeon has changed party.location to Combat: the
        // level still comes from the combat's previous location (as areaKey).
        place: this.inDungeonContext() ? `${placeName} L${this.dungeon.level}` : placeName,
        areaKey,
        x: this.x,
        y: this.y,
        dungeonLevel: this.inDungeonContext() ? this.dungeon.level : undefined,
        inCombatMonsterShape: this.combat ? this.combat.monsterShape : null,
        movesAtDeath: this.party.moves,
        ageMoves: Math.max(0, this.party.moves - (this.lifeStartMoves[slot] ?? 0)),
        lifeNumber: this.deathCounts[slot],
        cheatsActive: this.activeCheatLabels(),
        revivedCount: this.revivedCounts[slot] ?? 0,
        revivalMethod: this.lastRevivalMethod[slot] ?? null,
        damageTaken: this.memberStats[slot]?.damageTaken ?? 0,
        damageHealed: this.memberStats[slot]?.damageHealed ?? 0,
        damageDealt: this.memberStats[slot]?.damageDealt ?? 0,
        kills: this.memberStats[slot]?.kills ?? 0,
        inventory: captureInventory(this, slot),
      });
    }
    if (!this.saveAtDeath) return;
    if (![0, 1, 2, 3].some((m) => this.memberAlive(m))) return;
    // A multi-member effect (bomb trap, lava step) is still damaging the rest:
    // saving now would overwrite the door save with a half-dead party. The
    // effect's end decides once, with the survivors it left.
    if (this.damageEffectDepth > 0) {
      this.deathSaveDeferred = true;
      return;
    }
    this.onMemberDeath?.();
  }

  /** Nested damage effects in progress (see noteMemberDeath). */
  private damageEffectDepth = 0;
  private deathSaveDeferred = false;

  /**
   * Mark the start of one damage effect that can kill several members in a
   * row (a bomb trap, a lava step, a turn's starvation/poison). Death-triggered
   * saving waits for the end of the outermost effect instead of firing on the
   * first corpse while the others are still to be hit.
   */
  beginDamageEffect(): void {
    this.damageEffectDepth++;
  }

  /** End a damage effect, saving once if it left survivors and a death to save. */
  endDamageEffect(): void {
    if (this.damageEffectDepth === 0) return;
    if (--this.damageEffectDepth > 0) return;
    if (!this.deathSaveDeferred) return;
    this.deathSaveDeferred = false;
    if (this.saveAtDeath && [0, 1, 2, 3].some((m) => this.memberAlive(m))) this.onMemberDeath?.();
  }

  /**
   * In a dungeon, whether exploring or fighting there: combat switches
   * `party.location` to Combat but keeps the pre-fight location.
   */
  inDungeonContext(): boolean {
    return this.party.location === Location.Dungeon || (this.combat !== null && this.combat.previousLocation === Location.Dungeon);
  }

  /**
   * XP bonus by area (xpBonus): a dungeon pays by depth, Ambrosia and
   * Exodus' castle pay double, elsewhere nothing. Reads currentAreaKey, so a
   * fight in a dungeon still counts the dungeon level.
   */
  xpAreaBonus(): number {
    const key = this.currentAreaKey();
    if (key.startsWith('dungeon:')) {
      const level = Number(key.slice(key.lastIndexOf(':L') + 2)) || 0;
      return 1 + (level + 1) * 0.25; // L0 x1.25 ... L7 x3
    }
    if (key === 'map:421') return 2; // Ambrosia
    if (key === 'map:401') return 2; // Exodus' castle
    return 1;
  }

  /**
   * XP penalty from the experience stored toward the next level (xpBonus):
   * the more a member has accumulated since their last level-up, the less a
   * kill pays, so grinding one level is discouraged. The penalty resets to
   * zero on level-up. It is deliberately small (at most 3) so that the area
   * bonus in dangerous places always dominates and the XP bonus never makes
   * the game harder than the baseline.
   */
  static xpPenalty(storedXp: number): number {
    return Math.floor(Math.max(0, storedXp) / 25);
  }

  /**
   * Stable area key for exposure stats and tombstones: `map:<id>` on the
   * surface/towns/castles/Ambrosia (combat uses the pre-fight location's
   * map), `dungeon:<id>:L<level>` underground.
   */
  currentAreaKey(): string {
    if (this.party.location === Location.Dungeon) return `dungeon:${this.current.id}:L${this.dungeon.level}`;
    if (this.combat) {
      const prev = this.combat.previousLocation;
      if (prev === Location.Dungeon) return `dungeon:${this.current.id}:L${this.dungeon.level}`;
      if (prev === Location.Sosaria) return 'map:420';
      if (prev === Location.Ambrosia) return 'map:421';
    }
    return `map:${this.current.id}`;
  }

  private areaStat(key: string): { moves: number; fights: number; deaths: number } {
    return (this.areaStats[key] ??= { moves: 0, fights: 0, deaths: 0 });
  }

  /** One move spent in the current area (endTurn; combat rounds count too). */
  noteAreaMove(): void {
    this.areaStat(this.currentAreaKey()).moves++;
  }

  /** A fight started in the current (pre-fight) area. */
  noteAreaFight(): void {
    this.areaStat(this.currentAreaKey()).fights++;
  }

  /** Mirrors `CheckAlive(member)`. */
  memberAlive(m: number): boolean {
    return this.party.memberSlot(m) >= 0 && this.member(m).alive;
  }

  /**
   * Start from the shipped default roster and party, as if the player had
   * just chosen "Form party" with the first four characters.
   */
  newGame(): void {
    this.party.bytes.set(this.resources.defaultParty);
    this.roster.bytes.set(this.resources.defaultRoster);
    for (let m = 0; m < this.party.size; m++) this.member(m).inParty = true;
    this.poolPurses();
    this.poolGear();
    this.poolSupplies();
    this.party.rulesPending = true; // "Choose Thine Adventure!" at the first Journey onward
    this.journal = emptyJournal();
    this.gatesKnown = [];
    this.deathLog = [];
    this.stallLog = [];
    this.milestoneSaves = {};
    this.milestoneCaptured = new Set();
    this.lifeStartMoves = [0, 1, 2, 3].map(() => this.party.moves);
    this.deathCounts = [0, 0, 0, 0];
    this.revivedCounts = [0, 0, 0, 0];
    this.lastRevivalMethod = [null, null, null, null];
    this.memberStats = [0, 1, 2, 3].map(() => ({ damageTaken: 0, damageHealed: 0, damageDealt: 0, kills: 0 }));
    this.tipsNudged = false;
    this.party.location = Location.Sosaria;
    this.party.shape = 0x7e;
    this.x = this.party.surfaceX;
    this.y = this.party.surfaceY;
    this.returnX = this.x;
    this.returnY = this.y;
    this.resetSosaria();
  }

  /**
   * Mirrors the `zp[0xCD]` toggle in `FinishAll()`: while on a horse or ship
   * monsters only get to act every other turn. Returns true on the skipped turns.
   */
  skipMonstersThisTurn(): boolean {
    const shape = this.party.shape;
    if (shape !== 0x14 && shape !== 0x16) return false;
    this.mountToggle = 255 - this.mountToggle;
    return this.mountToggle < 128;
  }

  /**
   * Mirrors `ExodusCastle()`: true while the party is inside Exodus' castle
   * and Exodus still lives. During combat the location before the fight counts.
   */
  inExodusCastle(): boolean {
    if (this.party.exodusDestroyed) return false;
    let location = this.party.location;
    if (location === Location.Combat && this.combat) location = this.combat.previousLocation;
    if (location !== Location.Castle) return false;
    return this.party.surfaceX === this.resources.misc.locationX[1];
  }

  /** The music track that should be playing (`gSongNext`). The UI may ignore it. */
  music = 0;

  /** Sound effects on or off (the V command). The UI reads this. */
  soundEnabled = true;

  /**
   * Set by the game: restores the last save into this world and returns
   * true, or returns false when there is none. Used after a party wipe.
   */
  loadLastSave: (() => boolean) | null = null;

  /**
   * The squares the party leader last walked through inside a town or
   * castle, most recent first, at most three: the other members are drawn
   * on them in a line (a look borrowed from the NES version; the Standard
   * tiles only). Purely visual; the party's position is still one square.
   */
  trail: { x: number; y: number }[] = [];

  /** Called when the game changes a rule setting itself (the Modern/Classic choice), so the page can remember it. */
  onRulesChange: (() => void) | null = null;

  /**
   * Balanced XP (on by default, this port): a kill's experience is shared
   * among the living members, the killer taking any remainder first. Off,
   * the killer takes it all, as on the Apple II.
   */
  balancedXp = true;
  /**
   * Experience bonus (the New Exodus direction, session-only like the
   * cheats): a kill in a dangerous place pays more (dungeon depth,
   * Ambrosia, Exodus' castle) while each earner's growing total pays less,
   * so levelling is never punished. Off by default.
   */
  xpBonus = false;
  /** Snap targets (Gameplay, snap.ts): the foe an attack would strike marked at a member's turn, struck with X or Enter. */
  snapTargets = true;
  /** The fights' tips given (snap.ts COMBAT_TIPS), each once. */
  tipsShown = new Set<string>();

  /** Each member's last spell this session, for the combat menu's "Cast (spell)" shortcut (this port). */
  lastSpell: (number | undefined)[] = [];

  /** Development (?lit, devStarts.ts): a dungeon is entered with a torch already burning. */
  devLit = false;

  /** The quest journal (this port; see journal.ts). Saved with the game. */
  journal: JournalState = emptyJournal();

  /**
   * Each roster entry's look in the Remastered tiles (appearance.ts), by slot: null for the look of its class until
   * one is chosen. Saved with the game; the record itself has no room for it.
   */
  looks: (Appearance | null)[] = new Array<Appearance | null>(ROSTER_SIZE).fill(null);

  /**
   * A townsperson's line as the talk table has it: `town` is a map name
   * ("Moon") and `n` the speaker number. Line breaks become spaces, for
   * the journal, which wraps the words itself.
   */
  townLine(town: string, n: number): string {
    for (const [id, name] of this.resources.mapNames) {
      if (name !== town) continue;
      const talk = this.resources.talk.get(id);
      return talk ? speech(talk, n).replace(/\n/g, ' ').trim() : '';
    }
    return '';
  }

  /** Auto-combat on or off (a LairWare addition; see autocombat.ts). */
  autoCombat = false;

  /**
   * Auto-journey on or off (autojourney.ts): the Level-2 autoplay driver.
   * A session flag, deliberately not in SavedSettings: resuming or importing
   * a save never starts it unasked (compare autoCombat, which is the game's
   * own setting). Turn it on mid-game and it takes over at the next turn
   * boundary from wherever the party stands; turn it off and manual play
   * resumes at the next boundary, the party left where it stopped.
   */
  autoJourney = false;

  /**
   * Where auto-journey is headed: a place (journeyToPlace), the town routine
   * here, or the full milestone planner (runAutoplay). Session state like
   * the flag: never saved, cleared when the journey ends or is stopped.
   */
  autoJourneyDestination: AutoJourneyDestination | null = null;

  /**
   * Auto-journey pacing (autojourney.ts AUTO_PACE_MS), cycled from the Pause
   * menu. Session state like autoJourney: never saved, always 'normal' on load.
   */
  autoSpeed: AutoSpeed = 'normal';

  /**
   * Whether a journey is actually running right now (Game.runAutoJourney),
   * as opposed to merely armed from the Pause picker. Manual takeover only
   * fires while running: menu keypresses that arm or navigate the picker
   * must not disarm the journey they just started.
   */
  autoJourneyRunning = false;

  /** Called when the game itself turns auto-journey off, so the page can show it. */
  onAutoJourneyChange: (() => void) | null = null;

  /**
   * Poison kills (off by default): as on the Apple II, poison takes a hit
   * point every ageing tick until it kills. Off, it stops at one hit point,
   * so a long walk home poisoned is a nuisance, not a death.
   */
  poisonKills = false;

  /**
   * Starvation (this port): what an empty larder does each ageing tick.
   * 'classic' is the Apple II's 5 hit points a member, to the death;
   * 'mild' (the default) stops at half of maximum; 'none' does nothing
   * but say so.
   */
  starvation: Starvation = 'mild';

  /**
   * The turn timer (this port): how long the game waits for a key before
   * a combat turn, or an idle turn in the field or a dungeon, passes by
   * itself. 'fast' is the Apple II's (4, 5 and 6 seconds); 'slow' gives
   * 10, 12 and 14; 'off' waits for ever, so a turn passes only when the
   * player says so. Fast by default, for games from before the setting;
   * "Choose Thine Adventure!" sets Slow for Modern and Off for Story.
   */
  timer: Timer = 'fast';

  /** The wait for a key under the timer setting, from the Apple II's wait in ms; undefined for no limit. */
  timeLimit(originalMs: number): number | undefined {
    if (this.timer === 'off') return undefined;
    return this.timer === 'slow' ? originalMs * 2 + 2000 : originalMs;
  }

  /**
   * Diagonal moves: may the party move, attack and fire diagonally? Off by
   * default, as on the Apple II, where only monsters could (a small edge
   * for them). On gives the party diagonals too, as the Mac version allowed.
   */
  diagonalMoves = false;

  /** Change the diagonal-moves setting and fix the land around Exodus' castle to match. */
  setDiagonalMoves(on: boolean): void {
    this.diagonalMoves = on;
    blockExodusApproach(this.surface, on);
  }
  /**
   * The rules chosen at "Choose Thine Adventure!" (menu.ts chooseRules). Each setting they set can be changed on its own
   * afterwards; what has no setting of its own goes by this (a blocked step in a fight, combat.ts memberTurn).
   */
  rules: Rules = 'modern';

  /**
   * Ship help (pirates.ts; on unless Classic was chosen): a party on the coast with no ship near draws a pirate, the
   * ships on Sosaria outlast its reset, and no more than eight lie on it.
   */
  shipHelp = true;
  /** Turns on Sosaria before another pirate is sent (pirates.ts). */
  pirateWait = 0;

  /**
   * Quick fights (quickFights.ts; off unless chosen): a wandering monster's fight played out at once by auto combat,
   * kept where the party came out of it whole.
   */
  quickFights = false;

  /**
   * Save at a death (Gameplay; after py-exodus): off unless chosen. On, a
   * member's death saves the game as it then stands, so the death cannot be
   * undone by reloading the door save -- but a wipe never saves, keeping
   * "Try again from last save" (death.ts). Saved with the game
   * (SavedSettings), like the other rules.
   */
  saveAtDeath = false;

  /**
   * The session cheat toggles (cheats.ts): never saved, never committed by a
   * Quick fight or a trial (quickFights.ts KEPT), so a cheated run cannot
   * pass as a clean one (after py-exodus's F10 contract).
   */
  cheats: CheatToggles = { noFight: false, noHurt: false, fullMp: false, supplies: false, oneHit: false, infiniteGold: false };

  /** Called when a member dies and Save at a death is on, so the page can save (main.ts). */
  onMemberDeath: (() => void) | null = null;

  /** Called when the game itself turns auto-combat off, so the page can show it. */
  onAutoCombatChange: (() => void) | null = null;
  /** Called when a one-time tip has been given (Snap targets'), to remember it. */
  onTipGiven: (() => void) | null = null;

  /** Once-per-fight flags for the Repond and Pontori spells. (`g5521`, `g56E7`) */
  spellFlags = { repond: false, pontori: false };
}
