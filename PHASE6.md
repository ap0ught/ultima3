# Ultima III Route B, Phase 6 results: castellano antiguo

Date: 2026-10-28. Upstream: v1.0.71 (48883a0), unmodified. The user re-scoped Phase 6 to a Castilian localization;
the other eleven tile sets were set aside, then added on 2026-10-29 (the last section).

**Result: first full draft done, installed.** Pause → `Language` switches the whole screen between English and
*castellano antiguo*:
- menus, messages, combat, shops, the townsfolk, the pubs and Radrion's rhyme;
- Ztats, the journal, tips, help, cards;
- the dungeons' baked wall writing;
- the towns' floor-tile signs (ARMAS, TABERNA, ENTRADA / A MOON).

The game, its data and the saves stay English (a presentation layer only), so a save moves freely between the two.
The user's decisions are in `translation_review.md` and `translation_review_2.md` (applied; place names now
translated in their descriptive part: Fuegos del Infierno, Cañón de la Muerte...) and `translation_review_3.md` (the
user's own jokes, pub rumours and Radrion's rhyme; La Eternidad, Montor Este/Oeste, Y halláis, Arenas). Since review 3
`i18n/es.json` is the master copy, edited by hand.

## How it's built

| Part | Where | What |
|---|---|---|
| Font | `host/raster.c` | `Standard-Font-Spa.png` (upstream's 96 glyphs plus ÁÉÍÓÚÑáéíóúñ in slots 96-107), UTF-8 text. With upstream's own font the accented letters fall back to plain ones |
| Tables | `i18n/es.json` | `ui` labels, `names` (monsters, terrain, classes, races, gear), `msg` lines, `text` paragraphs, `patterns` (composed lines), `words` (what Other takes), `keep` (names that stay) |
| Lookup | `js/u3/i18n.ts` | the screen asks just before it lays out: `ui`, `msg`, `text`, `page`, `wrap`; `shownWord`/`gameWord` for the words; `forms` for the test scripts; `secretBand` for the wall writing |
| Hooks | `js/u3/nativeIO.ts` | message lines are buffered and translated whole, then wrapped at 16 from the cursor; a print of several lines is tried as one paragraph; menus, hints, cards, pages, the panel, the border, the map page and the dials each ask for their text |
| Wall writing | `js/tools/prebake.ts` | `Standard-Secrets.png` bakes 24 more bands in Castilian (the font shrinks to fit 600 pixels) |
| Border label | `nativeIO.ts showWind` | upstream's 10 columns in both languages (the user's rule: keep the original UI limits): "V. NORTE", "SIN VIENTO", "AL NORTE" |
| Town signs | `js/u3/signs.ts`, es.json `signs` | the sign lines are found in the twelve town and castle maps; in Castilian each is rewritten within its run of letter and Wall2 tiles, centred, Wall2 around and between the words. Both kinds block, both are a shop counter, neither blocks sight, so nothing else about the town changes. Only the sheet's 20 sign letters exist (A-T with J/K/Q drawn as U/Y/W; V written with the U). Towns are read afresh on entry and never saved; a switch rewrites the town the party stands in too |
| Short forms | es.json `short` | a Spanish name too long for its room (a journal row, a card's 15-column title, a page title) uses its short form there: "Profundidades de Perinia" → "Perinia", as upstream's journal says "Morinia" |

**Pattern syntax** (es.json `patterns`, tried in order after an exact miss):
- `$1` puts a capture as it is; `%1` puts it translated, recursively: a name, a word, a label, a paragraph, another
  pattern, or a list ("Ava, Norric", "the Mark of Kings and the Mark of Fire").
- `<N` and `>N` pad a capture: the roster's 11-column class.
- A tab fills the line to its room: the shop's price column, a card's right column, a journal row's status.

## Tools

| Tool | What |
|---|---|
| `./build.sh catalogue` | `i18n/catalogue.json`: every English string the screen can show (static scan plus the last harvest). Statuses: translate, review, keep, skip (junk bytes), piece (a message that only prints inside a line) |
| `./build.sh i18ncheck` | `js/tools/i18ncheck.ts` runs the real i18n.ts under Node. It asks for every catalogue string as its kind reaches the screen, makes 314 composed lines the way upstream does, checks rooms, help-page rows and the words' round trip, and reports to `build/i18n/check.md` (exit 1 on anything missing or too long) |
| `testkit/harvest.sh` | every test script played in Castilian with `--i18n-harvest`; it lists any English that still reaches the screen. `U3LANG=en` runs the same suite in English (the regression), plus `spanish.txt` |
| `testkit/scripts/signs.txt` | upstream's start in Britain (`--at place:lcb`): round the moat to the weapon shop (ARMAS), Language to English (WEAPONS) and back; shots for the eye |
| `testkit/scripts/castellano.txt` | a tour on a new game: Ztats, the journal with its cards and a hint, Tips, Help, Cheats, Gameplay, Look, spells, Ready weapon with its cards, Other's words, the map page |
| `script.ts` | `expect`, `cursor`, `until` and `roam` also accept the Castilian of their English text, so the English scripts run in either language |
| `testkit/phase1.sh es NAME` | a script on the device, in Castilian |

## Results

| Check | Result |
|---|---|
| i18ncheck | 1,008 catalogue strings, 420 composed lines and 89 sign lines: 0 missing, 0 too long; every door drawn as in English, no new sideways door |
| Harvest, all scripts in Castilian | 0 missing (`buttons.txt` needs presses from outside, as in English) |
| English regression (x86) | all scripts pass; play, dungeon and worldmap shots byte-identical to the step-1 run |
| Device, 1.2 GHz, `-O3` release | Castilian tour, play, resume, spanish, menukey, buttons, dungeon, audio: all exit 0, 0 kernel hits; the tour's text dumps match x86 (apart from creatures that move in real time) |
| The user's save (set to Castellano) | loads in the new build, not written |
| Installed (town signs, 2026-10-29; superseded below) | `u3.qbc` 05d5c3d3…, `README.md` af0f37d7…; `data/graphics/Standard-Secrets.png` c3176530… and `u3` 8f7394ce… unchanged; `launch.sh` and `saves/` untouched; saves backed up to `devprof/user-saves-backup-20261029-phase6d/` |

## The twelve tile sets (2026-10-29)

Pause or Settings → `Visuals` opens upstream's Tiles list (its Scanlines is not in this port, so Visuals goes
straight to it); the set is kept in the settings (`tiles`), as upstream keeps it.

| Part | Where | What |
|---|---|---|
| Sheets | `build.sh graphics`, `js/tools/prebake.ts` | upstream's PNGs as they are; its GIF and JPG sheets and pictures converted to PNG at build time (the host reads PNG) |
| Dungeons | `prebake.ts` | each set's sheet painted by upstream's `paintDungeonSheet(DUNGEON_STYLES[set])` over Standard's mask, halved (Lairware: its photographic sheet); PC VGA's style is Standard's, so it uses Standard's |
| Fonts | `tools/spanishfonts.py` → `fonts/*-Font-Spa.png` | the Castilian letters for the nine other fonts, drawn from the plain letter on the font's own grid (the Apple II fonts are 7x8 drawn 3 and 2 times over): accents over small letters, capitals a few repeated rows shorter. PC VGA and PC Ultima V have no font of their own (Standard's) |
| Host | `host/raster.c` `r_set` | a set loaded at run time (font, frame, tile sheet; the dungeon sheet when first asked for), Standard's file where a set has none; doorways outlined for the wireframe styles |
| Rules | `js/u3/tiles.ts`, `nativeIO.ts` | upstream's per set: class figures (Standard), moons (painted, or the UI sheet's), scroll in the sheet's own pixels, the party (grid, line, the Apple II's one figure), the HIT tile instead of the burst, the spell pulse (Standard), the status letter instead of colours, the marker's colour (display.ts), the set's pictures and help page |

| Check | Result |
|---|---|
| `tilesets.txt`, `tilesets-dungeon.txt` | every set in a town, on the overworld and in a dungeon, in both languages: exit 0, 0 missing; shots looked through set by set |
| Signs | the twelve sets draw the sign letters in the same slots (A..T with U, Y, W), so the Castilian signs read in each |
| Device | the tours, castellano, signs, play, resume, menukey, buttons, spanish, dungeon: exit 0, 0 kernel hits; a switch is one slow frame of 84-206 ms (Lairware's 64-pixel sheet the longest); RSS peak 27-29 MB; start-up as before (745-835 ms, old and new builds side by side) |
| Installed | `u3` b08bb928…, `u3.qbc` 05b53e1a…, `README.md` 375808c9…, 104 new graphics; every one of the pak's 200 files checked against the release; `launch.sh` and `saves/` untouched; saves backed up to `devprof/user-saves-backup-20261029-phase6e/` |

The calm wind reads EN CALMA (the user's choice, 10 columns at most on the border).
