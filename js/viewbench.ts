// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * viewbench.ts: the JS cost redrawMap will add on every step in the real host, which the fuzzer's FakeIO skips:
 * upstream's buildViewport() for the 11x11 window, packed into the Uint16Array snapshot the C renderer reads
 * (base | overlay << 8 in one cell, flags in a second), handed over through __native.snapshot.
 * Walks the party across Sosaria so the window changes every time.
 */
import './prelude.ts';
import { newWorld } from '../third_party/ultima3/web/tests/helpers.ts';
import { buildViewport } from '../third_party/ultima3/web/src/game/viewport.ts';
import { now, log, inQuickJS } from './host.ts';

declare const __native: { snapshot(a: Uint16Array): number };
const world = newWorld(1);
const snap = new Uint16Array(121 * 2);
const N = 5000;
function redraw(i: number): void {
  const v = buildViewport(world, (world.x + i) & 63, (world.y + (i >> 6)) & 63);
  for (let c = 0; c < 121; c++) {
    const cell = v.cells[c];
    snap[c * 2] = cell.base | ((cell.overlay ?? 0) << 8);
    snap[c * 2 + 1] = (cell.flip ? 1 : 0) | (cell.altFrame ? 2 : 0) | (cell.party ? 4 : 0) | (((cell.follower ?? -1) + 1) << 3);
  }
  if (inQuickJS) __native.snapshot(snap);
}
for (let i = 0; i < 200; i++) redraw(i);
let worst = 0;
const t = now();
for (let i = 0; i < N; i++) {
  const t1 = now();
  redraw(i);
  const d = now() - t1;
  if (d > worst) worst = d;
}
log(`VIEW redraws ${N} mean_ms ${((now() - t) / N).toFixed(3)} max_ms ${worst.toFixed(3)}`);
