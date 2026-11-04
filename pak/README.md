# Ultima III: Exodus for the RG35XX (MinUI): Phase 6 build (Castilian, twelve tile sets)

The synthwave-pixel remake (v1.0.71). Upstream's game logic runs unmodified under QuickJS inside `u3`, a C/SDL2
host. It draws the game in any of upstream's **twelve tile sets** (Standard by default; Pause or Settings →
`Visuals`):
- the map, towns and the combat arena in tiles, animated twelve times a second (water, lava, flags, creatures,
  Exodus' lights);
- the party as its members' figures, green when poisoned (Standard, and Nintendo's line of members), or as the
  Apple II's single figure in the other sets;
- hits as red bursts (Standard) or the HIT tile, and the member whose turn it is outlined (the outline fades as the
  turn's time runs out);
- the painted moons, or the set's own;
- **dungeons in first person**, in each set's style: brick, wireframe, or Lairware's photographic stone; corridors,
  doors, chests and ladders, dimmed as the torch burns down. Change view (L) also offers the 5x5 map beside the
  messages, or the level top down;
- **the map page** (View map, the last entry of the command menu): Sosaria's chart with what the party has seen,
  the places it knows of, the moongates, and the towns' and castles' own maps once visited;
- **sound and music**: upstream's effects (its chip-tune Standard set, or the original Mac effects, Lairware) and
  its tunes, the original QuickTime note lists played on its synthesizer. Music changes with the place and the
  fight, dips under long effects, and holds while the Pause menu is open.

**Language:** Pause → `Language: English` switches the screen to *castellano antiguo* (`Lengua: Castellano`), and
back. Only the screen changes: the game and its saves stay English, so a save moves freely between the two. The whole
game is translated: menus, messages, combat, shops, the townsfolk, the pubs' rumours and Radrion's rhyme, Ztats, the
journal, tips, help, cards, the dungeons' wall writing and the towns' signs. Names of people and invented places stay
as they are (Lord British, Britain, Yew, Morinia...), while the descriptive parts of place names are translated
(Fuegos del Infierno, Cañón de la Muerte); the spells' own names stay too (REPOND, MITTAR...). The words Other takes
are shown in Spanish (BUSCAR, SOBORNAR, REZAR, INSERTAR, CAVAR) and may be typed either way; the game is given the
English word.

**Tile sets:** Standard, Lairware, PC VGA, Nintendo, PC Ultima V, PC MCGA, Apple II Color, Apple II Mono,
Macintosh B&W, PC EGA, PC CGA, Commodore 64, as upstream draws them: each set's tiles, font, frame and pictures, its
moons and its dungeon. Outside Standard a member's state is the Apple II's letter after the name (G, L, P, D, A)
rather than a colour. Every font has the Castilian letters. The choice is kept with the other settings.

Everything else is upstream's: the menus, the message area, the party panel, combat, the journal, the Pause menu and the saves.

There is no launch script in this folder: write `launch.sh` yourself. Everything it needs is below.

## Files

| File | What it is |
|---|---|
| `u3` | the program (ARM, stripped, -O3) |
| `u3.qbc` | the game: upstream's code with the port's screen, as QuickJS bytecode |
| `data/data/resources.json` | upstream's game data (maps, talk, monsters) |
| `data/graphics/<Set>-*.png` | each tile set's sheet, font, frame pieces and pictures (upstream's GIF and JPG ones as PNG), and its first-person dungeon sheet, which upstream paints at run time and this build paints once, at build time, with upstream's own code |
| `data/graphics/<Set>-Font-Spa.png` | the set's font with the Castilian letters (ÁÉÍÓÚÑáéíóúñ) appended; used in both languages |
| `data/graphics/Standard-Chart.png`, `-Secrets.png`, `-DungeonHalfMask.png` | Sosaria's chart, the dungeons' secret writing (in English and in Castilian) and the dungeon walls' mask, every set's |
| `data/sounds/standard/*.wav`, `data/sounds/*.wav` | upstream's sound effects: the Standard set, and the Lairware (Mac) set |
| `data/music/Song_*.mov` | upstream's tunes (QuickTime music: note lists, not audio) |
| `saves/` | made on the first save: `ultima3.save` (the game) and `ultima3.settings`; `u3.language` once the language is changed |

## Launching

```sh
cd "/userdata/Ports/Ultima III.pak"    # optional: u3 finds its files from its own location
./u3
```

**Environment.** No environment variables are needed: the pad is read as the raw SDL joystick, so
`SDL_GAMECONTROLLERCONFIG` plays no part. The display must be free when `u3` starts, as for any GL program here.

**Options** (all optional):

| Option | Effect |
|---|---|
| `--save DIR` | where the save and the settings go (default `<pak>/saves`); e.g. `--save /userdata/Saves/ULTIMA3` |
| `--data DIR` | where the data is (default `<pak>/data`) |
| `--stats` | a line of frame and sound statistics every 10 s on stderr |
| `--mute` | no sound device (the game runs as with sound off) |
| `-- --new` | start a new game; the old save stays on disk until the new game first saves |

**Output.** Messages go to stderr: the start-up time, and a reason if it stops. Nothing else is written anywhere.

**Sound.** Through SDL's default ALSA device at 44.1 kHz (the system volume applies). Upstream's settings are in
Pause → Audio: Sound FX (Standard, Lairware, Off), FX level, Music (On, Off) and Music level, each level a dial heard
as it turns. They are remembered in `saves/ultima3.settings`.

**CPU.** Tested at 1.2 GHz (`overclock.elf 1296000`). The game needs very little:
- about 11% of one core while the map animates with the music playing (7% of it the game, 3% the sound);
- 2 ms of work per frame in combat;
- with **Battery saver** on (Pause → Gameplay), the map stops animating a minute after the last press, and the
  game then uses next to nothing.

A lower speed is fine if you want to save battery.

## Buttons

Menus follow the MinUI rule: **A (right) accepts, B (bottom) goes back.**

| Button | In menus | On the map (field / combat / dungeon) |
|---|---|---|
| D-pad | move the cursor | walk, or move in combat |
| A | accept | open the command menu |
| B | back / cancel | pass a turn |
| X | (on-screen keyboard: done) | Ztats |
| Y | (on-screen keyboard: done) | Look / Attack / Ignite torch |
| START, SELECT | close the menu | Pause menu (settings, tips, help, cheats, quitting) |
| MENU | jump to the menu's Quit entry (the title, the Pause menu); pressed again, quit | Pause menu, cursor on its quit entry |

## Quitting and saving

Every way out ends `u3` with **exit code 0**, so MinUI comes back:

| How | What happens |
|---|---|
| **MENU, then A** (or MENU twice) in play, on the surface, out of a fight | Quit and save: the game is saved where the party stands, then `u3` exits. If the save cannot be written, the game stays on the title, as upstream does. |
| **MENU, then A, then Quit** in a town, a castle, a dungeon or a fight | Upstream allows saving only on the surface out of a fight, so the Pause menu offers **Quit (no save)** and asks once more. The game is kept as it was saved at the last door: it saves itself at every town, castle and dungeon door. |
| **Quit** on the title (MENU jumps there; MENU again takes it) | exits |
| **SIGTERM** (MinUI powering off) | If the game is between turns at the field prompt, on the surface, it is saved first, exactly as Quit and save would. Anywhere else the last save stands. A second signal, or 2 s without the game finishing, ends `u3` at once. |

On the way out, the screen where you quit fades to black, and the sound with it (about 0.3 s). Then every buffer
the panel scans out of is cleared before the window closes, so no older frame flashes on the way back to MinUI. A
second SIGTERM skips the fade and only clears the buffers.

Saves are written only when their content changed: to a temporary file that is synced, then renamed. A power cut
leaves either the old save or the new one. The save is upstream's JSON. The game's own Export/Import isn't in
this build.
