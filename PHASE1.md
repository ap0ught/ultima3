# Ultima III Route B, Phase 1 results: the C host, the bridge, text mode

Date: 2026-10-28. Upstream: v1.0.71 (48883a0), **unmodified**.

**Result: done.** The real game is playable end to end on the RG35XX in text form, driven only by pad presses:
title, creating a character (name typed on the on-screen keyboard), forming a party, choosing the rules, walking,
a fight (manual attack, then auto combat), Quit and save, and a fresh start that resumes the save.
- **Fidelity:** the device's save file and all 42 screen dumps are byte-identical to the x86 run of the same script.
- **The A/B rule** passes with real kernel button presses.
- **The release** is installed in `/userdata/Ports/Ultima III.pak` (README inside, no launch.sh).

## What was built

| Part | File | Lines | What it does |
|---|---|---|---|
| Host | `host/u3.c` | 910 | SDL2 + GLES2 window, QuickJS embedding and the `__native` module, the frame loop, pad and keyboard input, timers, localStorage files, signals, `--compile` |
| Raster | `host/raster.c` | 460 | the 640x384 RGB565 screen: fill, invert, blend, text, 32-px letters, UI pieces, pictures, save-under; the Standard sheets area-averaged to 16-px cells at load; a text grid for tests |
| GameIO | `js/u3/nativeIO.ts` | 1630 | upstream's `GameIO`, all 45 methods |
| Entry | `js/u3/main.ts` | 180 | upstream's main.ts without the browser: prefs, world, save, the pad through upstream's GamepadReader, the title menu |
| Runtime | `js/u3/runtime.ts`, `native.ts` | 170 | setTimeout/setInterval/requestAnimationFrame run by the host, performance.now, console, localStorage on files |
| Text map | `js/u3/textTiles.ts` | 70 | tile → letter and colour |
| Tests | `js/u3/script.ts`, `testkit/` | 600 | a pad-press script driver, `run-x86.sh`, `phase1.sh`, `evtap.c`, 4 scripts |

**How nativeIO.ts was made.** It is upstream's `ui/screen.ts` carried over to the native raster. It keeps the
40x24 layout, the message area with its folding of repeated turns ("Pass (x6)"), the prompts, the menus, the pickers,
the on-screen keyboard, the pages, the party panel and its cards. It imports upstream's own `layoutMenu`,
`applyMenuKey`, `moveCursor` and `commandMenu`, and upstream's `Keyboard` and `GamepadReader`, so key handling is
upstream's code, not a copy.

**Type check.** `tsc` checks `TextScreen implements GameIO` against upstream's interface on every build (strict, as
upstream's own settings are).

### Change from the roadmap: where the widget logic lives

The roadmap planned menus and pickers in C, answered through `request(kind, json)` and `__resolve(id, answer)`.
Reading upstream showed a cheaper and more faithful way.
- **The widgets stay in TypeScript.** Upstream's widget logic is plain TypeScript over a canvas; only its drawing
  calls needed replacing. C became a small raster server. Each widget behaves exactly as upstream's, and Phase 3's
  largest risk (reproducing screen.ts's layout rules) is mostly retired already.
- **The three bridge kinds, as built:**
  - **Fire-and-forget calls:** the drawing calls (`text`, `fill`, `invert`, `piece`, `picture`, `save`/`restore`)
    and the files.
  - **Snapshots:** not needed. JS draws the 11x11 map itself: 121 letter calls per redraw, well under a millisecond.
  - **Requests:** every wait is upstream's own Promise (the `Keyboard` queue, `setTimeout`). The host drives them
    through two entry points. `__frame(now)` runs once a frame and polls the pad through upstream's GamepadReader.
    `__timer()` runs the earliest due timer. After each call the host empties the job queue, so every timer runs as
    a task with its microtasks, as in a browser.

## Device results (RG35XX, 1.2 GHz, MinUI stopped, all test files in tmpfs)

| Test | Result |
|---|---|
| **End to end** (`play.txt`, 100 steps from a blank card) | exit 0; 45 s of play including 14 s of menus; same game on x86 and device (the same 1,365 jobs; save byte-identical; 42/42 screens identical) |
| **Resume** (`resume.txt`, new process) | Journey onward puts the party on the same square with the same wounds and the dropped chest; Quit and save; Quit exits 0 |
| **A/B rule, physical** (`phase1.sh buttons`) | presses written into `/dev/input/event1`. A (BTN_A, right) opened Organize, B (BTN_B, bottom) came back out; the same for Settings. **Pass** |
| **Startup** | 460-600 ms to the title: SDL + GL context + sheets 290-410 ms, bytecode load 15 ms, first run 120-175 ms |
| **Memory** | RSS 15.3-16.7 MB (peak 16.7 MB; GL driver mappings included) |
| **Work per frame** | idle 0.14 ms; a turn-heavy stretch 1.3-1.8 ms mean |
| **Slow frames** (over 16.7 ms) | 10-13 of 2,690 in the journey. Most are 17-23 ms (combat turns). 27-36 ms ones fall on saves (upstream's `serialize`, at doors and Quit) and on the first game frame. Each costs one late frame |
| **Idle CPU** | 1.5% of one core at the field prompt (idle turns passing included) |
| **Display** | the panel's framebuffer shows the 640x384 picture 1:1, centred with 48-line black bands |
| **SD card writes** | 4 in the whole journey (rules setting, journey autosave, Auto combat setting, Quit and save). A save with no change is skipped; every write is a synced temporary file plus rename |
| **Kernel log** | 0 lowmemorykiller, oops, RCU or segfault lines in every run |
| `-O3` versus `-O2` | identical behaviour and the same job count; the release is `-O3` per the pak rule (no measurable difference, as Phase 0 found) |

Logs and screens are in `devprof/phase1/` (`fb0.png` is the panel grab).

## Not in Phase 1 (by plan)

- **Graphics:** the map in tiles, animation, and the world map page are Phase 2 and 4. The map page says so, and
  Peer at gem draws a coloured mini map.
- **Dungeons:** the first-person view is Phase 4. Dungeons are playable on their level map round the party, with
  the heading as an arrow.
- **Sound and music:** Phase 5.
- **Tile sets:** switching is Phase 6, and so are the Visuals and Audio settings. Settings shows Auto combat,
  Gameplay, Tips and Help.
- **Export/Import of saves:** Phase 6.
- **Saving on SIGTERM:** a power-off loses play since the last door, as a closed browser tab does.

## Maintenance: pulling upstream

1. Rebuild with `./build.sh u3`.
   - `tsc` fails the build if `GameIO` or anything nativeIO.ts uses changed.
   - `testkit/run-x86.sh testkit/scripts/play.txt --seed 1` must still pass.
2. Changes to upstream's `ui/screen.ts` are carried over to `nativeIO.ts` by hand: diff screen.ts between the two
   versions. In this session upstream went from 72c70b8 to v1.0.71. `chooseMember` gained a `preferred` member,
   and nativeIO.ts follows it.

## Reproducing

```
./build.sh u3                                   # tsc + bundle, x86 host, bytecode, ARM host (-O2)
testkit/run-x86.sh testkit/scripts/play.txt --seed 1    # headless, virtual clock: ~5 s
./build.sh release                              # build/pak/Ultima III.pak (-O3)
# device: build/dev = u3, u3.qbc, evtap, phase1.sh, scripts, data/ -> /tmp/u3
sh /tmp/u3/phase1.sh play | resume | buttons | idle 60 | fb
```
