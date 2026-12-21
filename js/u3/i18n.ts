// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * i18n.ts: the port's Castilian (castellano antiguo), on the presentation layer only. The game, its data and its
 * saves stay English: the screen (nativeIO.ts) asks here for what it is about to lay out, just before it does, so
 * the layout (menu widths, wrapping, cards, pages) is the Spanish text's own.
 *
 * The tables are i18n/es.json, keyed by the English as it reaches the screen:
 *   ui        whole labels: menu items and titles, hints, prompts, page titles and footers, panel words
 *   msg       message-area lines and fragments (a line without its newline; a fragment as it stood when the game
 *             waited, e.g. "Attack-")
 *   text      paragraphs, keyed with their line breaks and runs of spaces made one space: a person's reply, a
 *             rhyme, a help, tip or journal paragraph, a card
 *   names     the game's own nouns (monsters, terrain, classes, races, weapons and armour), wherever they show:
 *             a label, a message line, a card's title, a pattern's capture
 *   patterns  [regex, replacement] tried after an exact miss; $1 puts a capture as it is, %1 puts it translated
 *             (a message word, a label or a name: "HIT!", a monster); either may end in <N (padded to N columns,
 *             for tables like the roster) or >N (right-aligned in N); a tab fills the line to the room it has
 *             (16 in the message area, 15 on a card: a price list's right column). Multi-line entries may hold
 *             line breaks: they are kept when the text is laid out again
 *   words     the words the game checks typed or chosen (Other, Yell, cheats): Spanish shown, English given back
 *   short     a Spanish name too long for the room it has (a journal row, a card's title, a page title) -> its short
 *             form there ("Profundidades de Perinia" -> "Perinia", as upstream's journal says "Morinia")
 *   keep      strings that reach the screen and stay as they are (proper names: Sosaria, the copyright line), so the
 *             harvest does not list them
 *   signs     the towns' floor-tile signs, by town (as resources.json names it) and line as it shows: the 20 letters
 *             of the sign tiles only, within the line's room (signs.ts)
 *
 * Proper names (people, places, towns) are never in the tables, so they pass through. Spanish opening marks (¡ ¿)
 * are not used, by design (the RAE brought them in in 1754), and are dropped from any entry.
 *
 * With `--i18n-harvest` every English string that reaches the screen with no Spanish is logged once
 * ("i18n-missing", its kind, the room it has, the string as JSON): js/tools/catalogue.ts gathers them.
 */
import { N } from './native.ts';
import es from '../../i18n/es.json';

export type Language = 'en' | 'es';
export const LANGUAGES: Language[] = ['en', 'es'];
/** Each language named in itself, for the setting. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', es: 'Castellano' };

const KEY = 'u3.language';

interface Tables {
  ui: Record<string, string>;
  msg: Record<string, string>;
  text: Record<string, string>;
  names: Record<string, string>;
  patterns: [string, string][];
  words: Record<string, string>;
  keep: string[];
  short: Record<string, string>;
  signs: Record<string, Record<string, string>>;
}

const clean = (s: string) => s.replace(/[¡¿]/g, '');
const table = (o: Record<string, string> | undefined) => new Map(Object.entries(o ?? {}).map(([k, v]) => [k, clean(v)]));
const raw = es as unknown as Partial<Tables>;
const UI = table(raw.ui);
const MSG = table(raw.msg);
const TEXT = table(raw.text);
const NAMES = table(raw.names);
const SHORT = table(raw.short);
const WORDS = table(raw.words);
const KEEP = new Set(raw.keep ?? []);
const SIGNS = new Map(Object.entries(raw.signs ?? {}).map(([town, lines]) => [town, table(lines)]));
const UNWORDS = new Map([...WORDS].map(([en, s]) => [s.toUpperCase(), en]));
const PATTERNS = (raw.patterns ?? []).map(([re, to]) => [new RegExp(re), clean(to)] as const);

let lang: Language = localStorage.getItem(KEY) === 'es' ? 'es' : 'en';
const harvest = N.args.includes('--i18n-harvest');
const missing = new Set<string>();

export function language(): Language {
  return lang;
}
const listeners: (() => void)[] = [];
export function setLanguage(l: Language): void {
  lang = l;
  localStorage.setItem(KEY, l);
  for (const f of listeners) f();
}
/** Call f after each switch (what is not asked for as it is laid out: the towns' signs). */
export function onLanguage(f: () => void): void {
  listeners.push(f);
}
/** A town's sign line in the language (signs.ts), or null to leave it as it is. */
export function sign(town: string, line: string): string | null {
  return translating() ? (SIGNS.get(town)?.get(line) ?? null) : null;
}
/** Whether anything is translated (English: every call below gives its text back as it came). */
export function translating(): boolean {
  return lang !== 'en';
}

/** Labels already given in Spanish: a screen path that asks twice (a title placed again) gets them back as they are. */
const given = new Set<string>();

/** A string with no Spanish: logged once when harvesting, unless it has nothing to translate (numbers, marks), is
 * kept on purpose (a proper name), or is Spanish already. */
function miss(kind: string, s: string, room: number): void {
  if (!harvest || !/[A-Za-z]{2}/.test(s) || KEEP.has(s) || given.has(s)) return;
  const k = `${kind}\t${s}`;
  if (missing.has(k)) return;
  missing.add(k);
  N.log(`i18n-missing\t${kind}\t${room}\t${JSON.stringify(s)}`);
}

/** `s` by the first pattern that matches it, laid in `room` columns (a tab fills to it), else null. A tabbed line too
 * long for its room is made again with its names' short forms (a journal row). */
function byPattern(s: string, room = 16, short = false): string | null {
  for (const [re, to] of PATTERNS) {
    const m = re.exec(s);
    if (!m) continue;
    const put = (_: string, k: string, d: string, side: string, n: string) => {
      let v = k === '$' ? (m[+d] ?? '') : word(m[+d] ?? '');
      if (short) v = SHORT.get(v) ?? v;
      return side === '<' ? v.padEnd(+n) : side === '>' ? v.padStart(+n) : v;
    };
    const t = (s.slice(0, m.index) + to.replace(/([$%])(\d)(?:([<>])(\d+))?/g, put) + s.slice(m.index + m[0].length)).trimEnd();
    const tab = t.indexOf('\t');
    if (tab >= 0 && t.length - 1 >= room && !short) return byPattern(s, room, true);
    return tab < 0 ? t : t.slice(0, tab) + ' '.repeat(Math.max(1, room - t.length + 1)) + t.slice(tab + 1);
  }
  return null;
}

/**
 * A pattern's capture translated: a name (before a message word: "Fire" is a field there, not the command), a
 * message word, a label, a paragraph, a pattern of its own (a sentence inside a sentence, a price), a list ("A, B and
 * C") word by word; else itself (a person's name, a number), unlogged.
 */
let depth = 0;
function word(s: string): string {
  const t = NAMES.get(s) ?? MSG.get(s) ?? UI.get(s) ?? TEXT.get(s) ?? WORDS.get(s);
  if (t !== undefined || !/[A-Za-z]{2}/.test(s) || depth > 3) return t ?? s;
  depth++;
  try {
    const p = byPattern(s);
    if (p !== null) return p;
    if (/, | and /.test(s)) return s.split(/(, | and )/).map((w, i) => (i % 2 ? (w === ', ' ? w : ' y ') : word(w))).join('');
    return s;
  } finally {
    depth--;
  }
}

/** A label's Spanish, if it has any: its entry, a name, a pattern, or a "Name: value" setting as its two halves. */
function label(core: string, room: number): string | null {
  let t = UI.get(core) ?? NAMES.get(core) ?? WORDS.get(core) ?? byPattern(core, room || 16);
  if (t !== null && room && t.length > room) t = SHORT.get(t) ?? t;
  if (t === null && core.includes(': ')) {
    const at = core.indexOf(': ');
    const [name, value] = [core.slice(0, at), core.slice(at + 2)];
    const tn = UI.get(name);
    if (tn !== undefined) {
      const tv = UI.get(value) ?? NAMES.get(value);
      if (tv === undefined) miss('ui', value, 0); // a setting's value with no Spanish (unless a name, or no word)
      t = `${tn}: ${tv ?? value}`;
    }
  }
  return t;
}

/**
 * A label (menu item or title, hint, prompt, panel word): its entry; else a "Name: value" setting as its two
 * halves; else a pattern; else itself. Leading and trailing spaces stay where they were. `room`: the columns it
 * has, for the harvest.
 */
export function ui(s: string, room = 0): string {
  if (lang === 'en' || !s) return s;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s)!;
  const core = m[2];
  if (!core) return s;
  const t = given.has(core) ? core : label(core, room);
  if (t === null) {
    miss('ui', core, room);
    return s;
  }
  given.add(t);
  return m[1] + t + m[3];
}

/** A message-area line or fragment: its entry, else a name, a label or a one-line paragraph (a townsperson's short
 * reply), else a pattern, else null (logged). */
export function msg(s: string): string | null {
  if (lang === 'en') return s;
  const k = s.trim();
  const t = MSG.get(s) ?? MSG.get(k) ?? NAMES.get(k) ?? UI.get(k) ?? TEXT.get(k) ?? byPattern(s);
  if (t === null || t === undefined) {
    if (!/^[A-Z][a-z]+$/.test(k)) miss('msg', s, 16); // a lone capitalised word: a member's name (Ztats)
    return null;
  }
  return t;
}

/** Text as its paragraph key: line breaks and runs of spaces as one space. */
export function paragraphKey(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** A paragraph: its entry (or a label's, or a pattern), else null (logged with `kind` and `room`). */
export function text(s: string, kind = 'text', room = 0): string | null {
  if (lang === 'en') return s;
  const key = paragraphKey(s);
  if (!key) return s;
  const t = TEXT.get(key) ?? UI.get(key) ?? NAMES.get(key) ?? byPattern(key, room || 16);
  if (t === null) {
    miss(kind, key, room);
    return null;
  }
  return t;
}

/** A paragraph translated or as it is, laid in lines of `width` (upstream's wrapText rule: at spaces, or cut). */
export function wrapped(s: string, width: number, kind = 'text'): string[] {
  const t = text(s, kind, width) ?? paragraphKey(s);
  return wrap(t, width);
}

/** Lines of `width`, cut at spaces (or mid-word, if one is longer); an entry's own line breaks kept, and the leading
 * spaces of a line that has them (centred text). */
export function wrap(s: string, width: number): string[] {
  if (s.includes('\n')) return s.replace(/^\n+|\s+$/g, '').split('\n').flatMap((l) => (l.trim() ? wrapLine(l.trimEnd(), width) : ['']));
  return wrapLine(s.trim(), width);
}

function wrapLine(s: string, width: number): string[] {
  const lines: string[] = [];
  let rest = s;
  while (rest) {
    if (rest.length <= width) {
      lines.push(rest);
      break;
    }
    let cut = rest.lastIndexOf(' ', width);
    if (cut <= 0) cut = width;
    lines.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  return lines;
}

/**
 * Lines as upstream laid them (a help page, the ending): each run of lines between blank ones is tried as one
 * paragraph and laid again in `width`; a run with no entry is tried line by line as labels (a table of keys), and
 * otherwise stays as it was.
 */
export function page(lines: string[], width: number, kind = 'page'): string[] {
  if (lang === 'en') return lines;
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].trim()) {
      out.push(lines[i++]);
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j].trim()) j++;
    const run = lines.slice(i, j);
    const key = paragraphKey(run.join(' '));
    const whole = TEXT.get(key) ?? byPattern(key, width);
    if (whole !== null && whole !== undefined) out.push(...wrap(whole, width));
    else {
      // line by line, as labels; a line with none stays (a member's name on a card), logged if it is more than a word
      for (const l of run) {
        const t = l.trim() ? label(l.trim(), width) : l;
        if (t === null && l.trim().includes(' ')) miss(kind, l.trim(), width);
        out.push(t ?? l);
      }
    }
    i = j;
  }
  return out;
}

/**
 * What `s` may read as on the screen: itself and, translating, its Spanish as a label, a name, a message line or a
 * paragraph (one line of it), unlogged. For the test scripts (script.ts): an English script's `expect` passes on the
 * Castilian screen too.
 */
export function forms(s: string): string[] {
  if (lang === 'en') return [s];
  const found = [label(s.trim(), 0), MSG.get(s) ?? MSG.get(s.trim()), TEXT.get(paragraphKey(s)), WORDS.get(s)];
  // a piece of an entry ("CONFLICT", "HEAD"): every entry it is part of
  if (!found.some(Boolean) && s.trim().length > 2) {
    for (const t of [UI, MSG, NAMES]) for (const [en, es] of t) if (en.includes(s.trim())) found.push(es);
  }
  // and word by word (a row of the roster, "Ava  Fighter  #1": compared with the spaces run together)
  found.push(s.split(/(\s+)/).map((w, i) => (i % 2 ? w : (NAMES.get(w) ?? UI.get(w) ?? MSG.get(w) ?? WORDS.get(w) ?? w))).join(''));
  return [s, ...found.filter((t): t is string => !!t).flatMap((t) => t.split('\n')).map((t) => t.trim()).filter(Boolean)];
}

/** `s` is shown as it is (what the player types): a label asking for it again gets it back untranslated. */
export function asIs(s: string): string {
  given.add(s);
  return s;
}

/** Which band of the baked secret writing (Standard-Secrets.png) shows message `k`: the Castilian ones follow the
 * English (js/tools/prebake.ts). */
export function secretBand(k: number): number {
  return k < 0 || lang === 'en' ? k : k + SECRET_BANDS;
}
export const SECRET_BANDS = 24;

/** A word the game checks, as shown (Spanish where it has one). */
export function shownWord(en: string): string {
  return lang === 'en' ? en : (WORDS.get(en) ?? en);
}
/** A word typed or chosen, as the game checks it: the English for a Spanish word, else as typed. */
export function gameWord(typed: string): string {
  return lang === 'en' ? typed : (UNWORDS.get(typed.toUpperCase()) ?? typed);
}
