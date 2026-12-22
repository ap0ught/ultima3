# Autoplay modes, the XP bonus, the Remastered ruleset, and Lord British

Four things shape how an autoplay run grows a party: the **rules** chosen at
the start of a game (four presets, including the implemented **Remastered (New
Exodus)** ruleset), the **XP bonus** that pays more in dangerous places, the
**Remastered level-up grants** that turn a level into real power, and the
**audiences with Lord British** that actually raise a member's maximum hit
points. Everything here is what the code at commit `6e55f6d` does; Fox Cunning's
NES *Ultima Exodus* "Remastered" patch v2.06 is cited only where this port took
its tables from it.

Line references are to the current tree and are a starting point, not a stable
contract.

---

## 1. The four game modes: Modern, Classic, Story, Remastered

### Where the choice is made

`chooseRules` in `web/src/game/menu.ts:326-349` asks "Choose Thine Adventure!"
when a party is formed (`web/src/game/menu.ts:833`), again at Journey onward
while `party.rulesPending` is set (`web/src/game/menu.ts:176`; `World.newGame`
sets it at `web/src/game/world.ts:1461`), and when a dev `?play`/`?at` start
enters play (`web/src/main.ts:504`). The choice is stored as individual flags
plus a `rules` label (`web/src/game/world.ts:653-655`), saved with the game
(`SavedSettings` in `web/src/game/save.ts:92-108`) and remembered on the device
(`web/src/main.ts:67-68,107,147-152,285`).

The mode is a starting bundle, not a lock, but only for the individual flags:
the Settings "Gameplay" panel (`web/src/ui/screen.ts:1443-1508`) toggles poison
kills, starving, balanced XP, ship help, quick fights, save at a death, snap
targets and the timer. It offers neither a mode selector nor the XP bonus, so
the `rules` label (and what hangs off it, below) is only set by `chooseRules`,
a restored save, or the saved device preference.

### What each mode sets

The four modes are exactly the assignments in `chooseRules`:

| Setting | Modern | Classic | Story | Remastered |
|---|---|---|---|---|
| `poisonKills` | off | **on** | off | off |
| `starvation` | `mild` | `classic` | `none` | `mild` |
| `balancedXp` | on | **off** | on | on |
| `timer` | `slow` | `fast` | `off` | `slow` |
| `shipHelp` | on | **off** | on | on |
| `xpBonus` | off | off | off | **on** |
| `rules` label | `modern` | `classic` | `story` | `remastered` |

- **Modern** (`M`, "Modern (Recommended)") is the recommended default.
- **Classic** (`C`, "Classic (Hardcore)") is the Apple II behaviour.
- **Story** (`S`, "Story (Relaxed)") is Modern with starvation and the turn
  timer removed (`web/src/game/menu.ts:322-324`).
- **Remastered** (`R`, "Remastered (New Exodus)") is Modern's flags plus the
  XP bonus and its own `rules` label; the label is what switches on the
  level-up grants described in Section 3. It is **opt-in**: Modern, Classic and
  Story set exactly the values they always did.

`xpBonus` is turned off explicitly by the other three choices
(`web/src/game/menu.ts:345`), so a party that picks Modern after an earlier
Remastered choice does not keep the bonus.

The simulator agrees: the seeded-run harness's `rules` option accepts
`'remastered'` (`web/tools/sim/seeded-run.ts:183-193`), setting the same flags
and the bonus. The batch CLI's `--rules` flag still validates only
`story`, `modern` and `classic` (`web/tools/sim/autoplay-batch.ts:89-93`), so
`--rules remastered` is refused there today; only the harness accepts it.

### What the flags actually do

- **Poison kills** (`web/src/game/turn.ts:191-194`). Poison removes one hit
  point per turn. With the flag off it stops at one hit point; with it on the
  last point can go and the member can die of it. Classic only.
- **Starving** (`web/src/game/turn.ts:184-190`). An empty food pool costs up to
  five hit points a turn down to a floor. `classic` has floor 0 (starvation can
  kill), `mild` has floor half the member's maximum, and `none` sets the floor
  at the member's current hit points, so no damage is taken.
- **Balanced XP** (`shareExperience`, `web/src/game/combat.ts:249-256`). On, a
  kill's experience is divided among the living members, the killer taking the
  remainder first and the rest going in marching order. Off, the killer takes
  it all, as on the Apple II. Because Classic turns it off, the auto-combat
  brain has Classic-only behaviour: it defers a free one-shot Repel spell to a
  caster with less experience, and reserves killable monsters for a lagging
  member (`web/src/game/autocombat.ts:219-246`).
- **Timer** (`timeLimit`, `web/src/game/world.ts:1639-1642`). How long the game
  waits for a key before a combat turn, or an idle field turn, passes by
  itself. `fast` is the Apple II's 4/5/6 seconds, `slow` is 10/12/14, and `off`
  waits indefinitely. Batch simulation never times out, so this barely matters
  there (`web/tools/sim/autoplay-batch.ts:85-88`).
- **Ship help** (`web/src/game/pirates.ts:118,206,219`). On, pirates can come
  for a shipless party, and ships are capped and preserved across a Sosaria
  reset. Off, no pirates come and ships get neither housekeeping. Classic only.

The raw `World` defaults are Modern's values except the timer, which starts
`fast` (`web/src/game/world.ts:1618-1674`).

---

## 2. The XP bonus

`World.xpBonus` (`web/src/game/world.ts:1535-1541`) is off by default. It is a
flag, not a saved preference: it is absent from `SavedSettings`
(`web/src/game/save.ts:92-108`) and re-derived from the rules wherever the
rules are taken up — `chooseRules` (`web/src/game/menu.ts:345`), `takeSettings`
on restore (`web/src/game/save.ts:120-122`), the device preference at startup
(`web/src/main.ts:285-288`), and the seeded-run harness
(`web/tools/sim/seeded-run.ts:189-191`). So a restored or reloaded Remastered
game has the bonus again, and any other rules come back with it off. A manual
toggle lasts for the session only; the next restore or reload overwrites it from
the rules.

It changes how experience from a kill is awarded in `addExperience`
(`web/src/game/actions.ts:84-105`):

```ts
if (world.xpBonus) {
  amount = Math.max(1, Math.round(amount * world.xpAreaBonus()) - World.xpPenalty(exp % 100));
}
```

The member's stored experience (toward the next level) is read before the
award, so the penalty grows as the member approaches a level-up and resets to
zero when they cross one. Experience is capped at 9899 and levels up every
100 points, so the level byte is capped at 98.

### The danger bonus by area

`xpAreaBonus` (`web/src/game/world.ts:1396-1405`) reads `currentAreaKey`
(`web/src/game/world.ts:1420-1429`), so a fight in a dungeon still counts the
dungeon level it started on:

| Area | Multiplier |
|---|---|
| Dungeon level L | `1 + (L + 1) * 0.125` — L0 ×1.125 … L7 ×2 |
| Ambrosia (`map:421`) | ×1.5 |
| Exodus' castle (`map:401`) | ×1.5 |
| Everywhere else | ×1 |

### The diminishing penalty

`World.xpPenalty` (`web/src/game/world.ts:1406-1413`):

```ts
return Math.floor(Math.max(0, storedXp) / 25);
```

The penalty is on the experience **stored toward the next level** (0–99), not
the lifetime total, so it resets to zero on every level-up:

| Stored XP toward next level | Penalty |
|---|---|
| 0–24 | 0 |
| 25–49 | 1 |
| 50–74 | 2 |
| 75–99 | 3 |

The penalty is subtracted after the area multiplier, and the result is floored
at one point, so even the smallest kill still pays something. Because the
penalty depends on stored XP, a level-up clears it: the NES remaster's
intent is that grinding one level becomes unrewarding near the end of it
(pushing the party to a more dangerous area or to level up), but a fresh
level starts at full pay. The penalty is deliberately small (at most 3) so
that the area bonus in dangerous places always dominates and the XP bonus
never makes the game harder than the baseline.

### Where it is toggled

- **Rules**: selecting Remastered turns it on (`web/src/game/menu.ts:345`).
- **Cheat menu**: key **B**, "XP bonus" (`web/src/game/cheats.ts:301-310`). It
  sits beside the cheats but is *not* one of them: `activeCheats` does not list
  it (`web/src/game/cheats.ts:313-327`), so it does not mark tombstones or
  stall records as cheat-assisted and does not stop `assertNoCheats`.
- **Batch**: `--xp-bonus` on the autoplay batch
  (`web/tools/sim/autoplay-batch.ts:133-135`, passed at line 262), or the
  `xpBonus: true` option of a seeded run (`web/tools/sim/seeded-run.ts:41-42`).
  In `playSeed` the option is applied after the rules
  (`web/tools/sim/seeded-run.ts:349-350`), so it forces the bonus on even under
  Classic.

Tests are in `web/tests/xp.test.ts`: the area multipliers, the penalty ladder,
and the applied award. `web/tests/remastered.test.ts` checks that the bonus is
turned on by Remastered, off by the other presets, and re-derived on restore.

### What has been measured

Recorded in commit `6979bbf` ("Add an XP bonus in the New Exodus direction") on
clean seeds 1–10:

- **0/10 wins**, against a baseline that wins some of them;
- **5 dead**, against **3 without** the bonus;
- Ambrosia reached by 4 seeds, unchanged.

Faster levelling raises the encounter tier about as much as it raises the
party's power, so the bonus is **off by default** and is only switched on as
part of the Remastered preset.

---

## 3. The Remastered (New Exodus) ruleset

### What the preset is

`Rules` and `RULES` (`web/src/game/world.ts:653-655`) include `'remastered'`,
and `chooseRules` offers it as key **R**, "Remastered (New Exodus)". Selecting
it sets Modern's flags, turns on `xpBonus`, and sets `rules = 'remastered'`.
That label is what the level-up code tests:

- `addExperience` (`web/src/game/actions.ts:96-101`): when an award crosses one
  or more levels, it calls `grantRemasteredLevel` once for each level crossed
  (`oldLevel` to `newLevel - 1`), **only** while
  `world.rules === 'remastered'`.
- `grantRemasteredLevel` (`web/src/game/remastered.ts:97-115`) does the rest.

With any other rules set, nothing in `remastered.ts` is called.

### Profession hit points per level

`REMASTERED_HP_PER_LEVEL` (`web/src/game/remastered.ts:29-41`), keyed by class
letter (`resources.misc.careerTable`):

| Class | HP per level | Class | HP per level |
|---|---|---|---|
| Fighter `F` | 125 | Lark `L` | 65 |
| Cleric `C` | 85 | Illusionist `I` | 55 |
| Wizard `W` | 50 | Druid `D` | 80 |
| Thief `T` | 75 | Alchemist `A` | 60 |
| Paladin `P` | 110 | Ranger `R` | 100 |
| Barbarian `B` | 150 | | |

On a level gain the member's maximum rises by that amount, capped at **9950**
(the same ceiling Lord British raises toward, `interact.ts:207`), written back
to bytes 28/29, and the member is **healed by the amount actually gained**
(`world.healActual(p, gained)`, `web/src/game/remastered.ts:99-106`). The
remaster's other half of this table — every profession starting at 50 HP plus
its per-level gain (NES notes 77-88) — is *not* used: a created character still
starts at 100/100 (`web/src/game/menu.ts:586-587`).

### Attribute points per level, capped by race

`REMASTERED_STAT_GAINS` (`web/src/game/remastered.ts:53-86`), with stat 0 STR,
1 DEX, 2 INT, 3 WIS:

| Class | Points per level | Class | Points per level |
|---|---|---|---|
| Fighter | +2 STR | Lark | +1 STR, +1 INT |
| Cleric | +2 WIS | Illusionist | +1 DEX, +1 WIS |
| Wizard | +2 INT | Druid | +1 INT, +1 WIS |
| Thief | +2 DEX | Alchemist | +1 DEX, +1 INT |
| Paladin | +1 STR, +1 WIS | Ranger | +1 DEX, +1 WIS |
| Barbarian | +1 STR, +1 DEX | | |

The gain is added to the attribute byte and clamped to
`statLimit(race, stat)` (`web/src/game/interact.ts:546-548`). The race is the
member's race letter looked up in `strings.Races` (order `Human, Elf, Dwarf,
Bobbit, Fuzzy`), floored at 0 if not found
(`web/src/game/remastered.ts:107-110`). The limits are the shrines' own
race-dependent caps (`SHRINE_MAX`, `web/src/game/interact.ts:543`):

| Race | STR | DEX | INT | WIS |
|---|---|---|---|---|
| Human (0) | 75 | 75 | 75 | 75 |
| Elf (1) | 75 | 99 | 75 | 50 |
| Dwarf (2) | 99 | 75 | 50 | 75 |
| Bobbit (3) | 75 | 50 | 75 | 99 |
| Fuzzy (4) | 25 | 99 | 99 | 75 |

Two differences from the NES notes are worth knowing:

- The notes' race maxima (48-53) are character-creation caps of 20–35; this
  port reuses the shrines' caps, which go up to 99.
- The shrines lift their cap after Exodus is destroyed
  (`web/src/game/interact.ts:605`); the Remastered grant does not, it always
  clamps to `statLimit`.

### Compared with the NES remaster

| Remastered feature (NES notes lines) | Status in this port |
|---|---|
| Whole-party XP (not from the notes; this port's own default) | `balancedXp` (`web/src/game/combat.ts:249-256`): on in Modern, Story and Remastered, off in Classic |
| Bonus XP in dangerous areas (101-102) | **Implemented** as `xpBonus` (Section 2), on under Remastered |
| Diminishing XP "stored" until level-up (101) | **Partly**: the penalty is on the member's whole total XP, applied per award, not on XP stored until the next level |
| Profession hit points per level (77-88) | **Implemented** as level-up grants; the notes' 50-HP starting base is not |
| Attribute points on level-up, capped by race (47-67) | **Implemented** with the notes' per-profession points; capped by the shrine limits above, not the creation maxima |
| Starting HP and MP tables (notes 68-76, 77-88) | Not taken: base starting HP, MP and spell costs are unchanged |
| Spell changes, gear lists, monster roster, regeneration and food rates, armour absorption, combat changes (notes 89-147) | Not taken |

Everything else the mode flags control mirrors Modern: non-lethal poison
(`poisonKills` off), mild starvation, the `slow` turn timer, shared XP
(`balancedXp` on) and ship help. The experience cap (9899, 100 per level) is
unchanged.

### A side effect on Lord British

Lord British's raise is +100 maximum hit points per audience, and his due test
(`levelUpDue`, Section 4) compares the level byte with `maxHitPoints / 100`.
Because the Remastered grant adds 50–150 hit points on every level *in
addition* to that, the maximum can outgrow the level byte:

- A Fighter, Paladin, Barbarian or Ranger (100 HP or more per level) is **never
  due**. Each level raises the byte by 1 and the quotient by at least 1, so
  `byte >= maxHP / 100` never holds, first audience included. They receive
  their Remastered grants on level-up but no audience.
- Cleric, Thief, Druid, Alchemist, Wizard, Lark and Illusionist are due only
  occasionally; a throwaway 30-level loop against this code (not in the repo)
  with an audience whenever the test passed gave 1–2 raises without the Mark of
  Kings (the 500-HP check stops them) and 4–12 with it (C 4, D 5, T 6, L 9,
  A 10, I 11, W 12).

This is a consequence of keeping both the Apple II +100 raise and the
remaster's per-level HP; the NES notes do not say how the two are meant to
combine.

---

## 4. A visit to Lord British

### Why the party visits him

Experience raises a member's **level byte**, but only Lord British raises their
**maximum hit points**, and the level byte gates whether he will. Autoplay puts
it plainly: "Level-ups are Lord British's alone"
(`web/src/game/autoplay.ts:306`).

### Who may see him

`whoSeesLordBritish` (`web/src/game/interact.ts:99-110`) lists only the living
members who are *due*, and always asks, even when there is exactly one. With
nobody due it passes no list, so the ordinary member prompt runs (a player can
then still hear "seek ye the Mark of Kings" or "no more"). The test is
`levelUpDue` (`web/src/game/player.ts:263-272`):

1. **Level byte against maximum HP / 100.** The raw level byte is
   `p.bytes[30]`; the displayed level is that byte + 1 (`p.level`,
   `web/src/game/player.ts:177-180`), so `p.level - 1` is the byte. A maximum
   ending in 50 (old 150/250 style values) is first reduced by 50, then divided
   by 100 with the remainder dropped; with integer division that reduction does
   not change the quotient. The byte must be at least that quotient.
2. **The 2500 cap.** At a quotient of 25 (2500 max HP) nobody is due any more.
3. **The Mark of Kings.** Once the quotient is above 4 (500 max HP), the member
   must carry the Mark of Kings, bit `0x80` of the marks byte (byte 14,
   `PlayerOffset.Marks`, `web/src/game/player.ts:49,161-163`; test at
   `web/src/game/player.ts:270`).

A member who passes shows the letter **L** instead of their status letter, or a
blue name in the Standard tiles (`statusLetter`,
`web/src/game/player.ts:259-261`, which only applies to a healthy member,
status `G`; `web/src/ui/screen.ts:3542-3587`).

### What happens in the audience

`talkTo` (`web/src/game/interact.ts:169-190`) plays the Lord British music,
prints "Welcome my child", sets `world.journal.lordBritish = true` (line 187),
and calls `lordBritishSpeaks`; the same path runs when the party walks into him
(`web/src/game/game.ts:293`). `lordBritishSpeaks`
(`web/src/game/interact.ts:193-219`) reads the same raw level byte and quotient,
then either raises the member or gives one of the excuses:

- **Level byte below the quotient**: "experience more" (`Msg.ExperienceMore`),
  or Sosaria's thanks once Exodus is destroyed (`Msg.SosariaThanks`)
  (lines 198-201).
- **Quotient at 25 while Exodus lives**: "no more" (`Msg.NoMore`) (line 202).
- **Quotient above 4 without the Mark**: a clue is heard (`hearClue(world,
  'LB:mark')`) and he says "seek ye the Mark of Kings"
  (`Msg.SeekMarkOfKings`) (lines 203-206).

Otherwise the member's maximum rises by 100 (capped at 9950), and this port
also heals the gained amount (`world.healActual(p, gained)`, lines 207-211; the
comment notes that the Apple II only made room, and giving the hit points is
this port's change). He says "Thou art greater", the tiles flash with the level
sound (`io.flashTiles`, `Sound.LBLevelRise`, lines 212-215), the stats update
(line 216), and if Quick fights is off the tip pointing at that setting is
printed (lines 217-218).

The audience sets `world.journal.lordBritish` (above), which fills the
journal's "king" entry (`web/src/game/journal.ts:506-509`); the "kings" entry
tracks the Mark of Kings (`journal.ts:510-511`).

Worth knowing: after Exodus is destroyed the king's own path allows raises past
2500 (the quotient-25 line is skipped once `exodusDestroyed`), but `levelUpDue`
has no such exception (`if (hpmax >= 25) return false;` is unconditional). So
the due list, the blue name and autoplay's detour will not flag a member past
2500 even though a manual audience could still raise them.

### How autoplay uses him

**The detour in `prepareAtTown`** (`web/src/game/autoplay.ts:304-437`). After a
town routine, `maybeLordBritish` (lines 306-319) checks whether any living
member is due. If so, and the party is not already in `MapId.LordBritishCastle`,
it journeys to the `'lordbritish'` place (Castle British, map 400) and runs the
town routine there — which includes the audience loop below. A failed journey
only defers the rise; it returns `'ok'`. When choosing where to prepare, a
castle is a candidate only when a level-up is due, because Castle British has
no guild or grocer (lines 372-374, 394, 402).

**The audience loop** (`web/src/game/autojourney.ts:2022-2044`), inside the town
routine:

1. Find Lord British's monster slot among the 32 town slots.
2. Up to 24 times: recompute which living members are due; if none, stop.
3. Find a walkable square beside him (`findPersonBeside`,
   `web/src/game/autojourney.ts:1624-1645`), journey to it, and transact toward
   him.
4. If the number of due members fell, record "Lord British: level raised" and
   go again; otherwise break.

So a single visit can raise several members, one audience each, and the loop is
bounded both by the due count and by the 24-audience cap.

---

## Quick reference

| Thing | Where |
|---|---|
| Mode choice (`chooseRules`, key R = Remastered) | `web/src/game/menu.ts:326-349` |
| Rules type, `RULES` list, flag defaults | `web/src/game/world.ts:653-655,1618-1674` |
| XP area bonus, penalty, `currentAreaKey` | `web/src/game/world.ts:1391-1429` |
| XP bonus flag and `balancedXp` | `web/src/game/world.ts:1529-1541` |
| XP award and level-up grants call | `web/src/game/actions.ts:83-105` |
| Remastered tables and grant | `web/src/game/remastered.ts:29-115` |
| Race caps (`statLimit`, `SHRINE_MAX`) | `web/src/game/interact.ts:543-548` |
| Rules and XP bonus in save/restore | `web/src/game/save.ts:92-124` |
| Rules and XP bonus from device prefs | `web/src/main.ts:285-288` |
| XP bonus cheat toggle (key B) | `web/src/game/cheats.ts:301-310` |
| XP tests | `web/tests/xp.test.ts` |
| Remastered tests (rules, restore, grants, caps) | `web/tests/remastered.test.ts` |
| Batch flags (`--rules`, `--xp-bonus`) | `web/tools/sim/autoplay-batch.ts:85-94,133-135,262` |
| Seeded-run rules and `xpBonus` | `web/tools/sim/seeded-run.ts:41-42,183-193,349-350` |
| Lord British prompt and audience | `web/src/game/interact.ts:99-110,169-219` |
| Level-up test and status letter | `web/src/game/player.ts:259-272` |
| Journal king entry | `web/src/game/journal.ts:506-511` |
| Autoplay detour | `web/src/game/autoplay.ts:304-319,372-402` |
| Audience loop | `web/src/game/autojourney.ts:1624-1645,2022-2044` |
| NES remaster notes (comparison only) | `/tmp/opencode/uemr-v206/2.Release Notes.txt` |
