// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * i18ncheck.ts: the Castilian tables (i18n/es.json) checked through the port's own i18n.ts, as the screen asks it:
 *
 *   coverage   every catalogue string to translate (i18n/catalogue.json) asked for as its kind reaches the screen: a
 *              label, a message line (or a print of several lines, as a paragraph first), a paragraph (a reply, a
 *              help/tip/journal paragraph, a card's sentence); what has no Spanish is listed
 *   composed   lines the game builds from pieces (combat, Ztats, shops, the roster, creation, the journal's rows and
 *              sentences, cards), made here the way upstream makes them, through the patterns
 *   signs      the towns' floor-tile signs: Spanish for each line, in the sheet's 20 letters and the line's room, the
 *              doors as they were
 *   room       each Spanish string against the columns it has: a label its room, a message line 16 (only a word
 *              longer than that cannot be wrapped), a line an entry breaks itself 16 in the message area or 20 on a
 *              page; the menu-titled ones (18) and the panel's (15)
 *
 * Prints a Markdown report (the composed lines in full, for reading); exit code 1 if anything is missing or overflows.
 *   node build/i18ncheck.mjs CATALOGUE
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';

const logged: string[] = [];
(globalThis as any).__native = { args: ['--i18n-harvest'], log: (s: string) => logged.push(s) };
(globalThis as any).localStorage = { getItem: () => 'es', setItem: () => undefined };
const i18n = await import('../u3/i18n.ts');
const { cardRow } = await import('../../third_party/ultima3/web/src/game/cards.ts');

const [catalogueFile] = process.argv.slice(2);
const entries: { id: string; kind: string; room: number; en: string; status: string }[] = JSON.parse(readFileSync(catalogueFile, 'utf8')).entries;

const over: string[] = [];
const MESSAGE = 16;
const PAGE = 20;
const width = (s: string) => [...s].length;
const flag = (where: string, en: string, es: string, cols: number) =>
  over.push(`| ${where} | ${en.replace(/\n/g, ' ')} | ${es} | ${width(es)} | ${cols} |`);
/** A label: the whole of it in its columns. */
function room(where: string, en: string, es: string, cols: number): void {
  if (width(es) > cols) flag(where, en, es, cols);
}
/** Text the screen wraps (a message line, a paragraph): the lines an entry breaks itself must fit; otherwise only a
 * word longer than the width cannot. */
function wrapped(where: string, en: string, es: string, cols: number): void {
  if (es.includes('\n')) for (const line of es.split('\n')) room(where, en, line, cols);
  else for (const w of es.split(' ')) room(where, en, w, cols);
}
const messageLine = (en: string, es: string) => wrapped('msg', en, es, MESSAGE);

// --- coverage: every catalogue string as its kind reaches the screen -------------------------------------------
const PAGE_KINDS = new Set(['help', 'tip', 'journal', 'card', 'text', 'page']);
let asked = 0;
for (const e of entries) {
  if (e.status !== 'translate' && e.status !== 'review') continue; // keep, skip, piece
  if (e.en.includes('${')) continue; // a template: its lines are made below (composed)
  if (/^(Pub|Radrion|LB|LCB|Yew|shrine):|#\d$/.test(e.en)) continue; // the journal's ids, never shown
  asked++;
  const en = e.en;
  if (e.kind === 'msg') {
    // as print() asks: a print of more than one line as a paragraph first, else line by line
    const t = en.split('\n').filter((l) => l.trim()).length > 1 ? i18n.text(en, 'reply', MESSAGE) : null;
    if (t !== null) wrapped('text', en, t, MESSAGE);
    else
      for (const line of en.split('\n').filter((l) => l.trim())) {
        const m = i18n.msg(line.trimStart());
        if (m !== null) messageLine(line, m);
      }
  } else if (e.kind === 'reply') {
    const t = i18n.text(en, 'reply', MESSAGE);
    if (t !== null) wrapped('reply', en, t, MESSAGE);
  } else if (e.kind === 'journal' && !en.includes(' ')) {
    if (i18n.forms(en).length === 1) i18n.ui(en, PAGE); // a word on a row (a card's name, "Love"), or a sentence
  } else if (PAGE_KINDS.has(e.kind)) {
    const t = i18n.text(en, e.kind, PAGE);
    if (t !== null) wrapped(e.kind, en, t, PAGE);
  } else if (e.kind === 'hint') {
    const t = i18n.text(en, 'hint', 76);
    if (t !== null) wrapped('hint', en, t, 38);
  } else if (e.kind === 'src') {
    // a literal in the code: a label, a line or a paragraph, whichever it is (unlogged), else missing
    if (i18n.forms(en).length === 1 && i18n.forms(en.trim()).length === 1) logged.push(`i18n-missing\tsrc\t0\t${JSON.stringify(en)}`);
  } else {
    // a label: ui, name, class, race, item, spell; a room smaller than the English is no room it really has (the
    // harvest's guess for a menu): such a label may take a placed menu's 34
    const t = i18n.ui(en, e.room);
    const cols = e.kind === 'class' ? 11 : e.kind === 'item' ? 15 : e.kind === 'race' ? 6 : width(en) > e.room ? 34 : e.room;
    if (cols && t !== en) room(e.kind, en, t, cols);
  }
}

// --- the help pages: 19 rows each, laid out again in Castilian (nativeIO.ts drawPage with i18n.page); Standard's,
// and every other set's (the status page tells the state by letter there) ------------------------------------------
const { helpPages, PAGE_ROWS, TILE_SETS } = await import('../../third_party/ultima3/web/src/ui/help.ts');
for (const mode of ['controller', 'keyboard'] as const)
  for (const p of [...helpPages(mode, 'Standard'), ...helpPages(mode, 'Lairware')]) {
    const lines = i18n.page(p.lines, PAGE);
    if (lines.length > PAGE_ROWS) over.push(`| help page | ${p.title} | ${lines.length} rows | ${lines.length} | ${PAGE_ROWS} |`);
  }

// --- composed: lines upstream builds from pieces, made the same way ------------------------------------------------
const res = JSON.parse(readFileSync('third_party/ultima3/web/public/data/resources.json', 'utf8')).strings;
const composed: [string, string, string, number][] = []; // where, English, Spanish, room
const say = (where: string, en: string, cols: number, as: 'ui' | 'msg' | 'text' = 'msg') => {
  const t = as === 'ui' ? i18n.ui(en, cols) : as === 'msg' ? i18n.msg(en) : i18n.text(en, 'card', cols);
  if (t !== null) composed.push([where, en, t, cols]);
};
const pad = (v: number, w: number) => String(v).padStart(w, '0');
// combat and the field
for (const n of ['HIT!', 'Missed!', 'PILFERED!', 'POISONED!']) say('combat', `Plr-2-${n}`, MESSAGE);
for (const w of res.WeaponsArmour.slice(0, 16)) say('combat', `${w} attack`, MESSAGE);
for (const d of ['North', 'South', 'East', 'West']) ['Dir-', 'Attack-', 'Look-'].forEach((p) => say('field', p + d, MESSAGE));
for (const m of res.TilesPlural.slice(13, 31).concat(res.TilesPlural.slice(63))) if (m.length > 1) say('combat', `->${m}`, MESSAGE);
for (const m of res.Tiles.slice(0, 13)) say('look', `->${m}`, MESSAGE);
say('combat', 'KILLED! Exp.+15', MESSAGE);
say('combat', '----PLAYER-3----', MESSAGE);
say('field', 'GOLD+45', MESSAGE);
say('field', 'and a Dagger', MESSAGE);
say('field', '1234 Moves', MESSAGE);
say('field', 'Volume ON!', MESSAGE);
say('field', 'X-it WHAT?', MESSAGE);
for (const w of ['Dagger', 'Bow', 'Exotic', '+2 Plate']) say('field', `${w} Ready`, MESSAGE);
// Ztats
for (const r of res.Races) for (const c of res.Classes) if (`${r} ${c}`.length <= 16) say('ztats', `${r} ${c}`, MESSAGE);
for (const l of ['STR', 'DEX', 'INT', 'WIS']) say('ztats', `${l}...${pad(13, 2)}`, MESSAGE);
for (const l of ['H.P...', 'H.M...', 'EXP...']) say('ztats', `${l}${pad(150, 4)}`, MESSAGE);
for (const l of ['GEMS..', 'KEYS..', 'POWD..', 'TRCH..']) say('ztats', `${l}${pad(3, 2)}`, MESSAGE);
for (const w of res.WeaponsArmour.slice(0, 16)) say('ztats', `WEAPON:${w}`, MESSAGE);
for (const w of res.WeaponsArmour.slice(16, 24)) say('ztats', `ARMOUR:${w}`, MESSAGE);
for (let x = 1; x < 24; x++) if (x !== 16) say('ztats', `${pad(2, 2)}-${res.WeaponsArmour[x]}-(${String.fromCharCode(65 + (x % 16))})`, MESSAGE);
// shops: the price list (shops.ts priceList) and the Buy menu
for (const [base, price, last] of [[0, 24, 15], [16, 40, 7]] as const)
  for (let i = 1; i < last; i++) {
    let name = res.WeaponsArmour[base + i];
    if (!name.endsWith('s') && name.length < 7) name += 's';
    const label = `${String.fromCharCode(64 + i)}:${name}`;
    const gp = `${res.WeaponsArmour[price + i]}gp`;
    say('shop list', label + gp.padStart(16 - label.length), MESSAGE);
    say('shop menu', `${String.fromCharCode(65 + i)} ${res.WeaponsArmour[base + i]} ${res.WeaponsArmour[price + i]}gp`, 18, 'ui');
  }
say('shop', 'Readied: +4 Swd', MESSAGE);
say('shop', 'Worn: +2 Plate', MESSAGE);
say('shop', '4-Horses cost,', MESSAGE);
say('shop', '800gp. will you', MESSAGE);
say('shop', '2 to plr-', MESSAGE);
// the roster, creation (menu.ts)
for (const c of res.Classes) say('roster', `12. ${'Tatiana'.padEnd(13)} ${c.padEnd(11)} #2`, 38, 'ui');
say('creation', 'Entry 5: Ava  Female  Elf  Illusionist', 38, 'ui');
say('creation', 'STR 13  DEX 13  INT 12  WIS 12', 38, 'ui');
say('creation', 'Max STR 75 DEX 99 INT 75 WIS 50', 76, 'text');
// cards (cards.ts gearCard, spells.ts spellOption)
for (const [l, v] of [['Damage', '+3'], ['Damage', 'same'], ['Reach', 'afar'], ['Foes hit', '34%'], ['Price', '1050gp'], ['In pack', '3'], ['Cost', '15'], ['Mana', '20']])
  say('card', cardRow(l, v), 15, 'ui');
say('card', 'vs 2-H-Swd', 15, 'ui');
for (const c of ['Illusionist', 'Alchemist']) for (const v of ['ready', 'wear']) say('card', `${/^[AEIOU]/.test(c) ? 'An' : 'A'} ${c} cannot ${v} it`, 15, 'text');
// the journal's rows (journal.ts row) and sentences
const row = (name: string, right: string) => name.slice(0, PAGE - right.length - 1).padEnd(PAGE - right.length) + right;
for (const [n, r] of [['Main quest', '2/9'], ['Mark of Kings', '1/4'], ['The four cards', '2/4'], ["Cards' order", 'done'], ['Pub rumours', '3/9'], ['Magic Armour', 'done'], ['Strength', 'seen'], ['Wisdom', 'Death'], ['Moongates', '3/8'], ['Death Gulch', 'seen']])
  say('journal row', row(n, r), PAGE, 'ui');
// the places' names where the room is tight: journal rows, cards' titles (15), page titles (20), the bottom border (10)
const PLACES = ['Perinian Depths', "Dardin's Pit", 'Morinia', 'Fires of Hell', 'Doom', 'Clues', 'Time Awaits', 'Lord British', 'Britain', 'Moon', 'Yew', 'East Montor', 'West Montor', 'Grey', 'Dawn', 'Devil Guard', 'Fawn', 'Death Gulch'];
for (const n of PLACES) {
  for (const r of ['2/2', '7/7', 'seen']) say('journal row', row(n, r), PAGE, 'ui');
  say('card title', n, 15, 'ui');
  say('page title', n, PAGE, 'ui');
}
for (const n of ['Lord British Castle', 'Exodus Castle', 'Dungeon Fires of Hell', 'Dungeon Perinian Depths']) say('map page', n, 15 * 3, 'ui');
say('map page', 'Perinian Depths, level 3', 15 * 2, 'ui');
for (const h of ['HEAD-North', 'HEAD--East', 'HEAD-South', 'HEAD--West', 'NORTH WIND', 'EAST  WIND', 'SOUTH WIND', 'WEST  WIND', 'CALM WINDS']) say('border', h, 10, 'ui');
say('field', 'and a +2 Swd', MESSAGE);
say('journal', 'Death Gulch: EXODUS IS FOUR AS ONE!', PAGE, 'text');
for (const s of [
  'Perinian Depths, level 1: <INSERT> CARDS INTO EXODUS!',
  'Moon: SEEK YE, THE SHRINES OF TRUTH',
  'A pub: Dawn, the city of myths & magic!',
  'The circle of light: YELL \'EVOCARE\'',
  'In the circle of light: YELL \'EVOCARE\'',
  'Entered. 2 of its 4 clues found.',
  'Entered. Found here: the Mark of Kings and the Mark of Fire. More lies within.',
  'Entered. Found here: the Time Lord.',
  'Entered. Gold offered here raises Strength. The Card of Love: held by Ava, Norric.',
  'Entered. Gold offered here raises Wisdom. Its card is not yet found.',
  'Held by Ava. Lord British raises no one past level 5 without it.',
  'Held by no one. Each member needs it to cross lava.',
  'Held: Love, Sol. All four are set in Exodus\' castle.',
  'Exotic weapons 2, armour 0, in the pack or in use.',
  'The mark: Ava. The word: not known.',
  'Every pub tells the same nine, picked by what the drink costs. 3 of 9 heard.',
  'The Prophet of Life sells his rhyme a verse at a time, by the hundred gold offered. 4 of 9 heard.',
  'The lost land. 2 of its four shrines\' cards held.',
  'Come out of 3 of 8. One gate stands at a time, by the left moon; step in, and the right moon picks where you come out.',
  'Stand in the shrine: Other, SEARCH for the Card of Moons. Offer gold there to raise Intelligence.',
])
  say('journal', s, PAGE, 'text');
// the map page, help titles, context commands, settings
for (const s of ['Shrine of Strength', 'Keys 2/5', 'Controller 1/2', 'Status 2/2', 'Cast (Light)', 'Attack (Bow)', 'Auto combat: On', 'FX level: 70%', 'Sound FX: Lairware', 'Done (3 chosen)', '7. (empty)', 'Use "Faelan"', 'Terminate Ava?'])
  say('labels', s, 18, 'ui');
// the journal's paragraphs are laid out with their breaks made spaces (nativeIO.ts flat); the map page wraps its labels
for (const [where, en, t, cols] of composed) {
  if (where === 'journal') wrapped(where, en, t.replace(/\s*\n\s*/g, ' '), cols);
  else if (cols === MESSAGE || where === 'card' || where === 'map page' || en.startsWith('Shrine of')) wrapped(where, en, t, cols);
  else room(where, en, t, cols);
}

// --- the words Other takes: shown in Spanish, given back in English, typed either way ------------------------------
for (const w of ['SEARCH', 'BRIBE', 'PRAY', 'INSERT', 'DIG', 'SCREAM', 'EVOCARE', 'PAXUM']) {
  const shown = i18n.shownWord(w);
  if (i18n.gameWord(shown) !== w || i18n.gameWord(shown.toLowerCase()) !== w || i18n.gameWord(w) !== w || shown.length > 8)
    over.push(`| word | ${w} | ${shown} | ${shown.length} | 8 |`);
}

// --- the Tiles list (nativeIO.ts chooseTiles): the menu's title and its twelve names, in a menu over the map
for (const label of ['Visuals', 'Tiles', ...TILE_SETS]) {
  const t = i18n.ui(label, 18);
  composed.push(['menu', label, t, 18]);
  room('menu', label, t, 18);
}

// --- the towns' floor-tile signs (signs.ts): each line has Spanish the sheet's 20 letters can write, in its room; every
// I is drawn as it is in English (a door stays a door, a letter a letter), and no new one can be walked into from the
// side (commands.ts move: an I so reached is a door)
const signs = await import('../u3/signs.ts');
const maps: Record<string, { name: string; data: string }> = JSON.parse(readFileSync('third_party/ultima3/web/public/data/resources.json', 'utf8')).maps;
const signRows: [string, string, string][] = [];
for (const id of signs.SIGN_MAPS) {
  const { name, data } = maps[id];
  const raw = Buffer.from(data, 'base64');
  const size = raw[0];
  const en = Uint8Array.from(raw.subarray(1));
  const es = en.slice();
  for (const l of signs.signLines(en, size)) {
    const t = i18n.sign(name, l.text);
    const cells = t === null ? null : signs.signTiles(t, l.room);
    signRows.push([name, l.text, t ?? '']);
    if (t === null) over.push(`| sign | ${name}: ${l.text} | (none) | | ${l.room} |`);
    else if (!cells) over.push(`| sign | ${name}: ${l.text} | ${t} | ${t.length} | ${l.room}, letters ${signs.GLYPHS} |`);
    else es.set(cells, l.y * size + l.x);
  }
  const sideways = (tiles: Uint8Array, x: number, y: number) =>
    tiles[y * size + x] === 0xb8 && [-1, 1].some((dx) => { const v = tiles[y * size + x + dx]; return v !== 0x8c && v !== 0x94 && !(v >= 0x98 && v <= 0xe4); });
  for (let y = 1; y < size - 1; y++)
    for (let x = 1; x < size - 1; x++) {
      if (signs.drawnAsDoor(en, size, x, y) !== signs.drawnAsDoor(es, size, x, y))
        over.push(`| sign | ${name}: the I at ${x},${y} | drawn as ${signs.drawnAsDoor(es, size, x, y) ? 'a door' : 'a letter'} | | |`);
      if (sideways(es, x, y) && !sideways(en, x, y)) over.push(`| sign | ${name}: the I at ${x},${y} | a door from the side | | |`);
    }
}

// --- report ---------------------------------------------------------------------------------------------------------
const missing = [...new Set(logged.filter((l) => l.startsWith('i18n-missing')).map((l) => l.split('\t').slice(1).join('\t')))];
console.log(`Asked for ${asked} catalogue strings, ${composed.length} composed lines and ${signRows.length} sign lines.\n`);
console.log(`### No Spanish (${missing.length})\n`);
for (const m of missing) console.log(`- ${m}`);
console.log(`\n### Too long for their room (${over.length})\n`);
if (over.length) console.log('| Where | English | Spanish | Length | Room |\n|---|---|---|---|---|\n' + over.join('\n'));
console.log('\n### Composed lines\n\n| Where | English | Spanish |\n|---|---|---|');
for (const [where, en, t] of composed) console.log(`| ${where} | ${en} | ${t.replace(/\n/g, ' / ')} |`);
console.log('\n### Sign lines\n\n| Town | English | Spanish |\n|---|---|---|');
for (const [town, en, t] of signRows) console.log(`| ${town} | ${en} | ${t} |`);
process.exit(missing.length || over.length ? 1 : 0);
