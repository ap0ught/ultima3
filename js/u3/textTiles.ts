// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * textTiles.ts: how the text-mode map (Phase 1) shows each tile of upstream's sheet: one big letter in a colour.
 * Indices are the tile sheet's (a shape >> 1; game/tiles.ts). Phase 2 draws the real tiles instead.
 */
import { Shape } from '../../third_party/ultima3/web/src/game/tiles.ts';

const TERRAIN = 0x5070a0;
const PLACE = 0xffe040;
const FOLK = 0x60e0ff;
const FOE = 0xff5050;
const THING = 0xe0a040;

/** [letter, colour] by tile index 0..63 (the map values' own tiles). */
const BASE: [string, number][] = [
  ['~', 0x3060ff], // 0 water
  ['.', 0x30a030], // 1 grass
  [':', 0x80b030], // 2 brush
  ['&', 0x20c040], // 3 forest
  ['^', 0xa0a0a0], // 4 mountains
  ['D', PLACE], // 5 dungeon
  ['T', PLACE], // 6 town
  ['C', PLACE], // 7 castle
  ['.', 0x606060], // 8 floor
  ['$', 0xffd000], // 9 chest
  ['h', THING], // 10 horse
  ['F', 0xffffff], // 11 frigate
  ['@', 0x40c0ff], // 12 whirlpool
  ['S', FOE], // 13 serpent
  ['M', FOE], // 14 man-o-war
  ['P', FOE], // 15 pirate ship
  ['m', FOLK], // 16 merchant
  ['j', FOLK], // 17 jester
  ['g', FOLK], // 18 guard
  ['L', 0xff60ff], // 19 Lord British
  ['f', 0xffa060], // 20 fighter
  ['c', 0xffa060], // 21 cleric
  ['w', 0xffa060], // 22 wizard
  ['t', 0xffa060], // 23 thief
  ['o', FOE], // 24 orc
  ['z', FOE], // 25 skeleton
  ['G', FOE], // 26 giant
  ['d', FOE], // 27 daemon
  ['p', FOE], // 28 pincher
  ['W', FOE], // 29 dragon
  ['B', FOE], // 30 balron
  ['E', 0xff2020], // 31 Exodus
  ['#', 0xff40ff], // 32 force field
  ['=', 0xff6020], // 33 lava
  ['O', 0x80ffff], // 34 moongate
  ['#', 0x909090], // 35 wall
  [' ', 0], // 36 void
  ['#', 0x909090], // 37 wall
];
const SNAKE: [string, number] = ['s', 0x40e040];

/** Monster families for the variant rows (79..98): orc's goblin and troll, and so on. */
const VARIANT_FAMILY = ['t', 'o', 'z', 'G', 'd', 'p', 'W', 'B', 'E'];

/** The letter and colour that stand for a shape (the viewport's base or overlay). */
export function tileText(shape: number): [string, number] {
  if (shape === Shape.Door) return ['+', THING];
  const t = shape >> 1;
  if (t < BASE.length) return BASE[t];
  if (t >= 38 && t <= 57) return [String.fromCharCode(65 + t - 38), 0xffffff]; // sign letters A..T
  if (t === 58 || t === 59) return SNAKE;
  if (t === 60 || t === 61) return ['*', t === 61 ? 0xff8020 : 0x80c0ff]; // magic ball, fire ball
  if (t === 62) return ['A', 0xffffff]; // shrine
  if (t === 63) return ['@', 0xffffff]; // the party marker
  if (t >= 64 && t <= 78) return ['@', 0xffffff]; // the party's figures (class tiles)
  if (t >= 79) return [VARIANT_FAMILY[Math.min(VARIANT_FAMILY.length - 1, Math.floor((t - 79) / 2))], FOE];
  return ['?', TERRAIN];
}
