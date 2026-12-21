// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * soak.ts: one long game, as a player would play it, for the memory soak. Unlike upstream's fuzzer it keeps nothing
 * per run: the printed text, sounds, flashes and pictures are dropped as they come (the real screen keeps only its message rows) and the save is one
 * JSON string replaced on every autosave (as the real host's save file will be). Random keys as the fuzzer's travels
 * press them (steps, every command letter but Quit, answers, cancels; auto-combat plans in fights). If the game
 * ever returns, a new one starts. Every SAMPLE keys: heap after a full collection, RSS, keys and per-key latency.
 *   soak.js secs=N seed=N
 */
import './prelude.ts';
import { stats, percentile } from './keytimer.ts';
import { FakeIO, newWorld } from '../third_party/ultima3/web/tests/helpers.ts';
import { Key, type MenuOption } from '../third_party/ultima3/web/src/game/io.ts';
import { Game } from '../third_party/ultima3/web/src/game/game.ts';
import { autoCombatKeys } from '../third_party/ultima3/web/src/game/autocombat.ts';
import { OTHER_WORDS } from '../third_party/ultima3/web/src/game/interact.ts';
import { serialize, restore } from '../third_party/ultima3/web/src/game/save.ts';
import { now, mem, fullGC, log } from './host.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const args = (globalThis as any).process.argv.slice(2) as string[];
const arg = (name: string, d: number) => Number(args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1) ?? d);
const SECS = arg('secs', 1800);
const SAMPLE = 20000;

function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a ^= a << 13;
    a ^= a >>> 17;
    a ^= a << 5;
    return (a >>> 0) / 0x100000000;
  };
}
const r = rng(arg('seed', 77));
const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)];
const STEPS = [Key.Up, Key.Down, Key.Left, Key.Right];
const OTHERS = [...'ABCDEFGHIJKLMNOPRSTUVWXYZ', ' ', Key.Escape, Key.Pause, '1', '2', '3', '4', '0', Key.Enter];

/** FakeIO with nothing recorded: the test helper keeps every line, sound, flash and picture for its assertions. */
class SoakIO extends FakeIO {
  override print(): void {}
  override printMessage(): void {}
  override prompt(): void {}
  override textAt(): void {}
  override centreText(): void {}
  override sound(): void {}
  override showImage(): void {}
  override async flashSpell(): Promise<void> {}
  override async inputText(_max?: number, numbersOnly?: boolean, words?: string[]): Promise<string> {
    if (numbersOnly) return String(Math.floor(r() * 120));
    return r() < 0.2 ? '' : pick(words?.length ? words : [...OTHER_WORDS, 'NAME', 'JOB']);
  }
  override async inputTextAt(): Promise<string> {
    return this.inputText(13, false);
  }
  override async allocatePoints(): Promise<number[] | null> {
    return null;
  }
  override async chooseFromList(options: MenuOption[]): Promise<string> {
    return r() < 0.1 ? '' : pick(options).key;
  }
}

class Stop extends Error {}
const started = now();
let keys = 0;
let games = 0;
let saves = 0;
let saveBytes = 0;
let save = '';

function sample(): void {
  const gcMs = fullGC();
  const m = mem();
  log(
    `SOAK t_s ${((now() - started) / 1000).toFixed(0)} keys ${keys} games ${games} saves ${saves} save_bytes ${saveBytes} heap_after_gc ${m.heap} objects ${m.objects} rss_kb ${m.rss} gc_ms ${gcMs.toFixed(2)} p99_ms ${percentile(0.99).toFixed(2)} max_ms ${stats.max.toFixed(2)}`,
  );
}

for (;;) {
  games++;
  const world = newWorld(1000 + games);
  world.party.rulesPending = false;
  world.tipsNudged = true;
  world.autoCombat = r() < 0.5;
  const io = new SoakIO(world.resources);
  io.keyProvider = () => {
    if (++keys % SAMPLE === 0) {
      sample();
      if (now() - started > SECS * 1000) throw new Stop();
    }
    const c = world.combat;
    if (c && r() < 0.6) {
      const plan = autoCombatKeys(world, c.activeMember);
      if (plan.length) {
        io.keys.push(...plan.slice(1));
        return plan[0];
      }
    }
    return r() < 0.7 ? pick(STEPS) : pick(OTHERS.filter((k) => k !== 'Q'));
  };
  const game = new Game(world, io, {
    save: (w) => {
      save = JSON.stringify(serialize(w));
      saves++;
      saveBytes = save.length;
    },
    load: (w) => (save ? restore(w, JSON.parse(save)) : false),
  });
  try {
    await game.run();
  } catch (e) {
    if (e instanceof Stop) break;
    throw e;
  }
}
sample();
log(`SOAK done keys ${keys} games ${games} mean_ms ${(stats.total / stats.count).toFixed(3)} p50_ms ${percentile(0.5).toFixed(3)} p99_ms ${percentile(0.99).toFixed(3)} max_ms ${stats.max.toFixed(3)} over16 ${stats.over16}`);
