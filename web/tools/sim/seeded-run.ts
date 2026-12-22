/**
 * seeded-run.ts — one seeded whole-game run (extracted from autoplay-batch.ts
 * so vitest can reach the exact batch outcome path: batch CLI and tests share
 * this runner, no duplicated logic). See autoplay-batch.ts header for the
 * measurement contract.
 */
import { newWorld, FakeIO, makeHooks } from '../../tests/helpers.ts';
import type { World, Tombstone, StallRecord, ResurrectionReserveMode } from '../../src/game/world.ts';
import { inventorySummary, recordStall, hasAllExotics, exoticCount } from '../../src/game/world.ts';
import { Location } from '../../src/game/party.ts';
import { MapValue } from '../../src/game/tiles.ts';
import { MapId, type GameResources } from '../../src/data/resources.ts';
import { Key, type MenuOption } from '../../src/game/io.ts';
import { runAutoplay, nextAutoplayGoal, MILESTONE_ORDER, restoreMilestoneSave } from '../../src/game/autoplay.ts';
import { exportSaveData } from '../../src/game/save.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertNoCheats } from '../../src/game/cheats.ts';
import { attackMonster } from '../../src/game/combat.ts';
import { PartyShape } from '../../src/game/commands.ts';
import { buyHorsesAtEmporium } from '../../src/game/autojourney.ts';
import type { TurnHooks } from '../../src/game/turn.ts';

export const CHEAT_NAMES = ['oneHit', 'infiniteGold', 'noHurt', 'fullMp', 'supplies', 'noFight'] as const;
export type CheatName = (typeof CHEAT_NAMES)[number];

export interface SeedOptions {
  rules: string;
  party: string;
  cheats: CheatName[];
  faithful: boolean;
  horses: boolean;
  reserve: ResurrectionReserveMode;
  maxMoves: number;
  maxMs: number;
  log?: boolean;
  retryEscalation?: string;
  retryArming?: string;
  /** Exotics grind gate: living average max HP (autoplay's A/B knob). */
  exoticsAvgMaxHp?: number;
  /** Experience bonus (dangerous places pay more, growing totals less): New Exodus direction. */
  xpBonus?: boolean;
  /** Write captured milestone saves as export JSON fixtures here (batch default; tests omit). */
  milestoneDir?: string;
}

/** Thrown when a run exceeds its moves bound inside a prompt combat never checks. */
class Stall extends Error {}

/** A FakeIO that cannot run dry or grow without bound over a whole game. */
class BatchIO extends FakeIO {
  waits = 0;
  /** The run's bound (moves or wall time), installed once the run is timed: setup prompts honour it too. */
  shouldStop: (() => boolean) | null = null;
  constructor(
    private readonly boundWorld: World,
    private readonly res: GameResources,
    private readonly maxMoves: number,
  ) {
    super(res);
  }
  private note(): void {
    if (this.shouldStop?.()) throw new Stall('run bound exceeded');
    if (this.boundWorld.party.moves > this.maxMoves) throw new Stall(`moves bound ${this.maxMoves} exceeded`);
    if (++this.waits > 150_000) throw new Stall('wait bound exceeded');
  }
  override print(text: string): void {
    this.output = (this.output + text).slice(-8000);
  }
  override printMessage(n: number): void {
    this.output = (this.output + (this.res.strings.Messages[n - 1] ?? `[msg ${n}]`)).slice(-8000);
  }
  override async waitKey(): Promise<string> {
    this.note();
    return this.macro.shift() ?? this.keys.shift() ?? Key.Space;
  }
  override async waitKeyOrTimeout(): Promise<string | null> {
    this.note();
    return this.macro.shift() ?? this.keys.shift() ?? null;
  }
  override async chooseMember(only?: number[], preferred?: number): Promise<number> {
    this.note();
    if (this.macro.length || this.keys.length) return super.chooseMember(only, preferred);
    const pick = preferred !== undefined && preferred >= 0 ? preferred : (only?.[0] ?? 0);
    return pick + 1;
  }
  override async chooseOption(options: MenuOption[]): Promise<string> {
    this.note();
    if (options.some((o) => o.key === 'Y')) return 'Y';
    return options.find((o) => !o.disabled)?.key ?? '';
  }
  override async chooseDirection(): Promise<string | null> {
    this.note();
    return Key.Up;
  }
  override async aimSnap(): Promise<string> {
    this.note();
    return 'cast';
  }
  override async inputText(_max?: number, numbersOnly?: boolean, words?: string[]): Promise<string> {
    this.note();
    if (numbersOnly) return '0';
    return words?.[0] ?? '';
  }
  override async allocatePoints(labels: string[]): Promise<number[] | null> {
    return labels.map(() => 0);
  }
}

/** Game.ts's whirlpool crossing, without the music and pauses (both no-ops here). */
function goWhirlpoolHook(world: World, io: BatchIO): () => Promise<void> {
  return async () => {
    world.party.shape = PartyShape.Whirlpool;
    if (world.onSurface) {
      world.party.surfaceX = world.x;
      world.party.surfaceY = world.y;
      world.putXYVal(MapValue.Water, world.x, world.y);
      world.whirlpool.x = 2;
      world.whirlpool.y = 0x3e;
      world.party.shape = PartyShape.Frigate;
      world.enterMap(MapId.Ambrosia);
      world.party.shape = PartyShape.OnFoot;
      world.x = 32;
      world.y = 54;
      world.party.location = Location.Ambrosia;
      world.journal.ambrosia = true;
    } else if (world.party.location === Location.Ambrosia) {
      world.returnToSurface();
      world.x = world.party.surfaceX;
      world.y = world.party.surfaceY;
      world.party.location = Location.Sosaria;
      world.party.shape = PartyShape.Frigate;
    } else {
      let value = 0xff;
      while (value !== MapValue.Water) {
        world.x = world.rng.range(0, world.mapSize - 1);
        world.y = world.rng.range(0, world.mapSize - 1);
        value = world.getXYVal(world.x, world.y);
      }
    }
    io.redrawMap();
  };
}

function hooks(world: World, io: BatchIO, trace: string[], log: boolean): TurnHooks {
  return makeHooks(world, io, {
    goWhirlpool: goWhirlpoolHook(world, io),
    // Fight trace (which fights kill, at what party HP%/mana, who dies): the pack-survival diagnosis feed.
    attack: async (i) => {
      const before = [0, 1, 2, 3].map((m) => ({
        alive: world.memberAlive(m),
        hp: world.member(m).hitPoints,
        max: world.member(m).maxHitPoints,
        mana: world.member(m).mana,
        cls: world.member(m).classLetter,
      }));
      const shape = world.monsters.type(i) >> 1;
      const variant = world.monsters.variant(i);
      const moves0 = world.party.moves;
      const rounds0 = world.fightRoundsTotal;
      const res0 = world.resurrecting;
      const r = await attackMonster(world, io, i, true);
      // A wipe mid-combat resurrects inside checkAllDead (before/after both
      // alive): detect it via the resurrecting transition instead.
      const wiped = !res0 && world.resurrecting;
      const deaths = wiped
        ? [0, 1, 2, 3].filter((m) => before[m].alive)
        : [0, 1, 2, 3].filter((m) => before[m].alive && !world.memberAlive(m));
      // Rounds from the world's own counter (it also counts accepted Quick
      // fights); member-turn headers were only a prefix and read as ~zero.
      const rounds = world.fightRoundsTotal - rounds0;
      const enteredFull = world.cheats.noHurt && before.every((b) => !b.alive || b.hp >= b.max);
      const line =
        `fight shape${shape} v${variant} loc${world.party.location} moves${moves0} rounds~${rounds} ` +
        `pre[${before.map((b) => `${b.cls}${b.hp}/${b.max}m${b.mana}`).join(' ')}] deaths[${deaths.join(',')}]${wiped ? ' WIPE' : ''}${enteredFull ? ' [noHurt: entered full]' : ''}`;
      trace.push(line);
      if (log) console.log(`  trace: ${line}`);
      return r;
    },
  });
}

function applyRules(world: World, rules: string): void {
  world.poisonKills = rules === 'classic';
  world.starvation = rules === 'classic' ? 'classic' : rules === 'story' ? 'none' : 'mild';
  world.balancedXp = rules !== 'classic';
  world.timer = rules === 'classic' ? 'fast' : rules === 'story' ? 'off' : 'slow';
  world.shipHelp = rules !== 'classic';
  world.rules = rules === 'classic' ? 'classic' : rules === 'modern' ? 'modern' : rules === 'remastered' ? 'remastered' : 'story';
  // Remastered carries the New Exodus XP bonus (menu.ts chooseRules does the same).
  world.xpBonus = world.rules === 'remastered';
  world.party.rulesPending = false;
}

/** The standard party: Thief / Fighter / Cleric / Wizard, fresh level 1, explicit stats and arms.
 * The all-healer variant (Codex walkthrough's "even better party", summarised
 * in our own words): Cleric / Illusionist / Paladin / Ranger, everyone at
 * WIS 20 so every member can cast Sanctu (cost 10) from the start under this
 * port's mana caps (C 20, I 10, P 10, R 10 with INT 20). Diagnostic only. */
function standardParty(world: World, party: string): void {
  const parties: Record<string, { cls: string; stats: number[]; weapon: number; armour: number }[]> = {
    standard: [
      { cls: 'T', stats: [15, 25, 5, 5], weapon: 1, armour: 2 },
      { cls: 'F', stats: [25, 10, 5, 10], weapon: 6, armour: 3 },
      { cls: 'C', stats: [10, 10, 5, 25], weapon: 2, armour: 2 },
      { cls: 'W', stats: [10, 10, 25, 5], weapon: 1, armour: 1 },
    ],
    allhealer: [
      { cls: 'C', stats: [10, 10, 5, 20], weapon: 2, armour: 2 },
      { cls: 'I', stats: [5, 25, 10, 20], weapon: 1, armour: 1 },
      { cls: 'P', stats: [25, 10, 5, 20], weapon: 6, armour: 3 },
      { cls: 'R', stats: [10, 20, 20, 20], weapon: 5, armour: 2 },
    ],
    melee: [
      { cls: 'F', stats: [25, 10, 5, 10], weapon: 6, armour: 3 },
      { cls: 'B', stats: [30, 10, 5, 5], weapon: 6, armour: 3 },
      { cls: 'P', stats: [25, 10, 5, 20], weapon: 6, armour: 3 },
      { cls: 'R', stats: [10, 20, 20, 20], weapon: 5, armour: 2 },
    ],
    caster: [
      { cls: 'W', stats: [10, 10, 25, 5], weapon: 1, armour: 1 },
      { cls: 'I', stats: [5, 25, 10, 20], weapon: 1, armour: 1 },
      { cls: 'L', stats: [15, 10, 20, 15], weapon: 1, armour: 2 },
      { cls: 'A', stats: [10, 20, 20, 15], weapon: 1, armour: 2 },
    ],
    mixed: [
      { cls: 'F', stats: [25, 10, 5, 10], weapon: 6, armour: 3 },
      { cls: 'C', stats: [10, 10, 5, 25], weapon: 2, armour: 2 },
      { cls: 'T', stats: [15, 25, 5, 5], weapon: 1, armour: 2 },
      { cls: 'R', stats: [10, 20, 20, 20], weapon: 5, armour: 2 },
    ],
    tank: [
      { cls: 'B', stats: [30, 10, 5, 5], weapon: 6, armour: 3 },
      { cls: 'P', stats: [25, 10, 5, 20], weapon: 6, armour: 3 },
      { cls: 'F', stats: [25, 10, 5, 10], weapon: 6, armour: 3 },
      { cls: 'D', stats: [10, 10, 20, 20], weapon: 1, armour: 2 },
    ],
  };
  const specs = parties[party] ?? parties.standard;
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    const s = specs[m];
    p.bytes[23] = s.cls.charCodeAt(0);
    s.stats.forEach((v, i) => (p.bytes[18 + i] = v));
    p.bytes[48] = s.weapon;
    p.bytes[40] = s.armour;
    p.mana = 0;
    p.status = 'G';
    p.hitPoints = p.maxHitPoints;
  }
  world.party.rulesPending = false;
  world.autoJourney = true;
  world.autoCombat = true;
}

export interface RunInvariants {
  map: number;
  loc: number;
  x: number;
  y: number;
  shape: number;
  alive: number;
  marks: string;
  marksMask: number;
  cards: number;
  exoticWeapons: number;
  exoticArmour: number;
  hasAllExotics: boolean;
  serpentParted: boolean;
  ambrosia: boolean;
  gold: number;
  food: number;
  torches: number;
  keys: number;
  gems: number;
  lastStall: string | null;
}

/** Append-only death incidents for one seed run; survives milestone restores that roll back world.deathLog. */
export class IncidentLog {
  private readonly seen = new Set<string>();
  readonly entries: Tombstone[] = [];
  capture(deathLog: readonly Tombstone[]): void {
    for (const t of deathLog) {
      const key = `${t.slot}|${t.lifeNumber}|${t.movesAtDeath}|${t.cause}|${t.killer}|${t.mapId}|${t.place}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.entries.push({ ...t });
    }
  }
}

export interface RunOutcome {
  seed: number;
  end: 'won' | 'stopped' | 'dead' | 'failed' | 'stalled' | 'crash';
  moves: number;
  ms: number;
  goals: string[];
  detail: string;
  /** Stable one-line signature for diffing/regression triage. */
  signature: string;
  /** Machine-readable end-state invariants for flake/compare tooling. */
  invariants: RunInvariants;
  tail: string;
  trace: string[];
  /** Append-only death incidents across retries (not the rolled-back world.deathLog). */
  tombstones: Tombstone[];
  stalls: StallRecord[];
  areaStats: Record<string, { moves: number; fights: number; deaths: number }>;
  amplifiedCasts: number;
  amplifiedPurchases: number;
  horses: string;
  milestones: string[];
  milestoneFiles: string[];
  lifetime: { taken: number; healed: number; dealt: number; kills: number; goldEarned: number; goldSpent: number };
  efficiency: {
    fights: number;
    rounds: number;
    xpGained: number;
    levelsGained: number;
    journey: { steps: number; planned: number; passes: number; asides: number; noProgress: number };
    legOverheads: { name: string; planned: number; actual: number }[];
    reserveViolations: number;
  };
}

function buildInvariants(world: World): RunInvariants {
  const marksPer = [0, 1, 2, 3].map((m) => world.member(m).marks & 0xff);
  const marksMask = marksPer.reduce((a, b) => a | b, 0);
  // 4 ambrosia shrine cards correspond to mark bits 1,2,4,8 (journalTop).
  let cards = 0;
  for (let i = 0; i < 4; i++) if (marksPer.some((mk) => (mk & (1 << i)) !== 0)) cards++;
  const lastStall = world.stallLog.at(-1)?.reason ?? null;
  return {
    map: world.current.id,
    loc: world.party.location,
    x: world.x,
    y: world.y,
    shape: world.party.shape,
    alive: [0, 1, 2, 3].filter((m) => world.memberAlive(m)).length,
    marks: marksPer.map((m) => m.toString(16)).join('/'),
    marksMask,
    cards,
    exoticWeapons: exoticCount(world, true),
    exoticArmour: exoticCount(world, false),
    hasAllExotics: hasAllExotics(world),
    serpentParted: !!world.journal.serpentParted,
    ambrosia: !!world.journal.ambrosia,
    gold: world.party.gold,
    food: world.party.food,
    torches: world.party.torches,
    keys: world.party.keys,
    gems: world.party.gems,
    lastStall,
  };
}

function buildSignature(end: RunOutcome['end'], goals: string[], inv: RunInvariants): string {
  const lastGoal = goals.at(-1) ?? 'prepare';
  const stall = inv.lastStall ? ` stall=${inv.lastStall}` : '';
  return `${end} goal=${lastGoal}${stall} m${inv.map}@${inv.x},${inv.y} loc${inv.loc} sh${inv.shape.toString(16)} mk${inv.marks} cards${inv.cards} ex${inv.exoticWeapons}/${inv.exoticArmour}${inv.hasAllExotics ? '+all' : ''}${inv.serpentParted ? ' serp' : ''}`;
}

const snapshot = (world: World): string => {
  const alive = [0, 1, 2, 3].filter((m) => world.memberAlive(m)).length;
  const marks = [0, 1, 2, 3].map((m) => world.member(m).marks.toString(16)).join('/');
  const hp = [0, 1, 2, 3].map((m) => `${world.member(m).status}${world.member(m).hitPoints}/${world.member(m).maxHitPoints}`).join(' ');
  return `map ${world.current.id} loc ${world.party.location} at ${world.x},${world.y} shape ${world.party.shape.toString(16)} gold ${world.party.gold} food ${world.party.food} alive ${alive} hp[${hp}] marks ${marks} goal ${nextAutoplayGoal(world)}`;
};

export async function playSeed(seed: number, opts: SeedOptions): Promise<RunOutcome> {
  const world = newWorld(seed);
  standardParty(world, opts.party);
  applyRules(world, opts.rules);
  if (opts.xpBonus) world.xpBonus = true;
  world.resurrectionReserveMode = opts.reserve;
  // Batch "try again": reload the most recently captured milestone (real save/load
  // semantics, preserves gear/marks/progress) instead of Lord British's mercy, which
  // strips gear but keeps marks and makes hasAllExotics false -> post-exotics loop.
  const incidentLog = new IncidentLog();
  const captureIncidents = () => incidentLog.capture(world.deathLog);
  // A milestone restore rolls the world back to the checkpoint: carry the
  // discarded stretch's moves and lifetime totals forward so the outcome and
  // its signature still describe the whole run (the in-game history itself
  // must roll back with the save).
  const carried = {
    moves: 0,
    members: [0, 1, 2, 3].map(() => ({ damageTaken: 0, damageHealed: 0, damageDealt: 0, kills: 0 })),
    goldEarned: 0,
    goldSpent: 0,
  };
  const carryPastRestore = (before: {
    moves: number;
    members: { damageTaken: number; damageHealed: number; damageDealt: number; kills: number }[];
    goldEarned: number;
    goldSpent: number;
  }): void => {
    carried.moves += Math.max(0, before.moves - world.party.moves);
    for (let m = 0; m < 4; m++) {
      carried.members[m].damageTaken += Math.max(0, before.members[m].damageTaken - world.memberStats[m].damageTaken);
      carried.members[m].damageHealed += Math.max(0, before.members[m].damageHealed - world.memberStats[m].damageHealed);
      carried.members[m].damageDealt += Math.max(0, before.members[m].damageDealt - world.memberStats[m].damageDealt);
      carried.members[m].kills += Math.max(0, before.members[m].kills - world.memberStats[m].kills);
    }
    carried.goldEarned += Math.max(0, before.goldEarned - world.party.goldEarned);
    carried.goldSpent += Math.max(0, before.goldSpent - world.party.goldSpent);
  };
  world.loadLastSave = () => {
    captureIncidents(); // keep the deaths (including the wipe) before restore rolls world.deathLog back
    const before = {
      moves: world.party.moves,
      members: world.memberStats.map((s) => ({ ...s })),
      goldEarned: world.party.goldEarned,
      goldSpent: world.party.goldSpent,
    };
    for (let i = MILESTONE_ORDER.length - 1; i >= 0; i--) {
      const id = MILESTONE_ORDER[i];
      if (!world.milestoneSaves[id]) continue;
      const restored = restoreMilestoneSave(world, id);
      // xpBonus is session-only (like the cheats: not in SavedSettings, so a
      // milestone restore re-derives it from rules and drops the --xp-bonus
      // flag). Re-apply it, exactly as the setup above did, so a bonus run
      // keeps its bonus across a "try again from last save" restore.
      if (restored && opts.xpBonus) world.xpBonus = true;
      if (restored) carryPastRestore(before);
      return restored;
    }
    return false;
  };
  if (opts.faithful) world.cheatFaithfulDecisions = true;
  if (opts.cheats.length) {
    for (const name of opts.cheats) {
      if (name === 'infiniteGold') world.setInfiniteGold(true);
      else world.cheats[name as CheatName] = true;
    }
  } else {
    assertNoCheats(world);
  }
  const io = new BatchIO(world, world.resources, opts.maxMoves);
  const trace: string[] = [];
  const seedHooks = hooks(world, io, trace, opts.log ?? false);
  let horseMounted = false;
  const started = Date.now();
  let stopReason: 'moves' | 'time' | null = null;
  // Milestone restores roll the moves counter back: the bound must follow the
  // whole run, or each reload buys another maxMoves.
  const movesNow = () => world.party.moves + carried.moves;
  const shouldStop = () => {
    if (movesNow() > opts.maxMoves) {
      stopReason ??= 'moves';
      return true;
    }
    if (Date.now() - started > opts.maxMs) {
      stopReason ??= 'time';
      return true;
    }
    return false;
  };
  io.shouldStop = shouldStop;
  let xpAtStart = 0;
  let levelsAtStart = 0;
  let end: RunOutcome['end'];
  let goals: string[];
  // Incremental goal history: a thrown bound/crash never reaches runAutoplay's
  // return, and an empty list would label the failure 'prepare'.
  const goalHistory: string[] = [];
  let detail: string;
  let returnedStalled = false;
  try {
    // Setup is part of the timed, guarded run: a bound hit in the horse trip
    // must become a stalled outcome, not reject playSeed and abort the batch.
    if (opts.horses) {
      horseMounted = await buyHorsesAtEmporium(world, io, seedHooks);
      if (!opts.cheats.length) assertNoCheats(world); // post-purchase state must be clean
    }
    xpAtStart = [0, 1, 2, 3].reduce((s, m) => s + world.member(m).bytes[30] * 100 + world.member(m).bytes[31], 0);
    levelsAtStart = [0, 1, 2, 3].reduce((s, m) => s + (world.party.memberSlot(m) >= 0 ? world.member(m).level : 0), 0);
    const r = await runAutoplay(world, io, seedHooks, {
      horses: opts.horses || undefined,
      exoticsRetryEscalation: opts.retryEscalation as 'all200' | 'some300' | 'topoff100' | undefined,
      exoticsRetryArming: opts.retryArming === 'death-only' ? 'deathOnly' : opts.retryArming === 'death-hurt' ? 'deathOrHurt' : undefined,
      exoticsAvgMaxHp: opts.exoticsAvgMaxHp,
      resurrectionReserve: opts.reserve,
      shouldStop,
      dungeonHandOff: false,
      retryWhenCrippled: true,
      onGoal: (goal) => goalHistory.push(goal),
      onProgress: (line) => {
        trace.push(line);
        if (opts.log) console.log(`  trace: ${line}`);
      },
    });
    goals = r.goals;
    end = r.outcome === 'won' ? 'won' : r.outcome;
    returnedStalled = r.outcome === 'stalled';
    if (end === 'stopped' && shouldStop()) end = 'stalled';
    detail = `last goal ${r.goals.at(-1) ?? '(prepare)'}`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    end = e instanceof Stall || msg.startsWith('moves bound') ? 'stalled' : 'crash';
    goals = [...goalHistory];
    detail = msg.split('\n')[0];
  }
  captureIncidents();
  if (end === 'stalled' && !returnedStalled && !world.stallLog.some((s) => s.reason.startsWith('batch:')))
    recordStall(
      world,
      detail.startsWith('moves bound') || stopReason === 'moves'
        ? 'batch:moves-bound'
        : stopReason === 'time'
          ? 'batch:time-bound'
          : 'batch:wait-bound',
      nextAutoplayGoal(world),
    );
  const milestoneFiles: string[] = [];
  if (opts.milestoneDir) {
    mkdirSync(opts.milestoneDir, { recursive: true });
    for (const id of MILESTONE_ORDER) {
      const data = world.milestoneSaves[id];
      if (!data) continue;
      const filename = `${seed}-${id}.json`;
      writeFileSync(join(opts.milestoneDir, filename), exportSaveData(data));
      milestoneFiles.push(filename);
    }
  }
  const invariants = buildInvariants(world);
  const signature = buildSignature(end, goals, invariants);
  const carriedTotal = (key: 'damageTaken' | 'damageHealed' | 'damageDealt' | 'kills') => carried.members.reduce((s, m) => s + m[key], 0);
  return {
    seed,
    end,
    moves: world.party.moves + carried.moves,
    ms: Date.now() - started,
    goals,
    detail: `${detail}; ${snapshot(world)}${end === 'stalled' || end === 'failed' ? ` ${inventorySummary(world)}` : ''}`,
    signature,
    invariants,
    tail: io.output.slice(-1200),
    trace,
    tombstones: incidentLog.entries.map((t) => ({ ...t })),
    stalls: [...world.stallLog],
    areaStats: Object.fromEntries(Object.entries(world.areaStats).map(([k, v]) => [k, { ...v }])),
    horses: horseMounted ? (world.party.shape === PartyShape.Horse ? 'mounted' : 'bought') : 'none',
    milestones: MILESTONE_ORDER.filter((id) => world.milestoneCaptured.has(id)),
    milestoneFiles,
    amplifiedCasts: world.cheatAmplifiedCasts,
    amplifiedPurchases: world.party.amplifiedPurchases,
    lifetime: {
      taken: world.memberStats.reduce((s, m) => s + m.damageTaken, 0) + carriedTotal('damageTaken'),
      healed: world.memberStats.reduce((s, m) => s + m.damageHealed, 0) + carriedTotal('damageHealed'),
      dealt: world.memberStats.reduce((s, m) => s + m.damageDealt, 0) + carriedTotal('damageDealt'),
      kills: world.memberStats.reduce((s, m) => s + m.kills, 0) + carriedTotal('kills'),
      goldEarned: world.party.goldEarned + carried.goldEarned,
      goldSpent: world.party.goldSpent + carried.goldSpent,
    },
    efficiency: {
      fights: Object.values(world.areaStats).reduce((s, a) => s + a.fights, 0),
      rounds: world.fightRoundsTotal,
      xpGained: [0, 1, 2, 3].reduce((s, m) => s + world.member(m).bytes[30] * 100 + world.member(m).bytes[31], 0) - xpAtStart,
      levelsGained: [0, 1, 2, 3].reduce((s, m) => s + (world.party.memberSlot(m) >= 0 ? world.member(m).level : 0), 0) - levelsAtStart,
      journey: { ...world.journeyStats },
      legOverheads: [...world.legOverheads],
      reserveViolations: world.reserveViolations,
    },
  };
}
