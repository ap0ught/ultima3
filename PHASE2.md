# Ultima III Route B, Phase 2 results: the map renderer

Date: 2026-10-28. Upstream: v1.0.71 (48883a0), unmodified.

**Result: done.** The game draws in upstream's Standard tile set on the RG35XX:
- the overworld, towns and castles, and the combat arena;
- animated twelve times a second (water, lava, force fields, moon gates, flags, creatures, Exodus' lights);
- the party as its members' figures: four half-size on the overworld, a line behind the leader in towns, green when
  poisoned;
- red hit bursts, and the outline round the member whose turn it is, fading with the turn's time;
- the painted moons.

All device tests pass. The release is installed in the pak, and your Phase 1 save loads in it.

## What was built

| Part | Where | What it does |
|---|---|---|
| Tile engine (C) | `host/raster.c` `r_tile` | decodes the sheet once: 192 cells at 32 px (premultiplied RGBA for masked figures, RGB565 over black for terrain) and 16 px (half-size figures), plus each cell's average colour (the mini map). It draws opaque, masked, scrolled, mirrored or poison-green |
| Extras (C) | `r_ring`, `r_sprite`, `r_piece_px` | the rounded combat outline (clipped to the map), small sprites (the moons), UI pieces at pixel positions (the dungeon map) |
| GraphicsSet (TS) | `js/u3/tiles.ts` | upstream's graphics.ts carried over: the frame-swap table, scroll offsets, Exodus panels, the flag and creature counters, `tick()`, `tileRect` (as `cellOf`), and moons painted by upstream's `moonPixel` |
| Paint code (TS) | `js/u3/nativeIO.ts` | upstream's `paintViewport`, `drawParty`, `drawMember`, `drawBurst`, `markActiveMember`, `paintAutoMap`, mini map and mini dungeon; the 12 Hz step loop with Battery saver |

The split is Phase 1's: **C draws, TS decides**. Which frame a creature shows, when a flag flaps, where the party
stands, how the outline fades: all of that is upstream's code, so the animation matches the browser.

**The border, party panel and message area** have used upstream's sheets (frame pieces, font) since Phase 1. Phase 2
adds the painted moons on the top bar.

**Host change: timers before animation frames.** Each frame now runs the due timers first, then the animation-frame
callbacks, as a browser frame does. Before, the map stepped about 9 times a second instead of 12; it now steps
exactly 12 (every 5th vsync), with 2 ms of slack for the device's clock jitter.

## Device results (RG35XX, 1.2 GHz, test files in tmpfs)

| Test | Result |
|---|---|
| End to end (`play.txt`: creation → party → rules → walk → fight → Quit and save) | exit 0, `-O2` and `-O3` |
| Resume (`resume.txt`) | the party panel after Journey onward is identical to the one shot before Quit and save |
| A/B rule with kernel presses (`evtap`) | pass |
| Animation and towns (`anim.txt`) | pass: about 12,000 map pixels change per step; the castle with the party walking in line |
| Your Phase 1 save (a copy, in `/tmp`) | loads: the party on the town square by Lord British's castle |
| Rendering, device against x86 | the first game screen is pixel-identical (0 of 245,760 pixels); later screens differ only by animation phase and people walking, which run on real time |
| Animation rate | 12.1 steps and presents a second |
| CPU, map animating at the prompt | 4.4-6.7% of one core (12 steps a second, including the GPU upload); about 0 with Battery saver resting |
| Work per frame | 0.7 ms mean idle, 1.5-1.8 ms in a fight-heavy stretch |
| Slow frames | the move from the title into the game: 35 ms, once (the journey-start autosave plus the first full frame); Quit and save: 30 ms (upstream's `serialize`). Combat turns: up to 23 ms |
| Startup | 0.55-0.64 s (the tile sheet adds about 40 ms) |
| Memory | RSS 18.0-18.5 MB (the decoded sheet is 1.4 MB) |
| Kernel log | 0 hits in every run |

**Finding: randomness depends on waiting time.** Upstream's whirlpool drifts in real time while the game waits at
the prompt (a tick every 83 ms, a move and random draws every 4 ticks). How long a player pauses therefore changes
the random stream. The same script can meet a different fight on a machine with different frame timing. This is
upstream's design, not the port.
- `resume.txt` now compares the party panel with a shot taken before quitting, instead of fixed numbers.
- Phase 0's determinism result stands: identical logic for identical key timing.

## Not yet (by plan)

- **Sound and music:** Phase 5.
- **Dungeons:** the first-person view is Phase 4. Meanwhile they show upstream's Top down map round the party,
  and secret doors are drawn as plain walls.
- **The world map page:** Phase 4.
- **The other eleven tile sets:** Phase 6. They need their sheets' sizes, masks and class-figure fallbacks.

## Reproducing

```
./build.sh u3 && testkit/run-x86.sh testkit/scripts/play.txt --seed 1    # then resume.txt; anim.txt --seed 3
OPT=-O3 ./build.sh release
sh /tmp/u3/phase1.sh play | resume | buttons | idle 40 | script anim --seed 3 | fb --play
```
