# Ultima III Route B, Phase 4 results: graceful exit, first-person dungeons, the map page

Date: 2026-10-28. Upstream: v1.0.71 (48883a0), unmodified. Phase 3 was skipped (the user's decision): its menus and
pickers came over with Phase 1.

**Result: done, installed.**
- **Graceful exit:** every way out returns to MinUI with exit code 0, saving where upstream's rules allow.
- **Dungeons:** drawn in first person, in all three of upstream's view modes.
- **The map page:** upstream's (chart, marks, cursor, legend).

All device tests pass on the installed `-O3` build. The user's own save loads in it.

## 1. Graceful exit to MinUI

| How | What happens | Device test |
|---|---|---|
| **MENU** in play | upstream's Pause menu opens with the cursor on its quit entry (START still opens it on Resume) | `quit.txt` |
| MENU, then A, on the surface out of a fight | **Quit and save**: upstream's `quit()` saves; when the save was written, `u3` exits 0 instead of showing the title | `quit.txt` + `quitcheck.txt` (the game comes back on the same square) |
| MENU, then A, in a town, castle, dungeon or fight | **Quit (no save)**, confirmed once ("Last save stays"): the game as it was saved at the last door | `noquit.txt` |
| MENU in any menu with a quit entry | jumps to it; a second MENU takes it (the title: MENU, MENU quits) | `menukey` (physical BTN_MODE via evtap) |
| **SIGTERM** (MinUI powering off) | the host calls `__quitRequest()`: at the field prompt, on the surface, out of a fight, the game is saved exactly as Quit and save would; elsewhere the last save stands; exit 0. A second signal or 2 s ends at once | `sigterm` (a real kill -TERM), then `quitcheck.txt` |

**Addendum (same day, after the user's on-device test): the fade to black.** The user saw an older frame flash
just before MinUI came back. Two causes, both measured on the device by grabbing the buffer on show while `u3`
ended (`phase1.sh fade [BIN]`):
- **The flash itself.** The panel scans out of rotating buffers (GL flips through three, fb0 offsets 0/480/960).
  When the GL context ends, the display pans back to offset 0. That buffer still held an older frame (the Pause
  menu), which stayed up until MinUI drew.
- **A title frame.** After Quit and save, `play()` calls `N.quit(0)` and returns into upstream's `mainMenu`, which
  paints the title in the same frame. The host presented that frame on the way out.

**The fix, all in the host (`u3.c`):**
- `N.quit` presents the screen as it stands at that moment, and nothing drawn after it reaches the panel. The last
  picture is the one the player quit on, with upstream's "Quit & save... N Moves" lines.
- After the loop, `gl_fade_out` dims that picture to black through a shader multiplier, cosine-eased, over 16
  vsyncs (306-314 ms measured). It then clears and swaps three more times, so every buffer is black, and destroys
  the context and window before `SDL_Quit`.
- A second SIGTERM skips the fade and only clears (49 ms).

Measured brightness during the fade: 30.1 → 29.1 → 25.9 → 23.6 → 18.1 → 15.2 → 9.4 → 4.4 → 2.5 → 0.2 → 0. After
the exit, all three buffers read 0 (before the fix, offset 0 showed the Pause menu at full brightness). Every exit
path (`quit`, `menukey`, `noquit`, `sigterm`, `play`, `resume`, `dungeon`) logs the fade and exits 0. The user's
own save loads in the build. Only `u3` and the README were reinstalled.

**How it's built:**
- **The MENU key.** main.ts turns each MENU press (pad bit 16, which upstream's GamepadReader doesn't read) into a
  key of its own. nativeIO.ts reads it as upstream's Pause key everywhere, and remembers it was MENU: the Pause
  menu then opens on its quit entry, and menus jump to theirs.
- **Leaving after Quit and save.** The game ends only through `quit()`, so main.ts exits once `game.run()` returns
  with the save written.
- **Untouched upstream rules:** where saving is allowed, and the autosave at every door.

## 2. First-person dungeons

Upstream paints the Standard set's dungeon sheet at run time with Canvas 2D (`dungeonArt.ts`: bricks, mortar,
perspective joints, a radial fade): the "paths and gradients" risk of the roadmap. It's retired by **baking**:
- **The baker.** `js/tools/prebake.ts` runs upstream's own `paintDungeonSheet` at build time on Skia
  (`@napi-rs/canvas`, the engine Chrome draws with) and writes PNGs.
- **On the device.** Only pixel copies remain:

| Part | Where | What |
|---|---|---|
| Baked sheet | `Standard-DungeonHalf.png` + `-HalfMask.png` (1500x256) | upstream's sheet averaged 2:1, the mask beside it as grey (a premultiplied canvas loses colour under a clear mask, which cost the ladders their wood at first) |
| Composer | `host/raster.c r_dng_*` | composes the 300x256 view the browser shows: the corridor, wall pieces copied pixel for pixel (upstream's rectangles all fall on even coordinates), masked side walls, doorway trapezoids antialiased 2x2, chests, ladders, the dim of a dying torch, the secret writing (baked too) |
| Renderer | `js/u3/dungeonView.ts` | upstream's DungeonRenderer: the wall rectangles from its exported `sheetRegions()`, the door, chest and ladder tables copied unchanged; composes only when the view changes |
| Modes | `nativeIO.ts paintDungeon` | upstream's three: first person; first person + the 5x5 auto-map beside the messages (text clipped under it, as upstream); top down with the view small in the overlay's place. Secret doors on the map get upstream's one out-of-place pixel |

**Fidelity:** the half-size composition against upstream's own pipeline (compose at 600x512, then average): the same
pixels within 9 levels at most, a mean of 0.17 levels.

## 3. The map page

Upstream's `showMap`:
- **Pages:** where the party is, Sosaria, Ambrosia once seen, and a visited town's or castle's own map through A.
- **Marks** (worldMap.ts): the party blinking, towns and castles known but not seen as ink signs, moongates as
  their moons.
- **The cursor:** upstream's bracket cursor in the frame's edge colours.
- **The legend and its keys.**
- **The chart:** Sosaria's chart (`chart.ts drawChart`: paper grain, inked coasts, aged edges) is baked at its
  exact on-screen size (352 px).
- **Paint cost:** the art (chart + seen squares + signs + moons) is composed once into a sprite per page. A blink
  repaint is only the art, the party's box and the cursor; the legend is redrawn only after a key.

## Device results (RG35XX, 1.2 GHz, installed -O3 build)

| | Result |
|---|---|
| Exits (`quit`, `quitcheck`, `noquit`, `menukey`, `sigterm`) | all exit 0; saves where expected, resumes on the same square |
| Regression (`play`, `resume`, `buttons`, `anim`) | pass |
| `dungeon.txt` (`--at place:doom`: torch from upstream's cheat, walk, turn, the three view modes) | pass |
| `worldmap.txt` | pass |
| First dungeon view | 93 ms, once: the sheet's load (329 ms before the half-size bake) |
| A dungeon step | under one frame (16.7 ms); one frame of 23 ms in the run |
| Map page | 79 ms to open; blink repaints under a frame |
| Idle CPU, map animating | 6.9% of one core |
| Memory | RSS 18-19 MB (22 MB peak while the dungeon sheet loads) |
| Startup | 0.6 s |
| Kernel log | 0 hits |

## Tooling added

- `./build.sh bake`: the baked PNGs (`release` runs it).
- `--at START`: tests only. Upstream's development starts (devStarts.ts), as its dev build's `?at=`.
- Script commands: `match SHOT X0 Y0 X1 Y1 [SKIP]` compares a screen region with an earlier shot (skipping the
  whirlpool, which drifts in real time and isn't saved), and `press MENU`.
- `phase1.sh menukey | sigterm`.
- x86 runs use `build/data` (upstream's public data plus the baked PNGs).

## Not yet

- **Sound and music:** Phase 5.
- **The other eleven tile sets:** Phase 6. Each needs its sheets and its own baked dungeon (upstream's painter has
  a style for every set).
