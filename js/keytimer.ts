// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * keytimer.ts: per-key latency for upstream's fuzzer, without touching it.
 *
 * Wraps the FakeIO key reads (waitKey, waitKeyOrTimeout). A key's latency is the game's own work for it: from the
 * moment a read hands the key to the game until the game asks for the next one. The fuzzer's key choice and its
 * rule checks run inside the read, so they are not counted. The gap after a run ends with an exception (Done, the
 * key budget spent) is not counted either; that gap is the next run's setup.
 *
 * Latencies go into a histogram of 20 us buckets up to 200 ms. Memory is sampled every MEM_EVERY keys, outside
 * the measured gaps.
 *
 * For the determinism check, every key the game reads and every letter it printed before asking for it are folded
 * into a 32-bit FNV-1a digest (also outside the measured gaps): two hosts that agree on the digest played the same
 * game, key for key and line for line.
 */
import { FakeIO } from '../third_party/ultima3/web/tests/helpers.ts';
import { now, mem } from './host.ts';

const BUCKET_MS = 0.02;
const BUCKETS = 10000;
const MEM_EVERY = 5000;

export const stats = {
  hist: new Uint32Array(BUCKETS + 1),
  count: 0,
  total: 0,
  max: 0,
  maxAt: 0,
  /** Gaps over 16.7 ms and over 50 ms. */
  over16: 0,
  over50: 0,
  peakRss: 0,
  peakHeap: 0,
  peakObjects: 0,
  digest: 0x811c9dc5,
  printed: 0,
};

const printedSoFar = new WeakMap<FakeIO, number>();
function fold(text: string): void {
  let h = stats.digest;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  stats.digest = h >>> 0;
}
function foldOutput(io: FakeIO): void {
  const from = printedSoFar.get(io) ?? 0;
  if (io.output.length > from) {
    fold(io.output.slice(from));
    stats.printed += io.output.length - from;
  }
  printedSoFar.set(io, io.output.length);
}

let lastReturn = -1;

function record(ms: number): void {
  stats.count++;
  stats.total += ms;
  if (ms > stats.max) {
    stats.max = ms;
    stats.maxAt = stats.count;
  }
  if (ms > 16.7) stats.over16++;
  if (ms > 50) stats.over50++;
  const b = Math.floor(ms / BUCKET_MS);
  stats.hist[b < BUCKETS ? b : BUCKETS]++;
}

function sampleMemory(): void {
  const m = mem();
  if (m.rss > stats.peakRss) stats.peakRss = m.rss;
  if (m.heap > stats.peakHeap) stats.peakHeap = m.heap;
  if (m.objects > stats.peakObjects) stats.peakObjects = m.objects;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function wrap(name: 'waitKey' | 'waitKeyOrTimeout'): void {
  const proto = FakeIO.prototype as any;
  const orig = proto[name];
  proto[name] = async function (this: FakeIO, ...args: unknown[]) {
    const t = now();
    if (lastReturn >= 0) record(t - lastReturn);
    lastReturn = -1;
    if (stats.count % MEM_EVERY === 0) sampleMemory();
    foldOutput(this);
    let k;
    try {
      k = await orig.apply(this, args);
    } catch (e) {
      lastReturn = -1;
      throw e;
    }
    fold(k === null ? '\u0000' : String(k));
    lastReturn = now();
    return k;
  };
}
wrap('waitKey');
wrap('waitKeyOrTimeout');

/** The latency below which a fraction p of the keys fall. */
export function percentile(p: number): number {
  const want = p * stats.count;
  let seen = 0;
  for (let b = 0; b <= BUCKETS; b++) {
    seen += stats.hist[b];
    if (seen >= want) return (b + 1) * BUCKET_MS;
  }
  return stats.max;
}
