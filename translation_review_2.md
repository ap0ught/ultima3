# Castellano antiguo: translation review 2

The whole game is now in `i18n/es.json` with your decisions from `translation_review.md` applied. This file lists
only what I had to decide on my own, or where a choice is still open. Write "ok" or a correction in each
**Decision** cell, as before.

**Where things stand:**
- Every catalogue string has Spanish: 1,008 of them, plus 314 lines the game builds from pieces (combat, Ztats,
  shops, the roster, the journal). The checker finds nothing missing and nothing too long.
- The full English test suite runs in Castilian with no gaps, and so does a new tour script (`castellano.txt`) that
  walks through Ztats, the journal, tips, help, cheats, spells, weapons, Other's words and the map page.
- English is unchanged: the same shots, byte for byte.
- Installed on the device. Pause → `Language` switches it.

**To read the whole translation:**

| File | What |
|---|---|
| `i18n/es.json` | all of it: `ui` labels, `names`, `msg` lines, `text` paragraphs (townsfolk, shops, journal, tips, help), `patterns`, `words` |
| `build/i18n/check.md` | the checker's report, with every composed line in English and Spanish side by side (`./build.sh i18ncheck`) |

---

## 1. A correction to the first review (6.3, the secret writing)

I described the dungeons' baked wall writing as "24 riddle lines". That was wrong. They are the first 24 entries
of the message table, and in the original almost all of them are the **names of LairWare's testers** (an easter
egg), plus a few phrases. The dungeons' real hints are the "Misty Writing" lines in the message area, and those
are translated with the dialogue.

What the baked sheet now has in Castilian (the names stay, per your proper-noun rule):

| English | Spanish |
|---|---|
| TIME IS BENEATH YOU | EL TIEMPO ESTÁ BAJO VOS |
| Ouch, that hurt. | Ay, eso dolió. |
| Read John Varley | Leed a John Varley |
| Dismount / Pass / North (table entries that also land on walls) | Desmontar / Esperar / Norte |

Decision: Ok!

---

## 2. Titles and proper names

Your rule keeps names of people, places and towns. Some names are titles or descriptions, and I translated those:

| English | Spanish now | Alternative | Decision |
|---|---|---|---|
| the Time Lord / the Lord of Time | el Señor del Tiempo | keep "Time Lord" | ok |
| Prophet of Life (Radrion) | Profeta de la Vida | | ok |
| the Silver Snake (the serpent that blocks the way to Exodus) | la Sierpe de Plata | Serpiente de Plata (too long for the journal's 20-column rows) | ok |
| Mark of Snake / Kings / Fire / Force | Marca de Serpiente / Reyes / Fuego / Fuerza | | ok|
| Card of Love / Sol / Moons / Death | Carta del Amor / del Sol / de las Lunas / de la Muerte; alone: Amor, Sol, Lunas, Muerte | Naipe | ok|
| Shrines of Truth, circle of light | Santuarios de la Verdad, círculo de luz | | ok|

These stay English, as place names, even inside Spanish sentences: *Fires of Hell, Mines of Morinia, Perinian
Depths, Dardin's Pit, Time Awaits, Doom, Clues, Death Gulch, Devil Guard, Castle Fire*. Two examples:
- "CUIDADO, ESTO ES FIRES OF HELL!"
- "BUSCAD AL BUFÓN EN CASTLE FIRE!"

Decision (keep the dungeons' names English?): correction. You are right to point this out—leaving them in English breaks the immersion and sounds like awkward Spanglish. Our rule of thumb should be: translate the descriptive nouns (Castle, Mines, Depths, Pit, Fire), but keep the invented proper nouns (Morinia, Perinia, Dardin).
Please translate them as follows:
    Fires of Hell -> Fuegos del Infierno
    Mines of Morinia -> Minas de Morinia
    Perinian Depths -> Profundidades de Perinia
    Dardin's Pit -> Foso de Dardin
    Time Awaits -> El Tiempo Aguarda
    Doom -> Perdición
    Clues -> Pistas
    Death Gulch -> Cañón de la Muerte
    Devil Guard -> Guarda del Diablo
    Castle Fire -> Castillo de Fuego

---

## 3. Choices forced by the room on screen

| Where | English | Spanish | Why | Decision |
|---|---|---|---|---|
| The wind (bottom border) | NORTH WIND, CALM WINDS | VIENTO NORTE, SIN VIENTO | as you asked; the label now widens beyond 10 columns, centred | ok|
| The dungeon's heading | HEAD-North | Mirando al Norte | as you asked; same widening | correction: You mentioned having to widen the label beyond 10 columns for "Mirando al Norte". As a rule of thumb in retro porting, I prefer to keep the original UI limits if possible. Please revert the widening hack for the heading and simply use AL NORTE, AL SUR, AL ESTE, AL OESTE. They all fit perfectly within the original 10-column limit. For the wind, you can use V. NORTE, V. SUR, etc., if that helps keep it within 10 columns too.|
| Journal rows (20 columns, the status at the right) | done | OK | "hecho" with "Orden de cartas" makes 21 | ok |
| Journal names | Main quest / The four cards / Pub rumours / Magic Armour | Misión / Cuatro cartas / Tabernas / Armadura mágica | the rows and the cards' 15-column titles | ok |
| Weapons | Gloves | Guantes | "Guanteletes" overflows the shop's price list (16) | ok |
| Money | 5gp | 5po (menus, cards); "oro" in sentences | the shop menus are 18 wide: "G +2 Placas 8250po" | ok |
| Shop price list | AVAILABLE: … B:Daggers 5gp | EN VENTA (ORO): … B:Dagas 5 | the 16-column list has no room for a unit after "+2 Placas 8250" | ok |
| Spell names (card titles: 15) | Repel undead, Weaken all, Leave dungeon, Recall ashes | Repeler muertos, Debilidad total, Dejar mazmorra, Revivir cenizas | | ok |
| Ztats | STR DEX INT WIS, H.P., H.M., GEMS KEYS POWD TRCH, WEAPON:, ARMOUR: | FUE DES INT SAB, VIDA, MÁX, GEMA LLAV POLV ANTO, ARMA:, ARMAD.: | the original's dotted layout in 16 | ok |
| Ztats | *PARTY WEAPONS* / *PARTY ARMOUR* | \*ARMAS\* / \*ARMADURAS\* | "del grupo" doesn't fit | ok|
| Help pages | (19 rows each) | rewritten to keep 19 | | ok|

---

## 4. Wording I chose (please read)

| Where | English | Spanish | Note | Decision |
|---|---|---|---|---|
| Spell plain names | Repel orcs, Magic bolt, Light… | Repeler orcos, Rayo mágico, Luz… | upstream's English menu names. The book names (REPOND…) stay, as decided | ok |
| Force Field | Force Field | Campo de fuerza | the terrain row was left blank; the first draft had "Cerco mágico" | correction: use Muro mágico|
| Terrain, weapons and armour | (part 4 tables) | the proposals as written (Prado, Maleza, Paño, Placas…) | those Decision cells were blank: I took them as "ok" | ok |
| Combat | Dagger attack / Brigand HIT! | Ataque: Daga / Salteador GOLPEADO! | | ok |
| Equipping | Dagger Ready | Equipado: Daga | "Daga lista / Arco listo" needs each item's gender; this form avoids it | ok |
| Chest loot | and a Dagger | Además: Daga | the same reason | correction. Please change this to "Y encuentras: Daga". It sounds much more natural for a tabletop RPG feel. (Since the message area wraps at spaces, this should wrap correctly, but let us know if it causes a strict layout issue).|
| Healer | Curing / Healing / Resurrection / Recalling | Curación / Sanación / Resurrección / Rescate (de cenizas) | | ok|
| Ztats | Elf Thief | Ladrón Elfo | | ok|
| Journal | Entered. 2 of its 4 clues found. | Ya entrasteis. 2 de sus 4 pistas halladas. | one form for towns (f), castles (m) and dungeons (f) | ok|
| Words taught | SEARCH, AND YE SHALL FIND! | \<BUSCAR\> Y HALLARÉIS! | the original has no brackets here; I added them so the word to say is plain | correction. Please remove the < > brackets. We want to preserve the original difficulty. Highlighting the keyword makes the puzzle way too obvious for a classic RPG. Just integrate the word naturally in ALL CAPS as the original did (e.g., BUSCAR Y HALLARÉIS!).|
| Jokes | SHAWN: I GOO FOR LIV! / BEASTIE: MACINTOSH THULE! | kept as they are | untranslatable puns and names | Decision: hold. We want to try our hand at localizing the puns and writing actual rhymes in Spanish! Instead of leaving the jokes in English or using free verse, could you please print the exact original English lines and their context for these jokes and rhymes in your next reply? We will provide the final Spanish translations for them. |
| Laughs | HO HO HO | JO JO JO | | ok |
| Pub rumours, Radrion's rhyme | rhymed couplets | free verse, keeping the clues | rhyming in Spanish would bend the clues | Decision: hold. We want to try our hand at localizing the puns and writing actual rhymes in Spanish! Instead of leaving the jokes in English or using free verse, could you please print the exact original English lines and their context for these jokes and rhymes in your next reply? We will provide the final Spanish translations for them.|
| Yes/No keys | list (Y/N)?- | Lista (Y/N)?- | Y and N are keyboard keys the game reads; the pad shows Sí / No in a menu | ok |
| Battery saver, Balanced XP | | Ahorro energía, Exp. repartida | 18 columns with ": Sí" | ok|

---

## 5. Known layout limits (as in English)

- In the "Primera + mapa" dungeon view, the small 3D view covers the right end of the message area's top lines. This
  happens in English too ("1st person + map"). Spanish lines are a little longer, so a little more is hidden.
- A message that wraps loses the original's hand-centred art (the whirlpool, the grocer's sign). I centred the
  Spanish by hand where it fits.

---

## 6. How to change a translation yourself

Edit `i18n/es.json` and rebuild (`./build.sh u3js && ./build.sh qbc`):
- **Simple strings:** keys are the English exactly as it reaches the screen.
- **Paragraphs (`text`):** keyed with their line breaks made spaces. A `\n` in the Spanish forces a line break.
- **Checks:** `./build.sh i18ncheck` reports anything missing or too long. `testkit/harvest.sh` plays every test
  script in Castilian and lists any English that still reaches the screen.
