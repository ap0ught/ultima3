# Ultima III Route B, Phase 0 results: headless QuickJS on the RG35XX

Date: 2026-10-28.

**Verdict: GO.** Upstream's game logic, unmodified, runs under QuickJS on the RG35XX:
- **Fidelity:** bit-for-bit identical to node.
- **Speed:** a 99th-percentile key costs at most 4.9 ms (worst single key 17.5 ms in 1.5 million), against a 16.7 ms frame.
- **Memory:** under 5 MB of RSS.

Every pass threshold in ROADMAP.md is met, most by an order of magnitude. No fallback lever was needed.

## Setup

| | |
|---|---|
| Upstream | `workspace/ports/ultima3`, v1.0.63 (72c70b8), **unmodified** (game/ and tests/helpers.ts bundled as they are) |
| Engine | quickjs-ng v0.17.0 (`third_party/quickjs-ng`), built `-O2 -marm -mcpu=cortex-a9 -mfpu=neon-fp16 -mfloat-abi=hard`, no -ffast-math |
| Bundler | esbuild 0.25.10, TypeScript 5.9.3, node 22.23 (Docker image `u3-js`, `docker/Dockerfile.js`) |
| Runner | `host/u3bench.c`, ~350 lines: QuickJS embedded, `__native` bridge probes, the frame loop's job and request order |
| Device | RG35XX at **1.2 GHz** (`overclock.elf 1296000`, checked on every soak sample), MinUI idle; all files in tmpfs `/tmp/u3`, nothing written to the SD card |
| Logs | `devprof/` (device), `build/det-*.txt` (hosts) |

## 1. Determinism: PASS (identical everywhere)

These sets (`testkit/determinism-sets.txt`) each ran under four hosts:
1. upstream's own `npm run fuzz` (node + TypeScript, untouched);
2. our bundle on node;
3. our bundle on QuickJS x86;
4. our bundle on QuickJS ARM on the device.

| Set | Fuzzer summary (identical on all 4) | Digest (identical on hosts 2-4) |
|---|---|---|
| fights=300 travels=60 seed=1 | 74,200 keys, 0 failed; 6,453 squares, 193 fights | `51f8af8b` |
| fights=100 travels=20 seed=1000 | 23,360 keys, 0 failed; 2,003 squares, 52 fights | `0f7e589c` |
| fights=100 travels=20 seed=2000 | 23,214 keys, 0 failed; 2,088 squares, 73 fights | `da1779ce` |
| fights=100 travels=20 keys=3000 seed=3000 | 69,371 keys, 0 failed; 6,080 squares, 254 fights, 1 lost party | `69e1b3d1` |
| fights=100 travels=20 keys=3000 seed=4000 | 67,839 keys, 0 failed; 5,076 squares, 302 fights, 9 places | `6c46e27a` |

- **What the digest covers:** a FNV-1a hash of every key the game read and every letter it printed: 6.16 million characters across the 5 sets. Matching digests mean the same games, line for line.
- **Bytecode:** the `-O3` build and the bytecode-loaded bundle give the same digests too.
- **Why it holds:** the game logic uses no transcendental math and no `Math.random` (one exact `Math.sqrt`).

## 2. Throughput and per-key latency: PASS

A key's latency is the game's own work for it: from the moment a key read hands the key over to the moment the game asks for the next one. The fuzzer's own checks are excluded. Measured with `js/keytimer.ts`, on the ARM `-O2` build at 1.2 GHz.

| Run | Keys timed | Mean | p50 | p90 | p99 | p99.9 | Max | > 16.7 ms |
|---|---|---|---|---|---|---|---|---|
| set 1 | 94,161 | 0.64 ms | 0.34 | 1.52 | 4.80 | 7.86 | 12.0 | 0 |
| set 2 | 29,658 | 0.70 | 0.50 | 1.56 | 4.84 | 8.52 | 11.5 | 0 |
| set 3 | 30,134 | 0.67 | 0.34 | 1.54 | 4.84 | 7.72 | 13.8 | 0 |
| set 4 | 81,878 | 0.78 | 0.64 | 1.60 | 3.20 | 7.28 | 12.1 | 0 |
| set 5 | 80,253 | 0.73 | 0.60 | 1.56 | 3.20 | 7.18 | 12.0 | 0 |
| 30-min soak (one long game) | 1,200,000 | 1.20 | 0.90 | — | 2.72 | — | 17.5 | 85 (0.007%) |
| **Target** | | | **< 2** | | **< 10** | | **< 50** | |

- **Game work:** about 830–1,550 keys per second of pure game work. A player presses a few keys per second, so the game logic uses well under 1% of one core.
- **Wall-clock comparison:** the fuzzer's own wall-clock for set 1 (74,200 keys, including its checks) took 116.0 s on the device, 9.0 s on QuickJS x86 and 0.8 s on node (V8 JIT) x86. The device is 12.9× slower than x86 QuickJS.
- **Slowest keys:** 85 keys out of 1.2 million took longer than one frame, at most 17.5 ms. Each costs at most one late frame.
- **`-O3`:** 0.709 ms mean against 0.697 ms for `-O2` on set 2, so no gain. Release builds stay at `-O2`.

## 3. Startup: PASS

Averages of 5 runs on the device:

| Step | From source | From bytecode |
|---|---|---|
| runtime + context + bridge | 2 ms | 2 ms |
| read the bundle | 1 ms | 2 ms |
| compile | 78 ms | **7 ms** |
| parse `resources.json` into GameResources | 105 ms | 105 ms |
| new World with the default party | 1.6 ms | 1.6 ms |
| construct the Game | 0.1 ms | 0.1 ms |
| **Total to a playable game state** | **≈ 190 ms** | **≈ 120 ms** |
| Target | < 1.5 s | |

- **Sizes:** bytecode is 386 KB (source 214 KB) for the startup bundle, and 417 KB (source 230 KB) for the full game bundle.
- **Bytecode is portable:** compiled on x86 it is **byte-for-byte identical** to the device's own, and it loads and runs on ARM. The release build can generate it on the host, with no step on the device and no compile at launch.

## 4. Memory: PASS

| | Measured (device) | Target |
|---|---|---|
| Process RSS, fuzzer sets (peak) | **4.9 MB** | < 48 MB |
| Process RSS, 30-min soak | 3.0 → 3.5 MB | |
| JS heap (QuickJS malloc'd), peak | **2.2 MB** | < 32 MB |
| JS heap after a full GC | 1.12 → 1.32 MB over 1.2 M keys | |
| Live objects | 1,380–5,650 | |
| Full GC pause at that heap | 1.6–5.5 ms | < 16 ms |

This is the logic alone. Phase 1 adds SDL, GLES2, the textures (≈3 MB of sheets) and audio buffers; by Sonic Mania's numbers, expect 30–40 MB in total.

## 5. Bridge cost: PASS

`js/bridge.js` on the device, 3 runs (the spread is under 3%):

| Call | Cost | Target | Used for |
|---|---|---|---|
| JS→C call, no arguments | 0.57 µs | < 2 µs | |
| JS→C call with a 40-letter string | 0.74 µs | | print, textAt |
| JS→C call with a 121-cell `Uint16Array`, read in place | 0.95 µs | | the redrawMap snapshot |
| Request payload: 8 options with hints and card lines, `JSON.stringify` + passing | 313 µs | | chooseOption: once per menu opened, never per frame |
| Key round trip: request → host loop → `__resolve` → resumed 3-deep `await` chain | **27 µs** | < 50 µs | every key press |

**An extra measurement Phase 1 needs** (`js/viewbench.ts`): the fuzzer's fake I/O never builds the map view.
- `redrawMap` in the real host runs upstream's `buildViewport()` and packs the snapshot: **3.0 ms mean, 3.2–8.2 ms worst** per redraw. That's 18% of a frame, and it's needed only when the view changes (a step, a monster move, an effect), not every frame.
- The code is allocation-heavy: per-call closures, 121 cell objects, a line-of-sight walk.
- Fine as it is. If Phase 2/3 frames get tight, it's the one function worth porting to C (about 150 lines), with the same differential check against the JS version.

## 6. Soak (30 minutes): PASS, after one harness artefact was removed

**First attempt: around upstream's fuzzer.**
- RSS grew linearly, 4.4 → 13.6 MB in 30 minutes (≈350 kB/min). No crash, no kernel messages (`devprof/fuzzsoak-*`).
- **Cause: the harness, not the game.** The fuzzer keeps an outcome record per run (with a 400-letter text tail) for its final report.
- Measured on x86: +918 bytes and +2.9 objects per fight (heap after GC, 1,000 against 4,000 fights). At the device's ~5 fights per second that predicts ≈300 kB/min, close to the 350 observed.

**Second attempt: `js/soak.ts`, one long game as a player would play it.**
- The same random keys as the fuzzer's travels, auto-combat plans in fights, every command but Quit.
- It keeps nothing per key: the test helper's records of text, sounds, flashes and pictures are switched off.
- Autosaves are serialized to JSON and replace a single string, as the real save file will.

| Time | Keys | RSS | Heap after GC | Objects | Saves |
|---|---|---|---|---|---|
| 20 s | 20,000 | 2,976 kB | 1,120,644 B | 1,394 | 2 |
| 10 min | 420,000 | 3,236 kB | 1,218,468 B | 1,634 | 64 |
| 20 min | 820,000 | 3,500 kB | 1,256,676 B | 1,394 | 139 |
| 30 min | 1,200,000 | 3,500 kB | 1,320,836 B | 1,379 | 201 |

- **Process:** exited 0.
- **Kernel log:** 0 lowmemorykiller, oops, RCU, BUG or segfault lines.
- **CPU:** stayed at 1.2 GHz for all 181 samples.
- **Remaining growth:** +0.2 MB of heap over 1.2 M keys, with a flat object count. That's the game's own bounded knowledge (seen map cells, journal facts, the save growing from 8,054 to 8,202 bytes). At human pace, 1.2 M keys is weeks of play.

## Decisions settled

- **Engine:** quickjs-ng v0.17.0, `-O2`.
- **The pak ships bytecode,** compiled on the host by the release build (it's portable). No compile at launch, nothing written on the SD card.
- **Bridge design confirmed as specified:**
  - fire-and-forget calls and typed-array snapshots are sub-microsecond;
  - requests cost 27 µs;
  - JSON payloads only for human-paced requests.
- **Watch item for Phase 2:** the 3 ms `buildViewport()`; the C fallback is ready if needed.

## Reproducing

```
./build.sh                      # bundles (bench, startup, viewbench, soak), u3bench x86 + ARM -O2
./build.sh arm -O3              # optional comparison build
# device: push build/{u3bench-arm-O2.s→u3bench, *.js, resources.json}, testkit/{phase0.sh, determinism-sets.txt→sets.txt} to /tmp/u3
/tmp/u3/phase0.sh determinism | startup | bridge | soak 1800 | fuzzsoak 1800
```
