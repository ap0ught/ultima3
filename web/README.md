# Ultima III in the browser: developer notes

![EXODUS: Ultima III, 1983 to 2026, beside the demon from Denis Loubet's box painting](../promo/banner.jpg)

A TypeScript port of LairWare's Macintosh remake of Ultima III (the C sources
in `../Lairware/Sources`). It renders with plain Canvas 2D, plays sound and music with
Web Audio, and needs no game engine. What the game is and what changed for
the player is in the [root README](../README.md); this file is about the
code.

## Running it

```sh
cd web
npm install
npm run extract   # converts ../Resources and ../Images into public/
npm run dev       # http://localhost:5173
npm test          # unit tests (Vitest, run in Node)
npm run build     # typecheck + production build into dist/
npm run figures   # writes art/figures/ into the Standard tile sheet
npm run saves     # writes ../showcase/, the showcase saves (tools/saves/showcase.ts)
npm run fuzz      # the game played headless at random, checked after every key (tools/sim/fuzz.ts)
npm run autoplay-fuzz  # the drivers played headlessly against progress: journeys, dungeon, town, dig,
                       # whirlpool and fight legs per seed, with moves bounds and a leg timeout so a stall
                       # reports as broken/endless (wrong answer vs timed out) instead of passing silently (tools/sim/autoplay-fuzz.ts)
npm run autoplay-batch # whole games by the milestone planner from a standard party, per seed: win rate,
                       # median moves-to-win and a failure histogram by goal (tools/sim/autoplay-batch.ts)
```

The last Help page in the game shows `Build <hash>`, the short commit hash
the page was built from (`VITE_BUILD`, set by the Pages workflow and the
desktop bundler; `dev` otherwise), which tells a stale browser cache from a
real bug. `npm run extract` only needs to run again if the original
resources change.
Its output is committed so the game runs straight after `npm install`.
`?new` on the URL starts a fresh game instead of resuming the last one.

The GitHub Pages site opens on a landing page (`src/landing/`, after
Ultima IV's): the visitor's own download first, Play in your browser
(`?play`), the other platforms, what's new and the looks. Only the site's
two builds set `VITE_LANDING=1` (the release run's site job and "Redeploy
the latest release"), with `VITE_RELEASE_VERSION` for the download links;
`tools/landing.ts` then swaps `index.html`'s game script for
`src/landing/boot.ts` and starts an installed copy at `?play`. Every other
build is as it was, with no landing in it. `tools/landing-art.sh` makes
its pictures.

### Development starts

Under `npm run dev` the address bar can put the game somewhere, so
checking a fix or taking a screenshot is a page load
(`src/game/devStarts.ts`; none of it is in a build):

- `?play` skips the title (and the boot screen's 3-second hold): the saved game, or with `?new` a new one.
- `?at=world:X,Y` on Sosaria; `?at=ambrosia` (or `ambrosia:X,Y`).
- `?at=place:yew`: a town, castle or dungeon, entered from its square as
  Enter enters it. Any start of a name that is the only one does
  (`lcb`, `perinian`); Dawn is raised for it, both moons set new.
- `?at=fight:orc`: one of Sosaria's roaming monsters just east of the
  party, and the step into it played, so the fight begins.
- `?peek`: nothing the page does is saved, not the game, the auto-map nor
  the settings, so a start never writes over a game in progress.
- `?tiles=commodore64`: this page's tile set, not remembered.

Any `?at=` skips the title as `?play` does. <http://localhost:5173/debug>
lists every start as a link, with `?peek` and a tile set to add.

## What is ported

Everything the Apple II game had:

- Sosaria and Ambrosia: walking, wrap-around, line of sight, horse and
  frigate, wind, moongates and moon phases, the whirlpool, lava and
  forcefields, food, poison, healing, wandering monsters, pirates and
  dragons shooting, the Exodus castle traps.
- Towns and castles: NPCs and their dialogue, guards, doors and keys,
  signs, the eight shop types (pub, grocer, healer, weapons, armour,
  guild, oracle, horses), stealing, bribing, Lord British raising levels.
- Combat on the terrain arenas: melee, thrown daggers, bows and slings,
  monster movement, breath attacks, monster spells, thieves pilfering,
  poison, experience.
- All 35 spells, including the three post-Exodus wizard spells.
- Dungeons: first-person view, ladders, torches, chests and traps,
  fountains, the Time Lord, marks, gremlins, misty writing, random
  encounters.
- The shrines of Ambrosia, the cards and marks, the exotics, EVOCARE, the
  four cards in Exodus and the ending.
- Party management: creation, forming, marching order, handing equipment,
  ztats, death and resurrection, save and resume.
- Music: the original QuickTime music files are decoded and played on a
  small Web Audio synthesizer (`src/ui/music.ts`).
- Auto-combat, a LairWare addition.

Left out on purpose, all additions LairWare made for the Mac rather than
parts of the game: the animated intro and attract mode, auto-heal, the
"modern" stats dialog, the Diorama map and random map generator,
text-to-speech, mouse control, and the Mac dialogs (the Apple II text flow
is used instead).

## Implementation notes

The technical side of the changes listed in the root README. The records
written are still the Apple II's, so nothing here changes what a save
contains except the pooled gold, food and gear.

- **Pooled gold and food** live in spare bytes of the party record; the
  per-member counters (0..9999 each) are no longer used. Members eat a
  tenth of a ration a turn from the pool.
  Food, against the original (Codex [Food page](https://wiki.ultimacodex.com/wiki/Food),
  CC BY-SA 3.0, own-words summary): _Ultima III_ tracked food per member
  (bought separately per member, or Hand-transferred in 1-99s), eaten at
  1 ration per member per 10 steps on the surface and per 40 in towns,
  dungeons and Ambrosia, with a starving member losing 5 HP a step; the
  per-member eating sync could drift apart (death and resurrection among
  the causes), and gremlins sat unseen on fixed dungeon cells, sprung
  like traps. Here the arithmetic matches and the bookkeeping does not:
  the pool is kept in hundredths (`party.ts`), each member eats a tenth
  of a ration per ageing tick (`eatFromPool`, `world.ts`) — every turn on
  the surface, every fourth off it (`ageChars`, `turn.ts`) — so the rates
  are the original's 1/10 and 1/40 with no Hand-food step and no
  per-member totals to desync, and the grocer simply sells pooled
  rations at 1 gold each (`shops.ts`). What an empty pool does is a port
  setting: Classic is the original's 5 HP a tick to the death, Mild (the
  default) floors at half maximum HP, and None only warns (`world.ts`
  `starvation`). Gremlins keep their fixed cells and their theft — 100
  pooled rations, once, the cell consumed (`dungeon.ts`) — the one place
  the pool can drop that fast.
- **The bag** of weapons and armour is in spare bytes of the party record
  as well; a member's record keeps only the readied weapon and worn
  armour. Gems, keys, powders and torches are bytes 56-59 of the party
  record. Forming a party pools everything; dispersing deals it out, to
  members who can use each item first.
  Exotic weapons, against the Codex [Exotic Weapons page](https://wiki.ultimacodex.com/wiki/Exotic_Weapons)
  (CC BY-SA 3.0, own-words summary): the only weapons that harm Castle
  Death's creatures — the only ones that work inside the castle on the
  Isle of Fire — rated 4-49 damage, buried on a small island southeast
  of Fawn, with clues spoken by the inhabitants of Grey and Dawn. Here
  the DIG word at (33,3) adds weapon 15 to the bag (`interact.ts`): three
  east and one south of Fawn's portal square (30,2) (`journeyPlaces`),
  the journal hint's "islet east of Fawn, its east square" (`journal.ts`).
  Inside Exodus' castle every other weapon simply misses (`combat.ts`).
  The page's 49 is exactly the exotic's weapon term in our damage roll
  (3×15+4, within `rand(0, strength|1) + strength/2 + 3×weapon + 4`), so
  the ratings correspond at the weapon term — but our totals run higher,
  by the strength terms on top. The clue chain is ours as well: Grey#3-5
  (Grey#4 reveals Dawn), Dawn#2-3 teaching DIG, plus LCB Towne#3 and
  East Montor#7 stops (`journal.ts` CLUES). The FM Towns version's
  credits plaque on a neighbouring islet is trivia absent here (no
  plaque dig exists in the tree). Planner-side this is already embodied:
  spare-bow switching in `autocombat.ts` keeps an Exotic readied only
  where it can reach a target (see Auto combat above).
- **The save file** is at version 6: the journal came in at 5 and the
  moongate marks on the cloth map at 6. Older saves load with those empty.
  `Export game` writes `{ game, format, exported, save, automap }` as JSON;
  `parseExport` names what is wrong with a file it will not take.
- **The dungeon auto-map** keeps seen cells in its own browser store, not
  the save file, so "try again from last save" keeps what was learned.
- **Autosave** happens at Journey onward and at every town, castle and
  dungeon door, in and out. The overworld is deliberately not autosaved
  between doors.
- **Persistent storage** is requested from the browser at start
  (`navigator.storage.persist()`); the iOS seven-day warning is an `alert`
  once a day, keyed in local storage.
- **The PWA** uses `vite-plugin-pwa` with `registerType: 'prompt'`: the
  service worker precaches every file (about six megabytes), a waiting
  worker sets the "Update: restart" title entry, and `registration.update()`
  runs hourly.
- **Auto combat** follows the Mac planner with departures of this port's
  own: a member closing to melee follows a breadth-first path to the
  nearest square they can strike from, round comrades and walls;
  "nearly dead" is a quarter of maximum hit points, at most 50; a wounded
  member who cannot get away fights back, melee focuses the weakest
  adjacent foe, and a cleric heals only someone
  in real danger (a few heaviest blows from death), with Sanctu Mani for
  a big wound. Adapted from py-exodus (MIT, see `autocombat.ts`): the
  breadth-first line-up step to a lining square, Fulgar aboard ship, the
  sea stand-off against swimmers, spare-bow switching from the pooled
  bag, and — only with Balanced XP off — the lagging-member kill
  reservation, training-caster area spells and Repel deferral. Rounds
  pause at the journey speed in watch mode (never after the last round)
  with an `R<n> Name (Class):` log prefix per member turn, and a member
  killed in the fight is field-resurrected right after it (Surmandum,
  then Anju Sermani once each) when a living cleric can pay. The
  planner queues the keys a player would press (`GameIO.queueKeys`) and
  the ordinary prompts read them; `tests/fightFuzz.test.ts` plays a
  seeded matrix of whole fights headlessly in a trial copy and asserts
  they terminate with no cheat toggle on.
- **Diagonal moves** for the party, which the Mac allowed and walled
  Exodus' castle with mountains to compensate (`BlockExodus()`), remain
  behind `World.setDiagonalMoves` but are not offered in Settings.
- **The controller command menu** is built by `context.ts`: availability
  per scope (hidden, greyed, shown), the surroundings' suggestions first,
  then the shortcut entries. It carries no command a button already does
  (B passes) and none the Pause menu holds (the settings, auto combat, and
  Quit and save, which `showPause` hands back to the field loop to carry
  out). `healPlan`, `safeChestCaster` and `lightPlan`
  in `spells.ts` choose the caster and spell; their keys are `!`, `@` and
  `$`, dispatched in `game.ts`, `dungeon.ts` and `combat.ts`.
- **The journal** (`journal.ts`) reads "done" from the party where it can
  (marks borne, cards found, exotics in the bag, Exodus destroyed) and from
  flags set as things happen (the audience, the shore of Ambrosia, the word
  learned, the serpent parted, the Time Lord). Clues are ids like
  `Moon#6` or `LB:mark`. `journalPage` lays the page out for the cursor.
- **`heading()`** in `monsters.ts` uses true 8-bit wrap-around, as the
  Apple II did; the C port tested for negative values first.
- **Tile sheets**: 12 columns by 16 rows, two frames per tile, indices
  0-63 the Apple II tiles, 64-67 the shared party figures, 68-78 one
  figure per class in career-table order (only the sets in
  `CLASS_FIGURE_SETS`, Standard today; the others fill those cells with a
  flat colour and fall back in `tileRect` to the original
  `DetermineShape()` grouping), 80-95 the monster variants.
- **Graphics files** are listed in `public/graphics/index.json`, written
  by `npm run graphics-index` (and by `npm run build`) and checked by a
  test; the loader reads it once and asks only for files that exist, so a
  set without a mask or its own dungeon sheets costs no 404s. The Exodus
  tile is blank; its four light panels sit in column 5, rows 0-3, and
  `tileRect` points at the one whose turn it is. Tiles 58 and 59 are the
  north and south halves of the Great Serpent.
- **The Standard figures** are two atlases in `art/figures/` with their
  manifests, drawn to `docs/figure-art-spec.md` (with `snake-brief.md`
  and `second-pass-brief.md`); `tools/compose-figures.ts` writes them into
  `public/graphics/Standard-Tiles.png` doubled to 64 px, then rims every
  figure cell (and the two balls) with one sheet pixel of 50% black where
  a transparent pixel has an opaque 8-neighbour; rim pixels count as
  neither, so a rerun changes nothing, and `--no-halo` skips it. Towne and
  Castle are terrain, which the map draws opaque, so their atlas rows name
  a `ground` tile and the script lays them, rim and all, on Grass. The Ranger's
  second frame in the older Standard art was made by turning the arm of
  the Mac's single frame about the shoulder.
- **Masks**: the Mac shipped a grey Mask image per set for creature
  transparency (QuickDraw had no alpha); those are baked into the alpha of
  the five sheets that had one. A set that ships a Mask file is still
  honoured. LairWare's originals remain in `Lairware/Resources/Graphics`.
- **Dungeon art per set** is painted at run time (`dungeonArt.ts`) into the
  Mac sheet's layout and cut by its mask, so the first-person renderer is
  unchanged; `docs/dungeon-sheet.md` documents the layout. Moons likewise
  (`moonArt.ts`). Scene pictures are `<Set>-<Scene>.png` beside the tile
  sheets (`docs/scene-images.md`).
- **Chrome per set**: the Standard frame is LairWare's recoloured to
  copper; the five PC sets have UI sheets in their own palettes, snapped
  to their platform's colours.
- **The combat marker** is a rounded outline two game pixels wide, fading
  white to grey over the turn timer (black to grey on the Macintosh B&W
  set).
- **Display per set** (`display.ts`): what the machine did to the picture
  beyond the sheets, Mono's green phosphor and the Macintosh set's white
  ground, so what the game draws in code (the dungeon view, the combat
  marker) matches the tiles around it.
- **Scanlines** (`scanlines.ts`) are a setting, not a set's: a canvas over
  the game's with a dark band for each of the Apple II's 192 lines, at a
  whole-pixel pitch in device pixels, redrawn when the window changes.
  Drawing them into the game's canvas made them uneven, since that canvas
  is scaled to the window. The Apple II sheets had them baked in (Color
  dimmed one row in three to 80%, Mono one in two to half), and the copies
  in `public/graphics` have them taken out, each dimmed row restored from
  the row above it. LairWare's Apple II Color TV set is not copied
  (`npm run extract` skips it).
- **The Apple II Color tiles** are rebuilt, not LairWare's: that sheet was
  the 14 by 16 Apple bitmap scaled to 48 pixels with a smear three or four
  pixels wide across every edge. Each bitmap pixel is now read from the
  middle of its place in two sheets, lit or not from Mono (whose own
  scaling left only a one-pixel soft edge) and its colour from Color,
  snapped to the hi-res six. A lit pixel takes its colour, white where
  Color shows none; an unlit one stays black unless Color shows a clear
  colour there, the gap a colour monitor filled in a run of alternate
  pixels. The result is drawn flat on Mono's grid, 32-pixel cells with
  columns 2 or 3 pixels wide at `round(i * 32 / 14)`, and cells Color left
  empty stay empty.
- **Hits** on the Standard set are a three-frame burst on the 16-pixel
  grid; the other sets keep their HIT tile.
- **Repeated turns** fold when a turn prints exactly what the previous one
  printed.
- **Cheats** are a table in `cheats.ts`, reached from the Pause menu's
  Cheats, and print to the message area. Four are session toggles
  (`World.cheats`, adapted from py-exodus's F10 menu): No fights, No
  hurt, Full magic and Supplies, enforced at choke points — `World.hurt`
  and `World.poison` for damage, `World.spendSupply` and `eatFromPool`
  for supplies, the encounter guards in `monsters.ts`/`dungeon.ts`/
  `combat.ts` for fights, and `payForSpell` for mana. They are in
  neither the saved settings nor a kept Quick fight's committed fields;
  `assertNoCheats` refuses a fuzz or batch run with any of them on.
  Save at a death is the related per-game setting: `World.hurt` reports
  each death to `onMemberDeath`, which the page saves — never at a wipe.

## The desktop app

`../desktop/` wraps the built game in Electron for Windows, macOS and
Linux (the Steam Deck's target). `npm run bundle` there builds the game
with `VITE_BASE=./` and copies `dist/` into `desktop/app/`, dropping the
service worker; `main.cjs` serves that folder over a private `app://`
scheme, which counts as a secure origin, so storage, the clipboard and
the Gamepad API behave as on the web. The game skips service-worker
registration when its origin is not `http(s)`. `npm run smoke` launches
the app, screenshots it once the game is running and exits with the
result (`ELECTRON_NO_SANDBOX=1` for a root container). `npm run dist`
builds installers with electron-builder; `.github/workflows/desktop.yml`
does so on the three platforms for a push to the `release` branch
(published as a GitHub Release with every file, the site deployed in the
same run) and for a manual run (dev builds as artifacts, a pre-release,
or a release); a push to main runs the checks alone (`ci.yml`). Each
build is then launched as packaged (`smoke-built.cjs`, under `xvfb-run`
on Linux), and a build whose game does not start fails the run. `desktop/version.cjs` decides the
version for every build: major.minor from `desktop/package.json` plus the
run number in Actions, a timestamped pre-release elsewhere. Builds are
signed by no developer (macOS's ad-hoc, as Apple Silicon requires); macOS
is Apple Silicon only, 13 or later (Electron 44's minimum).

## The Android app

`../mobile/` wraps the same bundle with Capacitor for Android handhelds
(see its README). Its `npm run bundle` mirrors the desktop one, `npx cap
sync android` copies the result into the generated `android/` Gradle
project, and `./gradlew assembleRelease` makes the APK. The game detects
Capacitor (`window.Capacitor.isNativePlatform()`) and skips service-worker
registration there too. The desktop workflow builds the APK in an
`android` job beside the desktop matrix, and a final `release` job
publishes all four files together.

## How the code is organised

The port keeps the original module boundaries and function names so that
the C source can be read alongside it. Every function that ports a C routine
names it in its doc comment.

```
tools/extract-resources.ts   Mac resource fork + plists + images -> public/
src/data/resources.ts        typed access to the extracted data

src/game/   pure game logic, no DOM (save.ts's storage wrapper excepted: it
            reads/writes localStorage directly; automap.ts's pluggable store is
            the same seam done cleaner), unit tested
  tiles.ts        the three tile numbering schemes (map value, shape, tile index)
  player.ts       64-byte character record, with the byte layout documented
  party.ts        64-byte party record
  monsterTable.ts 256-byte monster/NPC table
  world.ts        map, monsters, position, moons, wind, dungeon and combat state
  viewport.ts     DrawMap: the 11x11 window with line of sight and overlays
  monsters.ts     SpawnMonster / MoveMonsters
  turn.ts         end-of-turn processing (the C code's Routine6E35)
  commands.ts     movement and the world commands (Board, Enter, Look ...)
  actions.ts      the party's own records (Get, Ready, Wear, Ztats ...)
  interact.ts     other creatures (Transact, Attack, Fire, Steal, Unlock, Other)
  shops.ts        the eight shops
  context.ts      which commands fit the surroundings (controller menu order)
  combat.ts       tactical combat
  autocombat.ts   the auto-combat planner (returns the keys to press)
  navigate.ts     NPC-aware 2D navigation for the pilot bot and the autoplay driver:
                  fixed townsfolk routed around, wanderers' next squares penalized, sidestep when boxed in
  autojourney.ts  Level-2 autoplay driver: journeys on the surface/towns (navigate.ts + the game's own
                  move/endTurn), entering places, transport by frigate and the whirlpool, and the town
                  routine (sell spares, healer, guild, grocer, auto-upgrade, Lord British) through a
                  policy IO. Start/stop is the session flag World.autoJourney, honoured between turns:
                  the Pause menu picks a destination, Game.run drives while it is on, and any manual
                  keypress but [ ] takes over again (main.ts). Pacing is the session level World.autoSpeed
                  (Pause-menu Auto speed, cycled in place; slow 400ms to instant, never saved;
                  [ ] adjust it live during a run). The milestone planner (autoplay.ts) names
                  each leg in the message area as it begins
  autodungeon.ts  Level-2B, the dungeon driver: the real runDungeon loop under a policy IO, breadth-first over
                  (x, y, level, heading) in full-map mode — chests looted, marks branded (all members
                  with markAll), ladders climbed out
  autoplay.ts     Level-2C, the milestone planner (kings → exotics → Ambrosia cards/shrines → remaining marks →
                  the serpent → INSERT in Exodus' castle), re-preparing in town between legs; resumable
                  from live party state, stoppable between legs like the journey driver. As each
                  milestone completes it captures a restartable checkpoint (serialize() snapshot,
                  cheat-guarded, one per milestone per session): the Pause menu's Milestone saves
                  (M) restores one — later checkpoints are cleared — and the batch runner writes
                  export-JSON fixtures per seed to tools/sim/milestone-saves/. Live checkpoints
                  persist in localStorage slots `ultima3.milestone.<id>`
  spells.ts       Cast and the spell effects
  dungeon.ts      the dungeon loop and what is visible in first person
  death.ts        party wipe and resurrection
  menu.ts         title screen, character creation, party organisation (menus)
  journal.ts      the quest journal: entries, clues, hints
  automap.ts      what the party has seen, for the maps (dungeon cells, map squares)
  worldMap.ts     the map's pages and their marks (View map)
  dungeonLayout.ts where the dungeon maps draw each cell: round the party, or the whole level
  cheats.ts       the cheat table
  names.ts        stock of names for the "random name" option
  game.ts         the main loop (Game) and command dispatch
  io.ts           the GameIO interface: how logic talks to screen/keys/sound
  save.ts         save-game serialisation (and its localStorage wrapper)
  random.ts       seedable RNG (RandNum)
  appearance.ts   per-character looks for the Remastered tiles
  cards.ts        gear/spell cards drawn over the party panel
  devStarts.ts    development starts (placed parties for testing)
  pirates.ts      ship help: pirates sent to a shipless party, ships kept
  quickFights.ts  quick fights: trial-played wandering fights, kept when whole
  snap.ts         snap targets: the foe a member last struck, struck with X
  talk.ts         town/castle speech text
  tips.ts         rotating gameplay tips
  updateOffer.ts  newer-version offer notices (desktop builds)
  whom.ts         member pickers and casters for spells/commands

src/ui/     browser only
  graphics.ts     tile sheet, mask, font and UI sheet; tile animation
  screen.ts       Canvas renderer and the GameIO implementation
  dungeonView.ts  the first-person dungeon renderer
  input.ts        keyboard as an awaitable queue, what pauses it, held keys at the Max input pace
  glide.ts        Smooth motion: how far behind its square each thing is drawn
  coast.ts        coastlines for Standard and Nintendo: surf by the land round each water square
  menus.ts        menu windows (keys, feedback sounds), controller command lists, gamepad reader
  touch.ts        the virtual controller on touch screens
  dungeonArt.ts   dungeon sheets painted per tile set
  moonArt.ts      moon phases painted per tile set
  display.ts      per-set display: phosphor colour, light ground
  scanlines.ts    the Scanlines setting: CRT lines over the whole game
  platform.ts     iOS detection and the storage warning
  sound.ts        Web Audio effects: two sets, a gain table, repeat rules
  music.ts        QuickTime music decoder and synthesizer
  bootHold.ts     the boot screen held 3 s before the title; any press skips it
  chart.ts        Sosaria's coast chart under the map
src/main.ts       bootstrap, service worker, export/import transfer
tools/compose-figures.ts   art/figures/ -> the Standard tile sheet
tools/key-art.mjs          art/box/ -> the Steam artwork, the banner, the boot screen (needs ImageMagick 7)
tools/title-art.mjs        the box's EXODUS / ULTIMA III drawn as vectors, for that art
tiles.html, src/tiles.ts   the tile test page (below)
debug.html                 the development starts, linked (dev server only)
tools/chip-sfx.ts          renders the Standard sound effects (npm run sfx)
```

### Autoplay: a measured py-exodus reference run

`autoplay.ts`'s milestone shape follows py-exodus's Full Autoplay — its
`planner.py` `Goal` enum and `evaluate_goal` there, re-derived here as
`nextAutoplayGoal` from this port's own party state. The numbers below are a
fresh small batch measured 2026-12-15 in a py-exodus checkout (traces are
that project's JSONL schema, `py_exodus/autoplay/tracer.py`; summarised with
its `scripts/autoplay_atlas.py`), not the published 484/500. Reproduce
commands are in `DEVELOPMENT.md`'s tools section.

- Command: `uv run python -m py_exodus.autoplay.batch --seeds 0-4 --workers 4 --out-dir traces/pybatch-doc`
  (canonical Thief/Fighter/Cleric/Wizard party, fresh per seed; ~200 s CPU
  per finished run).
- Outcome: 4/5 won — seeds 0, 2, 3, 4 at 83,265 / 85,254 / 81,389 / 80,844
  steps; seed 1 wiped at step 1,896 (level 1, combat: thief, while buying
  food).
- Goal time (atlas, pooled over the 5 runs, combat included):
  GRIND_AND_LEVEL 71%, GET_REMAINING_MARKS 7%, BUY_TORCHES 4%,
  AMBROSIA_CARDS_SHRINES 4%, DIG_EXOTICS 2%, BUY_FOOD 2%, SAIL_WHIRLPOOL /
  CONQUER_EXODUS / BUY_KEYS 1% each, OUTFIT_BRITAIN under 1%. Per win the
  grind leg is 56-78% (seed 2's remaining-marks leg, 24%, is the outlier).
- Milestones (all 4 wins): Kings branded at steps 10,926-12,156 at levels
  [5,5,3,5] — the Cleric trails, since past level 5 needs the mark — with
  HP 256-487 and gold 736-2,043; all 8 exotics dug next at steps
  12,971-15,551 at the same levels, HP about 317-550. First Ambrosia entry
  at steps 16,455-20,107 at levels [7-8, 7-8, 4, 8] carrying 4,702-9,377
  gold; the 4 cards were in hand about 1,000-1,200 steps later with gold
  spent down to 176-1,112. Deep marks completed at Cleric level 7, the
  others 9-15. All level 25 at steps 79,732-84,246; castle entry was
  546-588 steps before the win (the whole CONQUER_EXODUS goal, travel and
  readying included, is about 1,000 steps). Final state per win: all
  level 25, max HP 2,550 each, 435-469 combats, 7,853-34,065 gold unspent.
  Ambrosia was entered 5-7 times per win — repeated stat expeditions
  interleaved with the grind and the deep marks, not a single tour.

How the two drivers differ today (ultima3 refs are current-tree locations;
the files marked dirty by other work may move them):

| Behaviour           | py-exodus (code + this run)                                                                                                                                                                                                                                                                                                                                        | ultima3 today                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal order          | Outfit first (goal from step 1: gold 600 spent to 25 in ~100 steps), grind/Lord British to [5,5,3,5], Kings, dig, Ambrosia cards + first shrines, remaining marks, stat return trips, grind to 25, conquer (`planner.py evaluate_goal`)                                                                                                                            | Linear first-incomplete scan kings → exotics → ambrosia → marks → serpent → exodus (`nextAutoplayGoal`, `autoplay.ts`); no outfit goal — `townRoutine` auto-upgrades inside prepare                                              |
| Outfit & gold       | `best_shop_upgrade` is a goal until starter gear is complete; gold oscillates (0 to ~3,000 pre-Kings, raids toward the 9,000 cap, Ambrosia sails at 5,281-9,257 then shrines spend it to ~200-1,100), funded by fights, surface chests and dungeon chest raids — RAIDING CHESTS dominates its grind subgoals                                                       | Prepare-at-town before each leg (food 400 pooled, 12 torches deep; `runAutoplay` stocks in `autoplay.ts`, `townRoutine` in `autojourney.ts`); grind loots surface chests beside Orc hunts; no dungeon-raid-for-gold/XP mode      |
| Grind               | Chase land monsters within 12 tiles (8 once nothing seen for 150 turns); early patrol loop beside Castle British while min level < 3, then the wide Sosaria patrol; Lord British detour whenever anyone can level; chase stops under 85% HP, town rest under 70% (`controller.py _grind_local`, `planner.py`) — in practice mostly dungeon raids after the opening | Patrol diamond of radius 14 around the town anchor, Orc-seeking, field spell-heal to 90%, prepare/retreat under 70%, Lord British detour in `prepareAtTown` (`grindUntilReady`, `autoplay.ts`)                                   |
| Kings/dig readiness | No HP gate: Kings at [5,5,3,5] / HP 256-487, exotics dug at the same levels (measured above). Deep marks are gated by a computed level (level 9 at z7) and `rod_safe` HP-50 ≥ max HP/2 (`planner.py deep_mark_ready`, `rod_safe`)                                                                                                                                  | Kings also ungated; dig gate is one member past 150 max HP; deep marks/serpent/exodus gated at all ≥ 600 max HP (`runAutoplay` grind gates, `autoplay.ts`). Rod here needs only HP > 50 (`autodungeon.ts`)                       |
| Ambrosia            | Repeated budgeted expeditions: entry food 200/member, floor 150, abort under 80, shrine budget 4,500 (+ALCORT gap), 30 torches deep, keys 8; sails only with the full gold + food + keys (`planner.py` constants, `ambrosia_trip_due`)                                                                                                                             | One tour leg sailing to every shrine/card in a single visit, run shrine budget default 1,800 gold, proceedable with some member ≥ 300 max HP, grind gate all ≥ 400, graduated hurt lines 25/15/8% (`ambrosiaLeg`, `autoplay.ts`) |
| Rest/heal           | Town rest under 70% max HP, `needs_heal` under 85%, paid Heal only for a ≥200 HP loss keeping a 500 reserve, any-loss pre-Exodus heal (`planner.py`)                                                                                                                                                                                                               | Town healer under 70% (`healerNeed`, `autojourney.ts`); field spell-heal under 90% between legs; travel stops hurt under 50% (`stopWhenHurtBelow`)                                                                               |
| Combat thresholds   | Flat: nearly dead under 50 HP absolute, Sanctu only under 75 HP, area spells at threat >60/>80 (`combat/auto_combat.py`)                                                                                                                                                                                                                                           | Scaled: nearly dead under max/4 capped at 50, danger-based heal (4 heaviest blows or twice nearly-dead), Sanctu Mani over a 60 wound (`autocombat.ts`) — the >60/>80 spell lines are the same                                    |
| INSERT              | Only at all-level-25, after the stat return trips are bought, with food 200/member and a full HP/MP ready-up at the gate (`planner.py`, `controller.py _ready_for_exodus`); castle entry to win measured 546-588 steps                                                                                                                                             | Entry attempted first from the serpent pocket, travel hurt-stop at 50%, field Sanctu between panels, card holder re-picked at each panel (`insertExodusCards`, `autoplay.ts`)                                                    |

### NES-port differences (not in this port)

The Ultima Codex [walkthrough](https://wiki.ultimacodex.com/wiki/Ultima_III_Walkthrough)
(CC BY-SA 3.0; summarised here in our own words) explicitly flags the
following as NES-port behaviour. None of it is in this port, whose lineage
is the Apple II / LairWare Mac sources. The Codex
[NES-port page](https://wiki.ultimacodex.com/wiki/NES-port_of_Ultima_III)
(same licence, likewise summarised in our own words) adds the gameplay
differences below:

- **Ambrosian flowers → Compass Hearts.** NES: flowers can be gathered in
  Ambrosia; taking them to Sherry (Noriko Hidaka) in Britain exchanges them
  for Compass Hearts. This port: no such NPC or item exists (no Sherry,
  Noriko or Compass Heart anywhere in the tree — only wind compass
  directions); the flower tiles are decorative grass variants with no
  gameplay function (`tools/remastered/originals.ts`). Relevance: cosmetic
  Easter egg — except that in the NES port a Compass Heart is the _only_
  way to flee combat (see Fleeing below); here there is no flee command,
  so the item would change winning odds, not just grace.
- **Dig tools.** NES: the dig command is replaced by a Gold Pick (a Dawn
  guild-shop chest) and a Silver Pick (bottom of Dardin's Pit). This port:
  no picks; digging is the DIG word spoken at the two fixed squares
  (`interact.ts`). Relevance: none for winning — same exotics, same two
  sites; it would only gate them behind item hunts.
- **Blood donation.** NES: healers in Britain Castle and Moon pay 30 gold
  per 100 HP donated, heal-and-repeat. This port: healers only cure, heal,
  resurrect and recall, each charging gold (`shops.ts`). Relevance: a
  gold-farm alternative only; the walkthrough itself presents dungeon
  chest looting as the efficient gold route.
- **Dawn clue.** NES: a Dawn character adds the clue "Search the island!".
  This port: no such line exists. Relevance: none — a hint, not a mechanic.
- **Save point.** NES: the game saves only at an inn (Castle Britannia's
  the accessible one). This port: autosave at every town, castle and
  dungeon door and on Q quit-and-save (`game.ts`); no inn exists.
  Relevance: none for winning — failure is kinder here, autoplay included.
- **Druid mana.** NES: druids regenerate mana at the same rate as everyone
  else. This port: a druid regenerates on both half-stat streams (INT/2
  and WIS/2 in `ageChars`, `turn.ts`) — up to +2 a turn against a cleric's
  or wizard's +1, with lark/alchemist on the INT stream and
  paladin/illusionist on the WIS stream. Relevance: minor, faster field
  MP recovery for druids.
- **Lord British.** NES: on a wipe he resurrects only the first party
  member, and a level-up audience raises max HP straight to the allowed
  maximum. This port: a wipe offers last-save instead, or his mercy
  restoring _everyone_ at 100 HP with starter kit (`death.ts`); an
  audience adds +100 max HP (and that much healing) per visit
  (`interact.ts`). Relevance: ours is kinder on wipes, slower on levels.
- **Monsters and spawns.** NES: simpler monster AI with more HP; stronger
  types gated by character-level bands (3/5/7/9), and dungeon level 1
  hosts up to level-5 monsters. This port: surface spawns at 7/135 a turn,
  the weakest three types while _every_ member is at most 150 max HP and a
  skewed random type after (`monsters.ts`); dungeon encounters roll
  `min(6, rand(0, level+2))`, so level 1 is weakest-band only
  (`dungeon.ts`). Relevance: real — spawn bands are what make an early
  grind (or a dungeon raid) safe; the dials differ, the intent matches.
  (Monster HP totals per type are data-driven here; the NES "more HP"
  claim was not re-measured.)
- **Fleeing.** NES: combat can be fled only by using a Compass Heart (the
  flowers/Sherry item above). This port: no flee command exists — a fight
  turn is pass, step, attack or cast. Relevance: winning-relevant; NES
  sells an escape ours lacks.
- **Mounts.** NES: encounter rate is _not_ lowered on horse or ship. This
  port: while mounted or sailing, monsters act only every other turn
  (`skipMonstersThisTurn`, `world.ts`) — the computer versions' toggle.
  Relevance: real for travel legs; ours halves exposure, NES does not.
- **Sailing.** NES: a ship can creep against the wind, and winds are never
  calm. This port: a frigate cannot sail directly into the wind at all
  (`validTrans`, `commands.ts`), and calm (direction 0) is one of the
  wind shifts (`doWind`, `turn.ts`). Relevance: routing only.
- **Cold.** NES: a second ailment, inflicted by some trapped chests,
  spreads like poison, cured only by upgraded healers and curing
  fountains. This port: statuses are G/P/D/A only (`player.ts`) — poison
  is the one ailment, and any healer or cure fountain mends it.
  Relevance: would add a second attrition clock to chests and dungeons.
- **Two healer types.** NES: traditional healers (cure poison, heal,
  resurrect) versus upgraded ones (cure poison and cold, resurrect, _no_
  heal, and pay the 30g-per-100HP blood rate above — the upgraded healer
  _is_ the blood bullet); Moon's temple is the sole recall-from-ashes
  site. This port: one healer menu in every town — cure, heal, resurrect
  _and_ recall-from-ashes, all charging gold (`shops.ts`). Relevance:
  gold-economy and ashes-detour differences only.
- **Casino.** NES: a casino shop (rock-paper-scissors for gold) found only
  in Guild-of-Thieves towns. This port: eight shop kinds, no casino
  (`shops.ts`). Relevance: a gold-economy alternative only.
- **Food.** NES: the Food command auto-distributes rations equally,
  replacing Hand-food. This port: food is pooled party-wide and eaten
  from the pool (`party.ts`, `world.ts`) — a partial convergence: there
  is nothing left to distribute. Relevance: none.
- **Terrain pace.** NES: walking is slower in brush, slowest in forest.
  This port: one square a turn everywhere (no terrain speed table found
  in the code); terrain gates monsters and navigation cost, not party
  pace. Relevance: routing timings only.
- Trivia, from the same page: an NES bug reportedly lets a party reach
  Exodus without the four cards (moongate/pirate-pond exploit). Not
  reproduced here — insertion still requires holding each card in slot
  order (`insertCard`, `interact.ts`); the exploit itself was not tested
  against this port.

Presentation, compactly: the NES controller pop-up interface (ours has a
controller mode and command menu already), leader-and-followers sprites
(ours draws trail followers), distinct art per monster subtype (ours has
variant rows, `tiles.ts`), class-fixed gender (ours allows M/F/O,
`menu.ts`), and Richard Garriott replacing Shamino in Montor West
(absent here — Shamino is only a name word in the case table).

Candidates for a future NES-parity decision, not implemented.

### Semantic prompts

Game logic never reads raw keys for a decision. It asks the `GameIO` for a
_member_, a _direction_, an _option_ from a list, a _number_ or a _word_
(`chooseMember`, `chooseDirection`, `chooseOption`, `inputText`, and
`waitCommand` for the top-level command). The keyboard implementation
answers each the way the Apple II did; the controller implementation
(`ui/menus.ts` and the Screen) answers with a menu window. Tests use a fake
that answers from a key queue.

### The blocking-input problem

The C code waits for keys deep inside call stacks (`WaitKeyMouse()` spins on
the Mac event loop). A browser cannot block, so every routine that may wait
is `async` and awaits `io.waitKey()`. The control flow is otherwise the same
as the original, which keeps the port easy to compare against the C. Keys
pressed while the game is busy queue up, as the Mac's events did, but a
queued press older than 300 ms is dropped when the game next asks, so
presses made during a combat start or an animation do not play out later.

### Pausing

`Keyboard` holds a set of reasons it is paused (`input.ts`): `'focus'` for a
window that is not focused and `'menu'` while the Pause menu is open. It
pauses on the first and runs again only when the set empties, so focus
coming back does not restart a game the menu still holds. A pause stops the
idle timers, and `activeTime()` (the clock a timed wait is measured on)
stands still with them, so a combat turn gets the whole pause back.

The Pause menu is a normal menu: nothing shows it by itself. Losing focus
pauses and pushes `Key.Pause`, which whatever is waiting for a key reads,
and the field, dungeon and combat loops open the menu on it as they do on
Escape. Where the key is swallowed (inside another menu) the screen falls
back to the old PAUSED box and focus alone starts the game again. The
gamepad reader maps buttons 8 and 9, the system buttons either side of the
logo, to `Key.Pause`, the virtual pad has a button for it, and
`applyMenuKey` treats it as backing out.

### What the player is holding

`Keyboard.lastSource` is where the last press came from: `'keyboard'` for a
real key, `'gamepad'` for the pad reader, `'touch'` for the on-screen one. A
key the game gives itself (the Pause a blur asks for) passes no source and
leaves the last one standing.

The settings offer the Input entry only when that is `'keyboard'`. Keyboard
mode chosen from a thumb or a gamepad left the player pressing buttons the
letter commands ignore, and choosing it again did not undo it: the pad's own
press calls `useController()` first, so the mode flipped to controller and
the entry flipped it straight back. A pad press still calls
`useController()`, so anyone left in keyboard mode is in controller mode
again on their next tap.

### Data formats

The byte layouts of the character record, party record, monster table,
combat arenas, map and dungeon resources are documented at the top of
`player.ts`, `party.ts`, `monsterTable.ts`, `combat.ts`, `world.ts` and
`resources.ts`. The tile numbering (map value, shape, tile index) is
explained in `tiles.ts`, and the music event format in `ui/music.ts`.

### Testing

`npm test` runs the Vitest suite against the real extracted data: records,
viewport line of sight, movement, monsters, turn processing, combat,
spells, shops, dialogue, doors and chests, dungeons, menus, save
round-trips and the music decoder. The renderer is exercised in headless
Chromium (Playwright is preinstalled in the development environment) by
driving the keyboard and taking screenshots. `npm run format` applies
Prettier (single quotes, 140 columns; see `.prettierrc.json`) and
`npm run lint` runs ESLint (typescript-eslint's type-checked rules, with
unawaited promises as errors; see `eslint.config.js`). CI runs the format
check, the lint and the tests on every push (the desktop workflow's checks
job, which a release waits for) and again in the Pages deploy, before its
build.

The tile sets are checked by eye on `tiles.html`
(<http://localhost:5173/tiles.html> under `npm run dev`, and `tiles.html`
beside the game in a build; nothing links to it). It draws every tile of
a set, or of all of them, through the game's own `GraphicsSet`: terrain
opaque and everything else over a chosen ground (any terrain tile, a
checkerboard for transparency, or black), animated at the game's rate,
with each tile's two sheet frames still beneath it, and each monster's two
variants beside it unless sheet order is asked for. The choices stay in
the URL, so a view can be shared. The service worker neither caches the
page nor answers for it.
