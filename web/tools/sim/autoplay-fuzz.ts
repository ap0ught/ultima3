/**
 * autoplay-fuzz.ts (a stall-hunting stress test, run by hand)
 *
 * The drivers played headlessly against progress, not just crashes. Each
 * seed runs the same legs through the REAL drivers (no random keys):
 *   - wind: endTurn rolls a new wind (the doWind dead-code trap)
 *   - journey: a short foot trip arrives within a moves bound
 *   - door: a keyless locked door gives up instead of bumping forever
 *   - dungeon: the synthetic mark run brands, loots and climbs out
 *   - town: the synthetic town routine sells, heals, stocks, upgrades
 *   - dig: both exotic sites pay out from beside them
 *   - whirlpool: a stubbed crossing flips the map
 *   - fight: a headless combat ends in victory with XP gained
 * A leg that exceeds its moves bound or its wall-clock timeout, or that
 * returns the wrong outcome, is reported as broken/endless with the seed
 * and leg that replay it. Progress (moves/XP/gold deltas) is asserted, so
 * a driver that walks forever without arriving cannot pass.
 * 'broken' = finished (or gave up at its bound) with the wrong outcome or
 * progress; 'endless' = the 90s leg timeout fired, i.e. no answer at all;
 * 'crash' = any other throw. Wrong answer vs no answer is the diagnosis.
 * Each leg runs in its own child process (the same script with leg=<name>
 * seed=<n>): a timeout SIGKILLs the child, because an unbounded driver
 * spinning on immediately-resolved FakeIO waits can starve the timer and
 * would otherwise hang the rest of the matrix.
 *
 *   node --import ./tools/node-ts.mjs tools/sim/autoplay-fuzz.ts [seeds=5] [seed=1] [log]
 *   (or npm run autoplay-fuzz -- seeds=5 seed=1 log)
 */

import { newWorld, FakeIO, makeHooks } from '../../tests/helpers.ts';
import type { World } from '../../src/game/world.ts';
import { DungeonCell } from '../../src/game/world.ts';
import { MapValue } from '../../src/game/tiles.ts';
import { Location } from '../../src/game/party.ts';
import { MapId } from '../../src/data/resources.ts';
import { journeyTo, townRoutine } from '../../src/game/autojourney.ts';
import { runAutoDungeon } from '../../src/game/autodungeon.ts';
import { digAtSite } from '../../src/game/autoplay.ts';
import { endTurn } from '../../src/game/turn.ts';
import { UnseenIO, trialWorld } from '../../src/game/quickFights.ts';
import { combat } from '../../src/game/combat.ts';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2).filter((a) => a !== '--');
const arg = (name: string): string | undefined => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const SEEDS = Number(arg('seeds') ?? 5);
const FIRST = Number(arg('seed') ?? 1);
const LOG = args.includes('log');

/** A leg that neither finishes nor fails within this long is a stall, not a slow test. */
const LEG_TIMEOUT_MS = 90_000;

function withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`leg timeout after ${LEG_TIMEOUT_MS}ms (possible stall): ${label}`)), LEG_TIMEOUT_MS);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer!));
}

const hooks = makeHooks;

function strong(world: World): void {
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[28] = 0x01;
    p.bytes[29] = 0x90;
    p.hitPoints = 400;
    p.bytes[48] = 6;
    p.bytes[40] = 4;
    p.status = 'G';
  }
  world.autoJourney = true;
  world.autoCombat = true;
}

interface LegOutcome {
  leg: string;
  seed: number;
  end: 'ok' | 'broken' | 'endless' | 'crash';
  detail?: string;
  steps?: number;
  tail?: string;
}

const snapshot = (world: World): string =>
  `map ${world.current.id}, location ${world.party.location}, at ${world.x},${world.y}, shape ${world.party.shape.toString(16)}, moves ${world.party.moves}`;

async function legWind(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.windDirection = 0;
  world.windTimer = 0;
  const io = new FakeIO(world.resources);
  try {
    await withTimeout(endTurn(world, io, hooks(world, io)), `wind seed=${seed}`);
  } catch (e) {
    return {
      leg: 'wind',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: String(e),
      tail: io.output.slice(-400),
    };
  }
  if (world.windTimer !== 32 || world.windDirection === 0)
    return {
      leg: 'wind',
      seed,
      end: 'broken',
      detail: `doWind never ran: timer=${world.windTimer} direction=${world.windDirection}`,
      tail: io.output.slice(-400),
    };
  return { leg: 'wind', seed, end: 'ok', steps: 1 };
}

async function legJourney(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
  world.x = 10;
  world.y = 10;
  strong(world);
  const io = new FakeIO(world.resources);
  const before = world.party.moves;
  try {
    const r = await withTimeout(journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io), { maxSteps: 200 }), `journey seed=${seed}`);
    const steps = world.party.moves - before;
    if (r !== 'arrived')
      return { leg: 'journey', seed, end: 'broken', detail: `result ${r} at ${snapshot(world)}`, steps, tail: io.output.slice(-400) };
    if (steps > 40)
      return {
        leg: 'journey',
        seed,
        end: 'broken',
        detail: `3 squares took ${steps} moves (stall): ${snapshot(world)}`,
        steps,
        tail: io.output.slice(-400),
      };
    return { leg: 'journey', seed, end: 'ok', steps };
  } catch (e) {
    return {
      leg: 'journey',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: `${String(e)} at ${snapshot(world)}`,
      tail: io.output.slice(-400),
    };
  }
}

async function legDoor(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
  for (let y = 0; y < 64; y++) world.current.tiles[y * world.current.size + 5] = MapValue.Water;
  world.current.tiles[10 * world.current.size + 5] = MapValue.LetterI;
  world.party.keys = 0;
  world.x = 3;
  world.y = 10;
  strong(world);
  const io = new FakeIO(world.resources);
  const before = world.party.moves;
  try {
    // The door square itself: on the wrapping map anything beyond it is
    // reachable the long way round, so the bound is pinned at the door.
    const r = await withTimeout(journeyTo(world, io, { x: 5, y: 10 }, hooks(world, io), { maxSteps: 400 }), `door seed=${seed}`);
    const steps = world.party.moves - before;
    if (r !== 'unreachable')
      return {
        leg: 'door',
        seed,
        end: 'broken',
        detail: `keyless door gave ${r} (want unreachable) at ${snapshot(world)}`,
        steps,
        tail: io.output.slice(-400),
      };
    if (world.x !== 4 || world.y !== 10)
      return {
        leg: 'door',
        seed,
        end: 'broken',
        detail: `gave up at ${world.x},${world.y} (want 4,10)`,
        steps,
        tail: io.output.slice(-400),
      };
    return { leg: 'door', seed, end: 'ok', steps };
  } catch (e) {
    return {
      leg: 'door',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: `${String(e)} at ${snapshot(world)}`,
      tail: io.output.slice(-400),
    };
  }
}

/** The one-level synthetic dungeon from the autodungeon tests: ladder, chest on route, mark. */
function syntheticDungeon(world: World): void {
  world.enterDungeon(MapId.FirstDungeon);
  world.party.location = Location.Dungeon;
  world.dungeon.tiles.fill(DungeonCell.Wall);
  for (let y = 1; y <= 3; y++) for (let x = 1; x <= 6; x++) world.dungeon.tiles[y * 16 + x] = DungeonCell.Open;
  world.dungeon.tiles[1 * 16 + 1] = DungeonCell.LadderUp;
  world.dungeon.tiles[1 * 16 + 3] = DungeonCell.Chest;
  world.dungeon.tiles[2 * 16 + 5] = DungeonCell.Mark;
  world.dungeon.level = 0;
  world.dungeon.heading = 1;
  world.dungeon.torch = 0;
  world.x = 1;
  world.y = 1;
  world.party.gold = 100;
  world.party.torches = 3;
}

async function legDungeon(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  syntheticDungeon(world);
  strong(world);
  const io = new FakeIO(world.resources);
  const goldBefore = world.party.gold;
  try {
    const outcome = await withTimeout(runAutoDungeon(world, io, { mark: true, markAll: true }), `dungeon seed=${seed}`);
    if (outcome !== 'mark')
      return { leg: 'dungeon', seed, end: 'broken', detail: `outcome ${outcome} at ${snapshot(world)}`, tail: io.output.slice(-400) };
    const bit = 1 << ((5 & 3) + 4);
    if (![0, 1, 2, 3].every((m) => (world.member(m).marks & bit) !== 0))
      return {
        leg: 'dungeon',
        seed,
        end: 'broken',
        detail: `markAll left a member unbranded at ${snapshot(world)}`,
        tail: io.output.slice(-400),
      };
    if (world.party.gold <= goldBefore)
      return {
        leg: 'dungeon',
        seed,
        end: 'broken',
        detail: `chest never looted (gold ${goldBefore} -> ${world.party.gold})`,
        tail: io.output.slice(-400),
      };
    return { leg: 'dungeon', seed, end: 'ok' };
  } catch (e) {
    return {
      leg: 'dungeon',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: `${String(e)} at ${snapshot(world)}`,
      tail: io.output.slice(-400),
    };
  }
}

/** The synthetic five-counter town from the autojourney tests. */
function syntheticTown(world: World): void {
  world.enterMap(MapId.FirstTown);
  world.party.location = Location.Town;
  world.current.tiles.fill(MapValue.Water);
  world.monsters.bytes.fill(0);
  for (let y = 30; y <= 40; y++) for (let x = 0; x <= 15; x++) world.current.tiles[y * world.current.size + x] = MapValue.Grass;
  [33, 34, 35, 36, 37].forEach((y, i) => {
    world.current.tiles[y * world.current.size + 11] = MapValue.Wall2;
    world.current.tiles[y * world.current.size + 12] = MapValue.Merchant;
    world.monsters.setType(i, MapValue.Merchant);
    world.monsters.setPosition(i, 12, y);
    world.monsters.setHp(i, 0);
  });
  world.x = 5;
  world.y = 32;
}

async function legTown(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  syntheticTown(world);
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[23] = ['F', 'F', 'W', 'C'][m].charCodeAt(0);
    p.bytes[48] = [1, 1, 0, 2][m];
    p.bytes[40] = 1;
    p.status = 'G';
    p.hitPoints = p.maxHitPoints;
  }
  world.party.gold = 1000;
  world.party.food = 10;
  world.party.setWeapons(6, 3);
  strong(world);
  world.member(3).status = 'P'; // poisoned AFTER strong(): it resets statuses — the healer stage needs something to cure
  const io = new FakeIO(world.resources);
  const before = world.party.moves;
  try {
    const r = await withTimeout(townRoutine(world, io, hooks(world, io)), `town seed=${seed}`);
    const steps = world.party.moves - before;
    if (r.stopped)
      return {
        leg: 'town',
        seed,
        end: 'broken',
        detail: `routine stopped early: ${r.actions.join('; ')} at ${snapshot(world)}`,
        steps,
        tail: io.output.slice(-400),
      };
    for (const want of ['sold spare weapons', 'healer', 'guild supplies', 'bought food', 'auto-upgraded weapons'])
      if (!r.actions.includes(want))
        return {
          leg: 'town',
          seed,
          end: 'broken',
          detail: `missing stage "${want}" in [${r.actions.join('; ')}]`,
          steps,
          tail: io.output.slice(-400),
        };
    if (world.party.location !== Location.Town)
      return {
        leg: 'town',
        seed,
        end: 'broken',
        detail: `left town mid-routine at ${snapshot(world)}`,
        steps,
        tail: io.output.slice(-400),
      };
    return { leg: 'town', seed, end: 'ok', steps };
  } catch (e) {
    return {
      leg: 'town',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: `${String(e)} at ${snapshot(world)}`,
      tail: io.output.slice(-400),
    };
  }
}

async function legDig(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
  strong(world);
  const io = new FakeIO(world.resources);
  const state = {
    word: '',
    dirKey: '',
    cardLetter: '',
    memberOverride: null as number | null,
    shrine: false,
    shrineBudget: 0,
    ambrosiaCardsSeen: 0,
    ambrosiaNoProgress: 0,
  };
  try {
    world.x = 0x21;
    world.y = 0x03;
    const w = await withTimeout(digAtSite(world, io, hooks(world, io), {}, state, { x: 0x21, y: 0x03 }), `dig-weapon seed=${seed}`);
    world.x = 0x13;
    world.y = 0x2c;
    const a = await withTimeout(digAtSite(world, io, hooks(world, io), {}, state, { x: 0x13, y: 0x2c }), `dig-armour seed=${seed}`);
    if (w !== 'ok' || a !== 'ok')
      return { leg: 'dig', seed, end: 'broken', detail: `weapon ${w}, armour ${a} at ${snapshot(world)}`, tail: io.output.slice(-400) };
    if (world.party.gear(true, 15) !== 1 || world.party.gear(false, 7) !== 1)
      return {
        leg: 'dig',
        seed,
        end: 'broken',
        detail: `bag holds W${world.party.gear(true, 15)} A${world.party.gear(false, 7)} (want 1/1)`,
        tail: io.output.slice(-400),
      };
    return { leg: 'dig', seed, end: 'ok' };
  } catch (e) {
    return {
      leg: 'dig',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: `${String(e)} at ${snapshot(world)}`,
      tail: io.output.slice(-400),
    };
  }
}

async function legWhirlpool(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Water);
  world.monsters.bytes.fill(0);
  world.party.shape = 0x16;
  world.x = 9;
  world.y = 10;
  world.current.tiles[10 * world.current.size + 12] = MapValue.Whirlpool;
  strong(world);
  const io = new FakeIO(world.resources);
  const h = hooks(world, io);
  h.goWhirlpool = async () => {
    world.enterMap(421);
    world.party.location = Location.Ambrosia;
    world.party.shape = 0x7e;
    world.x = 32;
    world.y = 54;
  };
  try {
    const { sailWhirlpool } = await import('../../src/game/autojourney.ts');
    const r = await withTimeout(sailWhirlpool(world, io, h), `whirlpool seed=${seed}`);
    if (r !== 'arrived' || world.party.location !== Location.Ambrosia)
      return { leg: 'whirlpool', seed, end: 'broken', detail: `result ${r} at ${snapshot(world)}`, tail: io.output.slice(-400) };
    return { leg: 'whirlpool', seed, end: 'ok' };
  } catch (e) {
    return {
      leg: 'whirlpool',
      seed,
      end: e instanceof Error && e.message.startsWith('leg timeout') ? 'endless' : 'crash',
      detail: `${String(e)} at ${snapshot(world)}`,
      tail: io.output.slice(-400),
    };
  }
}

async function legFight(seed: number): Promise<LegOutcome> {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.x = world.y = 32;
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[48] = 6;
    p.bytes[28] = 0x01;
    p.bytes[29] = 0x90;
    p.hitPoints = 400;
    p.mana = 99;
    p.status = 'G';
  }
  const xpBefore = [0, 1, 2, 3].map((m) => world.member(m).bytes[30] * 100 + world.member(m).bytes[31]);
  const trial = trialWorld(world);
  const io = new UnseenIO(20_000);
  try {
    const outcome = await withTimeout(combat(trial, io, MapValue.Orc >> 1, 0), `fight seed=${seed}`);
    // A fight that ends in a stalemate can still have earned XP: only a
    // victory may be read as success, or the stall bound is invisible here.
    if (outcome !== 'victory') return { leg: 'fight', seed, end: 'broken', detail: `combat ended '${outcome}', not a victory`, tail: '' };
    const xp = [0, 1, 2, 3].map((m) => trial.member(m).bytes[30] * 100 + trial.member(m).bytes[31]);
    if (!xp.some((v, m) => v > xpBefore[m])) return { leg: 'fight', seed, end: 'broken', detail: 'victory without XP gain', tail: '' };
    return { leg: 'fight', seed, end: 'ok' };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === 'bound' || msg === 'asked')
      return { leg: 'fight', seed, end: 'broken', detail: `fight gave up (${msg}) — possible combat stall`, tail: '' };
    if (e instanceof Error && e.message.startsWith('leg timeout'))
      return { leg: 'fight', seed, end: 'endless', detail: e.message, tail: '' };
    return { leg: 'fight', seed, end: 'crash', detail: msg, tail: '' };
  }
}

const LEGS: { name: string; run: (seed: number) => Promise<LegOutcome> }[] = [
  { name: 'wind', run: legWind },
  { name: 'journey', run: legJourney },
  { name: 'door', run: legDoor },
  { name: 'dungeon', run: legDungeon },
  { name: 'town', run: legTown },
  { name: 'dig', run: legDig },
  { name: 'whirlpool', run: legWhirlpool },
  { name: 'fight', run: legFight },
];

/** A child prints its outcome on one marked line; the parent parses it back. */
const CHILD_MARKER = '__LEG_OUTCOME__';

/**
 * Run one leg in a child process and kill it at the timeout. FakeIO waits
 * resolve immediately, so a driver stuck in a microtask loop never lets the
 * in-process timer fire; SIGKILL is the only bound that holds there.
 */
function runLegIsolated(leg: { name: string; run: (seed: number) => Promise<LegOutcome> }, seed: number): Promise<LegOutcome> {
  const script = fileURLToPath(import.meta.url);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [...process.execArgv, script, `leg=${leg.name}`, `seed=${seed}`],
      { timeout: LEG_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const line = stdout
          .split('\n')
          .filter((l) => l.startsWith(CHILD_MARKER))
          .at(-1);
        if (line) {
          try {
            resolve(JSON.parse(line.slice(CHILD_MARKER.length)) as LegOutcome);
            return;
          } catch {
            /* malformed child output: reported as a crash below */
          }
        }
        const timedOut = !!err && (err as { killed?: boolean }).killed === true;
        resolve({
          leg: leg.name,
          seed,
          end: timedOut ? 'endless' : 'crash',
          detail: timedOut
            ? `leg timeout after ${LEG_TIMEOUT_MS}ms (possible stall): ${leg.name} seed=${seed}`
            : `child process gave no outcome: ${err?.message ?? 'unknown error'}; ${stderr.slice(-400)}`,
        });
      },
    );
  });
}

const LEG_ARG = arg('leg');
const SEED_ARG = arg('seed');
if (LEG_ARG !== undefined) {
  // Child mode: run exactly one leg, print its outcome, and let the module end.
  const leg = LEGS.find((l) => l.name === LEG_ARG);
  const seed = Number(SEED_ARG);
  if (!leg || !Number.isInteger(seed)) {
    console.error(`error: unknown leg '${LEG_ARG}' or seed '${SEED_ARG}'`);
    process.exitCode = 2;
  } else {
    const outcome = await leg.run(seed);
    console.log(CHILD_MARKER + JSON.stringify(outcome));
    if (outcome.end !== 'ok') process.exitCode = 1;
  }
} else {
  const outcomes: LegOutcome[] = [];
  const started = Date.now();
  for (let i = 0; i < SEEDS; i++) {
    const seed = FIRST + i;
    for (const leg of LEGS) outcomes.push(await runLegIsolated(leg, seed));
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const failed = outcomes.filter((o) => o.end !== 'ok');
  const steps = outcomes.reduce((n, o) => n + (o.steps ?? 0), 0);
  console.log(
    `${SEEDS} seeds x ${LEGS.length} legs, ${steps} moves in ${seconds}s: ${failed.length} failed (${['crash', 'broken', 'endless'].map((e) => `${outcomes.filter((o) => o.end === e).length} ${e}`).join(', ')})`,
  );
  for (const o of failed) {
    console.log(`\nseed ${o.seed} leg ${o.leg}: ${o.end} - replay with seeds=1 seed=${o.seed} log`);
    if (o.detail) console.log(`  ${o.detail}`);
    if (o.steps !== undefined) console.log(`  moves taken: ${o.steps}`);
    if (LOG && o.tail) console.log(`  last output:\n${o.tail.replace(/^/gm, '    | ')}`);
  }
  process.exitCode = failed.length ? 1 : 0;
}
