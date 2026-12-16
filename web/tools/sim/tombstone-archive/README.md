# Tombstone archive — the canonical dataset

`tombstones.json` in this directory is THE living dataset: one committed,
pretty-printed file a human can open and watch change between runs. Do not
scatter per-cohort files; this file replaces them.

## Live updates

The batch runner (`tools/sim/autoplay-batch.ts`) rewrites it atomically
(temp file + rename) after **each seed** with `run.complete=false` and
`seedsCompleted=n`, then a final write with `complete=true` appends one
`history` entry. A crashed/killed batch leaves valid partial JSON.

Flags: `--tombstones <path>` (default: this file), `--no-tombstones-file`
(opt out). Diagnostic/faithful/horse runs skip the canonical file unless
`--tombstones` is passed explicitly (their `run.cheats`/`faithful`/`horses`
context would otherwise overwrite the clean evidence).

## Schema v1

- `schemaVersion: 1`, `updatedAt` (ISO of last write)
- `head`: `{ commit: short sha | "dirty", branch }` at batch start
- `run`: `{ label, seeds, rules, cheats[], reserveMode, party, complete, seedsCompleted, truncated? }`
- `summary`: won/dead/failed/stalled/crash seed counts, total `deaths`,
  `avgAgeMoves`, `byKiller`/`byCause`/`byPlace` as `{count, seeds[]}`
  (sorted keys for readable diffs)
- `danger`: AreaDangerRow-shaped list (clean deaths only, ranked by
  deathsPer1000Moves then deaths) with `levelBands`
- `tombstones`: latest cohort only, full records (incl. `inventory`
  snapshots) plus `{seed, head}`, sorted by seed then movesAtDeath
- `history`: one compact entry per completed cohort, append-only,
  preserved verbatim across rewrites — the trend lives here

Size guard: if the serialized file would exceed ~2MB, full-detail
tombstones are dropped to history-only (`run.truncated: true`).
20-seed cohorts are tens of KB; expect no trigger soon.

## Workflow (binding)

1. Full clean batch (seeds 1-20) -> this file updates live.
2. Commit `tombstones.json` with the slice.
3. `npm run tombstone-report` -> danger/reason rankings +
   `death-test-candidates.json` (committed, regenerated).
4. Convert candidate #1 into a seeded fail-first vitest (one seed per
   test to keep runtime sane; reuse the batch runner's seeded outcome
   path where reachable).
5. Fix the death cause -> full batch again -> the cluster shrinks in
   `history` and the candidate test goes green.

Every gameplay slice report cites: top danger cluster, top reason
cluster, its trend vs history, candidate test added/fixed, and the
cohort filename (this file) it came from.

Pre-archive text cohorts live in `../logs/` (not parsed; provenance only).
