# Thesis: What AIBeats can teach Ultima 3 autoplay about flakiness

**Date:** 2026-12-20  
**Author:** opencode subagent (read-only analysis of AIBeats; wrote this doc only)  
**Target:** `/home/cmayfield/code/ultima3` (branch `feat/autoplay-levels`, dirty)  
**Source corpus:** `/home/cmayfield/code/AIBeats` (all top-level game dirs inspected: `battletoads`, `contra`, `magician`, `ninja_gaiden`, `releases`, `smb3`, `tetris`, `topgun`, `zelda`)

## 1. What AIBeats is (from the repo, not memory)

AIBeats is a collection of tool-assisted / AI-built NES runs (README: "built with save states and search, played back in an emulator (BizHawk 2.11.1)"). Each game ships the *artifact* (input movie/log), *verification* (replay/movie checks), and usually the *harness* and *knowledge/journal* that produced it. ROMs/savestates are deliberately excluded (`README.md`, per-game `roms/` notes).

Evidence by dir:
- `contra/` — `README.md`, `harness/` (assemble/bridge/chain/check_inputs/clock_shots/finish/run_s67/tools/knowledge/SNAPSHOT), `run/`, `verification/`, `verify_bk2.py`, `make_bk2.py`, `verify_movie.lua`, final `.bk2` + `.inputs.txt`.
- `tetris/` — `README.md`, `harness/` (bridge/check_inputs/tet/work/knowledge), `run/` (incl. `progress.csv`, per-run check_inputs), `verification/` (per-frame RAM reference, model-vs-bizhawk), verify/make scripts.
- `zelda/` — `README.md`, `PLAN.md`, `FINDINGS.md`, `journal/` (48 entries), `knowledge/`, `fullgame.py`/`route4.py`, `zelda/` (emulator/overworld/lookahead/search/runner/...), bridge + probes.
- `battletoads/` — no top-level README but the richest engineering trail: `journal/` (001..014), `knowledge/` (RAM/mechanics/JSON fixtures/notes), hundreds of probe/fix scripts (`bootprobe*`, `early_*`, `core_check_toads.py`, `assemble.py`, etc.). This is the most relevant dir for "flaky" diagnosis.
- `ninja_gaiden/` — `README.md`, `harness/` (ng/solve/stages/work/tools/knowledge/SNAPSHOT), `run/`, `verification/` incl. independent checker.
- `smb3/` — `README.md`, make/verify scripts, `verification/` (two full verifications, WR event comparison).
- `topgun/` — `README.md`, `REPORT.md`, `topgun/` (player/bridge/knowledge), `landing/` (savestate search/aggregate/replay_best), `tools/`, `run/`, `verification/`. Explicitly *not* autonomous discovery.
- `magician/` — only `src/` (SLOT1/3/4/9/12/14/15 .SRC). No harness/journal/verification; looks like ROM/source disassembly fragments. Useful as evidence that "understand the actual ROM/program" matters, but no runnable reliability technique.
- `releases/` — zip snapshots of battletoads/contra/ninja_gaiden/smb3/tetris/zelda (provenance).

## 2. What "flaky" means for Ultima 3 (grounded in this repo)

From `JOURNAL-autoplay.md` and the current dirty tree (`web/src/game/autojourney.ts`, `autoplay.ts`, `navigate.ts`, `commands.ts`; `web/tools/sim/autoplay-batch.ts`):

- **Seed-sensitive outcome flips.** A fix that makes seed 4/5/7 win can regress seeds 3/6/10 or 1/2/9 (journal: multiple 6/10<->8/10 swings; "same 6/10 count, different mix"). Failures move between goals (marks -> serpent -> ambrosia -> exotics) rather than disappearing.
- **Global side effects from local pathing/RNG changes.** `walkOutOfTown` projection/whole-border choice changed move count/RNG and broke distant seeds; nav `allowMovable`/wind handling changed routing globally; "ship-pathing change routes through frigate tiles and shifts RNG/routes."
- **Non-determinism / dirty-tree drift observed.** Journal 2026-12-18 seed-5 note: "Repros were sensitive/nondeterministic across reruns in this shared dirty tree ... inconsistent with the single aggregate batch, suggesting nondeterminism/shared-tree drift; treat as not stable."
- **Stall classes are specific, not generic.** `journey:aside`, `journey:maxSteps`, `journey:no-progress`, `journey:blocked-person`, oscillation, stranded-frigate/unreachable, wind-blocked no-step poisoning, monster-blocked narrow water lane, post-ambrosia foot-in-water at (2,63). Each had a distinct mechanism.
- **Measurement contamination risk.** Canonical tombstones must not be polluted by cheat/diag runs (`--no-tombstones-file` discipline stated repeatedly); bad-seed files exist under `web/tools/sim/bad-seeds/`.
- **"Fix" without a stable baseline is ambiguous.** The journal records baselines (5-cheat 10-seed 6/10 deterministic x3) but later reports vary across dirty-tree states and aggregate vs per-seed runs.

So flakiness here = *a small, often RNG/pathing-coupled behavior change produces non-local regressions, and the measurement itself can be nondeterministic or contaminated*.

## 3. Techniques AIBeats uses that transfer

### 3.1 Make the run a deterministic artifact; verify replay identity (not "it looked fine")

- **Contra `README.md` / `harness/check_inputs.py` / `verify_bk2.py` + `verify_movie.lua`:** the movie is "every button on every frame from power-on. There is no save state and no memory write." Verification is hands-off BizHawk movie playback; checks RAM SHA-1 at end, per-frame RAM+lag digest over the whole run, and pixel-identical clock pictures. "BizHawk's own movie writer, re-saving the loaded movie, produced the identical input log."
- **Tetris `verify_bk2.py` / `verify_movie.lua` / `README.md`:** per-frame lag flag + SHA-256 of all 2 KB RAM compared to a reference CSV; time read from RAM counters; "the AI's copy of the game is exact" (Python model vs BizHawk, all RAM every frame identical). Also prints ROM hash warning but distinguishes header-different same-data.
- **Ninja Gaiden `README.md`:** two power-on replays on fresh instances with identical per-frame traces/RAM SHA-1; an *independent* checker with its own replay code that imports nothing from the harness; BizHawk movie playback reproduces every frame; clock read from pictures. Caveat stated: "one core only."
- **SMB3 `README.md`:** two emulators from power-on agree on 197 milestones; movie check hashes RAM+lag for every frame to a capture trace; explicit frame-offset note (NesHawk power-on one frame earlier).
- **Battletoads `knowledge/core_check_toads.md`:** proves the *route* is sound on accurate core by porting with lag-compensated feed + Select re-rolls, then **replaying from power-on twice** and a hands-off movie with same final RAM. Crucially: "A bug the replay caught ... A from-scratch run reported COMPLETE, and its input list did not replay ... `port` replays its own result from power-on twice ... Nothing here is claimed from a search session alone."

**Transfer to ultima3:** treat a "won" run as an artifact, not a log line. Record the exact seed + cheat set + code revision + command + move/goal trace digest; re-run the same artifact and require identical outcome/trace (or explicitly classify allowed divergence). `web/tools/sim/autoplay-batch.ts` already emits structured results (`diag-s*` labels) and `web/tools/sim/tombstones-file.ts` archives; extend this into a replayable "movie" of decisions/seeds and a hash of key state milestones.

### 3.2 Separate input fidelity from "the game followed the intended route"

- **Topgun `REPORT.md`:** "Open-loop replay ... PASSED ... proves input fidelity and a reproducible end state, not that the game followed the author's route." Also: "Reaching the last frame is not proof..." evidence is game-state signature/screenshots reported separately.
- **Topgun `README.md`:** honest "reference-seeded, RAM-guided tool-assisted player ... not an autonomous discoverer"; identity gate never skipped (ROM checksum/MD5 over PRG+CHR, header stripped).

**Transfer to ultima3:** a batch "won" count is like "reached last frame" unless you assert goal-state invariants. For each win, assert invariants (marks bits set, all exotics, cards 0x8f/party as intended, serpent flag, Exodus dead, location/map) not just `last goal == exodus`. For failures, record the invariant frontier (you already do `goals`/deepest/marks/cards/pos) — keep that as the authoritative signature.

### 3.3 Classify failures by mechanism; name the stall, don't just count it

- **Battletoads `core_check_toads.md`:** distinguishes lag frames, RNG dice, core-loading trap, and "the game's speed is not the cause." Measures lag per boundary (net 0 over whole run) and identifies first real divergence frame with state comparison.
- **Battletoads `journal/014_chasing_the_record.md`:** decomposes a 5.5-minute gap level-by-level; isolates causes (intro pages, RNG carries over, camera-scroll rule, loader pointer). "Consequence: optimise in order ... and re-fit downstream levels once, on the new RNG."
- **Battletoads `knowledge/early_savings.md`:** ranks candidates by frames saved, status (proven/measured/parked), difficulty, and *refit cost behind it*; marks "no route was assembled and nothing below has been verified from power-on."
- **Ultima3 already started this** in `JOURNAL-autoplay.md` (good): each seed names root cause, evidence, change, gate, before/after. The stall taxonomy exists (`aside/maxSteps/no-progress/blocked-person`).

**Transfer to ultima3:** promote the journal's ad-hoc taxonomy into code. In `web/tools/sim/autoplay-batch.ts` / autoplay result, emit a structured failure record: `{seed, cheats, lastGoal, stallKind, mapId, loc, pos, shape, aboard, marks, cards, exotics, recentStallReasons[], topBlockers[]}`. That makes regressions diffable (seed 5 moved from `exotics(aside, island foot-unreachable)` to `ambrosia(stuck foot-in-water @2,63)`) instead of "failed ambrosia".

### 3.4 Lock a baseline; measure regressions against the same baseline (A/B), not anecdotes

- **Tetris `run/progress.csv` + `README.md`:** every run the project made, with its time; "the first plan, 2:22.43, already beat..." shows monotonic measured progress.
- **Battletoads `early_mash.py` / `early_savings.md`:** per-boundary measured table (placed_frame, vs_up14, level_byte_set) on snapshots; each claim carries status and replay note.
- **Topgun `landing/replay_best.py` / `REPORT.md`:** "a single lucky success is not enough" — reliability re-runs 10/10 from same savestate; reports both raw and corrected criterion (301 records, one counted differently because `$F1` differed) instead of hiding it.
- **Zelda `FINDINGS.md`:** records a real "it cost about an hour and it impersonates a real bug" misdiagnosis (process-group kill looked like emulator crash) — evidence-first debugging.

**Transfer to ultima3:** 
- Freeze a *named* baseline cohort and command (you have it: 5-cheat seeds 1-10, cheats=`oneHit,infiniteGold,noHurt,fullMp,supplies`, `--no-tombstones-file`, `maxMoves=200000 maxMs=120000`). Store the baseline result JSON in-repo (e.g. `web/tools/sim/baselines/5cheat-seed1-10.json`) with commit hash.
- For every candidate fix, run the same cohort and compute a per-seed diff (won/lost/regressed-depth/improved-depth/unchanged). The journal already does this manually; automate it.
- When a result is nondeterministic, run N repeats and report both numbers (topgun style) rather than one aggregate. The journal caught "seed 5 won on rerun" / aggregate mismatch — that should be a first-class flake signal.

### 3.5 Build from a replay-exact/power-on root; don't trust in-tool savestates

- **Battletoads journal 014, "The 2-frame lesson":** chain built from a savestate taken inside a tool run placed the toad 2 frames sooner on replay state => recorded inputs ran 2 frames early. Rule: "build a segment's input list from a state reached by INPUT REPLAY from power-on ..., never from a savestate taken inside a tool run."
- **Zelda `README.md`/`PLAN.md`:** savestates used for search ("practice"), final run is one unbroken input log replayed from power-on and compared byte for byte; checkpoints resume but replay verification is the proof.
- **Contra/Ninja/SMB3/Tetris:** final artifact always a power-on movie/input log; savestates never at start.

**Transfer to ultima3:** the equivalent of "savestate taken inside a tool run" is a diagnosis/probe that mutates shared world state or relies on dirty-process residue. The journal's "shared dirty tree / repros sensitive" is the same smell. Rules: (1) run batch sims in a clean worktree/process per cohort (or at least a fresh process, no module-state carryover); (2) never let `_probe_*` scripts or debug SHIPPROBE logs alter behavior; (3) pin RNG seed and confirm determinism by running the same seed twice in the same clean process before trusting a delta.

### 3.6 RNG is a first-class dependency; changing timing/pathing rerolls everything

- **Battletoads journal 014:** "RNG ... depends on each frame's CPU load: inputs change it, and it can't be steered to an old value. Consequence: optimise in order (L3 -> L4 -> ...) and re-fit the downstream levels once, on the new RNG." Also Select re-rolls as *controlled* RNG perturbation (core_check/early_savings).
- **Battletoads core_check:** "dice ... scrambled in the idle loop ... differ between cores on practically every frame of play"; same route playable by compensating lag and re-rolling dice.
- **Topgun:** guidance cues constant through approach => search "not evidence of a robust general landing pilot" (honest scope limit).
- **Contra README:** RNG follows exact CPU timing; same inputs desync on quickerNES.

**Transfer to ultima3:** this maps directly. `walkOutOfTown`, `journeyToGoal` route choice, `allowMovable` nav, wind handling, and even stall-retry counts change move count/order => change RNG consumed (world random/wind/monster moves) => different downstream seeds fail. Treat RNG as an input:
- Log RNG-consumption counters / key random draws per leg (or a cheap rolling hash of RNG state at milestones) so a "no code change but different outcome" can be blamed on drift vs logic.
- When a pathing fix is needed for one seed, prefer *narrowly scoped* fixes (the journal already learned this: "conservative scoping (e.g. only walkOutOfTown / exit-intent) or retuning"). Global nav behavior changes are high-regression-risk.
- Consider a "re-roll" analogue: bounded alternate route/aside choice when a known stall class is detected, but record which perturbation was used (like Select toggles recorded by core_check).

### 3.7 Gate every change with a small, fast, relevant oracle

- **Ultima3 already has one:** `pirate-backoff.test.ts` (journal: "Pirate-backoff fast gate (run FIRST on any pathing change)").
- **Battletoads:** small per-hypothesis scripts (`early_mash.py`, `early_l8fight.py`) produce measured tables before full-chain rebuild; "never put Start in the pattern..." discovered by per-boundary test.
- **Contra/Tetris/Ninja:** `check_inputs.py` is a cheap deterministic gate before expensive playback.

**Transfer to ultima3:** expand the gate set beyond pirate-backoff:
- A deterministic "seed smoke" gate: the baseline 5-cheat 10-seed (or a smaller canary subset: the currently-failing seeds 1/2/5/9 per last authoritative snapshot, plus 2-3 stable wins) run on every pathing change.
- A per-seed repro command captured in the failure record (journal already does this) so a fix is accepted only when the target seed improves *and* the canary set does not regress.
- Add an invariant/property test: "walkOutOfTown exits town/castle when an exit exists" (the LB Castle projection bug), "ship pathing does not poison blocked on wind no-step," etc. These are cheap and encode the journal's root causes.

### 3.8 Probes/black-box evidence before patching; keep the evidence

- **Battletoads:** `bootprobe*`, `early_*`, frame-by-frame/byte-diff comparisons (`core_pcmp_*`), state dumps at divergence frame; journal records exact frames/bytes.
- **Zelda:** `FINDINGS.md` (Linux investigation), `PLAN.md`/`knowledge/`/`journal/` separate facts from route; probes like `pickup_scan.py`, `plan_legs.py`.
- **Contra:** `clock_shots.py`, `clock_evidence` corrected after independent check found starfield pixels counted as medals; kept original and wrote corrected file.
- **Topgun:** landing search logs per attempt (params, frames, RAM hash, distance, cues seen, sampled trace); aggregate report.

**Transfer to ultima3:** keep probe scripts but make them harmless and reproducible (`web/tools/sim/_probe_*.ts` pattern exists). Standardize probe output: end-state snapshot + stall reason + recent goals/stalls + relevant map tiles. The journal's best fixes all started from evidenced root cause (seed 7 Snake reachable by manhattan but not by foot path; seed 9 frigate tile 0x2c blocked nav but nav allowed). 

### 3.9 Journals/knowledge prevent re-learning the same flake

- **Zelda:** 48 journal entries, `FINDINGS.md` (gotchas: video recording breaks bridge, `setsid` needed, patched ROM under stock filename), `PLAN.md` standing goals/operating rules.
- **Battletoads:** 14 journal entries; knowledge notes capture mechanics (RNG, object loader, camera/collision aliasing) and "parked/unsolved" with evidence.
- **Contra/Ninja/Tetris:** knowledge + SNAPSHOT + explicit caveats.

**Transfer to ultima3:** `JOURNAL-autoplay.md` is already the right habit and is high value. Tighten it with: a "current authoritative baseline" block at top (updated only by clean-run command), a per-fix "seeds improved/regressed" line, and links to saved batch JSON. Avoid accumulating contradictory "after" snapshots without a commit/worktree identifier.

### 3.10 Be honest about scope/claims

- **Topgun:** labels reference-seeded/static approach; lists what is unverified; keeps authorship/identity gate.
- **Contra/Tetris/Ninja:** explicitly "tool-assisted", "not a human record", rule numbers stated and checked.

**Transfer to ultima3:** define "reliably beat Ultima III" as a measurable claim: e.g. "clean (no cheats), seeds 1-N, X/N wins, 0 dead/stalled, verified by replay-identical state hash, on commit `<hash>`." Until then report "N/M under 5-cheat diagnostic cohort" as the journal does.

## 4. Specific recommendations / experiments for ultima3

Priority is stability of measurement first (otherwise flake fixes are noise), then targeted diagnosis.

### R1 — Stabilize the measurement harness (highest leverage)

- **Add a clean-run batch script/wrapper** (new `web/tools/sim/autoplay-batch-baseline.ts` or npm script) that runs the canonical command with fixed args: `seeds=10 seed=1 cheats=oneHit,infiniteGold,noHurt,fullMp,supplies --no-tombstones-file --archive-label baseline-5cheat maxMoves=200000 maxMs=120000`. Emit JSON to `web/tools/sim/logs/` (gitignored) and a small committed summary.
- **Determinism canary:** run the same seed twice in one invocation/process and assert identical outcome + key end-state hash. If different, flag "nondeterministic" before evaluating fixes (directly addresses journal's dirty-tree drift observation).
- **Per-seed diff tool:** given two batch JSON outputs, print seed-by-seed delta (goal depth, stall kind, win/loss). This codifies the journal's manual comparisons.
- **Do not pollute tombstones:** keep `--no-tombstones-file` for diagnostics (already practiced); make the batch tool default to no-write for cheat runs.

Files: `web/tools/sim/autoplay-batch.ts`, `web/tools/sim/tombstones-file.ts`, `web/tools/sim/tombstone-report.ts`.

### R2 — Make failures machine-diffable

- Extend batch output to include structured stall/failure signature (reason, map, loc, x/y, shape, aboard, marks mask, card mask, exotic counts, last N goals/stalls). The journal already references these fields manually.
- Persist per-seed trace snapshots (milestone/goal transitions + stall reasons) as JSON artifact for failing seeds. Like contra/tetris per-frame references but at "milestone" granularity.

Files: `web/tools/sim/autoplay-batch.ts`, `web/src/game/autoplay.ts` (`onProgress` hook already exists), `web/src/game/autojourney.ts` (stall reason strings).

### R3 — Encode known root causes as regression tests

Build tests around the journal's evidenced bugs (small, deterministic, no ROM/emulator needed):

- `walkOutOfTown` exits LB Castle (map 400) when party is misaligned with gate (seed 5/7 root cause) — unit test on map/goal selection; assert exit reached within bound.
- wind-blocked ship move must not poison route (seed 5/9 wind no-progress) — test `journeyToGoal`/nav step behavior when `validTrans` rejects wind.
- ship `terrainOpen`/`validDir` agree on unmanned Frigate tile (0x2c) (seed 10 pocket) — unit test over `navigate.ts`/`commands.ts` consistency.
- movable monster on dig-island land does not make `destWaterComponent.landBasic` reject reachable beach (seed 5 exotics) — test land/connectivity with movable NPC.
- on-foot grind falls back when Orc target unreachable across water but any monster reachable (seed 3 ambrosia) — autoplay grind decision test.

Files: `web/src/game/navigate.ts`, `commands.ts`, `autojourney.ts`, `autoplay.ts`; add tests under `web/tests/` (there is already `pirate-backoff.test.ts`).

### R4 — Scope pathing changes narrowly (regression control)

Journal evidence: global `walkOutOfTown` rewrite, global `allowMovable` nav, and wind-aware nav all fixed target seeds but regressed others. Experiments:

- Gate risky behavior behind context flags (some already exist: `aboardShip`, `inTownOrCastle`, `noFight`, `preferGuildTown`). Prefer "only when exit-intent / only when sailing to wind-sensitive goal" as journal notes.
- Add a "pathing strategy" option for A/B (projection-first vs whole-border exit; wind-avoid vs wind-wait) selectable by batch run, so you can measure deltas without code churn.
- For the stranded-frigate handoff (seed 1, reverted 0/10 regression), try the journal's suggested safe strategy: land on a `landDist`-connected/reachable shore and add anti-reboard guard; require canary pass before keeping.

Files: `web/src/game/autojourney.ts` (`walkOutOfTown`, `journeyToGoal`, `journeyByShip`, `sailWhirlpool`), `web/src/game/navigate.ts`.

### R5 — Add RNG/trace observability for flake forensics

- Expose a debug counter/hash of RNG draws or world-step count at goal transitions (batch-only). When the same seed diverges, diff first divergence point (Battletoads core_check style: "first real divergence: frame 15,999... it is the dice").
- Include "moves consumed" and stall counts per leg in batch output (already partially present) so route-length/RNG-budget regressions are visible.

Files: `web/src/game/world.ts` / `random.ts` (if present), `web/src/game/autoplay.ts`, `web/tools/sim/autoplay-batch.ts`.

### R6 — Reliability runs for "fixed" seeds

Adopt topgun's rule: "a single lucky success is not enough." For any seed claimed fixed, run it N times (e.g. 10) in clean processes and report rate. Also run the 10-seed cohort 3 times (you did this once: "deterministic x3") and record when it stops being deterministic.

Files: `web/tools/sim/autoplay-batch.ts` (add `repeat`/`runs` mode).

### R7 — Separate "diagnostic cheat cohort" from "clean win" claim

Journal already distinguishes 5-cheat vs 6-cheat vs clean and warns against mixing. Make this structural:
- Named cohorts: `diag-5cheat-10`, `diag-6cheat-10`, `clean-20`, `clean-100`.
- CI/gate order (Battletoads-style optimize in order): pirate-backoff -> 5-cheat canary failing seeds -> 5-cheat 10-seed no-regression -> 5-cheat 20/100 -> peel cheats.
- Never promote a clean-win claim from a cheat run; never write cheat runs to canonical tombstones.

Files: `web/tools/sim/autoplay-batch.ts`, `web/tools/sim/tombstones-file.ts`, `web/tools/sim/bad-seeds/`.

## 5. What NOT to copy literally

- NES/BizHawk-specific mechanics (lag frames, PPU, movie frame offsets, core identity) do not apply to Ultima 3's TS sim — but the *discipline* (pin the runtime, measure first divergence, compensate for timing model) does.
- Save-state brute-force search is not the same as this autoplay's goal planner; Zelda/Battletoads solver loops are inspirational, not drop-in.
- Magician has no transferable harness technique (only disassembly src files present).

## 6. Bottom line

AIBeats' main advantage is not clever search — it is **evidence discipline**. Every serious run couples (1) a deterministic artifact, (2) an independent replay/identity check, (3) a measured failure taxonomy, (4) small per-hypothesis experiments with before/after tables, and (5) a journal that records ruled-out causes. Ultima 3 autoplay already has the beginnings (good JOURNAL, stall reasons, pirate-backoff gate, batch runner, tombstone archive). The flakiness will shrink fastest by making those practices mechanical: stable clean-run baselines, per-seed diffing, determinism canaries, structured failure signatures, and regression tests that encode the journal's known root causes before touching pathing again.

## 7. Second-pass evidence (deeper dir sweep)

This pass looked beyond READMEs into harness/knowledge/journal internals.

- **Tetris `harness/README_HARNESS.md`, `harness/tet/` (`nes.py`, `fast.py`, `work/check_fast.py`):** two models — an exact 6502/NTSC Python engine (`~5,000 frames/s`, byte-identical to BizHawk RAM every frame) and a faster piece-level planner model *checked against it*. Transfer: ultima3's TS sim is the "model"; any shortcut/heuristic (nav/pathing planner) should be validated against the real step rules (`commands.validDir`/wind, turn/move semantics) the way fast.py is checked against nes.py.
- **Ninja Gaiden `harness/SNAPSHOT.md` + knowledge list:** the harness snapshot is a manifest with SHA-1 per file and explicit exclusions (no ROM/states/logs/TAS/third-party). Knowledge includes `ram_map`, `clock`, `cutscene_skip`, `record_mash_rate`, `legal_*` notes, and `LOCKED_CHAIN.md` (356k) — i.e. a living ledger. Transfer: keep a "locked chain"/baseline ledger for ultima3 seeds with hashes of batch outputs.
- **Battletoads `knowledge/end_timing.md`:** builds a predictive model (`end_model.py`) of ending cost from RAM at last hit; proves it 11/11 and 28/28 poked states; turns a vague "ending is slow" into `T. Bird cut frame = last-hit frame + predict(ram)["best"]`. Transfer: model stall cost from observable state (distance-to-shore, water pocket size, wind-blocked route, movable-blocked lane) instead of treating all `journey:aside` equally.
- **Battletoads `knowledge/heli_savings.md`:** one measured lead became a 197-frame proven saving; but also documents splice hazards (sub-pixel state, object-slot side effects, frame-counter phase) and required re-fitting later segments. Transfer: "a local improvement is not real until replay-verified end-to-end on the fixed cohort"; pathing changes in ultima3 have the same downstream-RNG side effect.
- **Battletoads `early_mash.py` / `early_savings.md`:** cheap per-boundary experiment table (pattern -> placed_frame vs baseline) before full rebuild; ranks by frames/status/difficulty/*refit behind it*. Transfer: for each autoplay fix, record "refit/regression surface" (which goals/seeds share this code path) before landing.
- **Battletoads `core_check_toads.md` (reconfirm):** "Nothing here is claimed from a search session alone" — the port replays its own result from power-on twice and prints MATCH/MISMATCH. A bug was caught only by that replay. Transfer: autoplay-batch should self-verify determinism (same seed twice => same hash) and fail loudly on mismatch.
- **Topgun `landing/search.py`:** every attempt loads the SAME savestate; logs attempt number, params, success, distance (Hamming, excluding controller byte `$F1`), frames, RAM hash, cues seen, sampled trace; workers write JSONL + best.json. Transfer: per-seed autoplay attempts should log params/options, seed, code rev, outcome, state signature, and stall/cue trace in JSONL for aggregation.
- **Topgun `landing/replay_best.py`:** fixed "best" policy replayed N times; "a single lucky success is not enough." Transfer: R6 reliability runs.
- **Zelda `FINDINGS.md`:** distinguishes real bugs from environment/misdiagnosis (gtk2 thread death looked like bridge loss; process-group kill looked like emulator crash; patched ROM under stock filename). Transfer: when ultima3 batch is "nondeterministic", first rule out dirty worktree/shared process/module state/`_probe_*` residue/probe scripts deleted accidentally (journal already notes accidental probe deletion and dirty SHIPPROBE logs).
- **Magician `src/`:** only SLOT*.SRC disassembly fragments, no harness/verification. Confirms the pattern by absence: without replay/verification artifacts, there is little to transfer for flakiness.
- **Releases `releases/*.zip`:** frozen snapshots for each game (including original vs corrected battletoads) — provenance/rollback anchor. Transfer: keep baseline result snapshots tied to commits.

### Concrete experiment matrix (suggested)

| Experiment | Command / artifact | Pass criterion | Catches |
|---|---|---|---|
| Determinism canary | run seed N twice in clean process, same cheats | identical end-state hash + goal/stall trace | dirty-tree/module-state/RNG drift |
| Pirate-backoff gate | `npx vitest run tests/pirate-backoff.test.ts` | pass | known pathing regression (already used) |
| 5-cheat canary | seeds 1,2,5,9 (current fragile) + 3,8 (stable) | no regression vs baseline JSON | global pathing side effects |
| 5-cheat cohort | seeds 1-10 fixed args | per-seed diff reported; net >= baseline, no unexplained regressions | local-fix/global-regress pattern |
| Reliability | fixed failing-seed 10x clean runs | >= agreed rate, no nondeterminism | "won once" flukes |
| Invariant unit tests | nav/commands/autojourney tests for known bugs | pass | reintroduction of journaled root causes |

(Commands should be run from `web/` with the repo's pinned node/ts runner as used in JOURNAL-autoplay.md.)

## 8. Dir-by-dir evidence index (all AIBeats dirs)

| Dir | Evidence inspected | Technique(s) gleaned |
|---|---|---|
| `battletoads/` | `journal/014_chasing_the_record.md`, `knowledge/early_savings.md`, `knowledge/core_check_toads.md`, `knowledge/end_timing.md`, `knowledge/heli_savings.md`, `early_mash.py`, plus scripts/journal/knowledge layout | per-boundary A/B tables, lag/RNG decomposition, "search session not trusted" replay-twice, 2-frame power-on-root lesson, predictive end-cost model, refit/regression surface |
| `contra/` | `README.md`, `harness/SNAPSHOT.md`, `harness/check_inputs.py`, harness layout | manifest/SHA-1/mtime snapshot of toolchain, cheap input-rule gate, exact power-on movie, per-frame RAM+lag digest |
| `tetris/` | `README.md`, `harness/README_HARNESS.md`, `verify_bk2.py`, `verify_movie.lua`, run/progress layout | two-model check (exact engine vs fast planner), byte-identical RAM replay, progress ledger, rule-checked inputs |
| `ninja_gaiden/` | `README.md`, `harness/SNAPSHOT.md` | independent checker importing nothing from harness, two fresh-instance replays, locked chain/manifest discipline |
| `smb3/` | `README.md` | dual-emulator milestone agreement, movie RAM+lag hash, timing-offset caveat (know your clock) |
| `topgun/` | `README.md`, `REPORT.md`, `landing/search.py`, `landing/replay_best.py`, tools/verification layout | honest scope ("input fidelity ≠ route"), per-attempt JSONL traces, reliability reruns, ROM identity gate |
| `zelda/` | `README.md`, `PLAN.md`, `FINDINGS.md`, journal/knowledge layout | journal/knowledge separation, misdiagnosis postmortem, replay-from-power-on proof, checkpoint vs final artifact |
| `magician/` | `src/` (SLOT*.SRC only) | negative evidence: no harness/verification artifacts => little flakiness-transfer value beyond "understand the real program" |
| `releases/` | zip snapshots | frozen provenance/rollback anchors (including corrected battletoads) |
