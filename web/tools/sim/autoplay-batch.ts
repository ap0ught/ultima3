/**
 * autoplay-batch.ts (a seeded whole-game measurement, run by hand)
 *
 * Plays whole games headlessly with the real milestone planner
 * (runAutoplay) from a fresh world per seed, and reports what py-exodus's
 * published Full Autoplay numbers measure: win rate and median
 * moves-to-win (its standard party: Thief/Fighter/Cleric/Wizard, 484/500
 * wins, median ~70,300 steps). Each run is bounded by moves and wall time
 * so a stall reports instead of hanging, and is deterministic per seed.
 *
 * The party is the fresh default roster with member 1 (Ranger) made the
 * standard Fighter, explicit stats, starting arms a fresh party could
 * carry, and auto-journey + auto-combat on. Turn hooks are Game-faithful
 * (attackMonster, bombTrap, showBall, and a goWhirlpool copying game.ts's
 * map change). The IO never runs dry: unscripted prompts get a benign
 * answer (pass / first option) and a wait bound throws instead of hanging.
 * Outcome taxonomy (RunOutcome.end): won | dead | failed (planner gave
 * up) | stopped | stalled (moves/wall bound, or a Stall thrown from a
 * prompt the moves check cannot reach; a bound-fired 'stopped' is
 * re-labelled 'stalled' in playSeed) | crash (any other throw).
 *
 *   node --import ./tools/node-ts.mjs tools/sim/autoplay-batch.ts [seeds=10] [seed=1] [maxMoves=400000] [maxMs=180000] [log]
 *   (or npm run autoplay-batch -- seeds=10 seed=1)
 */

import { newWorld, FakeIO, makeHooks } from '../../tests/helpers.ts';
import type { World, Tombstone, ResurrectionReserveMode } from '../../src/game/world.ts';
import {
  aggregateTombstones,
  aggregateAreaDanger,
  inventorySummary,
  aggregateInventoryDiagnostics,
  aggregateStalls,
  recordStall,
  type StallRecord,
} from '../../src/game/world.ts';
import { Location } from '../../src/game/party.ts';
import { MapValue } from '../../src/game/tiles.ts';
import { MapId, type GameResources } from '../../src/data/resources.ts';
import { Key, type MenuOption } from '../../src/game/io.ts';
import { runAutoplay, nextAutoplayGoal } from '../../src/game/autoplay.ts';
import { buyHorsesAtEmporium } from '../../src/game/autojourney.ts';
import { assertNoCheats } from '../../src/game/cheats.ts';
import { attackMonster } from '../../src/game/combat.ts';
import { PartyShape } from '../../src/game/commands.ts';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTombstonesFile, readTombstonesFile, writeTombstonesFile, type CohortOutcome } from './tombstones-file.ts';
import type { TurnHooks } from '../../src/game/turn.ts';

const args = process.argv.slice(2).filter((a) => a !== '--');
const arg = (name: string): string | undefined => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const SEEDS = Number(arg('seeds') ?? 10);
const FIRST = Number(arg('seed') ?? 1);
const MAX_MOVES = Number(arg('maxMoves') ?? 400_000);
const MAX_MS = Number(arg('maxMs') ?? 180_000);
const LOG = args.includes('log');
/**
 * Diagnostic cheat mode: `--cheats oneHit,infiniteGold,noHurt,fullMp,supplies,noFight`
 * (or cheats=...). Output is labelled DIAGNOSTIC and assertNoCheats is bypassed
 * ONLY here; a normal batch still asserts clean. Never present as a legit win.
 */
const CHEAT_NAMES = ['oneHit', 'infiniteGold', 'noHurt', 'fullMp', 'supplies', 'noFight'] as const;
const cheatsArg = arg('cheats') ?? (args.includes('--cheats') ? args[args.indexOf('--cheats') + 1] : undefined);
const DIAGNOSTIC_CHEATS: string[] = cheatsArg
  ? cheatsArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : [];
for (const name of DIAGNOSTIC_CHEATS) {
  if (!(CHEAT_NAMES as readonly string[]).includes(name)) {
    console.log(`error: unknown diagnostic cheat '${name}' (known: ${CHEAT_NAMES.join(', ')})`);
    process.exit(2);
  }
}
const DIAGNOSTIC = DIAGNOSTIC_CHEATS.length > 0;
/** Faithful decisions (--faithful): planners judge raw mana/shadow gold; resources never empty. */
const FAITHFUL = args.includes('--faithful') || arg('faithful') !== undefined;
if (DIAGNOSTIC)
  console.log(
    `DIAGNOSTIC RUN (cheats on: ${DIAGNOSTIC_CHEATS.join(', ')}${FAITHFUL ? '; faithful decisions' : ''}) — results are NOT legitimate wins`,
  );
/** Horse A/B (--horses): cheat-fund a one-time emporium purchase, then run
 * uncheated. DIAGNOSTIC — never a legit win or legit horse endorsement;
 * the 800gp cost is excluded from gold counters and restored at purchase. */
const HORSES = args.includes('--horses');
if (HORSES)
  console.log(
    'DIAGNOSTIC RUN (horses cheat-funded once at the emporium, then infinite gold off) — results are NOT legitimate wins/horse endorsements',
  );

/** Thrown when a run exceeds its moves bound inside a prompt combat never checks. */
class Stall extends Error {}

/** A FakeIO that cannot run dry or grow without bound over a whole game. */
class BatchIO extends FakeIO {
  waits = 0;
  /** Combat member-turn headers printed (round counter for fight traces; the capped output buffer cannot be sliced reliably). */
  playerHeaders = 0;
  constructor(
    private readonly boundWorld: World,
    private readonly res: GameResources,
  ) {
    super(res);
  }
  private note(): void {
    if (this.boundWorld.party.moves > MAX_MOVES) throw new Stall(`moves bound ${MAX_MOVES} exceeded`);
    if (++this.waits > 150_000) throw new Stall('wait bound exceeded');
  }
  override print(text: string): void {
    this.playerHeaders += text.split('----PLAYER-').length - 1;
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

function hooks(world: World, io: BatchIO, trace: string[]): TurnHooks {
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
      const out0 = io.playerHeaders;
      const res0 = world.resurrecting;
      const r = await attackMonster(world, io, i, true);
      // A wipe mid-combat resurrects inside checkAllDead (before/after both
      // alive): detect it via the resurrecting transition instead.
      const wiped = !res0 && world.resurrecting;
      const deaths = wiped
        ? [0, 1, 2, 3].filter((m) => before[m].alive)
        : [0, 1, 2, 3].filter((m) => before[m].alive && !world.memberAlive(m));
      const rounds = Math.round((io.playerHeaders - out0) / Math.max(1, before.filter((b) => b.alive).length));
      const enteredFull = world.cheats.noHurt && before.every((b) => !b.alive || b.hp >= b.max);
      const line =
        `fight shape${shape} v${variant} loc${world.party.location} moves${moves0} rounds~${rounds} ` +
        `pre[${before.map((b) => `${b.cls}${b.hp}/${b.max}m${b.mana}`).join(' ')}] deaths[${deaths.join(',')}]${wiped ? ' WIPE' : ''}${enteredFull ? ' [noHurt: entered full]' : ''}`;
      trace.push(line);
      if (LOG) console.log(`  trace: ${line}`);
      return r;
    },
  });
}

/** Ruleset (--rules story|modern|classic, default modern): the same
 * assignments as menu.ts chooseRules, labelled in the output. clean-batch
 * baselines before this flag ran on World defaults (Modern values except
 * the turn timer, which batch IO never times out on). */
const RULES = arg('rules') ?? (args.includes('--rules') ? args[args.indexOf('--rules') + 1] : undefined) ?? 'modern';
if (RULES !== 'story' && RULES !== 'modern' && RULES !== 'classic') {
  console.log(`error: unknown --rules '${RULES}' (known: story, modern, classic)`);
  process.exit(2);
}
console.log(`rules: ${RULES}`);
/** Resurrection reserve (--reserve auto|off|<gp>, default off = the World session default). */
const RESERVE_ARG = arg('reserve') ?? (args.includes('--reserve') ? args[args.indexOf('--reserve') + 1] : undefined) ?? 'off';
const RESERVE_MODE: ResurrectionReserveMode | 'invalid' =
  RESERVE_ARG === 'auto' || RESERVE_ARG === 'off' ? RESERVE_ARG : /^\d+$/.test(RESERVE_ARG) ? Number(RESERVE_ARG) : 'invalid';
if (RESERVE_MODE === 'invalid') {
  console.log(`error: unknown --reserve '${RESERVE_ARG}' (known: auto, off, <gp>)`);
  process.exit(2);
}
const RESERVE: ResurrectionReserveMode = RESERVE_MODE;
if (RESERVE !== 'off') console.log(`reserve: ${RESERVE}`);
function applyRules(world: World, rules: string): void {
  world.poisonKills = rules === 'classic';
  world.starvation = rules === 'classic' ? 'classic' : rules === 'modern' ? 'mild' : 'none';
  world.balancedXp = rules !== 'classic';
  world.timer = rules === 'classic' ? 'fast' : rules === 'modern' ? 'slow' : 'off';
  world.shipHelp = rules !== 'classic';
  world.rules = rules === 'classic' ? 'classic' : rules === 'modern' ? 'modern' : 'story';
  world.party.rulesPending = false;
}

/** Party variant: standard T/F/C/W (headline) or the Codex all-healer diagnostic. */
const PARTY = arg('party') ?? (args.includes('--party') ? args[args.indexOf('--party') + 1] : undefined) ?? 'standard';
if (PARTY !== 'standard' && PARTY !== 'allhealer') {
  console.log(`error: unknown --party '${PARTY}' (known: standard, allhealer)`);
  process.exit(2);
}
console.log(`party: ${PARTY}${PARTY === 'allhealer' ? ' [DIAGNOSTIC variant — standard party remains the headline metric]' : ''}`);

/** The standard party: Thief / Fighter / Cleric / Wizard, fresh level 1, explicit stats and arms.
 * The all-healer variant (Codex walkthrough's "even better party", summarised
 * in our own words): Cleric / Illusionist / Paladin / Ranger, everyone at
 * WIS 20 so every member can cast Sanctu (cost 10) from the start under this
 * port's mana caps (C 20, I 10, P 10, R 10 with INT 20). Diagnostic only. */
function standardParty(world: World): void {
  const specs =
    PARTY === 'allhealer'
      ? [
          { cls: 'C', stats: [10, 10, 5, 20], weapon: 2, armour: 2 },
          { cls: 'I', stats: [5, 25, 10, 20], weapon: 1, armour: 1 },
          { cls: 'P', stats: [25, 10, 5, 20], weapon: 6, armour: 3 },
          { cls: 'R', stats: [10, 20, 20, 20], weapon: 5, armour: 2 },
        ]
      : [
          { cls: 'T', stats: [15, 25, 5, 5], weapon: 1, armour: 2 },
          { cls: 'F', stats: [25, 10, 5, 10], weapon: 6, armour: 3 },
          { cls: 'C', stats: [10, 10, 5, 25], weapon: 2, armour: 2 },
          { cls: 'W', stats: [10, 10, 25, 5], weapon: 1, armour: 1 },
        ];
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

interface RunOutcome {
  seed: number;
  end: 'won' | 'stopped' | 'dead' | 'failed' | 'stalled' | 'crash';
  moves: number;
  ms: number;
  goals: string[];
  detail: string;
  tail: string;
  trace: string[];
  tombstones: Tombstone[];
  stalls: StallRecord[];
  areaStats: Record<string, { moves: number; fights: number; deaths: number }>;
  amplifiedCasts: number;
  amplifiedPurchases: number;
  horses: string;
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

const snapshot = (world: World): string => {
  const alive = [0, 1, 2, 3].filter((m) => world.memberAlive(m)).length;
  const marks = [0, 1, 2, 3].map((m) => world.member(m).marks.toString(16)).join('/');
  const hp = [0, 1, 2, 3].map((m) => `${world.member(m).status}${world.member(m).hitPoints}/${world.member(m).maxHitPoints}`).join(' ');
  return `map ${world.current.id} loc ${world.party.location} at ${world.x},${world.y} shape ${world.party.shape.toString(16)} gold ${world.party.gold} food ${world.party.food} alive ${alive} hp[${hp}] marks ${marks} goal ${nextAutoplayGoal(world)}`;
};

async function playSeed(seed: number): Promise<RunOutcome> {
  const world = newWorld(seed);
  standardParty(world);
  applyRules(world, RULES);
  world.resurrectionReserveMode = RESERVE;
  if (FAITHFUL) world.cheatFaithfulDecisions = true;
  if (DIAGNOSTIC) {
    for (const name of DIAGNOSTIC_CHEATS) {
      if (name === 'infiniteGold') world.setInfiniteGold(true);
      else world.cheats[name as (typeof CHEAT_NAMES)[number]] = true;
    }
  } else {
    assertNoCheats(world);
  }
  const io = new BatchIO(world, world.resources);
  const trace: string[] = [];
  const seedHooks = hooks(world, io, trace);
  let horseMounted = false;
  if (HORSES) {
    horseMounted = await buyHorsesAtEmporium(world, io, seedHooks);
    if (!DIAGNOSTIC) assertNoCheats(world); // post-purchase state must be clean
  }
  const xpAtStart = [0, 1, 2, 3].reduce((s, m) => s + world.member(m).bytes[30] * 100 + world.member(m).bytes[31], 0);
  const levelsAtStart = [0, 1, 2, 3].reduce((s, m) => s + (world.party.memberSlot(m) >= 0 ? world.member(m).level : 0), 0);
  const started = Date.now();
  const shouldStop = () => world.party.moves > MAX_MOVES || Date.now() - started > MAX_MS;
  let end: RunOutcome['end'];
  let goals: string[] = [];
  let detail: string;
  try {
    const r = await runAutoplay(world, io, seedHooks, {
      horses: HORSES || undefined,
      resurrectionReserve: RESERVE,
      shouldStop,
      onProgress: (line) => {
        trace.push(line);
        if (LOG) console.log(`  trace: ${line}`);
      },
    });
    goals = r.goals;
    end = r.outcome === 'won' ? 'won' : r.outcome;
    if (end === 'stopped' && shouldStop()) end = 'stalled';
    detail = `last goal ${r.goals.at(-1) ?? '(prepare)'}`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    end = e instanceof Stall || msg.startsWith('moves bound') ? 'stalled' : 'crash';
    detail = msg.split('\n')[0];
  }
  if (end === 'stalled' && !world.stallLog.some((s) => s.reason.startsWith('batch:')))
    recordStall(world, detail.startsWith('moves bound') ? 'batch:moves-bound' : 'batch:wait-bound', nextAutoplayGoal(world));
  return {
    seed,
    end,
    moves: world.party.moves,
    ms: Date.now() - started,
    goals,
    detail: `${detail}; ${snapshot(world)}${end === 'stalled' || end === 'failed' ? ` ${inventorySummary(world)}` : ''}`,
    tail: io.output.slice(-1200),
    trace,
    tombstones: [...world.deathLog],
    stalls: [...world.stallLog],
    areaStats: Object.fromEntries(Object.entries(world.areaStats).map(([k, v]) => [k, { ...v }])),
    horses: horseMounted ? (world.party.shape === PartyShape.Horse ? 'mounted' : 'bought') : 'none',
    amplifiedCasts: world.cheatAmplifiedCasts,
    amplifiedPurchases: world.party.amplifiedPurchases,
    lifetime: {
      taken: world.memberStats.reduce((s, m) => s + m.damageTaken, 0),
      healed: world.memberStats.reduce((s, m) => s + m.damageHealed, 0),
      dealt: world.memberStats.reduce((s, m) => s + m.damageDealt, 0),
      kills: world.memberStats.reduce((s, m) => s + m.kills, 0),
      goldEarned: world.party.goldEarned,
      goldSpent: world.party.goldSpent,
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

const started = Date.now();
const outcomes: RunOutcome[] = [];
// Canonical tombstones file (web/tools/sim/tombstone-archive/tombstones.json):
// rewritten atomically after EVERY seed (complete=false) and finalized at
// the end (complete=true, history appended). Diagnostic/faithful/horse runs
// skip the canonical file unless --tombstones <path> is explicit.
const scriptDir = dirname(fileURLToPath(import.meta.url));
const tombstonesExplicit = arg('tombstones') ?? (args.includes('--tombstones') ? args[args.indexOf('--tombstones') + 1] : undefined);
const tombstonesPath = tombstonesExplicit ?? join(scriptDir, 'tombstone-archive', 'tombstones.json');
const tombstonesSkip = args.includes('--no-tombstones-file') || ((DIAGNOSTIC || FAITHFUL || HORSES) && !tombstonesExplicit);
const tombstonesLabel =
  arg('archive-label') ??
  (args.includes('--archive-label') ? args[args.indexOf('--archive-label') + 1] : undefined) ??
  (HORSES ? 'horses-diag' : DIAGNOSTIC_CHEATS.length ? `diag-${DIAGNOSTIC_CHEATS.join('-')}` : 'clean');
if (!/^[a-z0-9][a-z0-9-]*$/.test(tombstonesLabel)) {
  console.log(`error: bad --archive-label '${tombstonesLabel}' (lowercase letters, digits, dashes)`);
  process.exit(2);
}
const gitOut = (cmd: string): string => {
  try {
    return execSync(cmd, { cwd: join(scriptDir, '..', '..', '..'), encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};
const tombstonesHead = {
  commit: gitOut('git status --porcelain') ? 'dirty' : gitOut('git rev-parse --short HEAD') || 'nogit',
  branch: gitOut('git branch --show-current') || 'nogit',
};
let tombstonesExisting = tombstonesSkip ? null : readTombstonesFile(tombstonesPath);
const writeTombstonesLive = (complete: boolean): void => {
  if (tombstonesSkip) return;
  try {
    const file = buildTombstonesFile({
      existing: tombstonesExisting,
      head: tombstonesHead,
      run: {
        label: tombstonesLabel,
        seeds: Array.from({ length: SEEDS }, (_, i) => FIRST + i),
        rules: RULES,
        cheats: [...DIAGNOSTIC_CHEATS],
        reserveMode: RESERVE,
        party: PARTY,
        complete,
        seedsCompleted: outcomes.length,
      },
      outcomes: outcomes.map(
        (o): CohortOutcome => ({
          seed: o.seed,
          end: o.end,
          moves: o.moves,
          goals: o.goals,
          tombstones: o.tombstones,
          stalls: o.stalls,
          areaStats: o.areaStats,
          lifetime: o.lifetime,
          efficiency: o.efficiency,
        }),
      ),
    });
    writeTombstonesFile(tombstonesPath, file);
    if (complete) tombstonesExisting = file;
  } catch (e) {
    console.log(`tombstones file write failed (continuing): ${e instanceof Error ? e.message : String(e)}`);
  }
};
if (tombstonesSkip) console.log('tombstones file: skipped (--no-tombstones-file or diagnostic run without --tombstones)');
for (let i = 0; i < SEEDS; i++) {
  const o = await playSeed(FIRST + i);
  outcomes.push(o);
  writeTombstonesLive(false); // mid-run snapshot: watch deaths accumulate in tombstones.json
  console.log(
    `seed ${o.seed}: ${o.end} moves ${o.moves} ${(o.ms / 1000).toFixed(1)}s goals [${o.goals.join(',')}] ${o.detail}` +
      (DIAGNOSTIC ? ` amplified: casts ${o.amplifiedCasts}, purchases ${o.amplifiedPurchases}` : '') +
      ` dmg taken/healed/dealt ${o.lifetime.taken}/${o.lifetime.healed}/${o.lifetime.dealt} gold +${o.lifetime.goldEarned}/-${o.lifetime.goldSpent} ` +
      `eff fights${o.efficiency.fights} rounds${o.efficiency.rounds} kills${o.lifetime.kills} xp${o.efficiency.xpGained} ` +
      `taken/kill${o.lifetime.kills ? (o.lifetime.taken / o.lifetime.kills).toFixed(1) : '-'} healed/taken${o.lifetime.taken ? Math.round((o.lifetime.healed * 100) / o.lifetime.taken) : 0}% ` +
      `overhead${o.efficiency.journey.planned ? (o.efficiency.journey.steps / o.efficiency.journey.planned).toFixed(2) : '-'} goldnet${o.lifetime.goldEarned - o.lifetime.goldSpent} viol${o.efficiency.reserveViolations}` +
      (HORSES ? ` horses:${o.horses}` : '') +
      (RESERVE !== 'off' ? ` reserve:${RESERVE}` : ''),
  );
  if (o.end === 'dead' || o.end === 'failed') {
    for (const t of o.tombstones)
      console.log(
        `  tombstone seed${o.seed} ${t.name} — ${t.cause} (killer: ${t.killer}; ${t.accomplishment}) age ${t.ageMoves} ${t.place}${t.cheatsActive.length ? ` [cheats: ${t.cheatsActive.join(', ')}]` : ''}${t.inventory ? ` inv: ${t.inventory.equippedWeapon}/${t.inventory.equippedArmour} bag[${t.inventory.bagWeapons.reduce((a, b) => a + b, 0) + t.inventory.bagArmour.reduce((a, b) => a + b, 0)} items] torch${t.inventory.supplies.torches} food${Math.floor(t.inventory.supplies.foodHundredths / 100)}` : ''}`,
      );
  }
  for (const s of o.stalls)
    console.log(
      `  stall seed${o.seed} ${s.reason} goal=${s.goal ?? '-'} ${s.place} (${s.areaKey}) @${s.x},${s.y} moves ${s.movesAtStall} inv gold${s.inventory.supplies.gold} food${Math.floor(s.inventory.supplies.foodHundredths / 100)} torches${s.inventory.supplies.torches}${s.cheatsActive.length ? ` [cheats: ${s.cheatsActive.join(', ')}]` : ''}`,
    );
  if (LOG && o.end !== 'won') {
    if (o.trace.length)
      console.log(`  trace (last ${Math.min(o.trace.length, 60)}):\n${o.trace.slice(-60).join('\n').replace(/^/gm, '    | ')}`);
    console.log(`  tail:\n${o.tail.replace(/^/gm, '    | ')}`);
  }
}
const wins = outcomes.filter((o) => o.end === 'won');
const winMoves = wins.map((o) => o.moves).sort((a, b) => a - b);
const median = winMoves.length ? winMoves[Math.floor(winMoves.length / 2)] : 0;
console.log(
  `\n${SEEDS} seeds in ${((Date.now() - started) / 1000).toFixed(1)}s: ${wins.length}/${SEEDS} won` +
    (DIAGNOSTIC ? ' [DIAGNOSTIC — cheats on, not legitimate wins]' : '') +
    (wins.length ? `, median moves-to-win ${median}` : '') +
    ` (${['dead', 'failed', 'stalled', 'crash'].map((e) => `${outcomes.filter((o) => o.end === e).length} ${e}`).join(', ')})`,
);
const failed = outcomes.filter((o) => o.end !== 'won');
if (failed.length) {
  console.log('failures by last goal:');
  const byGoal = new Map<string, number[]>();
  for (const o of failed) {
    const g = o.goals.at(-1) ?? 'prepare';
    byGoal.set(g, [...(byGoal.get(g) ?? []), o.seed]);
  }
  for (const [g, seeds] of byGoal) console.log(`  ${g}: ${seeds.length} (seeds ${seeds.join(',')})`);
}
// Tombstone aggregate: the "how far are we getting, and what kills us" view.
{
  const all = outcomes.flatMap((o) => o.tombstones.map((t) => ({ seed: o.seed, ...t })));
  if (all.length) {
    const agg = aggregateTombstones(all);
    console.log(`tombstones: ${agg.total} deaths, average age ${agg.avgAgeMoves} moves`);
    console.log('  by killer:');
    for (const [k, seeds] of [...agg.byKiller.entries()].sort((a, b) => b[1].length - a[1].length))
      console.log(`    ${k}: ${seeds.length} (seeds ${[...new Set(seeds)].join(',')})`);
    console.log('  by cause:');
    for (const [c, seeds] of [...agg.byCause.entries()].sort((a, b) => b[1].length - a[1].length))
      console.log(`    ${c}: ${seeds.length} (seeds ${[...new Set(seeds)].join(',')})`);
    console.log('  by place:');
    for (const [pl, n] of [...agg.byPlace.entries()].sort((a, b) => b[1] - a[1])) console.log(`    ${pl}: ${n}`);
    {
      const diag = aggregateInventoryDiagnostics(all);
      if (diag.withInventory)
        console.log(
          `inventory diagnostics (${diag.withInventory} tombstones w/ snapshot): torches0 ${diag.zeroTorches} (in dungeon ${diag.zeroTorchesInDungeon}), ` +
            `starvation-with-food ${diag.starvationWithFood}, better-in-bag unequipped weapon ${diag.betterWeaponUnequipped}/armour ${diag.betterArmourUnequipped}, dagger-dry ${diag.daggerDry}`,
        );
    }
  }
  {
    const allT = outcomes.flatMap((o) => o.tombstones);
    const firsts = allT.filter((t) => t.lifeNumber === 1).length;
    const repeats = allT.length - firsts;
    const revivals = allT.reduce((s, t) => s + t.revivedCount, 0);
    console.log(`lives: ${firsts} first deaths, ${repeats} repeat deaths, ${revivals} revivals observed`);
    {
      const lt = outcomes.reduce(
        (s, o) => ({
          taken: s.taken + o.lifetime.taken,
          healed: s.healed + o.lifetime.healed,
          dealt: s.dealt + o.lifetime.dealt,
          kills: s.kills + o.lifetime.kills,
          goldEarned: s.goldEarned + o.lifetime.goldEarned,
          goldSpent: s.goldSpent + o.lifetime.goldSpent,
        }),
        { taken: 0, healed: 0, dealt: 0, kills: 0, goldEarned: 0, goldSpent: 0 },
      );
      console.log(
        `lifetime totals: taken ${lt.taken}, healed ${lt.healed}, dealt ${lt.dealt}, kills ${lt.kills}, gold earned ${lt.goldEarned} spent ${lt.goldSpent}`,
      );
    }
    const danger = aggregateAreaDanger(
      outcomes.map((o) => ({ seed: o.seed, tombstones: o.tombstones, stalls: o.stalls, areaStats: o.areaStats })),
    );
    const cheatDeaths = danger.reduce((s, r) => s + r.cheatDeaths, 0);
    console.log(`danger by area (clean deaths only${cheatDeaths ? `; ${cheatDeaths} cheat-assisted deaths excluded` : ''}):`);
    for (const r of danger) {
      console.log(
        `  ${r.areaKey}: ${r.deaths} deaths (${r.moves} moves, ${r.fights} fights) ` +
          `${r.deathsPer1000Moves.toFixed(2)}/1000 moves, ${r.deathsPer100Fights.toFixed(1)}/100 fights, avg age ${r.avgAgeMoves}` +
          `${r.cheatDeaths ? ` (+${r.cheatDeaths} cheat deaths excluded)` : ''}${r.smallN ? ' (small n)' : ''}` +
          `, stalls ${r.stalls} (${r.stallsPer1000Moves.toFixed(2)}/1000 moves${r.cheatStalls ? `, +${r.cheatStalls} cheat stalls excluded` : ''})`,
      );
      if (r.deaths >= 10) {
        for (const [band, b] of Object.entries(r.bands)) {
          if (b.deaths >= 3) console.log(`    lv ${band}: ${b.deaths} deaths, avg age ${b.avgAgeMoves}`);
        }
      }
    }
  }
  {
    const st = aggregateStalls(outcomes.flatMap((o) => o.stalls));
    if (st.total)
      console.log(
        `stalls: ${st.total} (${st.clean} clean, ${st.cheat} cheat-assisted) by reason: ` +
          [...st.byReason.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([r, n]) => `${r} ${n}`)
            .join(', '),
      );
  }
  {
    const tot = outcomes.reduce(
      (s, o) => ({
        fights: s.fights + o.efficiency.fights,
        rounds: s.rounds + o.efficiency.rounds,
        xp: s.xp + o.efficiency.xpGained,
        levels: s.levels + o.efficiency.levelsGained,
        steps: s.steps + o.efficiency.journey.steps,
        planned: s.planned + o.efficiency.journey.planned,
        passes: s.passes + o.efficiency.journey.passes,
        asides: s.asides + o.efficiency.journey.asides,
        noProgress: s.noProgress + o.efficiency.journey.noProgress,
        violations: s.violations + o.efficiency.reserveViolations,
      }),
      { fights: 0, rounds: 0, xp: 0, levels: 0, steps: 0, planned: 0, passes: 0, asides: 0, noProgress: 0, violations: 0 },
    );
    const ltAll = outcomes.reduce(
      (s, o) => ({ taken: s.taken + o.lifetime.taken, healed: s.healed + o.lifetime.healed, kills: s.kills + o.lifetime.kills }),
      { taken: 0, healed: 0, kills: 0 },
    );
    console.log(
      `efficiency totals: ${tot.fights} fights, ${tot.rounds} rounds, ${ltAll.kills} kills, xp ${tot.xp} ` +
        `(${tot.fights ? (tot.xp / tot.fights).toFixed(1) : '-'} xp/fight, ${tot.levels ? (tot.fights / tot.levels).toFixed(1) : '-'} fights/level) ` +
        `taken/kill ${ltAll.kills ? (ltAll.taken / ltAll.kills).toFixed(1) : '-'}, healed/taken ${ltAll.taken ? Math.round((ltAll.healed * 100) / ltAll.taken) : 0}%, ` +
        `travel steps ${tot.steps} / planned ${tot.planned} (overhead ${tot.planned ? (tot.steps / tot.planned).toFixed(2) : '-'}, no-progress ${tot.passes + tot.asides + tot.noProgress}), reserve violations ${tot.violations}`,
    );
    const byLeg = new Map<string, { ratios: number[]; excess: number }>();
    for (const o of outcomes)
      for (const s of o.efficiency.legOverheads) {
        const e = byLeg.get(s.name) ?? { ratios: [], excess: 0 };
        e.ratios.push(s.actual / s.planned);
        e.excess += s.actual - s.planned;
        byLeg.set(s.name, e);
      }
    const median = (xs: number[]) => {
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    };
    console.log('  median travel overhead by goal:');
    for (const [name, e] of [...byLeg.entries()].sort((a, b) => median(b[1].ratios) - median(a[1].ratios)))
      console.log(`    ${name}: ${median(e.ratios).toFixed(2)} (n=${e.ratios.length}, excess ${e.excess} steps)`);
  }
  const ORDER = ['kings', 'exotics', 'ambrosia', 'marks', 'serpent', 'exodus'];
  const deepest = new Map<string, number>();
  for (const o of outcomes) {
    let d = -1;
    for (const g of o.goals) d = Math.max(d, ORDER.indexOf(g));
    if (o.end === 'won') d = Math.max(d, ORDER.length - 1);
    const key = d >= 0 ? ORDER[d] : 'prepare';
    deepest.set(key, (deepest.get(key) ?? 0) + 1);
  }
  console.log(
    `deepest goal reached: ${
      ORDER.filter((g) => deepest.has(g))
        .map((g) => `${g} ${deepest.get(g)}`)
        .join(', ') || 'none'
    }${deepest.has('prepare') ? `, prepare ${deepest.get('prepare')}` : ''}`,
  );
}
if (outcomes.some((o) => o.end === 'stalled'))
  console.log(
    `STALL GATE: ${outcomes.filter((o) => o.end === 'stalled').length} stalled seed(s) in this cohort — a slice is not done until triaged (fix or evidenced candidate, see tombstone-archive/README.md)`,
  );
// Finalize the canonical tombstones file (history entry appended there).
writeTombstonesLive(true);
if (!tombstonesSkip) console.log(`tombstones file: ${tombstonesPath} (complete)`);
process.exitCode = failed.length ? 1 : 0;
