/**
 * record-run.ts (an AIBeats-style run artifact, run by hand)
 *
 * Plays one seeded whole game and records it as a deterministic artifact:
 * the exact input (seed, party, rules, cheats, reserve, bounds), the code
 * revision, the full event trace, the end-state invariants and every
 * milestone save (resumable in the browser). With `verify`, the same input
 * is played again and the digest must match - the AIBeats rule that a run
 * is an artifact, not a log line.
 *
 * The "input movie" for this game is the seed plus the deterministic
 * autoplay policy: there are no per-frame controller inputs to replay, so
 * the artifact records exactly those inputs and hashes everything they
 * produce.
 *
 *   node --import ./tools/node-ts.mjs tools/sim/record-run.ts seed=25 \
 *     [cheats=oneHit,infiniteGold,noHurt,fullMp,supplies] [rules=modern] \
 *     [out=recordings] [verify] [maxMoves=400000] [maxMs=180000]
 */
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { playSeed, CHEAT_NAMES, type CheatName, type RunOutcome } from './seeded-run.ts';
import type { ResurrectionReserveMode } from '../../src/game/world.ts';

const args = process.argv.slice(2).filter((a) => a !== '--');
const arg = (name: string): string | undefined => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);

const SEED = Number(arg('seed') ?? 1);
const RULES = arg('rules') ?? 'modern';
const PARTY = arg('party') ?? 'standard';
const RESERVE = (arg('reserve') ?? 'off') as ResurrectionReserveMode;
const MAX_MOVES = Number(arg('maxMoves') ?? 400_000);
const MAX_MS = Number(arg('maxMs') ?? 180_000);
const VERIFY = args.includes('verify');
const scriptDir = dirname(fileURLToPath(import.meta.url));
const OUT = arg('out') ?? join(scriptDir, 'recordings');

const cheatsArg = arg('cheats') ?? (args.includes('--cheats') ? args[args.indexOf('--cheats') + 1] : undefined);
const CHEATS: CheatName[] = cheatsArg
  ? cheatsArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => {
        if (!(CHEAT_NAMES as readonly string[]).includes(name)) {
          console.log(`error: unknown cheat '${name}' (known: ${CHEAT_NAMES.join(', ')})`);
          process.exit(2);
        }
        return name as CheatName;
      })
  : [];

const gitOut = (cmd: string): string => {
  try {
    return execSync(cmd, { cwd: join(scriptDir, '..', '..', '..'), encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};

/** Everything a replay must reproduce, hashed: the outcome identity, not wall-clock time. */
function digestOf(o: RunOutcome): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        signature: o.signature,
        invariants: o.invariants,
        goals: o.goals,
        tombstones: o.tombstones,
        stalls: o.stalls,
        areaStats: o.areaStats,
        lifetime: o.lifetime,
        efficiency: o.efficiency,
        milestones: o.milestones,
        trace: o.trace,
      }),
    )
    .digest('hex');
}

const input = {
  seed: SEED,
  party: PARTY,
  rules: RULES,
  cheats: CHEATS,
  reserve: RESERVE,
  maxMoves: MAX_MOVES,
  maxMs: MAX_MS,
};
const seedOptions = {
  rules: RULES,
  party: PARTY,
  cheats: CHEATS,
  faithful: false,
  horses: false,
  reserve: RESERVE,
  maxMoves: MAX_MOVES,
  maxMs: MAX_MS,
};

const label = CHEATS.length ? CHEATS.map((c) => c.toLowerCase()).join('-') : 'clean';
const runDir = join(OUT, `${SEED}-${label}`);
mkdirSync(runDir, { recursive: true });

console.log(`recording seed ${SEED} (${label})...`);
const outcome = await playSeed(SEED, { ...seedOptions, milestoneDir: join(runDir, 'milestones') });
const digest = digestOf(outcome);
const record = {
  schemaVersion: 1,
  recordedAt: new Date().toISOString(),
  head: {
    commit: gitOut('git status --porcelain') ? 'dirty' : gitOut('git rev-parse --short HEAD') || 'nogit',
    branch: gitOut('git branch --show-current') || 'nogit',
    dirty: !!gitOut('git status --porcelain'),
  },
  input,
  outcome,
  digest,
};
const recordPath = join(runDir, 'run.json');
writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
writeFileSync(join(runDir, 'trace.log'), outcome.trace.join('\n') + '\n');
console.log(
  `seed ${SEED}: ${outcome.end} moves ${outcome.moves} goals ${outcome.goals.join('>') || '(none)'} ` +
    `milestones ${outcome.milestones.join(',') || 'none'} digest ${digest.slice(0, 16)}`,
);
console.log(`record: ${recordPath}`);

if (VERIFY) {
  console.log('replaying the same input to verify identity...');
  const replay = await playSeed(SEED, seedOptions);
  const replayDigest = digestOf(replay);
  if (replayDigest !== digest) {
    console.log(`MISMATCH: replay ${replayDigest.slice(0, 16)} (${replay.end}) != record ${digest.slice(0, 16)} (${outcome.end})`);
    process.exitCode = 1;
  } else {
    console.log(`verified: replay reproduces ${digest.slice(0, 16)} exactly`);
  }
}
