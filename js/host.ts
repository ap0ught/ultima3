// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * host.ts: what the bench needs from its host, under QuickJS (the u3bench runner's `__native`) or under node.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const __native: any;
const g = globalThis as any;

export const inQuickJS = typeof __native !== 'undefined';

/** Monotonic milliseconds. */
export const now: () => number = inQuickJS ? __native.now : () => performance.now();

/** Process RSS and peak RSS (kB), and the JS heap (bytes) where the host can tell. */
export function mem(): { rss: number; hwm: number; heap: number; objects: number } {
  if (inQuickJS) return __native.mem();
  const m = g.process.memoryUsage();
  return { rss: Math.round(m.rss / 1024), hwm: 0, heap: m.heapUsed, objects: 0 };
}

/** A full garbage collection, in milliseconds (-1 where the host cannot force one). */
export function fullGC(): number {
  if (inQuickJS) return __native.gc();
  if (typeof g.gc === 'function') {
    const t = now();
    g.gc();
    return now() - t;
  }
  return -1;
}

export function log(text: string): void {
  if (inQuickJS) __native.print(text);
  else g.process.stdout.write(text + '\n');
}
