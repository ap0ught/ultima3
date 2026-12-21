// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * runtime.ts: the browser globals upstream's modules use, for QuickJS under the u3 host. Imported first.
 *
 *  - console, performance.now
 *  - setTimeout / clearTimeout / setInterval / clearInterval and requestAnimationFrame: queues run by the host's
 *    frame loop through two globals. Each frame it first calls `__timer(now)` until it says no timer was due (each
 *    call runs the earliest), then `__frame(now)`, which runs the frame hooks (the pad, a test script) and the
 *    animation-frame callbacks. The host
 *    runs the job queue dry after every call, so each timer is a task of its own followed by its microtasks, as in
 *    a browser.
 *  - localStorage, on the host's files (written atomically, and only when the value changed)
 *  - btoa / atob where the engine lacks them
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { N } from './native.ts';

const g = globalThis as any;

const log = (...a: unknown[]) => N.log(a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? `${x.message}\n${x.stack ?? ''}` : String(x))).join(' '));
g.console = { log, error: log, warn: log, info: log, debug: () => {} };

/** The frame's time: the host's clock (virtual under --fast) as of the current frame. */
let clock = N.now();
g.performance = { now: () => clock };

interface Timer {
  id: number;
  due: number;
  seq: number;
  fn: (...args: unknown[]) => void;
  args: unknown[];
  every: number;
}
const timers = new Map<number, Timer>();
let nextTimer = 1;
let seq = 0;

function addTimer(fn: (...args: unknown[]) => void, ms: unknown, args: unknown[], repeat: boolean): number {
  const delay = Math.max(0, Number(ms) || 0);
  const id = nextTimer++;
  timers.set(id, { id, due: clock + delay, seq: seq++, fn, args, every: repeat ? Math.max(1, delay) : 0 });
  return id;
}
g.setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => addTimer(fn, ms, args, false);
g.setInterval = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => addTimer(fn, ms, args, true);
g.clearTimeout = g.clearInterval = (id: number) => void timers.delete(id);

let frameCallbacks: ((t: number) => void)[] = [];
g.requestAnimationFrame = (cb: (t: number) => void) => {
  frameCallbacks.push(cb);
  return frameCallbacks.length;
};
g.cancelAnimationFrame = () => {};

/** What runs at the start of every frame (the pad, a test script), before the animation-frame callbacks. */
export const frameHooks: ((now: number) => void)[] = [];

g.__frame = (now: number) => {
  clock = now;
  for (const hook of frameHooks) hook(now);
  const due = frameCallbacks;
  frameCallbacks = [];
  for (const cb of due) cb(now);
};

/** Run the earliest timer due by `now`, if any (ties by the order they were set). */
g.__timer = (now: number): boolean => {
  clock = now;
  let first: Timer | null = null;
  for (const t of timers.values()) if (t.due <= clock && (!first || t.due < first.due || (t.due === first.due && t.seq < first.seq))) first = t;
  if (!first) return false;
  if (first.every) {
    first.due += first.every;
    first.seq = seq++;
  } else timers.delete(first.id);
  first.fn(...first.args);
  return true;
};

g.localStorage = {
  getItem: (key: string): string | null => N.storageGet(String(key)),
  setItem: (key: string, value: unknown): void => void N.storageSet(String(key), String(value)),
  removeItem: (key: string): void => N.storageRemove(String(key)),
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
if (typeof g.btoa !== 'function') {
  g.btoa = (s: string): string => {
    let out = '';
    for (let i = 0; i < s.length; i += 3) {
      const a = s.charCodeAt(i);
      const b = i + 1 < s.length ? s.charCodeAt(i + 1) : NaN;
      const c = i + 2 < s.length ? s.charCodeAt(i + 2) : NaN;
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (Number.isNaN(b) ? '=' : B64[(n >> 6) & 63]) + (Number.isNaN(c) ? '=' : B64[n & 63]);
    }
    return out;
  };
}
if (typeof g.atob !== 'function') {
  g.atob = (s: string): string => {
    const clean = s.replace(/[^A-Za-z0-9+/]/g, '');
    let out = '';
    let bits = 0;
    let n = 0;
    for (const ch of clean) {
      n = (n << 6) | B64.indexOf(ch);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((n >> bits) & 255);
      }
    }
    return out;
  };
}
