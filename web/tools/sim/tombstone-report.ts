/**
 * tombstone-report.ts — reads ONLY the canonical tombstones.json
 * (web/tools/sim/tombstone-archive/tombstones.json), prints the danger
 * ranking, death-reason ranking and top reproducible cases, and
 * regenerates death-test-candidates.json beside it (committed).
 *
 *   npm run tombstone-report [-- --file <path>]
 *
 * Workflow: full batch -> commit tombstones.json -> this report ->
 * candidate #1 becomes a fail-first vitest -> fix -> batch again ->
 * the cluster shrinks in history.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTombstonesFile, summarizeTombstonesFile, writeJsonAtomic } from './tombstones-file.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2).filter((a) => a !== '--');
const fileArg =
  args.find((a) => a.startsWith('file='))?.slice(5) ?? (args.includes('--file') ? args[args.indexOf('--file') + 1] : undefined);
const path = fileArg ?? join(dir, 'tombstone-archive', 'tombstones.json');
const file = readTombstonesFile(path);
if (!file) {
  console.log(`no tombstones file at ${path} (run a clean batch first)`);
  process.exit(1);
}
const { danger, reasons, candidates, stallsByPlace } = summarizeTombstonesFile(file);

console.log(
  `tombstones.json: head ${file.head.commit} (${file.head.branch}) run ${file.run.label} seeds ${file.run.seeds[0]}-${file.run.seeds[file.run.seeds.length - 1]} ` +
    `complete=${file.run.complete} rules=${file.run.rules} cheats=[${file.run.cheats.join(',')}] reserve=${file.run.reserveMode} party=${file.run.party}`,
);
console.log(
  `summary: ${file.summary.won} won, ${file.summary.dead} dead seeds, ${file.summary.failed} failed, ${file.summary.stalled} stalled, ` +
    `${file.summary.deaths} tombstone deaths, avg age ${file.summary.avgAgeMoves}`,
);
console.log('\ndangerous places (clean deaths, ranked):');
for (const r of danger.slice(0, 12)) {
  const bands = Object.entries(r.levelBands)
    .map(([b, v]) => `lv${b}:${v.deaths}`)
    .join(' ');
  console.log(
    `  ${r.areaKey}: ${r.deaths} deaths, ${r.deathsPer1000Moves.toFixed(2)}/1000 moves, ${r.deathsPer100Fights.toFixed(1)}/100 fights, avg age ${r.avgAgeMoves} [${bands}]`,
  );
}
console.log('\ndeath reasons (killer x cause):');
for (const r of reasons.slice(0, 12))
  console.log(
    `  ${r.killer} / ${r.cause}: ${r.count} (seeds ${r.seeds.join(',')}) avgAge ${r.avgAgeMoves} avgLevel ${r.avgLevel} avgMaxHP ${r.avgMaxHitPoints}`,
  );
console.log('\ntop reproducible cases:');
for (const c of candidates.filter((x) => x.kind === 'death').slice(0, 5)) {
  const t = c.exampleTombstone;
  const inv = t.inventory;
  console.log(
    `  seed${t.seed} ${c.killer} '${c.cause}' ${c.areaKey} lv${t.level} @${t.x},${t.y} age${t.ageMoves}` +
      (inv
        ? ` inv[torch${inv.supplies.torches} food${Math.floor(inv.supplies.foodHundredths / 100)} eq${inv.equippedWeapon}/${inv.equippedArmour}${inv.betterWeaponInBag ? ' betterInBag' : ''}]`
        : ''),
  );
}
console.log('\nstalls by place (driver give-ups; 0 is the gate):');
if (!stallsByPlace.length) console.log('  none (0 stalls this cohort)');
for (const s of stallsByPlace.slice(0, 12))
  console.log(
    `  ${s.areaKey} @${s.x},${s.y}${s.wind ? ' [WIND CELL]' : ''}: ${s.count} stalls (${s.reasons.join(', ')}) seeds ${s.seeds.join(',')}`,
  );
console.log('\ndeath-test candidates:');
for (const c of candidates.slice(0, 8))
  if (c.kind === 'stall')
    console.log(`  [stall ${c.count}] ${c.areaKey} @${c.x},${c.y}${c.cell ? ` (${c.cell})` : ''}: ${c.suggestedAssertion}`);
  else console.log(`  [${c.count}] ${c.killer} '${c.cause}' ${c.areaKey} band${c.levelBand}: ${c.suggestedAssertion}`);

const candidatesPath = join(dirname(path), 'death-test-candidates.json');
writeJsonAtomic(candidatesPath, {
  generatedFrom: 'tombstones.json',
  head: file.head,
  run: file.run,
  candidates,
});
console.log(`\nwrote ${candidatesPath} (${candidates.length} candidates)`);
if (file.history.length) {
  console.log('\nhistory trend (top killer per cohort):');
  for (const h of file.history) {
    const top = h.topKillers[0];
    console.log(
      `  ${h.head} ${h.label} seeds${h.seeds[0]}-${h.seeds[h.seeds.length - 1]}: ${h.won} won, ${h.deaths} deaths, top ${top ? `${top.killer} ${top.count}` : '-'}`,
    );
  }
}
