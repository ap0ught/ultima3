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

import type { ResurrectionReserveMode } from '../../src/game/world.ts';
import { aggregateTombstones, aggregateAreaDanger, aggregateInventoryDiagnostics, aggregateStalls } from '../../src/game/world.ts';
import { playSeed, type CheatName, type RunOutcome } from './seeded-run.ts';
import { execSync } from 'node:child_process';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildTombstonesFile, readTombstonesFile, writeTombstonesFile, type CohortOutcome } from './tombstones-file.ts';

const args = process.argv.slice(2).filter((a) => a !== '--');
const arg = (name: string): string | undefined => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const SEEDS = Number(arg('seeds') ?? 10);
const FIRST = Number(arg('seed') ?? 1);
const MAX_MOVES = Number(arg('maxMoves') ?? 400_000);
const MAX_MS = Number(arg('maxMs') ?? 180_000);
const LOG = args.includes('log');
const JSON_OUT =
  arg('json') ??
  arg('jsonOut') ??
  (args.includes('--json')
    ? args[args.indexOf('--json') + 1]
    : args.includes('--json-out')
      ? args[args.indexOf('--json-out') + 1]
      : undefined);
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
/** Exotics retry escalation (--retry-escalation all200|some300|topoff100, default all200). */
const RETRY_ESCALATION_ARG =
  arg('retry-escalation') ?? (args.includes('--retry-escalation') ? args[args.indexOf('--retry-escalation') + 1] : undefined);
if (
  RETRY_ESCALATION_ARG !== undefined &&
  RETRY_ESCALATION_ARG !== 'all200' &&
  RETRY_ESCALATION_ARG !== 'some300' &&
  RETRY_ESCALATION_ARG !== 'topoff100'
) {
  console.log(`error: unknown --retry-escalation '${RETRY_ESCALATION_ARG}' (known: all200, some300, topoff100)`);
  process.exit(2);
}
if (RETRY_ESCALATION_ARG !== undefined) console.log(`retry-escalation: ${RETRY_ESCALATION_ARG}`);
/** Backoff arming (--retry-arming death-hurt|death-only, default death-hurt). */
const RETRY_ARMING_ARG = arg('retry-arming') ?? (args.includes('--retry-arming') ? args[args.indexOf('--retry-arming') + 1] : undefined);
if (RETRY_ARMING_ARG !== undefined && RETRY_ARMING_ARG !== 'death-hurt' && RETRY_ARMING_ARG !== 'death-only') {
  console.log(`error: unknown --retry-arming '${RETRY_ARMING_ARG}' (known: death-hurt, death-only)`);
  process.exit(2);
}
if (RETRY_ARMING_ARG !== undefined) console.log(`retry-arming: ${RETRY_ARMING_ARG}`);
/** Exotics grind gate: living average max HP (--exotics-avg-hp <n>, default autoplay's EXOTICS_AVG_MAX_HP). */
const EXOTICS_AVG_HP_ARG =
  arg('exotics-avg-hp') ?? (args.includes('--exotics-avg-hp') ? args[args.indexOf('--exotics-avg-hp') + 1] : undefined);
const EXOTICS_AVG_HP = EXOTICS_AVG_HP_ARG === undefined ? undefined : Number(EXOTICS_AVG_HP_ARG);
if (EXOTICS_AVG_HP !== undefined && (!Number.isFinite(EXOTICS_AVG_HP) || EXOTICS_AVG_HP <= 0)) {
  console.log(`error: bad --exotics-avg-hp '${EXOTICS_AVG_HP_ARG}' (a positive number)`);
  process.exit(2);
}
if (EXOTICS_AVG_HP !== undefined) console.log(`exotics avg max hp gate: ${EXOTICS_AVG_HP}`);
/**
 * Diagnostic resurrection fund (--resurrect-gold <n>): when the party is
 * crippled and cannot raise its dead, grant n gold (bounded). A run using it
 * is NOT a clean run and is never a legitimate win.
 */
const RESURRECT_GOLD_ARG =
  arg('resurrect-gold') ?? (args.includes('--resurrect-gold') ? args[args.indexOf('--resurrect-gold') + 1] : undefined);
const RESURRECT_GOLD = RESURRECT_GOLD_ARG === undefined ? undefined : Number(RESURRECT_GOLD_ARG);
if (RESURRECT_GOLD !== undefined && (!Number.isFinite(RESURRECT_GOLD) || RESURRECT_GOLD <= 0)) {
  console.log(`error: bad --resurrect-gold '${RESURRECT_GOLD_ARG}' (a positive number)`);
  process.exit(2);
}
if (RESURRECT_GOLD !== undefined) console.log(`DIAGNOSTIC RUN (resurrection fund ${RESURRECT_GOLD}gp) — results are NOT legitimate wins`);
if (RESERVE !== 'off') console.log(`reserve: ${RESERVE}`);

/** Party variant: standard T/F/C/W (headline) or the Codex all-healer diagnostic. */
const PARTY = arg('party') ?? (args.includes('--party') ? args[args.indexOf('--party') + 1] : undefined) ?? 'standard';
if (PARTY !== 'standard' && PARTY !== 'allhealer') {
  console.log(`error: unknown --party '${PARTY}' (known: standard, allhealer)`);
  process.exit(2);
}
console.log(`party: ${PARTY}${PARTY === 'allhealer' ? ' [DIAGNOSTIC variant — standard party remains the headline metric]' : ''}`);

const started = Date.now();
const outcomes: RunOutcome[] = [];
// Canonical tombstones file (web/tools/sim/tombstone-archive/tombstones.json):
// rewritten atomically after EVERY seed (complete=false) and finalized at
// the end (complete=true, history appended). Diagnostic runs (cheats,
// faithful, horses, a non-standard party) skip the canonical file unless
// --tombstones <path> is explicit.
const scriptDir = dirname(fileURLToPath(import.meta.url));
const tombstonesExplicit = arg('tombstones') ?? (args.includes('--tombstones') ? args[args.indexOf('--tombstones') + 1] : undefined);
const tombstonesPath = tombstonesExplicit ?? join(scriptDir, 'tombstone-archive', 'tombstones.json');
const tombstonesSkip =
  args.includes('--no-tombstones-file') || ((DIAGNOSTIC || FAITHFUL || HORSES || PARTY !== 'standard') && !tombstonesExplicit);
const tombstonesLabel =
  arg('archive-label') ??
  (args.includes('--archive-label') ? args[args.indexOf('--archive-label') + 1] : undefined) ??
  (HORSES
    ? 'horses-diag'
    : DIAGNOSTIC_CHEATS.length
      ? `diag-${DIAGNOSTIC_CHEATS.join('-').toLowerCase()}`
      : PARTY !== 'standard'
        ? `${PARTY}-diag`
        : 'clean');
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
// Captured once, before this run rewrites its own tracked outputs: a batch
// started on a clean checkout must not report itself dirty afterwards.
const startupDirty = !!gitOut('git status --porcelain');
const tombstonesHead = {
  commit: startupDirty ? 'dirty' : gitOut('git rev-parse --short HEAD') || 'nogit',
  branch: gitOut('git branch --show-current') || 'nogit',
};
const runMeta = () => ({
  timestamp: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  commit: tombstonesHead.commit,
  branch: tombstonesHead.branch,
  rev: gitOut('git rev-parse HEAD') || 'nogit',
  dirty: startupDirty,
  seeds: SEEDS,
  seedStart: FIRST,
  maxMoves: MAX_MOVES,
  maxMs: MAX_MS,
  rules: RULES,
  party: PARTY,
  reserve: RESERVE,
  cheats: [...DIAGNOSTIC_CHEATS],
  faithful: FAITHFUL,
  horses: HORSES,
  retryEscalation: RETRY_ESCALATION_ARG ?? null,
  retryArming: RETRY_ARMING_ARG ?? null,
  exoticsAvgHp: EXOTICS_AVG_HP ?? null,
  resurrectGold: RESURRECT_GOLD ?? null,
});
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
  const o = await playSeed(FIRST + i, {
    rules: RULES,
    party: PARTY,
    cheats: DIAGNOSTIC_CHEATS as CheatName[],
    faithful: FAITHFUL,
    horses: HORSES,
    reserve: RESERVE,
    maxMoves: MAX_MOVES,
    maxMs: MAX_MS,
    log: LOG,
    retryEscalation: RETRY_ESCALATION_ARG,
    retryArming: RETRY_ARMING_ARG,
    exoticsAvgMaxHp: EXOTICS_AVG_HP,
    resurrectGrantGold: RESURRECT_GOLD,
    milestoneDir: join(scriptDir, 'milestone-saves'),
  });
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
  console.log(`  sig: ${o.signature}`);
  if (o.milestoneFiles.length) console.log(`  milestone saves seed${o.seed}: ${o.milestoneFiles.join(', ')}`);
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
if (JSON_OUT) {
  const summary = {
    meta: runMeta(),
    totals: {
      seeds: SEEDS,
      won: wins.length,
      dead: outcomes.filter((o) => o.end === 'dead').length,
      failed: outcomes.filter((o) => o.end === 'failed').length,
      stalled: outcomes.filter((o) => o.end === 'stalled').length,
      crash: outcomes.filter((o) => o.end === 'crash').length,
      medianMovesToWin: median,
    },
    seeds: outcomes.map((o) => ({
      seed: o.seed,
      end: o.end,
      moves: o.moves,
      ms: o.ms,
      goals: o.goals,
      signature: o.signature,
      invariants: o.invariants,
      detail: o.detail,
      milestones: o.milestones,
      tombstoneCount: o.tombstones.length,
      stalls: o.stalls.map((s) => ({
        reason: s.reason,
        goal: s.goal ?? null,
        place: s.place,
        areaKey: s.areaKey,
        x: s.x,
        y: s.y,
        movesAtStall: s.movesAtStall,
      })),
      lifetime: o.lifetime,
      efficiency: o.efficiency,
    })),
  };
  const outPath = isAbsolute(JSON_OUT) ? JSON_OUT : join(process.cwd(), JSON_OUT);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(`json summary: ${outPath}`);
}
process.exitCode = failed.length ? 1 : 0;
