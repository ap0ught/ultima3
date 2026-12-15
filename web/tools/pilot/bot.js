// The pilot: a controller-only player for the development build (see README.md here). It presses only what a
// controller has - the d-pad, A, B, X, Y and the system button, sent as keydown events, the path a player's keys
// take - and reads the game through the development hook (window.u3) to plan, never writing it. Evaluate it in the
// page's console; it defines window.bot.
(() => {
  const u3 = window.u3;
  if (!u3) throw new Error('bot.js: no window.u3 here (open the development build)');
  if (u3.screen.inputMode !== 'controller') console.warn('bot.js: the game is in keyboard mode; open it with ?controller');

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** The keys the keyboard stands in for a controller with: arrows for the d-pad, Z X C V for A B X Y. */
  const KEYS = {
    up: 'ArrowUp',
    down: 'ArrowDown',
    left: 'ArrowLeft',
    right: 'ArrowRight',
    A: 'z',
    B: 'x',
    X: 'c',
    Y: 'v',
    pause: 'Escape',
  };
  const Loc = { Sosaria: 0, Dungeon: 1, Town: 2, Castle: 3, Combat: 0x80, Ambrosia: 0xff };
  /** Nav directions (game/navigate.ts) as controller keys. */
  const DIRKEY = { north: 'up', south: 'down', east: 'right', west: 'left' };

  const log = [];
  const say = (line) => {
    log.push(line);
    console.log(`bot: ${line}`);
  };
  const W = () => u3.world;
  const menu = () => u3.screen.menu;
  /** NPC-aware navigation (src/game/navigate.ts), exposed on the debug hook: routing around fixed
   * townsfolk, giving wanderers' next squares a wide berth, sidestepping when boxed in. */
  const nav = u3.navigate;
  if (!nav) throw new Error('bot.js: this build has no u3.navigate (reload the page on a current dev build)');

  /** Until the game waits for a key (a menu open counts), or `ms` pass. */
  async function idle(ms = 15000) {
    const until = performance.now() + ms;
    while (performance.now() < until) {
      if (u3.keyboard.waiting) {
        await sleep(40);
        if (u3.keyboard.waiting) return true;
      }
      await sleep(25);
    }
    return false;
  }

  /** Press a controller key (`up`, `A`, `pause` ...) `n` times, each once the game is waiting. */
  async function press(key, n = 1) {
    const code = KEYS[key];
    if (!code) throw new Error(`bot.press: no key "${key}"`);
    for (let i = 0; i < n; i++) {
      await idle();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: code, bubbles: true }));
      await sleep(60);
    }
  }

  /** Whether the game is asking "Who?" (a member's highlight in the stats boxes, the border saying "Who?"). */
  const askingWho = () => u3.screen.selectedMember >= 0;

  /** Answer a pending "Who?" with the member highlighted (the first offered), as A does. True if one was asked. */
  async function answerWho() {
    await idle();
    if (!askingWho()) return false;
    await press('A');
    await idle();
    return true;
  }

  /** In the open menu, move to the item that matches `re` and choose it. */
  async function choose(re) {
    await idle();
    const m = menu();
    if (!m) throw new Error(`bot.choose ${re}: no menu open`);
    const i = m.items.findIndex((t) => re.test(t));
    if (i < 0) throw new Error(`bot.choose ${re}: not in ${m.title}: ${m.items.join(' | ')}`);
    while (menu() && menu().cursor !== i) await press(menu().cursor < i ? 'down' : 'up');
    await press('A');
  }

  /** A command from the command menu (A), by its label. */
  async function command(re) {
    await press('A');
    await choose(re);
  }

  /**
   * The first step toward a square for which `done(x, y)` holds, from navigate.ts: fixed townsfolk
   * routed around, wanderers' next squares penalized, tabu squares penalized. Recomputed every
   * step (walkUntil calls it per turn), because the townsfolk move at the end of each turn.
   */
  function firstStep(done, tabu) {
    const dir = nav.navFirstStep(W(), done, { tabu });
    return dir ? DIRKEY[dir] : null;
  }

  /** Until the fight is over, auto combat (the Pause menu's setting) playing it. */
  async function fight() {
    if (!W().combat) return;
    if (!W().autoCombat) await autoCombat(true);
    say('a fight');
    while (W().combat) {
      if (menu()) await press('B');
      await sleep(250);
    }
    await idle();
    say(W().memberAlive(0) || W().memberAlive(1) || W().memberAlive(2) || W().memberAlive(3) ? 'won' : 'the party fell');
  }

  /** Turn the Pause menu's Auto combat on or off. */
  async function autoCombat(on) {
    await press('pause');
    const m = menu();
    const line = m && m.items.find((t) => /^Auto combat/.test(t));
    if (line && /On$/.test(line) !== on) await choose(/^Auto combat/);
    await choose(/^Resume/);
  }

  /**
   * The key-press analogue of autojourney.ts journeyToGoal (which drives commands.move directly):
   * same tabu/sidestep shape, but through real keydowns so tours exercise the player's path.
   * Walk (or sail) toward a square for which `done(x, y)` holds, taking fights as they come. True on
   * arrival (`arrived`, which defaults to `done`). Replanned every turn through navigate.ts with the
   * last few squares as tabu, so a wandering townsman cannot set up an oscillation. With no way
   * there this turn, sidestep out of the wanderers' way (yielding lets them pass the doorway, where
   * merely passing in place may not), and only then pass a turn, `patience` times before giving up.
   * Patience deliberately diverges from journeyToGoal's bounds (40 passes / 12 sidesteps): the
   * bot is watched live, so its default 3 keeps tours snappy; callers that must wait out a
   * doorway crowd pass 12 (or 30 to exit a passage), matching the driver's own limits.
   */
  async function walkUntil(done, most = 400, patience = 3, arrived = done) {
    let stuck = 0;
    let asideRun = 0;
    const recent = [];
    for (let i = 0; i < most; i++) {
      await idle();
      if (await answerWho()) continue; // a step into Lord British asks who will speak; a direction would only move the highlight
      if (W().combat) await fight();
      if (arrived(W().x, W().y)) return true;
      recent.push(`${W().x},${W().y}`);
      if (recent.length > 8) recent.shift();
      const tabu = new Set(recent.slice(0, -1));
      const dir = firstStep(done, tabu);
      if (!dir) {
        const aside = nav.navStepAside(W(), { tabu });
        if (aside && ++asideRun <= patience + 2) {
          await press(DIRKEY[aside]);
          continue;
        }
        if (++stuck > patience) return false;
        await press('B');
        continue;
      }
      stuck = 0;
      asideRun = 0;
      await press(dir);
    }
    return false;
  }

  /**
   * Walk to (x, y) on the current map. If a movable creature is standing on
   * the destination, head beside it and wait there (passing/sidestepping)
   * until it moves off, rather than bumping into it: arrival is still the
   * square itself.
   */
  const walkTo = (x, y) => {
    const occupiedByMovable = () => {
      const occ = W().monsters.at(x, y);
      return occ >= 0 && nav.isMovableNpc(W(), occ);
    };
    const goal = (px, py) => (occupiedByMovable() ? Math.abs(px - x) + Math.abs(py - y) === 1 : px === x && py === y);
    return walkUntil(goal, 400, 12, (px, py) => px === x && py === y);
  };

  /** A place's square on Sosaria, by a start of its name (autojourney.ts placeSquare, via the hook). */
  function placeSquare(name) {
    const p = nav.placeSquare && nav.placeSquare(W(), name);
    if (!p) throw new Error(`bot: no place "${name}"`);
    return p;
  }

  /** Walk to a town's, castle's or dungeon's square on Sosaria and Enter it. */
  async function enterAt(name) {
    const p = placeSquare(name);
    say(`to ${p.name} at ${p.x},${p.y}`);
    if (!(await walkTo(p.x, p.y))) return say(`could not reach ${p.name}`);
    await command(/^Enter/);
    await idle();
    say(W().current.id === p.id ? `in ${p.name}` : `did not get into ${p.name}`);
  }

  /**
   * In a town or castle: walk into everyone once. Each approach locks onto the nearest person
   * first (a wanderer is a moving goal: seeking "beside anyone" dithers between two of them),
   * walks beside that one through navigate.ts, then bumps into them to talk.
   */
  async function talkAll(most = 40) {
    const w = W();
    const done = new Set();
    const failed = new Set();
    for (let n = 0; n < most; n++) {
      const people = [];
      for (let i = 0; i < 32; i++) if (w.monsters.type(i) && !done.has(i) && !failed.has(i)) people.push(i);
      if (!people.length) break;
      const dist = (i) => Math.abs(w.monsters.x(i) - w.x) + Math.abs(w.monsters.y(i) - w.y);
      const target = people.reduce((a, b) => (dist(b) < dist(a) ? b : a), people[0]);
      const besideTarget = (x, y) => Math.abs(w.monsters.x(target) - x) + Math.abs(w.monsters.y(target) - y) === 1;
      if (!(await walkUntil(besideTarget, 120, 12))) {
        failed.add(target); // unreachable just now (behind a counter, a locked door): try the next person
        continue;
      }
      const i = besideTarget(w.x, w.y)
        ? target
        : people.find((j) => Math.abs(w.monsters.x(j) - w.x) + Math.abs(w.monsters.y(j) - w.y) === 1);
      if (i === undefined) {
        failed.add(target);
        continue;
      }
      const dx = w.monsters.x(i) - w.x;
      const dy = w.monsters.y(i) - w.y;
      await press(dx > 0 ? 'right' : dx < 0 ? 'left' : dy > 0 ? 'down' : 'up');
      await answerWho(); // Lord British asks who will speak to him
      done.add(i);
      say(
        `talked: ${u3.screen.textRows
          .slice(-6)
          .map((r) => r.join('').trim())
          .filter(Boolean)
          .join(' / ')}`,
      );
    }
    say(`talked to ${done.size}`);
  }

  /**
   * Leave a town or castle by its nearest edge. The game takes the party out at the end of a turn on the west or north
   * edge (turn.ts endTurn); a step off the east or south edge wraps round to them.
   */
  async function leave() {
    const w = W();
    const size = w.current.size;
    const outside = () => w.party.location === Loc.Sosaria;
    const edge = (x, y) => outside() || x === 0 || y === 0 || x === size - 1 || y === size - 1;
    await walkUntil(edge, 600, 30); // the townsfolk in a passage the only way out are waited for longer
    if (!outside()) {
      await press(w.x === 0 ? 'left' : w.x === size - 1 ? 'right' : w.y === 0 ? 'up' : 'down');
      await idle();
    }
    say(outside() ? `out, at ${w.x},${w.y}` : 'still inside');
  }

  /** A PNG of the canvas, to tools/pilot/shots.mjs (screenshots/<name>.png at the repository's root). */
  async function shot(name) {
    await idle();
    // The game's canvas with the letters laid over it (src/ui/letterLayer.ts: the canvas just after it), at its size.
    const screen = document.getElementById('screen');
    const canvas = document.createElement('canvas');
    canvas.width = screen.width;
    canvas.height = screen.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(screen, 0, 0);
    const letters = screen.nextElementSibling;
    if (letters?.tagName === 'CANVAS' && letters.style.display !== 'none') ctx.drawImage(letters, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    try {
      await fetch(`http://127.0.0.1:5199/?name=${encodeURIComponent(name)}`, { method: 'POST', body: blob });
      say(`shot ${name}`);
    } catch {
      say(`no shot ${name}: is the screenshot server running? (node web/tools/pilot/shots.mjs)`);
    }
  }

  /** For each place: walk there, go in, talk to everyone, take a shot, and leave. */
  async function tour(names, shots = false) {
    for (const name of names) {
      await enterAt(name);
      if (W().party.location === Loc.Town || W().party.location === Loc.Castle) {
        if (shots) await shot(`tour-${name}`);
        await talkAll();
        await leave();
      }
    }
  }

  window.bot = { press, idle, choose, command, walkTo, walkUntil, enterAt, talkAll, leave, fight, autoCombat, shot, tour, log };
  say('ready');
})();
