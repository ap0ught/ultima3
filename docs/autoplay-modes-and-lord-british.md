# Autoplay modes, the XP bonus, and Lord British

Three things that shape how an autoplay run grows a party: the **rules** chosen at
the start of a game, the optional **XP bonus** that pays more in dangerous places,
and the **audiences with Lord British** that actually raise a member's maximum hit
points. This document says what each does today, what the NES "Remastered" patch
suggests, and what this port has and has not implemented.

Line references are to the current tree and are meant as a starting point, not a
stable contract.

---

## 1. The game modes: Modern, Classic, Story

### Where the choice is made

`chooseRules` in `web/src/game/menu.ts:316-344` asks "Choose Thine Adventure!" when
a party is formed, and again at Journey onward while `party.rulesPending` is set
(`web/src/game/menu.ts:176`; `World.newGame` sets it at `web/src/game/world.ts:1461`).
The choice is stored as individual flags plus a `rules` label
(`web/src/game/world.ts:653-655`), and is saved with the game
(`SavedSettings` in `web/src/game/save.ts:94-117`). Every flag can be changed later
in Settings (`web/src/ui/screen.ts:1455-1497`), so the mode is a starting bundle,
not a lock.

### What each mode sets

The three modes are exactly the assignments in `chooseRules`:

| Setting | Modern | Classic | Story |
|---|---|---|---|
| `poisonKills` | off | **on** | off |
| `starvation` | `mild` | `classic` | `none` |
| `balancedXp` | on | **off** | on |
| `timer` | `slow` | `fast` | `off` |
| `shipHelp` | on | **off** | on |
| `rules` label | `modern` | `classic` | `story` |

Modern is the recommended default. Classic is the Apple II behaviour. Story is
Modern with starvation and the turn timer removed (`web/src/game/menu.ts:322`).

### What the flags actually do

- **Poison kills** (`web/src/game/turn.ts:191`). Poison removes one hit point per
  turn. With the flag off it stops at one hit point; with it on the last point can
  go and the member can die of it. Classic only.
- **Starving** (`web/src/game/turn.ts:184-189`). An empty food pool costs up to
  five hit points a turn down to a floor. `classic` has floor 0 (starvation can
  kill), `mild` has floor half the member's maximum, and `none` sets the floor at
  the member's current hit points, so no damage is taken.
- **Balanced XP** (`shareExperience`, `web/src/game/combat.ts:244-256`). On, a
  kill's experience is divided among the living members, the killer taking the
  remainder first and the rest going in marching order. Off, the killer takes it
  all, as on the Apple II. Because Classic turns it off, the auto-combat brain has
  Classic-only behaviour: it defers a free one-shot Repel spell to a caster with
  less experience, and reserves killable monsters for a lagging member
  (`web/src/game/autocombat.ts:219-246`).
- **Timer** (`web/src/game/world.ts:1628-1642`). How long the game waits for a key
  before a combat turn, or an idle field turn, passes by itself. `fast` is the
  Apple II's 4/5/6 seconds, `slow` is 10/12/14, and `off` waits indefinitely.
  Batch simulation never times out, so this barely matters there
  (`web/tools/sim/autoplay-batch.ts:85-88`).
- **Ship help** (`web/src/game/pirates.ts:115-127,204-228`). On, pirates can come
  for a shipless party, and ships are capped and preserved across a Sosaria reset.
  Off, no pirates come and ships get neither housekeeping. Classic only.

The `rules` string itself is mostly a label for saves and reports; the flags above
are what the game reads.

---

## 2. The XP bonus (implemented)

`World.xpBonus` (`web/src/game/world.ts:1535-1541`) is a session-only toggle, off by
default and deliberately not part of a save (like the cheat toggles). It changes how
experience from a kill is awarded in `addExperience` (`web/src/game/actions.ts:82-98`):

```ts
amount = Math.max(1, Math.round(amount * world.xpAreaBonus()) - World.xpPenalty(exp));
```

The member's experience total is read before the award, so the penalty depends on
what the member has earned over their whole life, not on their current level.

### The danger bonus by area

`xpAreaBonus` (`web/src/game/world.ts:1391-1405`) reads `currentAreaKey`
(`web/src/game/world.ts:1415-1429`), so a fight in a dungeon still counts the
dungeon level it started on:

| Area | Multiplier |
|---|---|
| Dungeon level L | `1 + (L + 1) * 0.25` — L0 ×1.25 … L7 ×3 |
| Ambrosia (`map:421`) | ×2 |
| Exodus' castle (`map:401`) | ×2 |
| Everywhere else | ×1 |

### The diminishing penalty

`World.xpPenalty` (`web/src/game/world.ts:1407-1413`):

```ts
return totalXp < 128 ? 0 : 1 + Math.floor((totalXp - 128) / 256);
```

| Total XP | Penalty |
|---|---|
| 0–127 | 0 |
| 128–383 | 1 |
| 384–1151 | 2 at 384, 3 at 640, 4 at 896, 5 at 1152 |
| 9899 (the cap) | 39 |

The penalty is subtracted after the area multiplier, and the result is floored at
one point, so even the smallest kill still pays something. Because the penalty is a
continuous function of the total, a level-up does not create a cliff: the intent is
that levelling is never itself punished, only the growing total is.

### Where it is toggled

- **Cheat menu**: key **B**, "XP bonus" (`web/src/game/cheats.ts:301-309`). It sits
  beside the cheats but is *not* one of them: `activeCheats` does not list it
  (`web/src/game/cheats.ts:312-326`), so it does not mark tombstones or stall records
  as cheat-assisted and does not stop `assertNoCheats`.
- **Batch**: `--xp-bonus` on the autoplay batch
  (`web/tools/sim/autoplay-batch.ts:133-135`, passed at line 262), or
  `xpBonus: true` in a seeded run (`web/tools/sim/seeded-run.ts:41-42,348`).

Tests are in `web/tests/xp.test.ts`: the area multipliers, the penalty ladder, and
the applied award.

### What has been measured

Recorded in commit `6979bbf` ("Add an XP bonus in the New Exodus direction") on
clean seeds 1–10:

- **0/10 wins**, against a baseline that wins some of them;
- **5 dead**, against **3 without** the bonus;
- Ambrosia reached by 4 seeds, unchanged.

Faster levelling raises the encounter tier about as much as it raises the party's
power, so the bonus stays **off by default**.

---

## 3. The "Remastered" ruleset direction

### What the NES remaster does

The source is Fox Cunning's NES *Ultima Exodus* "Remastered" ROM patch, version
2.06 (`/tmp/opencode/uemr-v206/2.Release Notes.txt`). That is a different codebase
from this port; it is read here for design direction only. The notes describe:

- **Profession-based HP per level** (notes 77-88): every profession starts with 50
  HP plus a different per-level gain, so a Fighter gains 125 a level and a Wizard
  50, with starting totals from 100 (Wizard) to 200 (Barbarian).
- **Attribute points on level-up, capped by race** (notes 47-67): races have
  different maximum attributes (Human 25/25/25/25, Elf 25/35/25/20, and so on), and
  each profession gains specific points per level (Fighter +2 STR, Cleric +2 WIS,
  Paladin +1 STR +1 WIS, …).
- **Bonus XP in dangerous areas** (notes 101-102): "Extra XP is gained by killing
  monsters in more dangerous areas, such as dungeons and Castle Death."
- **Diminishing XP stored until level-up** (notes 101-102): "characters slowly
  gain less and less XP the more they have 'stored' until they level up" — the
  remaster's anti-grinding measure.

### The Remastered rules option

A fourth rules choice, **Remastered (New Exodus)**, now exists: key **R** in
`chooseRules` (`web/src/game/menu.ts`), with `'remastered'` in the `Rules` type and
`RULES` list (`web/src/game/world.ts`). It keeps Modern's gentleness
(`starvation: 'mild'`, `timer: 'slow'`, shared XP, ship help, non-lethal poison) and
additionally turns on the XP bonus and gives level-ups real power. The power tables
and the grant live in `web/src/game/remastered.ts`; `addExperience`
(`web/src/game/actions.ts`) applies one grant for each level crossed, only while
`world.rules === 'remastered'`. Because `xpBonus` is a flag rather than part of the
rules string, it is re-derived from the rules when a save is restored
(`web/src/game/save.ts`) and when device preferences load (`web/src/main.ts`).
Modern, Classic and Story are unchanged.

| Remastered direction | Source in the NES notes | Status in this port |
|---|---|---|
| Whole-party XP | The notes' XP section is 101-102; party-wide sharing is this port's own default | **Already true** under `balancedXp` (on by default; `web/src/game/combat.ts:244-256`), though Classic turns it off |
| Bonus XP in dangerous areas | 102 | **Implemented** as `xpBonus` (Section 2), on under Remastered |
| Diminishing XP stored until level-up | 101 | **Partly.** Remastered uses the existing penalty, which is applied per award against the member's total XP, not against XP stored until level-up; XP still levels a member every 100 points (`web/src/game/actions.ts`) |
| Profession-based HP per level | 77-88 | **Implemented** under Remastered (`web/src/game/remastered.ts`): Fighter 125, Cleric 85, Wizard 50, Thief 75, Paladin 110, Barbarian 150, Lark 65, Illusionist 55, Druid 80, Alchemist 60, Ranger 100 |
| Attribute points on level-up, capped by race | 47-67 | **Implemented** under Remastered: the notes' per-profession points, capped by `statLimit(race, stat)` (`web/src/game/interact.ts`) |

The remaster's other changes (starting HP, MP tables, spell, gear and monster
rebalancing, armour absorbing damage) are deliberately not part of this preset.

---

## 4. A visit to Lord British

### Why the party visits him

Experience raises a member's **level byte**, but only Lord British raises their
**maximum hit points**, and the level byte gates whether he will. Autoplay puts it
plainly: "Level-ups are Lord British's alone"
(`web/src/game/autoplay.ts:306`).

### Who may see him

`whoSeesLordBritish` (`web/src/game/interact.ts:92-110`) lists only the living
members who are *due*, and always asks, even when there is exactly one. The test is
`levelUpDue` (`web/src/game/player.ts:248-271`):

1. **Level byte against maximum HP / 100.** The raw level byte is
   `p.bytes[30]`; the displayed level is that byte + 1 (`web/src/game/player.ts:177-180`).
   Values like 150 or 250 max HP are first rounded down by 50, then divided by 100.
   The byte must be at least that quotient.
2. **The 2500 cap.** At a quotient of 25 (2500 max HP) nobody is due any more.
3. **The Mark of Kings.** Once the quotient is above 4 (500 max HP, four rises of
   100 from the starting 100), the member must carry the Mark of Kings, bit `0x80`
   of the marks byte (`web/src/game/world.ts:392-400`; `player.ts:270`).

A member who passes shows the letter **L** (or a blue name in the Standard tiles)
instead of their status letter (`web/src/game/player.ts:253-261`).

### What happens in the audience

`lordBritishSpeaks` (`web/src/game/interact.ts:192-219`) reads the same raw level
byte and quotient, then either raises the member or gives one of the excuses:

- **Level byte below the quotient**: "experience more" (`Msg.ExperienceMore`), or
  Sosaria's thanks once Exodus is destroyed.
- **Quotient at 25 while Exodus lives**: "no more" (`Msg.NoMore`).
- **Quotient above 4 without the Mark**: a clue is heard and he says "seek ye the
  Mark of Kings" (`Msg.SeekMarkOfKings`).

Otherwise the member's maximum rises by 100 (capped at 9950), and this port also
heals the gained amount (`world.healActual`, `web/src/game/interact.ts:207-211`; the
comment notes that the Apple II only made room, and giving the hit points is this
port's change). The audience sets `world.journal.lordBritish`
(`web/src/game/interact.ts:187`), which fills the journal's "king" entry
(`web/src/game/journal.ts:505-511`), and plays the level-rise flash and sound.

Worth knowing: after Exodus is destroyed the king's own path allows raises past
2500 (toward 9950), but `levelUpDue` has no such exception, so the due list and
autoplay will not flag a member past the 2500 quotient even though an audience
could still raise them.

### How autoplay uses him

**The detour in `prepareAtTown`** (`web/src/game/autoplay.ts:300-437`). After a
town routine, `maybeLordBritish` (lines 306-319) checks whether any living member
is due. If so, and the party is not already in Castle British, it journeys to the
`lordbritish` place and runs the town routine there. A failed journey only defers
the rise; it does not stop the run. When choosing where to prepare, a castle is a
candidate only when a level-up is due, because Castle British has no guild or
grocer (lines 372-374, 394, 402).

**The audience loop** (`web/src/game/autojourney.ts:2022-2044`), inside the town
routine:

1. Find Lord British's monster slot among the 32 town slots.
2. Up to 24 times: recompute which members are due; if none, stop.
3. Find a walkable square beside him (`findPersonBeside`,
   `web/src/game/autojourney.ts:1623-1640`), journey to it, and transact toward him.
4. If the number of due members fell, record "Lord British: level raised" and go
   again; otherwise break.

So a single visit can raise several members, one audience each, and the loop is
bounded both by the due count and by the 24-audience cap.

---

## Quick reference

| Thing | Where |
|---|---|
| Mode choice | `web/src/game/menu.ts:316-344` |
| Rules flags and XP fields | `web/src/game/world.ts:653-655,1391-1413,1529-1541` |
| XP award | `web/src/game/actions.ts:82-98` |
| XP tests | `web/tests/xp.test.ts` |
| XP batch flag | `web/tools/sim/autoplay-batch.ts:133-135` |
| Lord British audience | `web/src/game/interact.ts:92-219` |
| Level-up test | `web/src/game/player.ts:248-271` |
| Autoplay detour | `web/src/game/autoplay.ts:300-437` |
| Audience loop | `web/src/game/autojourney.ts:2022-2044` |
| NES remaster notes | `/tmp/opencode/uemr-v206/2.Release Notes.txt` |
