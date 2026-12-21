// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * startup.ts: what the game does before its first frame, timed: parse resources.json into GameResources, make a
 * new World with the default party, and construct the Game. (The module's own compile time is measured by u3bench.)
 */
import './prelude.ts';
import { loadTestResources, newWorld, FakeIO } from '../third_party/ultima3/web/tests/helpers.ts';
import { Game } from '../third_party/ultima3/web/src/game/game.ts';
import { now, mem, log } from './host.ts';

const t0 = now();
const resources = loadTestResources();
const t1 = now();
const world = newWorld(1);
const t2 = now();
new Game(world, new FakeIO(resources));
const t3 = now();
const m = mem();
log(`STARTUP resources_ms ${(t1 - t0).toFixed(1)} new_world_ms ${(t2 - t1).toFixed(1)} game_ms ${(t3 - t2).toFixed(1)} js_total_ms ${(t3 - t0).toFixed(1)} rss_kb ${m.rss} heap_bytes ${m.heap}`);
