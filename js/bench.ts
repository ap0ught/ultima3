// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * bench.ts: upstream's fuzzer (web/tools/sim/fuzz.ts, unmodified) with per-key timing and memory peaks.
 * Arguments are the fuzzer's own (fights=N travels=N keys=N seed=N log). The BENCH lines come last.
 */
import './prelude.ts';
import { stats, percentile } from './keytimer.ts';
import '../third_party/ultima3/web/tools/sim/fuzz.ts';
import { mem, fullGC, log } from './host.ts';

const m = mem();
const gcMs = fullGC();
const after = mem();
const f = (x: number) => x.toFixed(3);
log(`BENCH keys ${stats.count} mean_ms ${f(stats.total / stats.count)} p50_ms ${f(percentile(0.5))} p90_ms ${f(percentile(0.9))} p99_ms ${f(percentile(0.99))} p999_ms ${f(percentile(0.999))} max_ms ${f(stats.max)} max_at_key ${stats.maxAt} over16 ${stats.over16} over50 ${stats.over50}`);
log(`BENCH digest ${stats.digest.toString(16).padStart(8, '0')} printed ${stats.printed}`);
log(`BENCH mem peak_rss_kb ${Math.max(stats.peakRss, m.rss)} hwm_kb ${m.hwm} peak_heap_bytes ${Math.max(stats.peakHeap, m.heap)} heap_end_bytes ${m.heap} heap_after_gc_bytes ${after.heap} peak_objects ${stats.peakObjects} full_gc_ms ${f(gcMs)}`);
