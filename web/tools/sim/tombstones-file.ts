/**
 * tombstones-file.ts — the canonical living tombstone dataset:
 * web/tools/sim/tombstone-archive/tombstones.json (committed, watched).
 *
 * One file, rewritten atomically after EACH seed of a batch
 * (run.complete=false mid-run; final write complete=true appends one
 * history entry). Schema v1 is documented in
 * tombstone-archive/README.md. Aggregation reuses world.ts
 * aggregateTombstones/aggregateAreaDanger (clean-only danger rows).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { aggregateAreaDanger, aggregateTombstones, type StallRecord, type Tombstone } from '../../src/game/world.ts';
/** One seeded run's structured outcome (the subset the canonical file needs). */
export interface CohortOutcome {
  seed: number;
  end: string;
  moves: number;
  goals: string[];
  tombstones: Tombstone[];
  stalls: StallRecord[];
  areaStats: Record<string, { moves: number; fights: number; deaths: number }>;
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

export interface TombstonesFile {
  schemaVersion: 1;
  updatedAt: string;
  head: { commit: string; branch: string };
  run: {
    label: string;
    seeds: number[];
    rules: string;
    cheats: string[];
    reserveMode: string | number;
    party: string;
    complete: boolean;
    seedsCompleted: number;
    /** Set only if the 2MB size guard dropped full-detail tombstones to history-only. */
    truncated?: boolean;
  };
  summary: {
    won: number;
    dead: number;
    failed: number;
    stalled: number;
    crash: number;
    deaths: number;
    avgAgeMoves: number;
    byKiller: Record<string, { count: number; seeds: number[] }>;
    byCause: Record<string, { count: number; seeds: number[] }>;
    byPlace: Record<string, { count: number; seeds: number[] }>;
  };
  danger: {
    areaKey: string;
    deaths: number;
    deathsPer1000Moves: number;
    deathsPer100Fights: number;
    moves: number;
    fights: number;
    avgAgeMoves: number;
    levelBands: Record<string, { deaths: number; avgAgeMoves: number }>;
  }[];
  tombstones: (Tombstone & { seed: number; head: string })[];
  /** Latest-cohort stall incidents (driver give-ups), same ordering as tombstones. */
  stalls: (StallRecord & { seed: number; head: string })[];
  history: {
    head: string;
    label: string;
    seeds: number[];
    won: number;
    deaths: number;
    avgAgeMoves: number;
    topKillers: { killer: string; count: number }[];
    topDanger: { areaKey: string; deathsPer1000Moves: number }[];
  }[];
}

export interface RunMeta {
  label: string;
  seeds: number[];
  rules: string;
  cheats: string[];
  reserveMode: string | number;
  party: string;
  complete: boolean;
  seedsCompleted: number;
}

const countSeeds = (seeds: number[]): { count: number; seeds: number[] } => ({
  count: seeds.length,
  seeds: [...new Set(seeds)].sort((a, b) => a - b),
});

const sortedRecord = (map: Map<string, number[]>): Record<string, { count: number; seeds: number[] }> =>
  Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, countSeeds(v)]));

/** Build the canonical file object from outcomes so far; history preserved verbatim from `existing`, appended on completion. */
export function buildTombstonesFile(args: {
  existing: TombstonesFile | null;
  head: { commit: string; branch: string };
  run: RunMeta;
  outcomes: CohortOutcome[];
  now?: string;
}): TombstonesFile {
  const { existing, head, run, outcomes } = args;
  const allT = outcomes.flatMap((o) => o.tombstones.map((t) => ({ seed: o.seed, ...t })));
  const agg = aggregateTombstones(allT);
  const dangerRows = aggregateAreaDanger(
    outcomes.map((o) => ({ seed: o.seed, tombstones: o.tombstones, stalls: o.stalls, areaStats: o.areaStats })),
  );
  const byPlace = new Map<string, number[]>();
  for (const t of allT) byPlace.set(t.place, [...(byPlace.get(t.place) ?? []), t.seed]);
  const tombstones = allT.map((t) => ({ ...t, head: head.commit })).sort((a, b) => a.seed - b.seed || a.movesAtDeath - b.movesAtDeath);
  const stalls = outcomes
    .flatMap((o) => o.stalls.map((st) => ({ ...st, seed: o.seed, head: head.commit })))
    .sort((a, b) => a.seed - b.seed || a.movesAtStall - b.movesAtStall);
  const history = [...(existing?.history ?? [])];
  const won = outcomes.filter((o) => o.end === 'won').length;
  if (run.complete) {
    history.push({
      head: head.commit,
      label: run.label,
      seeds: [...run.seeds],
      won,
      deaths: agg.total,
      avgAgeMoves: agg.avgAgeMoves,
      topKillers: [...agg.byKiller.entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 5)
        .map(([killer, seeds]) => ({ killer, count: seeds.length })),
      topDanger: dangerRows.slice(0, 5).map((r) => ({ areaKey: r.areaKey, deathsPer1000Moves: r.deathsPer1000Moves })),
    });
  }
  const file: TombstonesFile = {
    schemaVersion: 1,
    updatedAt: args.now ?? new Date().toISOString(),
    head,
    run: { ...run },
    summary: {
      won,
      dead: outcomes.filter((o) => o.end === 'dead').length,
      failed: outcomes.filter((o) => o.end === 'failed').length,
      stalled: outcomes.filter((o) => o.end === 'stalled').length,
      crash: outcomes.filter((o) => o.end === 'crash').length,
      deaths: agg.total,
      avgAgeMoves: agg.avgAgeMoves,
      byKiller: sortedRecord(agg.byKiller),
      byCause: sortedRecord(agg.byCause),
      byPlace: sortedRecord(byPlace),
    },
    danger: dangerRows.map((r) => ({
      areaKey: r.areaKey,
      deaths: r.deaths,
      deathsPer1000Moves: r.deathsPer1000Moves,
      deathsPer100Fights: r.deathsPer100Fights,
      moves: r.moves,
      fights: r.fights,
      avgAgeMoves: r.avgAgeMoves,
      levelBands: r.bands,
    })),
    tombstones,
    stalls,
    history,
  };
  // Size guard (~2MB): drop full-detail tombstones to history-only summaries.
  if (JSON.stringify(file).length > 2_000_000) {
    file.tombstones = [];
    file.stalls = [];
    file.run.truncated = true;
  }
  return file;
}

/** Atomic write: temp file in the same directory + rename (a killed batch leaves valid partial JSON). */
export function writeJsonAtomic(path: string, value: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${path.split('/').pop()}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

export function writeTombstonesFile(path: string, file: TombstonesFile): void {
  writeJsonAtomic(path, file);
}

export function readTombstonesFile(path: string): TombstonesFile | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as TombstonesFile;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Reporting summaries (tombstone-report.ts prints these; tests pin them).
// ---------------------------------------------------------------------------

export interface ReasonCluster {
  killer: string;
  cause: string;
  count: number;
  seeds: number[];
  avgAgeMoves: number;
  avgLevel: number;
  avgMaxHitPoints: number;
}

export interface StallCluster {
  areaKey: string;
  x: number;
  y: number;
  count: number;
  seeds: number[];
  reasons: string[];
  cell?: string;
  wind: boolean;
  exampleStall: StallRecord & { seed: number; head: string };
}

export interface StallCandidate {
  kind: 'stall';
  areaKey: string;
  x: number;
  y: number;
  count: number;
  seeds: number[];
  reasons: string[];
  cell?: string;
  exampleStall: StallRecord & { seed: number; head: string };
  suggestedAssertion: string;
}

export interface DeathCandidate {
  kind: 'death';
  killer: string;
  cause: string;
  areaKey: string;
  levelBand: string;
  count: number;
  seeds: number[];
  exampleTombstone: Tombstone & { seed: number; head: string };
  suggestedAssertion: string;
}

const levelBandOf = (level: number): string => (level <= 4 ? '1-4' : level <= 9 ? '5-9' : level <= 19 ? '10-19' : '20+');
const round1 = (n: number): number => Math.round(n * 10) / 10;

export function summarizeTombstonesFile(file: TombstonesFile): {
  danger: TombstonesFile['danger'];
  reasons: ReasonCluster[];
  candidates: (DeathCandidate | StallCandidate)[];
  stallsByPlace: StallCluster[];
} {
  const clusters = new Map<string, (Tombstone & { seed: number; head: string })[]>();
  for (const t of file.tombstones) {
    const key = `${t.killer}\u0000${t.cause}\u0000${t.areaKey}\u0000${levelBandOf(t.level)}`;
    clusters.set(key, [...(clusters.get(key) ?? []), t]);
  }
  const candidates: DeathCandidate[] = [...clusters.entries()]
    .map(([key, ts]) => {
      const [killer, cause, areaKey, levelBand] = key.split('\u0000');
      const example = [...ts].sort((a, b) => a.ageMoves - b.ageMoves)[0];
      const seeds = [...new Set(ts.map((t) => t.seed))].sort((a, b) => a - b);
      // Assertion style (documented choice): aggregate-count for clusters
      // (>=3 deaths: one seeded batch assertion pins the whole class gone),
      // single-seed case for one-offs (cheaper to reproduce/debug).
      const suggestedAssertion =
        ts.length >= 3
          ? `batch seeds ${file.run.seeds[0]}-${file.run.seeds[file.run.seeds.length - 1]}: expect 0 tombstones with killer=${killer} cause='${cause}' areaKey=${areaKey} band=${levelBand} (was ${ts.length})`
          : `runAutoplay seed ${example.seed}: expect no tombstone with killer=${killer} cause='${cause}' areaKey=${areaKey} at ${example.x},${example.y} before ageMoves ${example.ageMoves}`;
      return {
        kind: 'death' as const,
        killer,
        cause,
        areaKey,
        levelBand,
        count: ts.length,
        seeds,
        exampleTombstone: example,
        suggestedAssertion,
      };
    })
    .sort((a, b) => b.count - a.count || a.killer.localeCompare(b.killer));

  const reasonMap = new Map<string, (Tombstone & { seed: number; head: string })[]>();
  for (const t of file.tombstones) {
    const key = `${t.killer}\u0000${t.cause}`;
    reasonMap.set(key, [...(reasonMap.get(key) ?? []), t]);
  }
  const reasons: ReasonCluster[] = [...reasonMap.entries()]
    .map(([key, ts]) => {
      const [killer, cause] = key.split('\u0000');
      return {
        killer,
        cause,
        count: ts.length,
        seeds: [...new Set(ts.map((t) => t.seed))].sort((a, b) => a - b),
        avgAgeMoves: round1(ts.reduce((s, t) => s + t.ageMoves, 0) / ts.length),
        avgLevel: round1(ts.reduce((s, t) => s + t.level, 0) / ts.length),
        avgMaxHitPoints: round1(ts.reduce((s, t) => s + t.maxHitPoints, 0) / ts.length),
      };
    })
    .sort((a, b) => b.count - a.count || a.killer.localeCompare(b.killer));

  // Stall clusters by place (areaKey + x,y). A cluster is a candidate when
  // it recurs across >=2 seeds or touches a Wind cell (P0: the Fires
  // (12,11) ignite-loop class — never again silently).
  const stallMap = new Map<string, (StallRecord & { seed: number; head: string })[]>();
  for (const st of file.stalls ?? []) {
    const key = `${st.areaKey}\u0000${st.x}\u0000${st.y}`;
    stallMap.set(key, [...(stallMap.get(key) ?? []), st]);
  }
  const stallsByPlace = [...stallMap.entries()]
    .map(([key, ss]) => {
      const [areaKey, xs, ys] = key.split('\u0000');
      return {
        areaKey,
        x: Number(xs),
        y: Number(ys),
        count: ss.length,
        seeds: [...new Set(ss.map((s) => s.seed))].sort((a, b) => a - b),
        reasons: [...new Set(ss.map((s) => s.reason))].sort(),
        cell: ss.find((s) => s.cell)?.cell,
        wind: ss.some((s) => s.cell === 'Wind'),
        exampleStall: ss[0],
      };
    })
    .sort((a, b) => Number(b.wind) - Number(a.wind) || b.count - a.count || a.areaKey.localeCompare(b.areaKey));
  const stallCandidates: StallCandidate[] = stallsByPlace
    .filter((c) => c.wind || c.seeds.length >= 2)
    .map((c) => ({
      kind: 'stall' as const,
      areaKey: c.areaKey,
      x: c.x,
      y: c.y,
      count: c.count,
      seeds: c.seeds,
      reasons: c.reasons,
      cell: c.cell,
      exampleStall: c.exampleStall,
      suggestedAssertion: c.wind
        ? `runAutoplay seed ${c.exampleStall.seed}: dungeon leg completes without stall at ${c.areaKey} ${c.x},${c.y} (Wind cell, was ${c.reasons.join('/')})`
        : `batch seeds ${file.run.seeds[0]}-${file.run.seeds[file.run.seeds.length - 1]}: expect 0 stalls at ${c.areaKey} ${c.x},${c.y} (was ${c.count} across seeds ${c.seeds.join(',')})`,
    }));

  return { danger: file.danger, reasons, candidates: [...candidates, ...stallCandidates], stallsByPlace };
}

export type { StallRecord };
