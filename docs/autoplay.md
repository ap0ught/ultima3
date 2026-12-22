# Autoplay

How this port wins *Ultima III* without a human at the keyboard: a milestone
planner chains a town routine, surface hunting, dungeon driving, Ambrosia,
the Exotics, the Marks, the Serpent crossing and the Exodus INSERT sequence
into one resumable run. This document describes the system as implemented in
the current tree; line references are starting points, not a stable contract.

Companion: `docs/autoplay-modes-and-lord-british.md` covers the rulesets, the
XP bonus, Remastered level-ups and Lord British audiences that shape a run.

## 1. Overview

Autoplay is the "Full autoplay" destination in the Pause menu
(`game.ts:179-205`). It drives the real game through policy IOs (the same
trick the town routine uses for shops) so an automatic turn goes through
exactly the same code as a manual one. It wins by reaching
`world.party.exodusDestroyed`.

**Milestone planner.** `runAutoplay` in `web/src/game/autoplay.ts:1844` loops
up to 40 iterations. Each iteration asks `nextAutoplayGoal`
(`autoplay.ts:266`) for the first incomplete milestone in this fixed order
(`MILESTONE_ORDER`, `autoplay.ts:190`):

`kings` → `exotics` → `ambrosia` → `marks` → `serpent` → `exodus` → `done`.

`nextAutoplayGoal` reads only live party state (marks, exotics, cards,
casters' stats, serpent parted, exodus destroyed), so it can be started
after any amount of manual play and resumes at the first unfinished
milestone. Milestones are derived, never planner variables
(`milestoneAchieved`, `autoplay.ts:202`).

**Resumability and checkpoints.** `captureMilestone` (`autoplay.ts:228`)
serializes the shallowest achieved-but-uncaptured milestone (with a cheat
guard so no cheat state is baked into a checkpoint). `restoreMilestoneSave`
(`autoplay.ts:248`) restores a checkpoint and clears later ones; the batch
runner's `loadLastSave` (`seeded-run.ts`) walks `MILESTONE_ORDER` backwards
to find the newest checkpoint. `clearMilestonesAfter` (`autoplay.ts:240`)
drops later ids on restore. `milestoneByKey` (`autoplay.ts:259`) maps Pause
menu digit keys to captured milestones.

**Stop and takeover.** Every leg honours `world.autoJourney` and an optional
`shouldStop` (`isStopped`, `autoplay.ts:276`). Turning auto-journey off (any
keypress in the browser, or a batch bound) breaks at the next turn boundary;
the Pause menu surfaces and manual play resumes. `dungeonHandOff` controls
whether a stuck dungeon is handed to the player (browser default) or exited
for a batch report (`autoplay.ts` AutoDungeonOptions.handOff).

**Outcome taxonomy** (`AutoplayOutcome`, `autoplay.ts:73`):
`won | stopped | stalled | dead | failed`.

## 2. Town routine

`townRoutine` in `web/src/game/autojourney.ts:1898` runs wherever the party
stands in a town or castle. It sells spares, mends at the healer, stocks
guild supplies, fills food, auto-upgrades equipment, and takes Lord British
level-ups. Each stage re-derives needs from live state, so a manual run that
already shopped is a no-op.

**Healing.** `healerNeed` (`autojourney.ts:1663`) returns a menu digit:
`'4'` recall (status A), `'3'` resurrect (D), `'1'` cure (P), `'2'` heal
below 70% HP. `HEALER_COST` (`autojourney.ts:1671`): 100/200/500/900 gp.
The healer is retried up to 8 times (`townRoutine`).

**Supplies.** `guildChoice` (`autojourney.ts:1673`): keys when below target
and gold ≥ 50, torches when below target and gold ≥ 30, powders when below
target and gold ≥ 90, gems when below target and gold ≥ 75, else 'N'.
`grocerAmount` (`autojourney.ts:1685`) tops food to the target, capped by
gold and `FOOD_MAX`.

**Auto-upgrade.** `autoUpgradePlan` is called for weapons then armour, but
only when no resurrection reserve is held.

**Resurrection reserve.** While a raising is owed and unaffordable, later
stages (guild, food, upgrades) are skipped so gold is not spent away
(`townRoutine`, `reserveHeld`).

**Post-exotics liquidation.** Once `hasAllExotics`, `postExoticsEquipSwaps`
runs, then spare weapons/armour are sold (lossless: buy price equals sell
price) and proceeds feed the healer/reserve/shrine logic.

**Lord British detour.** Level-ups are Lord British's alone.
`prepareAtTown` (`autoplay.ts:304`) detours to his castle when anyone is due,
using a compass heart to teleport when carried (`autoplay.ts:323-331`), else
`journeyToPlace(..., 'lordbritish')`. The routine itself also audiences
Lord British directly when he is in the town (`townRoutine`, lbSlot loop).

**Flowers/Sherry.** In Castle British, flowers are traded for compass hearts
(`prepareAtTown`, `autoplay.ts:313-319`). A flower is gathered per Ambrosia
visit (`ambrosiaLeg`, `autoplay.ts:1392-1396`).

**Sealed guild town.** LCB Towne (`MapId.FirstTown`) never mans its guild
counter, so `prepareAtTown` skips it when guild supplies are needed
(`autoplay.ts:383-412`). `preferGuildTown` makes Ambrosia prepares walk to a
guild town when keyless (`autoplay.ts:75-84`).

**Defaults vs planner targets.** Town routine defaults: food 100, torches 10,
keys 5. The planner's `prepareAtTown` passes food 400, keys 5, torches 12 for
deep trips (`runAutoplay`, `autoplay.ts:1942-1946`). The comment notes
py-exodus stocks per-member (food rising 150→400 each, 30 deep torches) while
ours pools.

## 3. Surface grinding

`grindUntilReady` (`autoplay.ts:597`) hunts until a per-leg `ready`
predicate holds. It prepares in town when hurt, hungry, carrying a dead
member, or due a level-up; otherwise stays in the field, spell-healing
between legs and retreating below 70% HP.

**Patrol radius.** `PATROL_RADIUS = 14` (`autoplay.ts:600`), escalated by
`+6` per dry/low-payoff round, capped 38 (`autoplay.ts:647`). The anchor
is captured from the prepare town's doorstep (`preWalk.inTown`) and stays
there across rounds so the patrol centre does not ratchet (`autoplay.ts:641-644`).

**Dry-round escalation.** Each XP-less round widens the hunt ground until
seeking by path finds wedged packs again; any XP gained resets `dryRounds`
(`autoplay.ts:602-605, 952-953`). A sustained dry streak re-anchors once
(`autoplay.ts:965-969`).

**Area payoff.** `areaPayoff` (`autoplay.ts:523`) = round XP / average party
level. Stay and widen while it pays (≥ `PAYOFF_FLOOR = 5`); after
`RELOCATE_AFTER = 8` low-payoff rounds, `relocate` walks/sails to a far
reachable tile, up to `MAX_RELOCATIONS = 3` (`autoplay.ts:608-656`).

**Prey selection.** Orcs are preferred (3 XP, cheap fights); Dragons/Pirates/
Wizards/Serpents/Balrons/Daemons are never deliberately chased while anyone
is below level 8 (`huntDangerous`, `autoplay.ts:507`; `lowLevelGrind`,
`autoplay.ts:659`). When the whole party is healthy and average max HP ≥ 200,
`huntRichPreyAllowed` (`autoplay.ts:546`) seeks the richest safe monster in
the patrol ground instead (Balron 20 XP). `monsterXpValue` (`autoplay.ts:523`)
indexes XP exactly as combat awards it.

**Leg bounds.** 45 rounds, 36 leg-turns per round. Field spell-heal
(`healPlan`/`quickHeal`) between legs; mana-regen waits bounded to 30.
Chests are looted only at near-full health, with a harvest radius bound so
detours cannot walk the party out of the patrol diamond.

**Ship relocation.** When no monster is foot-reachable inside the patrol
ground (e.g. Fawn's peninsula), `journeyByShip` sails to a land tile
adjacent to a reachable monster and re-anchors there (`autoplay.ts:700-740`).

**Grind gates per leg** (`runAutoplay`, `autoplay.ts:1996-2020`):
- kings: no gate.
- exotics: living average max HP ≥ 225 (or `exoticsAvgMaxHp`), and
  `exoticsEntryReady` (all members ≥ 90% HP) — `autoplay.ts:561, 572`.
- ambrosia: every living member at 400 max HP (or noFight cheat).
- marks/serpent/exodus: every living member at 600 max HP.
Bounds exhausted still attempts the leg.

**Ambrosia proceedable.** Requires some living member ≥ 300 max HP
(`ambrosiaProceedable`, `autoplay.ts:477`) — below that the leg fails fast
instead of feeding pirates.

**Exotics retry backoff.** Deaths/hurts across Exotics attempts arm top-off
(L1) then escalated grind (L2) (`retryBackoffLevel`, `retryBackoffReady`,
`autoplay.ts:1049-1091`). `exoticsRetryEscalation` / `exoticsRetryArming`
options select the policy.

## 4. Dungeon driving

`runAutoDungeon` in `web/src/game/autodungeon.ts:49` drives the real
`runDungeon` through a policy IO. It sets `mapMode = 'full'` and
`autoCombat = true` for the duration (`autodungeon.ts:334-340`).

**BFS.** `bfsFirstKey` (`autodungeon.ts:82`) searches over
`(level, x, y, heading)` and returns the first compass/ladder key of a
shortest route to a goal. Compass keys are `8/6/2/4` by heading
(`COMPASS_KEYS`, `autodungeon.ts:45`); `D` descends, `K` ascends. Floor
traps are routed around, with a fallback that allows them when no trap-free
route reaches the goal (Fires L4's trap-gated shaft).

**Chests.** `pendingChest` tracks gold across an attempt; a bomb trap that
eats the loot restores the cell and retries, up to `CHEST_ATTEMPTS = 3`
(`autodungeon.ts:62, 160-190`). Safe Chest (`SAFE_CHEST_KEY`) is preferred
when a caster can cast it; otherwise only chests survivable by the worst
bomb roll are opened.

**Marks.** On a Mark cell, the rod brands an unmarked member whose HP exceeds
`ROD_BURN` (`autodungeon.ts:234-250`); otherwise it spell-heals the unmarked
over the burn line (bounded 200 turns) or gives up. `markAll` keeps branding
until every living member bears the bit. `markBit` filters which mark cell to
brand (Force vs Fire share a dungeon).

**Torches.** Lit with `I` when `d.torch === 0`, supplies last, and the cell
is not Wind (Wind blows it out the same turn — the Fires (12,11) regression
guard, `autodungeon.ts:226`).

**Raid mode.** `raid: true` loots every reachable level-0 chest, healing in
place, climbing out when hurt below 35% or no reachable chest remains
(`autodungeon.ts:252-255, 296-305`).

**No-progress watchdog.** Consecutive prompts at the same
`(level, x, y, mode)` beyond 260 escalate: climb out, sidestep anywhere,
then record a stall and stop (`autodungeon.ts:137-155`). Stall reasons include
`dungeon:no-progress` and `dungeon:unreachable`.

**Manual takeover.** `isStopped` flips `manual` and, in batch mode
(`handOff === false`), sets `world.dungeon.exit = true` so the run returns
promptly (`autodungeon.ts:123-129`).

**Modes.** `target | mark | raid | exit` (`autodungeon.ts:66`).

## 4b. Marks

`dungeonMarkLeg` (`autoplay.ts:1103`) travels to a dungeon, enters it, drives
it with `mark: true, markAll: true, markBit`, then `exitToSurface`. It retries
up to 3 times. Marks survive a wipe-and-resurrect, so a leg whose branding
completed counts as `ok` even if the climb-out wiped the party
(`autoplay.ts:1126-1129`).

Which dungeons (`runAutoplay` marks block, `autoplay.ts:2134-2148`):
- `MarkBit.Fire (0x20)` and `MarkBit.Force (0x10)` → `'fires'` (Fires of Hell).
- `MarkBit.Snake (0x40)` → `'snake'` (Snake).
- `MarkBit.Kings (0x80)` → `'dardin'` (Dardin's Pit), via the `kings` goal
  (`dungeonMarkLeg(..., 'dardin', MarkBit.Kings, ...)` at `autoplay.ts:2074`).

The marks queue is printed up front (`autoplay.ts:2128-2133`).

## 5. Ambrosia

`ambrosiaLeg` (`autoplay.ts:1384`) sails through the whirlpool, SEARCHes a
card at each shrine, buys stats within budget, and sails home — one shrine per
whirlpool entry, re-preparing in town between legs.

- **Cards.** Four shrines, bits 1/2/4/8; `cardsHeld` (`autoplay.ts:152`)
  must reach 0x0f. A living member SEARCHes at each shrine; the bit is
  recorded on that member's marks.
- **Stat unlock.** `castersReady` (`autoplay.ts:163`) requires every living
  caster's relevant stat (wizard INT, cleric WIS) at 50 — the cheapest area
  spell (Noxum) costs 50 mana. `ambrosiaStatGoldNeeded` (`autoplay.ts:179`)
  costs 100 gp per point. Stat-only shrines are visited once all card shrines
  are held.
- **Shrine budget.** `shrineBudgetGold` defaults to 1800 per entry
  (`autoplay.ts:1398`); `enterShrine` is repeated while budget ≥ 100 and a
  stat target remains.
- **Funding.** Before Ambrosia, the planner raids Snake level 1 up to 6
  times (`raidSnakeLeg`, `autoplay.ts:1146`) to cover the stat unlock, only
  in the stat phase (all cards held).
- **Field healing.** `fieldHeal` (`autoplay.ts:1413`) casts Sanctu while mana
  lasts, waiting bounded (≤25 turns) for regen; the home sail uses no
  hurt-stop so boarding cannot deadlock.
- **Graduated stop lines.** 50% → 35% (hard floor) on shrine legs
  (`AMBROSIA_FLOOR`, `autoplay.ts:1581`).
- **Partial progress.** A card-less leg that leaves cards banked returns
  `'ok'`; four consecutive card-less legs fail (`partialProgressOk`,
  `autoplay.ts:1406-1411`). Hurt-exhaustion returns `'hurt'` so the planner's
  mend-and-retry owns the retry.
- **Flower.** One gathered per visit (`autoplay.ts:1392`).
- **Bail home.** `bailHome` sails home on leg failure unless a member is
  below 15% HP, in which case the party stays stranded but alive
  (`autoplay.ts:1424-1446`).

## 6. Exotics

`digExotics` (`autoplay.ts:1303`) visits two sites:
- weapon: (0x21, 0x03) — `exoticCount(world, true)` must reach living count.
- armour: (0x13, 0x2c) — `exoticCount(world, false)` must reach living count.

Each site is dug up to 8 times (`digExotics` loop). `digAtSite`
(`autoplay.ts:1254`) walks or sails to the site (foot-unreachable sites sail
directly, since they sit on small islands), then issues `DIG` via the policy
IO. `equipExoticsFromBag` (`autoplay.ts:141`) free-equips bagged exotics
before the Exodus castle entry.

**Max HP gate.** `EXOTICS_AVG_MAX_HP = 225` (`autoplay.ts:572`); `exoticsEntryReady`
(`autoplay.ts:561`) requires the living average past the gate and every member
≥ 90% HP. noFight cheat skips the gate.

## 7. Serpent

`evocareSerpent` (`autoplay.ts:1672`): a Snake-marked member speaks `EVOCARE`
at the serpent. Stands are derived from `MapValue.SnakeTop`/`SnakeBottom`
tiles (`autoplay.ts:1684-1686`); water stands are accepted for ship legs.
A foot attempt is tried first, then `journeyByShip(..., stayAboard: true)` so
the party remains aboard for the crossing. After parting, if the landing tile
is 4-directionally isolated water, one diagonal step escapes into the
connected pocket (`autoplay.ts:1712-1740`), gated on `world.diagonalMoves`.

## 8. Exodus

`insertExodusCards` (`autoplay.ts:1763`): the INSERT sequence in Exodus'
castle, panels sorted by x, letters `L, S, M, D` (Love, Sol, Moons, Death).
It resumes from `world.lastCard` (`0x1e + i`) so a retried slot is not
re-inserted (`autoplay.ts:1770`). Each panel: field-heal to 90%, journey to
the stand (`panel.x, panel.y + 1`), then up to 3 INSERT attempts until
`lastCard` advances. `equipExoticsFromBag` runs first. The castle has no
healer, so field healing is the only recovery.

**Entry-first path.** `runAutoplay` (`autoplay.ts:1901-1920`) tries
`journeyToPlace(..., 'exodus')` before preparing, because from the serpent
pocket no town is reachable but the castle door is next door; only on
failure does it fall through to prepare + the normal leg. When already inside
Exodus' castle, it skips prepare entirely and resumes from `lastCard`
(`autoplay.ts:1936-1939`).

## 9. Batch runner

Run with `npm run autoplay-batch -- [seeds=N] [seed=N] [maxMoves=N] [maxMs=N]`
(or `node --import ./tools/node-ts.mjs tools/sim/autoplay-batch.ts ...`).

**CLI flags** (parsed in `autoplay-batch.ts:1-200`):
`seeds`, `seed`, `maxMoves` (default 400000), `maxMs` (default 180000),
`log`, `json`/`jsonOut`/`--json`, `--cheats oneHit,infiniteGold,noHurt,fullMp,supplies,noFight`,
`--faithful`, `--horses`, `--rules story|modern|classic` (default modern;
remastered only via the harness), `--reserve auto|off|<gp>` (default off),
`--retry-escalation all200|some300|topoff100`, `--retry-arming death-hurt|death-only`,
`--exotics-avg-hp <n>`, `--xp-bonus`, `--party standard|allhealer|melee|caster|mixed|tank`,
`--tombstones <path>`, `--no-tombstones-file`, `--archive-label`.

**What it measures.** Win rate and median moves-to-win against py-exodus's
published Full Autoplay numbers (standard party, 484/500 wins, median ~70,300
steps). Each run is bounded by moves and wall time; a stall reports instead
of hanging. Deterministic per seed (`seeded-run.ts` `playSeed`).

**Single-seed runner.** `web/tools/sim/seeded-run.ts` exports `playSeed`,
`standardParty`, `applyRules`. The harness sets up the standard party
(Thief/Fighter/Cleric/Wizard, explicit stats and arms), applies rules,
optionally cheats, runs `runAutoplay` with `shouldStop`, `dungeonHandOff:
false`, `retryWhenCrippled: true`, and captures milestones to
`web/tools/sim/milestone-saves`.

**Reporting.** Per seed: end, moves, seconds, goals, signature, tombstones,
stalls. Cohort: wins/seeds, median moves, deepest goal reached, tombstone
aggregates (by killer/cause/place), area danger, efficiency totals, median
travel overhead by goal. Stall gate prints if any seed stalled. Writes
`tombstones.json` (unless skipped) and optional JSON summary.

## 10. Autoplay options

`AutoplayOptions` (`autoplay.ts:75`) extends `JourneyOptions`:

| Option | Meaning |
|---|---|
| `shrineBudgetGold` | Gold across all shrine visits on a run (default 1800). |
| `foodTarget`, `keysTarget`, `torchesTarget` | Town routine targets. |
| `preferGuildTown` | Retry a town when a prepare leaves the party keyless (Ambrosia). |
| `onProgress` | Trace sink (grind rounds, fight starts). |
| `onGoal` | Incremental goal history (survives thrown bounds). |
| `resurrectionReserve` | Reserve policy override. |
| `exoticsRetryEscalation` | `all200`/`some300`/`topoff100`. |
| `exoticsRetryArming` | `deathOrHurt` (default) or `deathOnly`. |
| `exoticsAvgMaxHp` | Exotics grind gate (default 225). |
| `dungeonHandOff` | Hand off a stuck dungeon to manual play (default) vs return promptly. |
| `retryWhenCrippled` | Retry the last milestone on a crippled party (batch). |
| `shouldStop`, `paceMs` | Inherited journey controls. |

## 11. Telemetry

Live UI: `world.autoplayThought` (`world.ts:745`) is updated by `onGoal`/
`onProgress` and drawn on the map's bottom row by `showThoughts`
(`screen.ts:3694`); `world.currentLegName` (`world.ts:739`) labels the
current leg.

World diagnostics:
- `areaStats` (`world.ts:738`): per-area moves/fights/deaths.
- `journeyStats` (`world.ts:739`): steps, planned, passes, asides, noProgress.
- `legOverheads`: planned vs actual steps per leg.
- `stallLog` / `recordStall` (`world.ts:295`): gives-ups with reason, goal,
  place, cell, moves, inventory, cheats.
- `deathLog` / tombstones: deaths with cause, killer, location, inventory.
- `reserveViolations`: gold spends below the resurrection reserve.
- `cheatAmplifiedCasts` / `amplifiedPurchases`.

`onProgress` lines in the batch trace report grind rounds (xp, payoff, maxHP,
minHP, gold, position), Exotics backoff, Ambrosia entry results, and Exodus
panel progress.

---

*Documentation only; no source was modified.*
