# Ultima III: Exodus for the Anbernic RG35XX (MiaUI port)

The [synthwave-pixel remake of Ultima III](https://github.com/synthwave-pixel/ultima3) (v1.0.71), running natively on the RG35XX: Cortex-A9 armhf, PowerVR SGX544 (**OpenGL ES 2.0 only**), 640×480.
- **Upstream is used unmodified.** Its TypeScript game logic runs as is under [QuickJS-ng](https://github.com/quickjs-ng/quickjs), inside `u3`, a small C/SDL2/GLES2 host. Both are git submodules of this repository, pinned to the tested versions.
- **Speed:** about 11% of one core at 1.2 GHz while the map animates with music playing. It starts in under a second and uses about 20 MB of RAM.
- **Picture:** the game's 640×384 screen, pixel-perfect (1:1), centred on the panel.
- **Extras:** all **twelve tile sets**, sound and music, and a full *castellano antiguo* translation, switchable at any time.

Ultima III is by Richard Garriott and Origin Systems (1983); the Macintosh port it builds on is by Leon McNeill of LairWare. See [Credits and licenses](#credits-and-licenses).

MiaUI 🐱 original port.

## The game on the RG35XX

`u3` draws the game in any of upstream's twelve tile sets (Standard by default; Pause or Settings → `Visuals`).

Everything else is upstream's: the menus, the message area, the party panel, combat, the journal, the Pause menu and the saves.

**Tile sets:** Standard, Lairware, PC VGA, Nintendo, PC Ultima V, PC MCGA, Apple II Color, Apple II Mono, Macintosh B&W, PC EGA, PC CGA and Commodore 64, as upstream draws them: each set's tiles, font, frame and pictures, its moons and its dungeon.
- Outside Standard, a member's state is the Apple II's letter after the name (G, L, P, D, A) rather than a colour.
- Every font has the Castilian letters.
- The choice is kept with the other settings.

### Language: castellano antiguo

Pause → `Language: English` switches the screen to *castellano antiguo* (`Lengua: Castellano`), and back.
- **Only the screen changes.** The game and its saves stay English, so a save moves freely between the two languages.
- **Everything is translated:** menus, messages, combat, shops, the townsfolk, the pubs' rumours and Radrion's rhyme, Ztats, the journal, tips, help, cards, the dungeons' wall writing and the towns' signs.
- **Names stay:** people and invented places keep theirs (Lord British, Britain, Yew, Morinia...), while the descriptive parts of place names are translated (Fuegos del Infierno, Cañón de la Muerte). The spells keep their own names too (REPOND, MITTAR...).
- **Other's words** are shown in Spanish (BUSCAR, SOBORNAR, REZAR, INSERTAR, CAVAR) and may be typed either way. The game is given the English word.

## The pak

| File | What it is |
|---|---|
| `u3` | the program (ARM, stripped, `-O3`). **This is what to run.** |
| `u3.qbc` | the game: upstream's code with the port's screen, as QuickJS bytecode |
| `data/data/resources.json` | upstream's game data (maps, talk, monsters) |
| `data/graphics/<Set>-*.png` | each tile set's sheet, font, frame pieces and pictures (upstream's GIF and JPG ones converted to PNG), and its first-person dungeon sheet, which upstream paints at run time and this build paints once, at build time, with upstream's own code |
| `data/graphics/<Set>-Font-Spa.png` | the set's font with the Castilian letters (ÁÉÍÓÚÑáéíóúñ) appended, used in both languages |
| `data/graphics/Standard-Chart.png`, `-Secrets.png`, `-DungeonHalfMask.png` | Sosaria's chart, the dungeons' secret writing (in English and in Castilian) and the dungeon walls' mask, shared by every set |
| `data/sounds/standard/*.wav`, `data/sounds/*.wav` | upstream's sound effects: the Standard set and the Lairware (Mac) set |
| `data/music/Song_*.mov` | upstream's tunes (QuickTime music: note lists, not audio) |
| `README.md` | this file |

The game creates `saves/` on the first save: `ultima3.save` (the game) and `ultima3.settings`, plus `u3.language` once the language is changed. **Keep `saves/` when you replace the pak.**

## Launching

MiaUI supplies the pak's `launch.sh`. For any other setup, everything it needs is here:

```sh
cd "/userdata/Ports/Ultima III.pak"    # optional: u3 finds its files from its own location
./u3
```

- **CPU:** tested at 1.2 GHz (`overclock.elf 1296000`); a lower speed is fine to save battery. With **Battery saver** on (Pause → Gameplay), the map stops animating a minute after the last press, and the game then uses next to nothing.

Options, all optional:

| Option | Effect |
|---|---|
| `--save DIR` | where the save and the settings go (default `<pak>/saves`), e.g. `--save /userdata/Saves/ULTIMA3` |
| `--data DIR` | where the data is (default `<pak>/data`) |
| `--stats` | a line of frame and sound statistics every 10 s on stderr |
| `--mute` | no sound device (the game runs as with sound off) |
| `-- --new` | start a new game; the old save stays on disk until the new game first saves |

## Controls (MiaUI convention: A = confirm, B = back)

| RG35XX | In menus | On the map (field / combat / dungeon) |
|---|---|---|
| D-pad | move the cursor | walk, or move in combat |
| **A** (right) | **accept** | open the command menu |
| **B** (bottom) | **back** / cancel | pass a turn |
| X (top) | (on-screen keyboard: done) | Ztats |
| Y (left) | (on-screen keyboard: done) | Look / Attack / Ignite torch |
| START, SELECT | close the menu | Pause menu (settings, tips, help, cheats, quitting) |
| MENU | jump to the menu's Quit entry (the title, the Pause menu); pressed again, quit | Pause menu, cursor on its quit entry |

The buttons are mapped onto upstream's own controller mode, whose B already backs out of every prompt.


## Performance and memory (measured on the device at 1.2 GHz)

| | |
|---|---|
| Idle, map animating, music playing | 11.1–11.5% of one core: the game 7.5%, SDL's audio thread 2.35% |
| Combat | about 2 ms of work per frame (the budget is 16.7 ms) |
| Sound mixing | 0.16–0.26 ms per 11.6 ms period, up to 24 voices |
| Start-up | 0.6–0.8 s (most of it opening ALSA); the bytecode loads in about 120 ms |
| Memory | RSS 19–21 MB, peaks of 27–29 MB while a tile set's sheets load |
| Switching tile set | one slow frame of 84–206 ms |

Upstream's game logic is deterministic under QuickJS: over 5 fuzzer sets (6.2M printed characters) it is bit-identical to upstream running under Node.

## Building

Requirements: Docker, and git. Nothing from the original game is needed: the data comes from upstream's repository.

```sh
git clone --recurse-submodules https://github.com/miaui-cfw/ultima3-rg35xx.git
cd ultima3-rg35xx
./build.sh image      # once: u3-js (node, esbuild, tsc, Skia) and koriki-soh (the RG35XX SDK, ~800 MB download)
./build.sh release    # -> build/pak/Ultima III.pak
```

If you cloned without `--recurse-submodules`, run `git submodule update --init` (QuickJS-ng's own `test262` submodule is never fetched).

`./build.sh` with no arguments prints every command. What `release` does, step by step:

| Step | Command | Image | Output |
|---|---|---|---|
| Bake the Canvas art | `./build.sh bake` | u3-js | `build/baked/`, `build/data/graphics/`: `js/tools/prebake.ts` runs upstream's own Canvas painting on Skia (the dungeon sheets, the chart, the secret writing, GIF/JPG to PNG) |
| Type-check and bundle | `./build.sh u3js` | u3-js | `build/u3.js`: `tsc` checks `js/u3` against upstream's interfaces, then esbuild bundles it with upstream's game |
| x86 host | `./build.sh u3x86` | u3-js | `build/u3-x86`, headless-capable, used to compile the bytecode and for tests |
| Bytecode | `./build.sh qbc` | u3-js | `build/u3.qbc` (byte-identical whether compiled on x86 or ARM) |
| ARM host | `./build.sh u3arm` | koriki-soh | `build/u3-arm-O2` and the stripped `.s`; `OPT=-O3 ./build.sh u3arm` for another level |
| Pak | `./build.sh release` | both | all of the above, the host at `-O3`, and the data copied from `third_party/ultima3/web/public` |

- **The images:** `docker/Dockerfile.js` (node 22 with pinned esbuild, typescript and @napi-rs/canvas, plus x86 SDL2) and `docker/Dockerfile` (Debian 12 and the public Batocera RG35XX SDK, buildroot GCC 12.2, armhf, in `/opt/rg35xx`; the same image as the MiaUI Shipwright and Sonic Mania ports). Override the names with `JS_IMAGE` and `TOOLCHAIN_IMAGE`.
- **`./build.sh u3`** builds everything but the pak, at `-O2`.
- **Verified:** a fresh clone builds `u3` and `u3.qbc` **byte-identical** to the ones MiaUI v2.0.0 ships.

### Testing and the translation

- **`testkit/run-x86.sh SCRIPT [args]`** plays a test script (`testkit/scripts/*.txt`) on the headless x86 host with a virtual clock. Shots and saves go to `build/run/`.
- **`testkit/harvest.sh`** plays every script in Castilian and lists each English string that reached the screen with no translation; `U3LANG=en testkit/harvest.sh` is the English regression.
- **`./build.sh catalogue`** collects every English string the screen can show into `i18n/catalogue.json`; **`./build.sh i18ncheck`** runs `i18n/es.json` through the real `i18n.ts` and reports what is missing or too long (`build/i18n/check.md`).
- **`./build.sh audiotest`** runs the mixer's offline checks.
- **`i18n/es.json` is edited by hand.** Never regenerate it.
- `testkit/phase1.sh` and `testkit/evtap.c` are the device-side checks; `ROADMAP.md` and the `PHASE*.md` files record the design and every phase's measurements.

### Updating upstream

```sh
git -C third_party/ultima3 fetch && git -C third_party/ultima3 checkout <new commit>
./build.sh release
```

- `tsc` flags any change to upstream's `GameIO` interface, so a changed API fails the build instead of the game.
- Changes to upstream's `ui/screen.ts` must be carried into `js/u3/nativeIO.ts` by hand.
- Re-run `./build.sh catalogue` and `./build.sh i18ncheck` for new strings, then `git add third_party/ultima3` to pin the new version.

## What this port adds

Upstream is untouched: browser-only APIs the game calls are met by shims, never by patches.

- **Architecture:**
  - The C host (`host/u3.c`) owns the vsync frame loop; JS owns the game's control flow (upstream's async functions).
  - `js/u3/nativeIO.ts` implements upstream's `GameIO` interface on a native raster. It's upstream's `ui/screen.ts` carried over, and reuses upstream's menus, keyboard and gamepad code.
  - Each frame the host polls the pad, runs due timers and then animation-frame callbacks (`__timer`, `__frame`), and drains QuickJS's pending jobs.
  - `js/u3/main.ts` replaces upstream's browser entry point: settings in upstream's form and key, tunes read ahead at the title.
- **Rendering** (`host/raster.c`):
  - 640×384 RGB565, presented by GLES2 (`-DU3_GL`): text with UTF-8, fills, inversions, tiles (opaque, masked, scrolled, flipped, green), pictures, save-under.
  - `js/u3/tiles.ts` is upstream's tile-set animation state over the C tiles.
  - Dungeons are composed in C at 300×256 with 16.16 fixed-point steps (`js/u3/dungeonView.ts` passes upstream's draw list).
  - The map page is composed once per page.
  - **Build-time baking** (`js/tools/prebake.ts`): the art upstream paints with Canvas at run time is painted once, by upstream's own code, on Skia.
- **Audio** (`host/audio.c`):
  - A mixer in the SDL callback, with per-context clocks, gain automation, buses, Chrome-style band-limited oscillators and sinc-resampled WAVs.
  - Upstream's `sound.ts` and `music.ts` run unmodified on `js/u3/webaudio.ts`, a Web Audio subset plus `fetch`.
- **Saves:** `localStorage` is shimmed onto atomic, write-on-change files, so saves stay compatible with the web and desktop builds.
- **Input and quitting:**
  - A fake W3C gamepad drives upstream's controller mode: A (right) = accept, B (bottom) = back.
  - MENU has a key of its own (the Pause menu opens on its quit entry).
  - SIGTERM saves at the field prompt; the exit fade clears all three swap buffers.
- **Localization:**
  - `js/u3/i18n.ts` translates just before layout. Message lines are buffered and translated whole.
  - `i18n/es.json` holds the tables; the Castilian fonts are `Standard-Font-Spa.png` (drawn by hand) and `fonts/*-Spa.png` (made by `tools/spanishfonts.py`).
  - `js/u3/signs.ts` rewrites the towns' floor-tile signs within their letter tiles, so nothing else about a town changes.
- **Test hooks** (headless x86 and device): a script driver (`--script`: press, until, cursor, roam, shot, match), `--at place:NAME`, `--seed`, a virtual clock (`--fast`), and `--wav` to render the sound offline.

## Credits and licenses

- **Ultima III: Exodus** is by Richard Garriott and Origin Systems (1983). The game's name, maps, music and other assets are Origin Systems'.
- **The remake** ([synthwave-pixel/ultima3](https://github.com/synthwave-pixel/ultima3)) is under the MIT License, as Leon McNeill of LairWare released his Macintosh port; its fonts are under the SIL Open Font License. See upstream's README and `LICENSE` in `third_party/ultima3`. The pak's data is copied from it at build time, under those terms.
- **QuickJS-ng** ([quickjs-ng/quickjs](https://github.com/quickjs-ng/quickjs), v0.17.0) is under the MIT License (`third_party/quickjs-ng/LICENSE`).
- **The Castilian translation** and the port's code, tools and test kit are MiaUI's, released under the GNU General Public License v3.0 (GPLv3).

