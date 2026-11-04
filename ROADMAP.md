# Ultima III on the RG35XX: Route B blueprint (QuickJS game logic + C/SDL front end)

Decided 2026-10-28. **Phase 0 done 2026-10-28: GO** (see PHASE0.md). **Phase 1 done 2026-10-28** (see PHASE1.md: playable end to end in text mode on the device; pak installed). **Phase 2 done 2026-10-28** (see PHASE2.md: Standard tiles, animation, combat arena; pak updated). **Phase 3 skipped** (user, 2026-10-28: its UI came with Phase 1). **Phase 4 done 2026-10-28** (see PHASE4.md: graceful exit to MinUI, first-person dungeons from a build-time-baked sheet, the map page; pak updated). **Phase 5 done 2026-10-28** (see PHASE5.md: upstream's sound.ts and music.ts unmodified on a Web Audio shim over a C mixer with Chrome-style band-limited oscillators; plus the exit fade to black; pak updated). **Phase 6 re-scoped by the user 2026-10-28: Castellano antiguo localization** (presentation layer only; the other tile sets were set aside, then **added 2026-10-29**: all twelve, see PHASE6.md). Step 1 done: font path (Standard-Font-Spa.png, UTF-8), i18n.ts hooks in nativeIO.ts, Language setting, catalogue (i18n/catalogue.json), first draft (i18n/es.json) and translation_review.md for the user's decisions. **Step 2 done 2026-10-28** (see PHASE6.md): the user's decisions applied, the whole game translated, Castilian wall writing baked, i18ncheck and the Castilian harvest clean; pak updated; translation_review_2.md lists what is still open. Upstream: `workspace/ports/ultima3` (synthwave-pixel; v1.0.63 at Phase 0, v1.0.71 (48883a0) from Phase 1).
This folder holds everything that is ours. **Upstream's `web/src/game/` is used unmodified.**

## Ground rules (apply in every phase)

- **Menus: A (right face button) = accept/advance, B (bottom) = back/cancel.** It is a hard rule, enforced in the C input layer and checked on the device. Upstream's controller mode already has a B-backs-out path through every prompt; we only map the physical buttons to it.
- **Upstream stays untouched.** Browser-only APIs the game calls (`localStorage` in save.ts) are met by JS shims, never by patches. Pulling upstream means rebuilding the bundle. `tsc` type-checks our `GameIO` implementation against upstream's interface, so a changed interface fails the build instead of the game.
- **Device tests:**
  - Run at 1.2 GHz (`overclock.elf 1296000`) from my own harness, never through a launch script.
  - Fixtures live in tmpfs `/tmp`, never bulk files on `/userdata`.
  - The release writes its save and settings only when they change.
- **Release:** a stripped `-O3` build in a pak, plus a launch README (no launch.sh).

## Architecture

```
 ┌──────────────────────────── u3 (one C process) ─────────────────────────────┐
 │  QuickJS runtime (quickjs-ng)                    C / SDL2 host              │
 │  ┌──────────────────────────────┐    native.*   ┌─────────────────────────┐ │
 │  │ upstream web/src/game/*.ts   │ ───────────▶  │ UI model + renderer     │ │
 │  │  (World, rules, combat,      │  sync calls,  │  640x384 RGB565 → GLES2 │ │
 │  │   viewport, context, cards,  │  snapshots    │ menus, pickers, pages   │ │
 │  │   journal, worldMap, tips…)  │               │ audio mixer + QTMA synth│ │
 │  │ ours: nativeIO.ts (GameIO),  │  ◀─────────── │ input (A/B rule), timers│ │
 │  │       shims.ts, main.ts      │  resolve(id,  │ files (save/settings)   │ │
 │  └──────────────────────────────┘    answer)    └─────────────────────────┘ │
 └──────────────────────────────────────────────────────────────────────────────┘
```

**C owns the frame loop; JS owns the game's control flow.** The game logic stays exactly as upstream wrote it: async functions that `await` the GameIO.

### The I/O bridge

> **As built in Phase 1 (PHASE1.md):** the widget logic stayed in TypeScript. `nativeIO.ts` is upstream's
> `ui/screen.ts` carried over to a native raster (text, fill, invert, pieces, pictures, save-under), with upstream's
> own menu, Keyboard and GamepadReader code. Requests are upstream's Promises, driven by the host's `__frame` (pad,
> animation frames) and `__timer` (setTimeout). Snapshots weren't needed: JS draws the map, under 1 ms. Phase 2 adds
> tile and sheet drawing calls to the raster, and nativeIO.ts takes over upstream's paint code for them. The design
> below is the original plan, kept for reference.

`nativeIO.ts` implements upstream's `GameIO` interface (game/io.ts, ~45 methods) on top of a C module `native`. The methods fall into three kinds:

1. **Fire-and-forget (synchronous native calls).** `print`, `printMessage`, `prompt`, `sound`, `music`, `textAt`, `centreText`, `clearTiles`, `showImage`, `showTitle`, `showGameFrame`, `highlightMember`, `showWind`, `showMoons`, `flushKeys`, `queueKeys`.
   - Each updates the C-side UI model (message rows, cursor, picture shown, highlights) and returns at once.
   - Strings cross as UTF-8; numbers as numbers.
2. **Snapshots (synchronous, carry state the renderer needs).** JS computes, C draws:
   - `redrawMap()`: JS runs upstream's `viewport.ts` and passes an 11×11 grid of shape IDs and overlays as a `Uint16Array` (zero-copy through `JS_GetArrayBuffer`), plus the party, monster and combat markers. The same goes for the combat arena and the dungeon view (the dungeon cells in front of the party).
   - `updateStats()`: the four party boxes (name, HP, MP, food, status, colour) as one small packed record.
   - Wind, moons, gold/food on the borders: small packed records.
   - C keeps the last snapshot and re-renders it every frame. Tile animation (water, flags, the blinking party) is driven by the C frame clock, so JS isn't involved per frame.
3. **Requests (asynchronous: the game waits).** `waitKey`, `waitKeyOrTimeout`, `waitCommand`, `chooseMember`, `chooseDirection`, `chooseOption`, `chooseFromList`, `allocatePoints`, `inputText`, `inputTextAt`, `pause`, `flashTiles`, `flashSpell`, `flashMember`, `showMiniMap`, `showMiniDungeon`, `showMap`, `showJournal`, `showSettings`, `showPause`, `playEnding`.
   - JS calls `native.request(kind, payload)`. The payload holds the request's data: for `chooseOption`, the options with key, label, hint, colour, disabled flag and card lines, as JSON; menus are human-paced, so JSON is cheap.
   - C returns a request ID. JS returns a Promise and keeps its resolver in a map keyed by the ID.
   - C runs the matching UI widget (menu window, picker, timer, flash animation, full-screen page) over the following frames. When it has an answer, it calls the JS function `__resolve(id, answer)`.
   - Full-screen pages (journal, world map, help) get their *content* from upstream's own modules (journal.ts, worldMap.ts, tips.ts), serialized once when the page opens. C does the layout, scrolling and drawing.

**Frame loop (C, paced by vsync at 60 Hz):**
1. Poll SDL events and apply the A/B rule. On MinUI's MENU button / SIGTERM, ask for a clean quit.
2. Feed input to the active widget; if it produced an answer, call `__resolve`.
3. Fire due timers (the `setTimeout` shim, `pause(ms)`, the idle Pass timeout).
4. Drain `JS_ExecutePendingJob` until no job is left. The game advances to its next `await`, emitting fire-and-forget calls and snapshots along the way.
5. Render the UI model → 640×384 RGB565 → GLES2 present (the Sonic Mania path, rotating textures), letterboxed 1:1 in 640×480.

Keys that arrive while JS is busy queue in C, like the browser version: presses older than 300 ms are dropped when the game next asks (upstream's rule, kept).

**Other native services:**
- `native.readFile` for `resources.json` and pictures.
- `native.saveWrite` / `saveRead`: atomic write (tmp + fsync + rename), only when the content changed. `localStorage` is shimmed onto it, so upstream's save.ts and automap store work unmodified, and save files stay JSON-compatible with the web and desktop versions.
- `native.now`, `native.log`.

### What stays in JS, what is written in C

| Stays JS (upstream, unmodified) | Written in C (ours) |
|---|---|
| all of `game/`: rules, combat, spells, dungeon logic, shops, dialogue, autocombat | frame loop, QuickJS embedding, `native` module |
| `viewport.ts`, `context.ts` (command order), `cards.ts`, `journal.ts`, `worldMap.ts`, `automap.ts`, `tips.ts`, `help.ts` text | renderer: tiles, border pieces, bitmap fonts, party panel, message area, effects |
| `save.ts` (through the localStorage shim) | menu windows, pickers, on-screen keyboard, pages: the drawing and navigation half of `ui/screen.ts` + `ui/menus.ts` |
| | first-person dungeon renderer (`ui/dungeonArt.ts`, `dungeonView.ts`) |
| | audio: WAV mixer, QTMA music parser + synth (`ui/music.ts`) |
| | image loading (stb_image), tile-set switching |

Not ported: touch controls, full-screen toggling, update checks, the PWA, the boot-hold screen, and probably the CRT scanline overlay.

## Phases (6 phases, 6-7 sessions)

| # | Phase | Delivers | Proves |
|---|---|---|---|
| 0 | **Headless proof** | quickjs-ng cross-built; upstream game + fuzzer bundled and running on the device with no graphics | speed, memory, startup, determinism versus node; the bridge's call cost |
| 1 | **Host + bridge** | `u3` C host: SDL2/GLES2 window, QuickJS embedded, `native` module, request/resolve, timers, files, SIGTERM; `nativeIO.ts` implementing all of GameIO; a 40×24 bitmap-font text screen and a plain list picker | the real game playable end to end in text form on the device (character creation → walking → a fight → saving) |
| 2 | **Map renderer** | tile sheets → RGB565, border and frame pieces, 11×11 viewport from snapshots, animation, party panel, moons/wind, scrolling message area, flashes/inverse, combat arena, full-viewport pictures; Standard tile set first | the game looks like upstream's Standard mode in the field, towns and combat |
| 3 | **Controller UI** (largest; may take 2 sessions) | command menu (ordered by context.ts), option and list windows with cards and hints, member and direction pickers on the border, allocatePoints, on-screen keyboard for names and Other words, title and character creation, Pause and Settings menus; **A = accept, B = back** | every prompt answerable with the pad; the A/B rule checked by injected presses in the real menus |
| 4 | **Pages + dungeons** | journal, world map, mini map, dungeon auto-map, help/tips pages; the first-person dungeon renderer (polygons, gradients) | all full-screen features plus a dungeon run |
| 5 | **Audio** | SDL audio callback mixing the 16-bit WAV effects; the QTMA `.mov` note-event parser and oscillator synth (port of music.ts); volume settings; pause | sound and music matching the browser by ear, under 5% CPU |
| 6 | **Tile sets, polish, release** | all 12 tile sets and fonts, settings persistence, save import/export, RAM/CPU check, stripped release pak + launch README | ready for MinUI |

Biggest risks, and where each is retired:
- QuickJS speed on the Cortex-A9: Phase 0.
- `ui/screen.ts` is dense (2.6k lines) and its layout rules must be reproduced: Phase 3.
- Dungeon art drawn with Canvas paths and gradients: Phase 4.
- Matching the browser's synth timbre: Phase 5.

## Phase 0 plan: headless proof

**Goal.** Before any graphics, prove that upstream's game logic, unmodified, runs on the device under QuickJS:
- fast enough;
- small enough;
- identical to node.

Also measure what the bridge will cost.

### What gets built

1. **Toolchain** (in this folder):
   - `docker/Dockerfile.js`: node 22 + pinned esbuild and typescript. The host has no node; downloaded once.
   - `third_party/quickjs-ng`: a pinned release tag. quickjs-ng is the maintained fork: ES2023, faster, with an embedding API close to Bellard's.
   - `build.sh`: builds QuickJS and our runner twice:
     - for x86 (reference, inside Docker);
     - for ARM with `/opt/rg35xx` (`-O2 -marm -mcpu=cortex-a9 -mfpu=neon-fp16 -mfloat-abi=hard`, never `-ffast-math`, since JS numbers must stay IEEE-exact).
2. **Bundle.**
   - esbuild bundles upstream's own fuzzer entry `web/tools/sim/fuzz.ts`, its test helpers and the whole `game/` into one ES2022 IIFE script.
   - Node built-ins are aliased to `js/shims.ts`:
     - `node:fs` readFileSync → `native.readFile`;
     - `node:path`, `node:url` → string helpers;
     - `process.argv`, `process.exitCode`, `console.log`, `Date.now`.
   - A second entry, `js/bench.ts`, wraps the fuzzer's `FakeIO.waitKey` to time each key, and reports a histogram, the GC count and the heap size.
3. **`u3bench` runner** (C, ~300 lines):
   - creates the QuickJS runtime;
   - registers the `native` module (readFile, now, print, rss, heap stats);
   - loads the bundle from source *or* from precompiled bytecode;
   - drains the job queue;
   - prints timings.
   - A `--bridge` mode runs two micro-benchmarks:
     - 100k JS→C native calls (with a string, and with a 121-cell `Uint16Array` snapshot);
     - 10k `request` → C `__resolve` → resumed `await` round trips, the exact path a key press will take.

### Tests (device at 1.2 GHz, MinUI left running, all files in `/tmp`)

| # | Test | How | Pass |
|---|---|---|---|
| 1 | **Determinism** | the same fuzzer arguments (`fights=50 travels=10 seed=1..20`) under node (Docker), u3bench x86 and u3bench ARM; diff the output, timing lines excluded | identical output. Any difference is investigated first; the suspects are libm-dependent float results and `Math.random`, which upstream uses in 2 places |
| 2 | **Throughput** | full default fuzzer run (300 fights, 60 travels) on the device | completes; keys/s recorded (node baseline on the host for comparison) |
| 3 | **Per-key latency** | bench.ts histogram over ≥100k keys, including autocombat planning and monster turns | median < 2 ms, p99 < 10 ms, max < 50 ms |
| 4 | **Startup** | time to parse the bundle + `resources.json` + create a new World; source versus bytecode | < 1.5 s (bytecode expected to be well under) |
| 5 | **Memory** | RSS and JS heap after the full run; GC pause maximum | RSS < 48 MB, heap < 32 MB, GC pause < 16 ms |
| 6 | **Bridge cost** | `--bridge` micro-benchmarks | native call < 2 µs; key round trip < 50 µs |
| 7 | **Stability** | a 30-minute fuzz soak, watching `/proc/kmsg` for lowmemorykiller/oops | no kills, no growth in RSS |

### Decisions Phase 0 settles

- **Source or bytecode in the pak.** Bytecode must be generated by an ARM qjsc (under qemu in Docker, or once on the device into `/tmp`); never generated at every launch on the SD.
- **quickjs-ng versus Bellard's QuickJS,** if ng shows any incompatibility.
- **Fallback levers if the latency targets are missed, in order:**
  - bytecode, and `-O3` for QuickJS;
  - moving one hot pure function to a C native, found by the SIGPROF sampler from the Mania port, e.g. line of sight or the viewport build;
  - JIT is not available.
- **No-go criterion:** p99 > 50 ms after the levers, or a determinism difference that can't be explained. Then we come back to the Route A/B discussion with numbers.

### Phase 0 output

`PHASE0.md` in this folder:
- the measured table;
- the determinism diff result;
- the go/no-go recommendation.
