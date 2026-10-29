# Castellano antiguo: translation review (first draft)

How to use this file: each question has my proposal, and a **Decision** cell for you. Write "ok", a correction, or
"keep English". I apply the decisions to `i18n/es.json` (the live table) and translate the rest of the catalogue in
batches.

**Already decided:**
- The game, its data and the saves stay English. Translation happens only on the presentation layer.
- No opening ¡ ¿: they are stripped from any entry.
- Proper nouns (people, places, towns) are never translated.
- Spells keep their pseudo-Latin names.
- There is no Ñ on the on-screen keyboard.
- Language is a setting in the Pause and Settings menus: `Language: English` / `Lengua: Castellano`.

**Where things are:**

| File | What |
|---|---|
| `i18n/catalogue.json` | every English string the screen can show (1,281 entries; `./build.sh catalogue`) |
| `i18n/es.json` | the Spanish, by kind: `ui`, `msg`, `text`, `patterns`, `words` (see the top of `js/u3/i18n.ts`) |
| `testkit/i18ncheck.py` | measures each Spanish string against the columns it has on screen |
| `testkit/scripts/spanish.txt` | a test run in Castilian (title, field, command menu, Pause, Audio) |

**Catalogue status:**
- 1,046 strings to translate (about 27k characters).
- 134 names for you to decide (part 4).
- 86 kept as they are (people, places, spells).
- 15 skipped (bytes past Exodus Castle's talk table that decode as junk).
- The draft covers 253 of them: the UI core, about 80 message lines, sample dialogue. None overflows its room.

---

## 1. The room each kind of text has

| Where | Room | Notes |
|---|---|---|
| Menu item or title (over the map) | **18** columns | longer is cut. Title-screen menus (no frame) may be up to 34 |
| Message area | **16** columns, 11 rows | wrapped at spaces by the port; only a single word over 16 cannot fit |
| Menu hint (under a menu) | 2 rows of 38 | |
| Card over the party panel | **15** columns, 11 rows | items, spells, journal entries |
| Wind / dungeon heading | **10** | between the border caps |
| Border prompts ("Who?", "Direction?") | 22 | |
| Map page legend | 15 | |
| Help, tips, journal pages | 20 columns, 19 rows | wrapped by the port |
| Top border | `O:600` and `V:596` around the moons | the labels have 2 columns each |
| Party panel line | 15 | `100/100`, `M:12`, `EXP 450/500`, weapon or armour name |

Spanish runs about 20-30% longer. The tight places are the 18-column menus and the 10-column wind. The checker
found 9 overflows in my first pass; all are fixed with shorter wording (examples in part 6).

---

## 2. Tone and conventions (please confirm)

| # | Question | Proposal | Decision |
|---|---|---|---|
| 2.1 | How the game addresses the player | **vos**, with *vuesa merced* in courtesy lines. Imperatives in *-ad / -ed* ("Escoged vuestra aventura", "Entrad... si osáis") | ok |
| 2.2 | How archaic | Siglo de Oro / late medieval flavour, still readable. Archaic forms where they cost nothing: *facer, fablar, fecho, fechizo, fallar* (= hallar), *e* for *y*, *vitoria, mercedes* (thanks), *della, tornar, mudar, catar, trocar, quedo*. Not every sentence; one or two per line at most | Correction: I don't like forcing archaic words (facer, fablar, fecho, e for y) just for the sake of it; it feels too exaggerated. We should only use them if a specific character (like Lord British) originally speaks in a highly pompous or archaic way. Otherwise, stick to standard, readable Spanish with a medieval tone, but not forced vocabulary. |
| 2.3 | Town dialogue | It is ALL CAPITALS in the original (Apple II text), so the Spanish is capitals too, accents kept (ÁÉÍÓÚÑ are in the font). Other text keeps the original's case | ok |
| 2.4 | Menus | Infinitives for actions ("Acometer", "Facer fechizo"), as a command list reads in Spanish | Correction: I agree with using infinitives for commands, but they shouldn't be forced or weird. Use standard verbs. Instead of "Acometer" or "Facer fechizo", just use normal RPG terms like "Atacar", "Lanzar", or "Hechizo". |
| 2.5 | Accents on capitals | Kept (QUÉ, ÁBREGO), because the font has them | ok |
| 2.6 | Numbers and units | Kept as the original prints them (`ORO+120`, `MUERTO! Exp.+5`) | ok |

---

## 3. Glossary questions

| # | English | Proposal | Alternatives / why | Decision |
|---|---|---|---|---|
| 3.1 | party | **mesnada** | *compañía*. Used everywhere: "Ordenar la mesnada" | Correction: use Grupo |
| 3.2 | player (a party member), `Plr-1-` in combat | **Comp-1-** (*compaño*), `---COMPAÑO-1---` | *Cab-* (caballero) is wrong for thieves and clerics | Correction: Pj-1-|
| 3.3 | Gold / food on the top border `G:` `F:` | **O:** (oro) / **V:** (vituallas) | *M:* for mantenimiento would clash with magic's `M:` | Correction: O: for Oro is fine, but for food use C: (Comida) or P: (Panes). You decided but vituallas feels too forced. |
| 3.4 | STR DEX INT WIS (Ztats, class hints) | **FUE DES INT SAB** | the Ztats page lays them out as `STR...12`, so 3 letters is right | ok |
| 3.5 | North / South / East / West (moves, messages) | **Norte / Sur / Levante / Poniente** | plain *Este / Oeste*; diagonals stay standard (Nordeste...) | Correction: Please use the standard Norte, Sur, Este, Oeste for all of these. Using archaic wind names or Levante/Poniente will make puzzle-solving and navigation unnecessarily confusing, especially for kids. Keep it simple and standard. |
| 3.6 | The winds (10 columns) | **CIERZO** (N), **SOLANO** (E), **ÁBREGO** (S), **PONIENTE** (W), **AIRE QUEDO** (calm): the old Castilian wind names | `VIENTO N`... if too obscure | Correction: Please use the standard Norte, Sur, Este, Oeste. So it would be something like "Viento Norte" |
| 3.7 | Dungeon heading `HEAD-North` (10) | **AL NORTE, A LEVANTE, AL SUR, A PONIENTE** | `RUMBO-N` style | Correction: Please use the standard Norte, Sur, Este, Oeste. So it would be something like "Mirando al Norte" |
| 3.8 | dungeon / towne / castle / shrine | **mazmorra / villa / castillo / santuario** | *castiello* (too forced?), *ermita* for shrine | ok |
| 3.9 | torch | **antorcha** | *hacha* is the old word for a wax torch, but it clashes with the weapon Axe (*hacha*) | ok |
| 3.10 | map (View map, the map page) | **carta** ("Ver la carta") | *mapa* | correction: Use Mapa. |
| 3.11 | Journal | **Crónica** | *Diario, Memorial* | Ok. Crónica is good, though Diario is perfectly fine too. |
| 3.12 | spell / wizard spell / cleric spell | **fechizo / conjuro / plegaria** | the cleric's are prayers in the original game too | Use hechizo / conjuro / plegaria (dropping the forced archaic fechizo). |
| 3.13 | HIT! / Missed! / KILLED! | **TOCADO! / Erró! / MUERTO!** | *FERIDO* reads as "wounded" and could mean either side | correction. Use GOLPEADO! / FALLO! / MUERTO!. |
| 3.14 | VICTORY! / CONFLICT! | **VITORIA! / REFRIEGA!** (`****VITORIA!****`, `---REFRIEGA!---`, both 16) | *LID, BATALLA* | correction. Use VICTORIA! / BATALLA!.|
| 3.15 | Turn left / right (dungeon) | **A siniestra / A diestra** | *A la izquierda* (16, fits too) | ok |
| 3.16 | Settings / Audio / Cheats / Back | **Ajustes / Sones / Tretas / Tornar** | *Aderezos*; *Sonido*; *Trampas*; *Atrás* | correction. Use Ajustes / Sonido / Tretas / Atrás (Tretas for cheats is great, but use standard words for audio and back).|
| 3.17 | Auto combat | **Lid automática** ("Lid automática: Sí", 18) | modern word; *Lid por sí sola* is 19 with the value, one too many | Use Combate Automático (or "Combate auto" if you need to fit it in the 18-column menu limit).|
| 3.18 | Ztats | **Estado** | the English pun has no Spanish twin | correction. Let's use "Eztado". It perfectly adapts the English pun into Spanish. |
| 3.19 | First person / Top down (Change view) | **Primera persona / Desde lo alto** | *Por vuestros ojos* (17) wraps in the message area | correction. Use Primera persona / Cenital. (Cenital is the perfect technical term for top-down). |
| 3.20 | O.K. (point allocation) | **Fecho** | *Hecho, Listo* | correction. Use Hecho or Listo (avoiding archaic fecho).|
| 3.21 | Spell-type prompt `Spell type W/C-` | **Fechizo W/C-** | The letters are keyboard keys the game checks (W wizard, C cleric), so they stay English; a pad player picks from a menu anyway. *M/C* would mislead a keyboard player | ok |
| 3.22 | Keyboard letter commands (keyboard mode: A attack, T transact...) | **Stay English**: they are keys the game reads. The help pages that list them say so in Spanish ("A: acometer") | the device has no keyboard; this matters only for a USB keyboard |  ok |

---

## 4. Names to decide, one by one (status "review" in the catalogue)

They aren't in `es.json` yet: they show in English until you decide. The **?** marks are the ones where I'm unsure
that Spanish works.

### Classes (character creation, the roster: about 11 columns)

| English | Proposal | Note | Decision |
|---|---|---|---|
| Fighter | Guerrero | *Lidiador* is more archaic | ok |
| Cleric | Clérigo | | ok |
| Wizard | Mago | | ok |
| Thief | Ladrón | | ok |
| Paladin | Paladín | | ok |
| Barbarian | Bárbaro | | ok |
| Lark | **?** Lark | a class unique to Ultima III (a lark/minstrel?). *Juglar* would explain it, *Alondra* literally; I'd keep Lark | correction: use Juglar. |
| Illusionist | Ilusionista | | ok |
| Druid | Druida | | ok |
| Alchemist | Alquimista | | ok |
| Ranger | Montaraz | | ok |

### Races (6 columns in the creation screen)

| English | Proposal | Note | Decision |
|---|---|---|---|
| Human | Humano | | ok |
| Elf | Elfo | | ok |
| Dwarf | Enano | | ok |
| Bobbit | **?** keep | a hobbit parody; it is a name | Ok, keep it. |
| Fuzzy | **?** keep | *Peludo* sounds silly | correction. Use "Fuzz"|

### Monsters and people on the map (look, combat: "KILLED! ..." lines)

| English | Proposal | Note | Decision |
|---|---|---|---|
| Orc | Orco | | ok |
| Skeleton | Esqueleto | | ok |
| Giant | Jayán | the old word; *Gigante* if too obscure | correction. Use Gigante|
| Daemon | Demonio | | ok |
| Devil | Diablo | | ok |
| Dragon | Dragón | | ok |
| Balron | keep | a name | ok |
| Serpent | Sierpe | old form of serpiente | ok |
| Pincher | **?** | a giant crab or scorpion? *Tenazas*; keep? | correction. Use Cancro.|
| Man-O-War | **?** Galeón | the ship monster; *Nao de guerra* | correction. Use Galeón. |
| Pirate | Pirata | *Corsario* | ok |
| Merchant | Mercader | | ok |
| Jester | Bufón | *Truhán* | ok |
| Guard | Guarda | | ok |
| Brigand | Salteador | | ok |
| Cutpurse | Cortabolsas | | ok |
| Goblin | Trasgo | from Spanish folklore | ok |
| Troll | **?** Trol | | ok |
| Ghoul | **?** Gul | *Necrófago* | correction. Use Necrófago |
| Zombie | **?** Muerto vivo | *Zombi* is an anachronism in archaic Spanish | correction. Use "No muerto". |
| Golem | Gólem | | ok |
| Titan | Titán | | ok |
| Gargoyle | Gárgola | | ok |
| Mane | **?** keep | (manes: spirits of the dead) | ok |
| Snatch | **?** keep | | ok |
| Bradle | **?** keep | an invented name | ok |
| Griffon | Grifo | | ok |
| Wyvern | **?** Guiverno | *Wyvern* | ok |
| Orcus | **keep** | *Orco* would clash with Orc | ok |
| Fighter / Cleric / Wizard / Thief / Ranger (as monsters) | as the classes | | ok |

### Terrain and things on the map (Look)

| English | Proposal | English | Proposal |
|---|---|---|---|
| Water | Agua | Grass | Prado |
| Brush | Maleza | Forest | Bosque |
| Mountains | Montañas | Lava | Lava |
| Floor | Suelo | Wall | Muro |
| Void | Vacío | Chest | Cofre |
| Horse | Caballo | Frigate | Fragata |
| Whirlpool | Remolino | Moon Gate | Puerta lunar |
| Force Field | **?** Cerco mágico | Shrine | Santuario |
| Magic / Fire (fields) | Magia / Fuego | Dungeon / Towne / Castle | Mazmorra / Villa / Castillo |

Decision (terrain, all at once or by row):

### Weapons and armour (the party panel's line: 15; shop lists)

| English | Proposal | English | Proposal |
|---|---|---|---|
| Hand | Mano | Dagger | Daga |
| Mace | Maza | Sling | Honda |
| Axe | Hacha | Bow | Arco |
| Sword | Espada | 2-H-Swd | Mandoble |
| +2 Axe / Bow / Swd | +2 Hacha / Arco / Esp. | +4 Axe / Bow / Swd | +4 Hacha / Arco / Esp. |
| Gloves | Guanteletes | Exotic | Exótica / Exótico |
| Skin | Piel | Cloth | Paño |
| Leather | Cuero | Chain | Malla |
| Plate | Placas | +2 Chain / Plate | +2 Malla / Placas |

Decision (weapons and armour):

### Spells: kept (REPOND, MITTAR, LORUM...), as you decided.

---

## 5. Words the game checks (Other, Yell, the "Add word" cheat)

The game compares what is chosen or typed with English words. The port **shows the Spanish and gives the game the
English**:
- From the pad, Other offers a list of the words learnt. It is shown in Spanish, and choosing one gives the game
  the English word.
- Typed (the on-screen keyboard, the "Add word" cheat, a USB keyboard), the Spanish word is turned back into English
  before the game sees it. The English word also still works.

The input allows **8 letters**, and the townsfolk who teach a word must say the same Spanish word in their lines
(e.g. `<DIG> UP EXOTICS` becomes `<CAVAR> POR LO EXÓTICO`).

| English | Proposal | Decision |
|---|---|---|
| SEARCH | BUSCAR | ok |
| BRIBE | SOBORNAR (8) | ok |
| PRAY | REZAR | ok |
| INSERT | INSERTAR (8) | ok |
| DIG | CAVAR | ok |
| SCREAM | GRITAR | ok |
| EVOCARE | EVOCARE (Latin: keep) | ok |
| PAXUM | PAXUM (keep) | ok |

The mapping is wired in already (`words` in `es.json`) and works as soon as these are approved.

---

## 6. Layout cases found, and how the draft solves them

| English | First try | Problem | Draft now |
|---|---|---|---|
| Auto combat: On | Lid por sí sola: Sí | 19 > 18 | Combate Auto. |
| FX level: 100% | Nivel de efectos: 100% | 22 > 18 | Efectos: 100% |
| Music level: 100% | Nivel de música: 100% | 21 > 18 | Música: 100% |
| Done (2 chosen) | Fecho (2 escogidos) | 19 > 18 | Listo (2 elegidos) |
| Quit (no save) | Salir (sin guardar) | 19 > 18 | Salir sin guardar |
| Quit & save... | Salir e guardar... | wraps at 16 | Guardando... |
| BOMB TRAP! | TRAMPA DE PÓLVORA! | wraps | TRAMPA EXPLOSIVA! |
| Mount horse! | Montar a caballo! | wraps | A caballo! |
| CALM WINDS (10) | VIENTO EN CALMA | 15 > 10 | AIRE QUEDO |

**Still open:**
- **6.1 Character creation** shows one centred line that grows as you choose: `Entry 5: Ava  Female  Elf
  Fighter`. With the longest choices (a 13-letter name, Illusionist) it already runs past the 38 columns in English.
  - Proposal: drop the word *Entry* in Spanish: `5: Ava  Hembra  Elfo  Guerrero`. That's 6 columns shorter than the
    English.
      - Ok! Remove "entry"
  - Also: is *Hembra / Varón* right for Female / Male? *Mujer / Hombre* is the alternative.
      - Correction. Use Mujer / Hombre.
  
- **6.2 The roster** (`1. Tatiana       Thief       #2`) has a fixed class column of 11. *Ilusionista* (11) fits;
  nothing longer may be used for a class.
    - Ok.
- **6.3 The dungeon's secret writing** is painted into the baked art at build time. Its Spanish would be baked the
  same way (the baker already reads the message table), so it's no runtime cost. These are the 24 riddle lines:
  translate them, or keep them English as "ancient writing"?
    - Correction. Translate them. Please translate and bake those 24 riddle lines into the Spanish assets. Those hints are crucial for solving the game, so keeping them in English as "ancient runes" would hurt accessibility.
- **6.4 The help pages** describe the controls in English key names (D-pad, A, B, START). They stay as button names
  with Spanish around them ("A: menú, e escoger").
    - Ok.
- **6.5 The title** keeps "(C) 1983-2014 Lord British & LairWare" as it is.
    - Ok.

---

## 7. Sample of the draft for tone (all in `es.json`)

| English | Spanish |
|---|---|
| Journey onward / Organize a party / Settings / Quit | Proseguir jornada / Organizar el grupo / Ajustes / Salir. |
| FROM THE DEPTHS OF HELL... / ...HE COMES FOR VENGEANCE! | DE LOS ABISMOS DEL INFIERNO... / ...VIENE A TOMAR VENGANZA! |
| Choose Thine Adventure! | Escoged vuestra aventura! |
| Transact (talk) / Cast spell / Wear armour / Fire cannons | Tratar (hablar) / Lanzar hechizo / Armadura / Disparar cañones |
| Negate time / Peer at gem / View map | Detener el tiempo / Mirar la gema / Ver el mapa. |
| Exchanged! / Trap evaded! / Watch out! | Intercambiado! / Trampa burlada! / Guardaos! |
| SEARCH, AND YE SHALL FIND! | BUSCAD, Y HALLARÉIS! |
| ENTER... IF YOU DARE! | ENTRAD... SI OSÁIS! |
| PHANTOM FIGHTER: THE FOOD SUCKS!! | GUERRERO FANTASMA: SOLO SERVÍS BAZOFIA!! |
| Ambrosia, ever heard of it? (pub) | Ambrosia, oísteis hablar de ella? |
| Thank you, kindly! (pub) | Muchas mercedes, buen amigo! |
| New to Sosaria? See Tips, in the Pause menu. | Nuevo en Sosaria? Ved los Consejos en el menú de pausa. |

---

## 8. What happens next

1. You answer parts 2 to 6 here.
2. I apply them and translate in batches, each checked with `i18ncheck.py` and the Castilian test run:
   1. the remaining UI (creation, shops, prompts);
   2. the message table and its composed lines;
   3. the 136 townsfolk lines, the pub and Radrion's rhyme, keeping the taught words;
   4. the help, tips and journal;
   5. the cards.
3. A second review file then lists only what is left uncertain.
