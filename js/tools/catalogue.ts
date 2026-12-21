// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * catalogue.ts: every English string the screen can show, in one file, for the Castilian translation (Phase 6):
 *
 *   static     upstream's data (resources.json: Messages, MoreMessages, the towns' talk decoded as the game decodes
 *              it, Pub, the sage's rhyme, monster/class/race/item/spell names), its text-bearing modules (help
 *              pages, tips, command menus, cheats) and a scan of the string literals in its game/ and the port's
 *              screen (what the game prints, labels, hints, titles, the journal's sentences)
 *   runtime    what i18n.ts logged with --i18n-harvest while the test scripts played in Castilian mode with no
 *              Spanish yet: the strings as the screen really receives them (whole message lines, menus, cards)
 *
 * Each entry: id, kind (msg, ui, reply, hint, card, help, tip, journal, name, class, race, item, spell, src...), the
 * room it has on the screen (columns; 0 when it is wrapped and unknown), the English, where it came from, and a
 * status: "translate", "keep" (proper names, spells), "review" (names the user decides on: monsters, classes,
 * races, items), "skip" (bytes past a talk table's strings that decode as junk) or "piece" (a message printed only
 * as part of a line, which the screen asks for whole).
 *
 *   node build/catalogue.mjs PUBLIC_DIR UPSTREAM_SRC PORT_DIR HARVEST_DIR OUT_FILE
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resourcesFromBundle } from '../../third_party/ultima3/web/src/data/resources.ts';
import { speech } from '../../third_party/ultima3/web/src/game/talk.ts';
import { helpPages, PAGE_WIDTH } from '../../third_party/ultima3/web/src/ui/help.ts';
import { TIPS, TIPS_NUDGE } from '../../third_party/ultima3/web/src/game/tips.ts';
import { COMMAND_MENUS } from '../../third_party/ultima3/web/src/ui/menus.ts';
import { CHEATS } from '../../third_party/ultima3/web/src/game/cheats.ts';

const [publicDir, srcDir, portDir, harvestDir, outFile] = process.argv.slice(2);

interface Entry {
  id: string;
  kind: string;
  room: number;
  en: string;
  sources: string[];
  status: 'translate' | 'keep' | 'review' | 'skip' | 'piece';
}
const entries = new Map<string, Entry>();
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const PARAGRAPH = new Set(['reply', 'help', 'tip', 'journal', 'card', 'text', 'hint', 'page', 'ending']);

function add(kind: string, en: string, room: number, source: string, id = '', status: Entry['status'] = 'translate'): void {
  const text = PARAGRAPH.has(kind) ? norm(en) : en.replace(/\n+$/, '');
  if (!/[A-Za-z]{2}/.test(text)) return;
  const key = text;
  const had = entries.get(key);
  if (had) {
    if (!had.sources.includes(source)) had.sources.push(source);
    if (!had.id && id) had.id = id;
    if (had.status === 'translate' && status !== 'translate') had.status = status;
    if (!had.room && room) had.room = room;
    return;
  }
  entries.set(key, { id, kind, room, en: text, sources: [source], status });
}

// --- upstream's data -----------------------------------------------------------------------------------------------
const bundle = JSON.parse(readFileSync(`${publicDir}/data/resources.json`, 'utf8'));
const res = resourcesFromBundle(bundle);
const S = res.strings as Record<string, string[]>;
const NAMES = new Set([...S.Female, ...S.Male, ...S.Intersex]);
const PLACES = new Set<string>([
  ...Object.values(bundle.talk as Record<string, { name: string }>).map((t) => t.name),
  'Sosaria', 'Ambrosia', 'Exodus', 'EXODUS', 'Lord British', 'Britain', 'Trammel', 'Felucca', 'Time Lord',
  'Dawn', 'Yew', 'Moon', 'Grey', 'Devil Guard', 'Montor', 'Death Gulch', 'Fawn', 'Perinia', 'Doom', 'Mines of Morinia',
  'Dardin\'s Pit', 'Fires of Hell', 'Snake', 'SOSARIA', 'ULTIMA', 'LairWare',
]);
const SPELLS = new Set(S.Spells);

// Messages that only ever print as a piece of a line ("Enter " + "dungeon!", "Plr-" + "2" + "-HIT!"): the lines they make
// are what the screen asks for (patterns in es.json); the testers' names (the secret writing) stay as they are
const PIECES = new Set([34, 35, 36, 37, 47, 49, 50, 52, 78, 83, 131, 134, 135, 141, 142, 143, 145, 148, 149, 226, 227, 242]);
const CREDITS = new Set([1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 13, 14, 15, 16, 18, 19, 21]);
S.Messages.forEach((m, i) => {
  const status = SPELLS.has(m.trim()) || CREDITS.has(i + 1) ? 'keep' : PIECES.has(i + 1) ? 'piece' : 'translate';
  add('msg', m, 16, 'resources.Messages', `msg.${i + 1}`, status);
});
// the wind and the dungeon's heading: 10 columns; "HEAD-" and the headings are pieces of one label
S.MoreMessages.forEach((m, i) => add('ui', m, i >= 42 && i <= 52 ? 10 : 38, 'resources.MoreMessages', `more.${i}`, i >= 48 && i <= 52 ? 'piece' : 'translate'));
S.Pub.forEach((m, i) => add('reply', m, 16, 'resources.Pub', `pub.${i}`));
S.Radrion.forEach((m, i) => add('reply', m, 16, 'resources.Radrion', `rhyme.${i}`));
S.Tiles.forEach((m, i) => add('name', m, 16, 'resources.Tiles', `tile.${i}`, 'review'));
S.TilesPlural.forEach((m, i) => add('name', m, 16, 'resources.TilesPlural', `tiles.${i}`, 'review'));
S.Classes.forEach((m, i) => add('class', m, 11, 'resources.Classes', `class.${i}`, 'review'));
S.Races.forEach((m, i) => add('race', m, 6, 'resources.Races', `race.${i}`, 'review'));
S.WeaponsArmour.forEach((m, i) => add('item', m, 15, 'resources.WeaponsArmour', `item.${i}`, 'review'));
S.Spells.forEach((m, i) => add('spell', m, 16, 'resources.Spells', `spell.${i}`, 'keep'));
for (const [mapKey, t] of Object.entries(bundle.talk as Record<string, { name: string }>)) {
  const data = res.talk.get(Number(mapKey));
  if (!data) continue;
  for (let person = 0; person < 64; person++) {
    const s = speech(data, person);
    // Past a table's real strings its bytes decode as junk (code, Exodus' castle): the talk is capitals and marks
    if (s) add('reply', s, 16, `talk: ${t.name}`, `talk.${mapKey}.${person}`, /[a-z~@[\]{}%^_|\\]/.test(s) ? 'skip' : 'translate');
  }
}

// --- upstream's text-bearing modules ---------------------------------------------------------------------------------
for (const mode of ['controller', 'keyboard'] as const) {
  for (const [p, page] of helpPages(mode, 'Standard').entries()) {
    add('ui', page.title, PAGE_WIDTH, `help (${mode})`, `help.${mode}.${p}`);
    for (let i = 0; i < page.lines.length; ) {
      if (!page.lines[i].trim()) {
        i++;
        continue;
      }
      let j = i;
      while (j < page.lines.length && page.lines[j].trim()) j++;
      add('help', page.lines.slice(i, j).join(' '), PAGE_WIDTH, `help (${mode}): ${page.title}`);
      i = j;
    }
  }
}
TIPS.forEach((t, i) => {
  add('ui', t.topic, PAGE_WIDTH, 'tips', `tip.${i}`);
  t.text.forEach((p, k) => add('tip', p, PAGE_WIDTH, `tips: ${t.topic}`, `tip.${i}.${k}`));
});
add('reply', TIPS_NUDGE, 16, 'tips', 'tip.nudge');
for (const [scope, options] of Object.entries(COMMAND_MENUS)) {
  for (const o of options) {
    add('ui', o.label, 18, `command menu (${scope})`, `cmd.${scope}.${o.key}`);
    if (o.hint) add('hint', o.hint, 76, `command menu (${scope}): ${o.label}`);
  }
}
CHEATS.forEach((c) => add('ui', c.label, 34, 'cheats', `cheat.${c.key}`)); // a placed menu: up to 38 wide

// --- string literals in upstream's game/ and the port's screen ------------------------------------------------------
const LITERAL = /'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|"((?:[^"\\\n]|\\.)*)"/g;
const SKIP = /^(#[0-9a-f]{3,8}|[a-z]+[A-Z][A-Za-z]*|[a-z_]+|\.\.?\/.*|.*\.(ts|png|wav|mov|json)|[A-Z_]+)$/;
function scan(file: string, label: string, kindOf: (line: string) => string | null): void {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, n) => {
    const code = line.replace(/\/\/.*$/, '');
    if (/^\s*(\*|\/\*|import )/.test(code)) return;
    const kind = kindOf(code);
    if (!kind) return;
    for (const m of code.matchAll(LITERAL)) {
      const s = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\n/g, '\n').replace(/\\'/g, "'");
      if (!/[A-Za-z]{2}/.test(s) || SKIP.test(s.trim()) || s.includes('${') && !/[A-Za-z]{3}/.test(s.replace(/\$\{[^}]*\}/g, ''))) continue;
      add(kind, s, 0, `${label}:${n + 1}`);
    }
  });
}
const TEXTY = /\b(print|printWrapped|printMessage|centreText|textAt|prompt|cardWrap|cardRow|borderPrompt|drawPage|runMenu|chooseOption|chooseFromList|label|hint|title|topic|detail|text|note|lines?)\b/;
for (const f of readdirSync(`${srcDir}/game`).filter((f) => f.endsWith('.ts'))) {
  const kindOf =
    f === 'journal.ts'
      ? (l: string) => (/'|`|"/.test(l) ? 'journal' : null)
      : (l: string) => (TEXTY.test(l) || (f === 'spells.ts' && /\b(name|does):/.test(l)) ? 'src' : null); // spells: SPELL_INFO
  scan(`${srcDir}/game/${f}`, `game/${f}`, kindOf);
}
scan(`${srcDir}/ui/menus.ts`, 'ui/menus.ts', (l) => (TEXTY.test(l) ? 'src' : null));
scan(`${portDir}/js/u3/nativeIO.ts`, 'u3/nativeIO.ts', (l) => (TEXTY.test(l) || /drawText|'up\/down'|Cancel|hint/.test(l) ? 'src' : null));

// --- what the screen received (the runtime harvest) -----------------------------------------------------------------
let harvested = 0;
for (const f of readdirSync(harvestDir).filter((f) => f.endsWith('.log'))) {
  for (const line of readFileSync(`${harvestDir}/${f}`, 'utf8').split('\n')) {
    if (!line.startsWith('i18n-missing\t')) continue;
    const [, kind, room, json] = line.split('\t');
    add(kind, JSON.parse(json), Number(room), `screen (${f.replace('.log', '')} script)`);
    harvested++;
  }
}

// --- proper names stay: a string that is only a name or a place, or a name list's word --------------------------------
for (const e of entries.values()) {
  const words = e.en.replace(/[^A-Za-z' ]/g, ' ').trim();
  if (NAMES.has(e.en.trim()) || PLACES.has(e.en.trim()) || PLACES.has(words) || SPELLS.has(e.en.trim())) e.status = 'keep';
}

const ORDER = ['ui', 'hint', 'msg', 'src', 'reply', 'card', 'help', 'tip', 'journal', 'name', 'class', 'race', 'item', 'spell'];
const list = [...entries.values()].sort((a, b) => {
  const ka = ORDER.indexOf(a.kind) < 0 ? 99 : ORDER.indexOf(a.kind);
  const kb = ORDER.indexOf(b.kind) < 0 ? 99 : ORDER.indexOf(b.kind);
  return ka - kb || a.id.localeCompare(b.id, 'en', { numeric: true }) || a.en.localeCompare(b.en);
});
list.forEach((e, i) => {
  if (!e.id) e.id = `${e.kind}.${i}`;
});
writeFileSync(outFile, JSON.stringify({ about: 'Every English string the u3 screen can show (js/tools/catalogue.ts). Generated: do not edit.', count: list.length, entries: list }, null, 1) + '\n');
const by = (k: keyof Entry) => list.reduce<Record<string, number>>((o, e) => ((o[String(e[k])] = (o[String(e[k])] ?? 0) + 1), o), {});
const chars = list.filter((e) => e.status === 'translate' || e.status === 'review').reduce((n, e) => n + e.en.length, 0);
console.log(`catalogue: ${list.length} strings (${harvested} harvest lines), ${chars} characters to translate`);
console.log('  by kind', JSON.stringify(by('kind')));
console.log('  by status', JSON.stringify(by('status')));
