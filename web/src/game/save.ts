/**
 * save.ts
 *
 * Saving and restoring a game. The original wrote the party, roster and
 * "current Sosaria" back into its resource file. Here the same data becomes
 * a JSON object (binary fields base64-encoded) that the browser keeps in
 * localStorage.
 *
 * As in the original, a game saved inside a town or castle resumes on
 * Sosaria at the square the party entered from: towns are never persisted.
 */

import {
  World,
  blockExodusApproach,
  RULES,
  STARVATION_MODES,
  TIMER_MODES,
  type Rules,
  type Starvation,
  type Timer,
  type Tombstone,
  type TombstoneInventory,
} from './world.ts';
import { Location } from './party.ts';
import { ROSTER_SIZE } from './player.ts';
import { MapId } from '../data/resources.ts';
import { type JournalState, JOURNAL_FLAGS, emptyJournal, upgradeJournal } from './journal.ts';
import { type Appearance, validAppearance } from './appearance.ts';

/**
 * Version 2 pools gold and food in the party record, version 3 weapons and
 * armour, version 4 gems, keys, powders and torches, version 5 adds the
 * quest journal, version 6 the moongates the party has come out of;
 * older saves are
 * migrated on load.
 */
export const SAVE_VERSION = 6;
export const SAVE_KEY = 'ultima3.save';

export interface SaveData {
  version: number;
  party: string;
  roster: string;
  surfaceTiles: string;
  surfaceMonsters: string;
  whirlpool: { x: number; y: number; dx: number; dy: number };
  x: number;
  y: number;
  moonPhase: [number, number];
  moonTimer: [number, number];
  windDirection: number;
  /** The quest journal (version 5 on; older saves start it empty). */
  journal?: JournalState;
  /** Moongates come out of, 0..7 (version 6 on). */
  moongates?: number[];
  /** Whether the game has pointed to Tips; a save without it (from before Tips) has. */
  tipsNudged?: boolean;
  /**
   * What the party has seen, for the maps (automap.ts `toText`). A save without it, from before the map was saved
   * with the game, keeps the map the browser kept apart (localSave.read).
   */
  automap?: string;
  /** Each roster entry's look in the Remastered tiles, by slot (appearance.ts); a save without it has none chosen. */
  looks?: (Appearance | null)[];
  /** The game's own settings (SavedSettings); a save from before them changes none. */
  settings?: Partial<SavedSettings>;
  /** Per-character death log (tombstones); a save without it starts empty. */
  deathLog?: Tombstone[];
  /** Party moves at each slot's current-life start; missing starts lives at 0. */
  lifeStartMoves?: number[];
  /** Deaths per slot so far; missing is re-derived from deathLog. */
  deathCounts?: number[];
  /** Revivals per slot so far; missing is re-derived from deathLog lifeNumbers. */
  revivedCounts?: number[];
  /** How each slot's current life started; missing starts null. */
  revivalMethods?: (string | null)[];
  /** Lifetime combat/gold statistics; missing starts at zero. */
  lifetimeStats?: {
    members: { damageTaken: number; damageHealed: number; damageDealt: number; kills: number }[];
    goldEarned: number;
    goldSpent: number;
  };
}

/**
 * A game's own settings, kept with its save and taken up with it when the game is resumed or imported (after the
 * Ultima IV port): the rules and Gameplay's lines that go with them, so a Classic game stays Classic on another
 * device. What belongs to the device stays as the player set it there: input, Max input, battery saver, audio, and the
 * look (Visuals).
 */
export interface SavedSettings {
  rules: Rules;
  poisonKills: boolean;
  starvation: Starvation;
  balancedXp: boolean;
  shipHelp: boolean;
  snapTargets: boolean;
  timer: Timer;
  autoCombat: boolean;
  quickFights: boolean;
  saveAtDeath: boolean;
}

function savedSettings(world: World): SavedSettings {
  const { rules, poisonKills, starvation, balancedXp, shipHelp, snapTargets, timer, autoCombat, quickFights, saveAtDeath } = world;
  return { rules, poisonKills, starvation, balancedXp, shipHelp, snapTargets, timer, autoCombat, quickFights, saveAtDeath };
}

/** Take up a save's settings, each only where it is one the game knows; says so (onRulesChange) where any changed. */
function takeSettings(world: World, s: Partial<SavedSettings> | undefined): void {
  if (!s || typeof s !== 'object') return;
  const before = JSON.stringify(savedSettings(world));
  if (RULES.includes(s.rules as Rules)) world.rules = s.rules as Rules;
  if (STARVATION_MODES.includes(s.starvation as Starvation)) world.starvation = s.starvation as Starvation;
  if (TIMER_MODES.includes(s.timer as Timer)) world.timer = s.timer as Timer;
  for (const flag of ['poisonKills', 'balancedXp', 'shipHelp', 'snapTargets', 'autoCombat', 'quickFights', 'saveAtDeath'] as const) {
    if (typeof s[flag] === 'boolean') world[flag] = s[flag];
  }
  // The XP bonus belongs to the Remastered rules and is session-only (not in SavedSettings, like the cheats),
  // so derive it here: a restored Remastered game keeps its XP behaviour, and nothing else gains it.
  world.xpBonus = world.rules === 'remastered';
  if (JSON.stringify(savedSettings(world)) !== before) world.onRulesChange?.();
}

/** Where the map was kept, apart from the save, before it went into it: read once into a save without one. */
export const LEGACY_AUTOMAP_KEY = 'ultima3.automap';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A journal from a save, checked field by field; anything missing or odd starts empty. */
function restoreJournal(j: unknown): JournalState {
  const out = emptyJournal();
  if (!j || typeof j !== 'object') return out;
  const r = j as Record<string, unknown>;
  for (const flag of JOURNAL_FLAGS) out[flag] = r[flag] === true;
  for (const list of ['clues', 'words', 'goals', 'seen'] as const) {
    if (Array.isArray(r[list])) out[list] = (r[list] as unknown[]).filter((s): s is string => typeof s === 'string');
  }
  return out;
}

function finiteNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function stringOr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** A complete inventory snapshot from a save, or undefined when it is missing or malformed. */
function restoreInventory(raw: unknown): TombstoneInventory | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const supplies = r.supplies;
  if (!supplies || typeof supplies !== 'object') return undefined;
  const s = supplies as Record<string, unknown>;
  const counts = (v: unknown, length: number): number[] =>
    Array.from({ length }, (_, i) => Math.max(0, finiteNumber(Array.isArray(v) ? v[i] : undefined)));
  const weapon = Math.max(0, Math.min(15, Math.trunc(finiteNumber(r.equippedWeapon))));
  const armour = Math.max(0, Math.min(7, Math.trunc(finiteNumber(r.equippedArmour))));
  return {
    equippedWeapon: weapon,
    equippedArmour: armour,
    bagWeapons: counts(r.bagWeapons, 16),
    bagArmour: counts(r.bagArmour, 8),
    supplies: {
      gold: Math.max(0, finiteNumber(s.gold)),
      foodHundredths: Math.max(0, finiteNumber(s.foodHundredths)),
      keys: Math.max(0, finiteNumber(s.keys)),
      gems: Math.max(0, finiteNumber(s.gems)),
      powders: Math.max(0, finiteNumber(s.powders)),
      torches: Math.max(0, finiteNumber(s.torches)),
      flowers: Math.max(0, finiteNumber(s.flowers)),
      compassHearts: Math.max(0, finiteNumber(s.compassHearts)),
    },
    mana: Math.max(0, finiteNumber(r.mana)),
    betterWeaponInBag: r.betterWeaponInBag === true,
    betterArmourInBag: r.betterArmourInBag === true,
  };
}

/** Normalize one deathLog entry from a save; null if it does not even look like a tombstone. */
function restoreTombstone(raw: unknown): Tombstone | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!Number.isInteger(r.slot) || typeof r.cause !== 'string') return null;
  const cause = r.cause;
  const accomplishments = stringList(r.accomplishments);
  const mapId = finiteNumber(r.mapId);
  const out: Tombstone = {
    slot: r.slot as number,
    name: stringOr(r.name),
    classLetter: stringOr(r.classLetter, '?'),
    race: stringOr(r.race),
    level: finiteNumber(r.level),
    maxHitPoints: finiteNumber(r.maxHitPoints),
    cause,
    killer: stringOr(r.killer, cause),
    accomplishment: stringOr(r.accomplishment, accomplishments[0] ?? 'No great deeds'),
    accomplishments,
    mapId,
    place: stringOr(r.place),
    areaKey: stringOr(r.areaKey, `map:${mapId}`),
    x: finiteNumber(r.x),
    y: finiteNumber(r.y),
    inCombatMonsterShape:
      typeof r.inCombatMonsterShape === 'number' && Number.isFinite(r.inCombatMonsterShape) ? r.inCombatMonsterShape : null,
    movesAtDeath: finiteNumber(r.movesAtDeath),
    ageMoves: finiteNumber(r.ageMoves),
    lifeNumber: finiteNumber(r.lifeNumber, 1),
    cheatsActive: stringList(r.cheatsActive),
    revivedCount: finiteNumber(r.revivedCount),
    revivalMethod: typeof r.revivalMethod === 'string' ? r.revivalMethod : null,
    damageTaken: finiteNumber(r.damageTaken),
    damageHealed: finiteNumber(r.damageHealed),
    damageDealt: finiteNumber(r.damageDealt),
    kills: finiteNumber(r.kills),
  };
  if (typeof r.dungeonLevel === 'number' && Number.isFinite(r.dungeonLevel)) out.dungeonLevel = r.dungeonLevel;
  const inventory = restoreInventory(r.inventory);
  if (inventory) out.inventory = inventory;
  return out;
}

/** Capture the world. Position is the surface position even when in a town. */
export function serialize(world: World): SaveData {
  // A fight on Sosaria keeps the party's map square in world.x/y (returnX/Y is the last door or spawn).
  const onSurface =
    world.party.location === Location.Sosaria ||
    (world.party.location === Location.Combat && world.combat?.previousLocation === Location.Sosaria);
  return {
    version: SAVE_VERSION,
    party: toBase64(world.party.bytes),
    roster: toBase64(world.roster.bytes),
    surfaceTiles: toBase64(world.surface.tiles),
    surfaceMonsters: toBase64(world.surface.monsters.bytes),
    whirlpool: { ...world.whirlpool },
    x: onSurface ? world.x : world.returnX,
    y: onSurface ? world.y : world.returnY,
    moonPhase: [...world.moonPhase],
    moonTimer: [...world.moonTimer],
    windDirection: world.windDirection,
    journal: {
      ...world.journal,
      clues: [...world.journal.clues],
      words: [...world.journal.words],
      goals: [...world.journal.goals],
      seen: [...world.journal.seen],
    },
    moongates: [...world.gatesKnown],
    tipsNudged: world.tipsNudged,
    automap: world.autoMap.toText(),
    looks: [...world.looks],
    settings: savedSettings(world),
    deathLog: world.deathLog.map((t) => ({ ...t })),
    lifeStartMoves: [...world.lifeStartMoves],
    deathCounts: [...world.deathCounts],
    revivedCounts: [...world.revivedCounts],
    revivalMethods: [...world.lastRevivalMethod],
    lifetimeStats: {
      members: world.memberStats.map((s) => ({ ...s })),
      goldEarned: world.party.goldEarned,
      goldSpent: world.party.goldSpent,
    },
  };
}

/**
 * Restore a world from `data`. Returns false (leaving the world untouched) if the data is unusable. `settings`: take up
 * the game's own settings with it (SavedSettings) - not for "Try again from last save", where the player's choices
 * since the save stand.
 */
export function restore(world: World, data: SaveData, settings = true): boolean {
  if (!Number.isInteger(data.version) || data.version < 1 || data.version > SAVE_VERSION) return false;
  try {
    const party = fromBase64(data.party);
    const roster = fromBase64(data.roster);
    const tiles = fromBase64(data.surfaceTiles);
    const monsters = fromBase64(data.surfaceMonsters);
    if (party.length !== 64 || roster.length !== 1280 || monsters.length !== 256) return false;
    const surface = world.loadMapState(MapId.Sosaria);
    if (tiles.length !== surface.tiles.length) return false;

    world.party.bytes.set(party);
    world.roster.bytes.set(roster);
    surface.tiles.set(tiles);
    blockExodusApproach(surface, world.diagonalMoves); // the save may have been made with the other setting
    surface.monsters.bytes.set(monsters);
    world.surface = surface;
    world.current = surface;
    world.whirlpool = { ...data.whirlpool };
    world.party.location = Location.Sosaria;
    world.x = world.returnX = world.party.surfaceX = data.x;
    world.y = world.returnY = world.party.surfaceY = data.y;
    world.moonPhase = [data.moonPhase[0], data.moonPhase[1]];
    world.moonTimer = [data.moonTimer[0], data.moonTimer[1]];
    world.windDirection = data.windDirection;
    if (data.version < 2) world.poolPurses(); // members' purses become the party's
    if (data.version < 3) world.poolGear(); // members' bags become the party's
    if (data.version < 4) world.poolSupplies(); // and their gems, keys, powders and torches
    world.journal = restoreJournal(data.journal);
    // A journal from before words and goals were recorded has them worked out from what it has (journal.ts).
    if (data.journal && !Array.isArray((data.journal as Partial<JournalState>).words)) upgradeJournal(world);
    world.gatesKnown = Array.isArray(data.moongates)
      ? data.moongates.filter((g): g is number => Number.isInteger(g) && g >= 0 && g < 8)
      : [];
    world.tipsNudged = data.tipsNudged !== false;
    if (typeof data.automap === 'string') world.autoMap.fromText(data.automap);
    world.looks = Array.from({ length: ROSTER_SIZE }, (_, slot) => (Array.isArray(data.looks) ? validAppearance(data.looks[slot]) : null));
    world.deathLog = Array.isArray(data.deathLog) ? data.deathLog.map(restoreTombstone).filter((t): t is Tombstone => t !== null) : [];
    world.lifeStartMoves = [0, 1, 2, 3].map((i) =>
      Array.isArray(data.lifeStartMoves) && Number.isFinite(data.lifeStartMoves[i]) ? data.lifeStartMoves[i] : 0,
    );
    world.deathCounts = [0, 1, 2, 3].map((i) =>
      Array.isArray(data.deathCounts) && Number.isFinite(data.deathCounts[i])
        ? data.deathCounts[i]
        : world.deathLog.filter((t) => t.slot === i).length,
    );
    world.revivedCounts = [0, 1, 2, 3].map((i) =>
      Array.isArray(data.revivedCounts) && Number.isFinite(data.revivedCounts[i])
        ? data.revivedCounts[i]
        : Math.max(0, world.deathLog.filter((t) => t.slot === i).length - 1),
    );
    world.lastRevivalMethod = [0, 1, 2, 3].map((i) =>
      Array.isArray(data.revivalMethods) && typeof data.revivalMethods[i] === 'string' ? data.revivalMethods[i] : null,
    );
    world.memberStats = [0, 1, 2, 3].map((i) => {
      const s = Array.isArray(data.lifetimeStats?.members) ? data.lifetimeStats.members[i] : undefined;
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      return {
        damageTaken: num(s?.damageTaken),
        damageHealed: num(s?.damageHealed),
        damageDealt: num(s?.damageDealt),
        kills: num(s?.kills),
      };
    });
    world.party.goldEarned =
      typeof data.lifetimeStats?.goldEarned === 'number' && Number.isFinite(data.lifetimeStats.goldEarned)
        ? data.lifetimeStats.goldEarned
        : 0;
    world.party.goldSpent =
      typeof data.lifetimeStats?.goldSpent === 'number' && Number.isFinite(data.lifetimeStats.goldSpent) ? data.lifetimeStats.goldSpent : 0;
    if (settings) takeSettings(world, data.settings);
    return true;
  } catch {
    return false;
  }
}

/** localStorage wrapper. Every call is guarded: storage may be unavailable or full. */
export const localSave = {
  /** A page that is to save nothing over the player's game (?peek, in development): every write is refused. */
  off: false,
  write(world: World): boolean {
    if (this.off) return false;
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(serialize(world)));
      localStorage.removeItem(LEGACY_AUTOMAP_KEY); // the save holds the map now
      return true;
    } catch {
      return false;
    }
  },
  /** The save into `world`; `settings` as `restore`'s. */
  read(world: World, settings = true): boolean {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw) as SaveData;
      // A save from before the map went into it: the map the browser kept apart, until the next save takes it in.
      if (typeof data.automap !== 'string') data.automap = localStorage.getItem(LEGACY_AUTOMAP_KEY) ?? undefined;
      return restore(world, data, settings);
    } catch {
      return false;
    }
  },
  /**
   * A setting changed: the stored save's settings (SavedSettings) follow, the game left as it was saved, so the change
   * is not undone by the save when the game is next resumed.
   */
  keepSettings(world: World): void {
    if (this.off) return;
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw) as SaveData;
      data.settings = savedSettings(world);
      localStorage.setItem(SAVE_KEY, JSON.stringify(data));
    } catch {
      /* ignore */
    }
  },
  clear(): void {
    try {
      localStorage.removeItem(SAVE_KEY);
    } catch {
      /* ignore */
    }
  },
};

/** localStorage slot for one milestone checkpoint (see autoplay captureMilestone). */
export const MILESTONE_SAVE_KEY = (id: string): string => `ultima3.milestone.${id}`;
export const MILESTONE_IDS = ['kings', 'exotics', 'ambrosia', 'marks', 'serpent', 'exodus'] as const;

/**
 * Milestone checkpoint persistence: one localStorage slot per milestone id,
 * guarded like localSave.off (?peek writes nothing). Session World state
 * (milestoneSaves) is the in-memory mirror; loadAll repopulates it at boot
 * without disturbing the live game.
 */
export const milestoneSave = {
  has(id: string): boolean {
    try {
      return localStorage.getItem(MILESTONE_SAVE_KEY(id)) !== null;
    } catch {
      return false;
    }
  },
  writeData(id: string, data: SaveData): boolean {
    if (localSave.off) return false;
    try {
      localStorage.setItem(MILESTONE_SAVE_KEY(id), JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  },
  write(id: string, world: World): boolean {
    return this.writeData(id, serialize(world));
  },
  /** The stored SaveData for `id`, or null. */
  readData(id: string): SaveData | null {
    try {
      const raw = localStorage.getItem(MILESTONE_SAVE_KEY(id));
      return raw ? (JSON.parse(raw) as SaveData) : null;
    } catch {
      return null;
    }
  },
  /** Restore milestone `id` into the world (later-milestone clearing is the caller's job). */
  read(world: World, id: string): boolean {
    const data = this.readData(id);
    return data !== null && restore(world, data);
  },
  clear(id: string): void {
    if (localSave.off) return;
    try {
      localStorage.removeItem(MILESTONE_SAVE_KEY(id));
    } catch {
      /* ignore */
    }
  },
  /** Drop every stored milestone (new or imported game: another game's checkpoints must not attach). */
  clearAll(): void {
    for (const id of MILESTONE_IDS) this.clear(id);
  },
  /** Repopulate the session mirror from storage (boot; does not touch the live game). */
  loadAll(world: World): void {
    for (const id of MILESTONE_IDS) {
      const data = this.readData(id);
      if (data) {
        world.milestoneSaves[id] = data;
        world.milestoneCaptured.add(id);
      }
    }
  },
};

/** Export-format JSON text for an already-captured save (batch milestone fixtures). */
export function exportSaveData(data: SaveData): string {
  const out: ExportedGame = {
    game: 'ultima3',
    format: EXPORT_FORMAT,
    exported: new Date().toISOString(),
    save: data,
    automap: data.automap ?? null,
  };
  return JSON.stringify(out);
}

// ---------------------------------------------------------------------------
// Export and import (this port): the save, the map within it, as one piece
// of JSON text, carried through the clipboard or a file between browsers.
// ---------------------------------------------------------------------------

export const EXPORT_FORMAT = 1;

export interface ExportedGame {
  game: 'ultima3';
  format: number;
  /** When it was exported, ISO 8601. */
  exported: string;
  save: SaveData;
  /** The map as text, as in the save too: for a version from before the save held it. */
  automap: string | null;
}

/** The current game as text for the clipboard. */
export function exportGame(world: World): string {
  const save = serialize(world);
  const out: ExportedGame = {
    game: 'ultima3',
    format: EXPORT_FORMAT,
    exported: new Date().toISOString(),
    save,
    automap: save.automap ?? null,
  };
  return JSON.stringify(out);
}

/**
 * Put an exported game in place of the world's (parseExport's): the save, and its map - beside the save, in an
 * export from before the save held it; none, where it has neither. False if the save does not fit.
 */
export function restoreExported(world: World, parsed: { save: SaveData; automap: string | null }): boolean {
  if (!restore(world, parsed.save)) return false;
  if (typeof parsed.save.automap !== 'string') world.autoMap.fromText(parsed.automap);
  return true;
}

/**
 * Read exported text back. Throws an Error whose message says, in a few
 * words fit for the screen, why the text is not an exported game. The save
 * inside is checked for shape only; `restore` checks its content.
 */
export function parseExport(text: string): { save: SaveData; automap: string | null } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('not JSON');
  }
  if (!raw || typeof raw !== 'object') throw new Error('not a game');
  const o = raw as Record<string, unknown>;
  if (o.game !== 'ultima3' || typeof o.format !== 'number') throw new Error('not an Ultima III game');
  if (o.format > EXPORT_FORMAT) throw new Error('from a newer version');
  const save = o.save;
  if (!save || typeof save !== 'object') throw new Error('no save inside');
  const sv = save as Partial<SaveData>;
  if (typeof sv.version !== 'number' || sv.version < 1 || sv.version > SAVE_VERSION) throw new Error('save version unknown');
  for (const k of ['party', 'roster', 'surfaceTiles', 'surfaceMonsters'] as const)
    if (typeof sv[k] !== 'string') throw new Error('save incomplete');
  return { save: sv as SaveData, automap: typeof o.automap === 'string' ? o.automap : null };
}
