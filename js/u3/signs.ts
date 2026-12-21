// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * signs.ts: the towns' floor-tile signs (WEAPONS, THE PUB, WELCOME / TO MOON) in the language, on the presentation
 * layer like the rest of i18n.ts.
 *
 * A sign line is a run of letter tiles in a wall row, with the darker wall (Wall2) around and between its words.
 * Letters and Wall2 behave alike: both block, both are a shop counter (commands.ts `counterWithMerchant`), neither
 * blocks sight (viewport.ts `applyLineOfSight`). So a line is rewritten within its run, its words centred, Wall2
 * around and between them, and nothing else about the town changes.
 *
 * The sheet has 20 sign tiles, map values 0x98-0xE4 in steps of 4: A to T, with J, K and Q drawn as U, Y and W
 * (`GLYPHS`). A V is written with the U, as the original does (DEUIL, THIEUES). es.json `signs` holds the Spanish by
 * town (as resources.json names it), then by the line as it shows.
 *
 * Only towns and castles: they are read afresh from the resources each time the party walks in (world.ts
 * `loadMapState`) and never saved, so a save is the same in both languages. On a switch, the town the party stands
 * in has its sign tiles rewritten in place too.
 */
import type { World } from '../../third_party/ultima3/web/src/game/world.ts';
import * as i18n from './i18n.ts';

/** The sign tiles' letters, in map value order. */
export const GLYPHS = 'ABCDEFGHIUYLMNOPWRST';
const LETTER_A = 0x98;
const LETTER_I = 0xb8;
const LETTER_T = 0xe4;
const WALL2 = 0x94;
/** Lord British's castle to Death Gulch. */
export const SIGN_MAPS = [400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411];

const isLetter = (v: number) => v >= LETTER_A && v <= LETTER_T;
const signTile = (v: number) => v === WALL2 || isLetter(v);

export interface SignLine {
  x: number;
  y: number;
  /** Tiles in the run: letters and Wall2. */
  room: number;
  /** The line as it shows, its words one space apart. */
  text: string;
}

/** Whether the I at (x, y) is drawn as a door: viewport.ts `buildViewport`'s rule, which the original map relies on. */
export function drawnAsDoor(tiles: ArrayLike<number>, size: number, x: number, y: number): boolean {
  const at = (i: number, j: number) => tiles[j * size + i];
  if (at(x, y) !== LETTER_I || x <= 0 || x >= size - 1 || y <= 0) return false;
  const text = (v: number) => isLetter(v) && v !== LETTER_I;
  const past = (dx: number) => {
    let i = x + dx;
    while (i > 0 && i < size - 1 && at(i, y) === LETTER_I) i += dx;
    return at(i, y);
  };
  return !text(past(-1)) && !text(past(1)) && !isLetter(at(x, y - 1));
}

/** The sign lines in a map's tiles (size * size, without the resource's size byte). */
export function signLines(tiles: ArrayLike<number>, size: number): SignLine[] {
  const lines: SignLine[] = [];
  const sign = (x: number, y: number) => x >= 0 && x < size && signTile(tiles[y * size + x]) && !drawnAsDoor(tiles, size, x, y);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const v = tiles[y * size + x];
      if (!isLetter(v) || drawnAsDoor(tiles, size, x, y)) continue;
      let a = x;
      while (sign(a - 1, y)) a--;
      let b = x;
      while (sign(b, y)) b++;
      let text = '';
      for (let i = a; i < b; i++) {
        const t = tiles[y * size + i];
        text += isLetter(t) ? GLYPHS[(t - LETTER_A) >> 2] : ' ';
      }
      lines.push({ x: a, y, room: b - a, text: text.trim().replace(/ +/g, ' ') });
      x = b;
    }
  return lines;
}

/** A line's tiles for this text, centred in its room; null if it is too long or has a letter the sheet lacks. */
export function signTiles(text: string, room: number): number[] | null {
  const t = text.toUpperCase().replace(/V/g, 'U');
  if (t.length > room) return null;
  const cells: number[] = new Array(room).fill(WALL2);
  const left = (room - t.length) >> 1;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === ' ') continue;
    const g = GLYPHS.indexOf(t[i]);
    if (g < 0) return null;
    cells[left + i] = LETTER_A + 4 * g;
  }
  return cells;
}

interface SignMap {
  name: string;
  /** The resource as it came (size byte first). */
  english: Uint8Array;
  lines: SignLine[];
}

/** The signs follow the language from now on: in the resources, and in the town the party stands in. */
export function install(world: World, names: Record<number, string>): void {
  const maps = new Map<number, SignMap>();
  for (const id of SIGN_MAPS) {
    const raw = world.resources.maps.get(id);
    if (!raw) continue;
    const english = raw.slice();
    maps.set(id, { name: names[id] ?? '', english, lines: signLines(english.subarray(1), english[0]) });
  }
  const apply = () => {
    for (const [id, m] of maps) {
      const raw = world.resources.maps.get(id)!;
      const size = raw[0];
      raw.set(m.english);
      if (i18n.translating())
        for (const l of m.lines) {
          const es = i18n.sign(m.name, l.text);
          const cells = es === null ? null : signTiles(es, l.room);
          if (cells) raw.set(cells, 1 + l.y * size + l.x);
        }
      const here = world.current;
      if (here.id === id)
        for (const l of m.lines) here.tiles.set(raw.subarray(1 + l.y * size + l.x, 1 + l.y * size + l.x + l.room), l.y * size + l.x);
    }
  };
  apply();
  i18n.onLanguage(apply);
}
