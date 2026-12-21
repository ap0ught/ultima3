// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * script.ts: a test driver for the u3 host (`--script FILE`). It presses the pad's buttons the way a player does
 * (held for a few frames, through upstream's GamepadReader), types keys, waits, dumps the screen and checks it.
 * Each press waits until the game is waiting for a key, so a script plays the same at any speed.
 *
 *   press A [n]       a pad button n times: A B X Y UP DOWN LEFT RIGHT START SELECT MENU L1 R1 L2 R2
 *   hold RIGHT 600    a button held down for that many ms
 *   type Hello        keys typed on a keyboard, one by one
 *   key ENTER         one keyboard key: ENTER ESC BS SPACE UP DOWN LEFT RIGHT
 *   wait 500          ms of nothing
 *   idle              until the game waits for a key
 *   shot NAME         the screen to NAME.ppm and NAME.txt (the host's --shots directory)
 *   expect TEXT       stop with exit code 3 (and a shot) unless the screen shows TEXT
 *   cursor TEXT       the same, unless TEXT is among the letters shown inverted (the cursor bar)
 *   until TEXT        wait (up to 2 minutes) until the screen shows TEXT, the game running meanwhile
 *   untilcursor TEXT  the same, until TEXT is among the letters shown inverted (presses from outside: evtap)
 *   roam N TEXT       up to N steps in random directions, stopping once the screen no longer shows TEXT
 *   match SHOT X0 Y0 X1 Y1 [SKIP]   stop with exit code 3 unless the screen's cells [X0,X1) x [Y0,Y1) read as in an
 *                     earlier shot's text dump (SHOT, in the shots directory); cells showing any SKIP letter in
 *                     either are not compared (the whirlpool, which drifts on and is not saved)
 *   mark NAME         log a timestamped line (for timing on the device)
 *   quit              end the run (exit 0)
 * Blank lines and lines starting with # are skipped.
 */
import { Key } from '../../third_party/ultima3/web/src/game/io.ts';
import type { Keyboard } from '../../third_party/ultima3/web/src/ui/input.ts';
import { N } from './native.ts';
import * as i18n from './i18n.ts';

/** Whether `screen` shows `text`, or (playing in Castilian) its Spanish: English scripts run in either language. */
const spaced = (s: string) => s.replace(/ {2,}/g, ' ');
const shows = (screen: string, text: string) =>
  screen.includes(text) || i18n.forms(text).some((t) => spaced(screen).includes(spaced(t)));

/** Button names -> W3C standard-mapping indices, as host/u3.c reports the RG35XX's buttons. */
const BUTTONS: Record<string, number> = {
  A: 0,
  B: 1,
  X: 2,
  Y: 3,
  L1: 4,
  R1: 5,
  L2: 6,
  R2: 7,
  SELECT: 8,
  START: 9,
  UP: 12,
  DOWN: 13,
  LEFT: 14,
  RIGHT: 15,
  MENU: 16,
};
const KEYS: Record<string, string> = {
  ENTER: Key.Enter,
  ESC: Key.Escape,
  BS: Key.Backspace,
  SPACE: Key.Space,
  UP: Key.Up,
  DOWN: Key.Down,
  LEFT: Key.Left,
  RIGHT: Key.Right,
};

const PRESS_FRAMES = 3;
const GAP_FRAMES = 3;
const IDLE_LIMIT_MS = 60_000;

export class Script {
  /** The buttons the script holds down, as host/u3.c's pad bits. */
  bits = 0;
  private lines: string[];
  private at = 0;
  private held = 0; // frames left with the button down
  private gap = 0; // frames left after a release
  private until = 0; // a time to wait for (ms)
  private releaseAt = 0; // when a held button comes up (ms)
  private presses = 0; // presses left of the current `press`
  private button = 0;
  private idleSince = -1;
  private stuckSince = -1;
  private readonly started: number;
  private roaming = 0; // steps left of a `roam`
  private roamUntil = '';
  private rand = 12345;
  private roamSteps = 0;
  private untilText = '';
  private untilInverse = false;
  private untilLimit = 0;

  constructor(
    path: string,
    private readonly keyboard: Keyboard,
  ) {
    this.lines = N.readFile(path)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    this.started = performance.now();
  }

  private fail(why: string): void {
    N.log(`SCRIPT FAIL at step ${this.at + 1} (${this.lines[this.at] ?? 'end'}): ${why}`);
    N.shot('fail');
    N.log(N.grid());
    N.quit(3);
    this.at = this.lines.length + 1; // nothing more
  }

  /** Whether the game is waiting for a key and the screen has caught up (two frames to be painted). */
  private idle(now: number): boolean {
    if (!this.keyboard.waiting) {
      this.idleSince = -1;
      if (this.stuckSince < 0) this.stuckSince = now;
      if (now - this.stuckSince > IDLE_LIMIT_MS) this.fail('the game never waited for a key');
      return false;
    }
    this.stuckSince = -1;
    if (this.idleSince < 0) this.idleSince = now;
    return now - this.idleSince >= 34;
  }

  /** Called once a frame, before the pad is read. */
  step(now: number): void {
    if (this.at > this.lines.length) return;
    if (this.releaseAt) {
      if (now < this.releaseAt) return;
      this.releaseAt = 0;
      this.bits = 0;
      this.gap = GAP_FRAMES;
      return;
    }
    if (this.held > 0) {
      if (--this.held === 0) {
        this.bits = 0;
        this.gap = GAP_FRAMES;
      }
      return;
    }
    if (this.gap > 0) {
      this.gap--;
      return;
    }
    if (this.until) {
      if (now < this.until) return;
      this.until = 0;
    }
    if (this.untilText) {
      if (shows(this.untilInverse ? N.inverse() : N.grid(), this.untilText)) {
        this.untilText = '';
        this.idleSince = -1;
      } else if (now > this.untilLimit) return this.fail(`"${this.untilText}" never showed`);
      return;
    }
    if (this.roaming > 0) {
      if (!this.idle(now)) return;
      if (!shows(N.grid(), this.roamUntil)) {
        N.log(`SCRIPT roam: "${this.roamUntil}" gone after ${this.roamSteps - this.roaming} steps`);
        this.roaming = 0;
        return;
      }
      this.roaming--;
      this.rand = (Math.imul(this.rand, 1103515245) + 12345) >>> 0;
      this.bits = 1 << (12 + ((this.rand >>> 16) & 3));
      this.held = PRESS_FRAMES;
      this.idleSince = -1;
      if (this.roaming === 0) N.log(`SCRIPT roam: ${this.roamSteps} steps, "${this.roamUntil}" still there`);
      return;
    }
    if (this.presses > 0) {
      if (!this.idle(now)) return;
      this.presses--;
      this.bits = 1 << this.button;
      this.held = PRESS_FRAMES;
      this.idleSince = -1;
      return;
    }
    if (this.at === this.lines.length) {
      N.log(`SCRIPT done: ${this.lines.length} steps in ${Math.round(performance.now() - this.started)} ms`);
      this.at++;
      N.quit(0);
      return;
    }
    const line = this.lines[this.at];
    const [cmd, ...rest] = line.split(/\s+/);
    const arg = line.slice(cmd.length).trim();
    switch (cmd) {
      case 'press': {
        const button = BUTTONS[rest[0]];
        if (button === undefined) return this.fail(`no button ${rest[0]}`);
        this.button = button;
        this.presses = Math.max(1, Number(rest[1] ?? 1));
        break;
      }
      case 'hold': {
        const button = BUTTONS[rest[0]];
        if (button === undefined) return this.fail(`no button ${rest[0]}`);
        if (!this.idle(now)) return;
        this.bits = 1 << button;
        this.releaseAt = now + Number(rest[1] ?? 500);
        break;
      }
      case 'type':
        if (!this.idle(now)) return;
        for (const ch of arg) this.keyboard.push(ch, 'keyboard');
        this.gap = GAP_FRAMES;
        break;
      case 'key': {
        const key = KEYS[rest[0]];
        if (key === undefined) return this.fail(`no key ${rest[0]}`);
        if (!this.idle(now)) return;
        this.keyboard.push(key, 'keyboard');
        this.gap = GAP_FRAMES;
        break;
      }
      case 'roam':
        this.roaming = this.roamSteps = Number(rest[0] ?? 100);
        this.roamUntil = rest.slice(1).join(' ');
        break;
      case 'until':
      case 'untilcursor':
        this.untilText = arg;
        this.untilInverse = cmd === 'untilcursor';
        this.untilLimit = now + 120_000;
        break;
      case 'wait':
        this.until = now + Number(rest[0] ?? 0);
        break;
      case 'idle':
        if (!this.idle(now)) return;
        break;
      case 'shot':
        if (!this.idle(now)) return;
        N.shot(arg);
        break;
      case 'expect':
        if (!this.idle(now)) return;
        if (!shows(N.grid(), arg)) return this.fail(`expected "${arg}" on the screen`);
        break;
      case 'cursor':
        if (!this.idle(now)) return;
        if (!shows(N.inverse(), arg)) return this.fail(`expected the cursor on "${arg}", inverted: "${N.inverse()}"`);
        break;
      case 'match': {
        if (!this.idle(now)) return;
        const [x0, y0, x1, y1] = rest.slice(1, 5).map(Number);
        const region = (text: string) =>
          text
            .split('\n')
            .slice(y0, y1)
            .map((l) => l.slice(x0, x1))
            .join('\n');
        const skip = rest[5] ?? '';
        const want = region(N.readFile(`${N.shotsDir}/${rest[0]}.txt`));
        const got = region(N.grid());
        const same = want.length === got.length && [...want].every((c, i) => c === got[i] || skip.includes(c) || skip.includes(got[i]));
        if (!same) return this.fail(`the screen differs from ${rest[0]}:\n${got}\n--- expected ---\n${want}`);
        break;
      }
      case 'mark':
        N.log(`SCRIPT mark ${arg} at ${Math.round(performance.now() - this.started)} ms`);
        break;
      case 'quit':
        N.log(`SCRIPT quit at step ${this.at + 1}`);
        this.at = this.lines.length + 1;
        N.quit(0);
        return;
      default:
        return this.fail(`unknown command ${cmd}`);
    }
    this.idleSince = -1;
    this.at++;
  }
}
