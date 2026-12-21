# Replay + video capture

How to replay a seeded autoplay run and capture it as a video for YouTube.
The web game (`web/`) is the capture target — it has Full autoplay and the
seeded runs; the RG35XX port has no autoplay (it builds upstream unmodified).

## 1. Replay a seeded run

The replay URL params (added to `web/src/main.ts`) make a run reproducible:

- `?seed=N` — start a new game with RNG seed `N` (matches `web/tools/sim/seeded-run.ts`).
- `?new` — force a new game instead of resuming a save.
- `?autoplay=1` — auto-engage **Full autoplay** (the Pause menu's Auto journey
  destination `autoplay`) once the party is formed and the rules are chosen.
- `?tiles=SET` — (dev only) force a tile set for this page.

Example — replay seed 31 from scratch:

```
cd web
npm run dev
# open http://localhost:5173/?seed=31&new&autoplay=1
```

On the title screen, pick **Journey onward**, choose the rules (Modern is what
the recorded run used — see `web/tools/sim/recordings/31-clean/run.json` →
`input.rules`), and Full autoplay takes over from there. A manual keypress at
any point takes over again (the game's normal behaviour).

To replay from a checkpoint instead of from the start, import one of the
milestone saves (`web/tools/sim/milestone-saves/<seed>-kings.json` or
`<seed>-exotics.json`) via **Import game → From a file** on the title screen,
then enable Full autoplay from the Pause menu.

## 2. Verify it reproduces

Compare the run's outcome against the recording:

```
# from web/
npm run autoplay-batch -- seeds=1 seed=31 maxMoves=1000000 maxMs=600000
```

The signature in `web/tools/sim/recordings/31-clean/run.json` → `outcome.signature`
should match the batch output. If it doesn't, the seed/rule/cheat config differs
(check `input` in the recording).

## 3. Capture video

### Option A — browser window capture (recommended)

One-shot capture (auto-finds the window, nearest-neighbour upscale, good encoding):

```
python3 tools/capture-video.py out.mp4 --fps 60 --duration 120
# Ctrl-C to stop if --duration is omitted
```

Side-panel overlay (AIBeats-style: game on the left, live thoughts/stats panel on the right):

```
# game URL must include ?debug=1 so the sidecar receives state
python3 tools/capture-video.py out.mp4 --overlay --fps 30 --duration 120
```

Or manually with ffmpeg:

```
# find the browser window id
xdotool search --name "Ultima III" | head -1
# record it (adjust geometry to the window)
ffmpeg -f x11grab -r 60 -s 1280x800 -i :0.0+X,Y -c:v libx264 -preset fast out.mp4
```

For a polished result (titles, credits, music, fade-out), hand the raw capture
to the `showcase-video` skill, which edits via an EDL JSON (see `showcase/`
for the existing EDL examples).

### Option B — offline audio render

The game's sound can be rendered to a WAV without a device for perfect sync:

```
# RG35XX host only (web version plays audio live in the browser):
build/u3-x86 --wav out.wav --fast --script testkit/scripts/play.txt
```

For the web version, capture audio from the browser tab (PulseAudio/PipeWire
monitor source) alongside the video.

## 4. Suggested capture settings

- Windowed, fixed size (the game is 640×384; scale 2× for 1280×768).
- 60 fps, lossless or high-bitrate for the retro pixel art (nearest-neighbour
  scaling; avoid bilinear blur).
- Capture a full run or a curated set of moments (title, a town, a dungeon,
  combat, the ending) — the `showcase/` EDLs are a good template for cuts.

## Notes

- Autoplay runs are deterministic per seed only when rules/cheats/party match
  the recording's `input` block.
- The `recordings/` and `milestone-saves/` directories are untracked dev
  artifacts (`dirty: true`); regenerate them with the sim harness rather than
  committing them.
- Full autoplay stops between legs on `shouldStop`; a stall is normal for some
  seeds (see `tombstone-archive/README.md`).
