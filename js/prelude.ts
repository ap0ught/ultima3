// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * prelude.ts: the node globals upstream's fuzzer uses (process.argv, process.exitCode, console), for QuickJS.
 * Imported first, so it runs before any upstream module.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const __native: any;
const g = globalThis as any;
if (typeof g.process === 'undefined') g.process = { argv: ['u3bench', 'bundle', ...__native.args], exitCode: 0 };
if (typeof g.console === 'undefined' || typeof __native !== 'undefined') {
  const out = (...a: unknown[]) => __native.print(a.map((x) => (typeof x === 'string' ? x : String(x))).join(' '));
  g.console = { log: out, error: out, warn: out, info: out };
}
export {};
