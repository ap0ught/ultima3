// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * tiles.ts: upstream's GraphicsSet (ui/graphics.ts) for the u3 host, Phase 2: the same animation state and the same
 * rules for finding a tile, drawing through the host's tile blitter (host/raster.c r_tile) instead of a canvas.
 *
 * Kept as upstream has them: which tiles show their alternate frame (`swapped`), the scroll of water, lava, force
 * fields and moon gates, Exodus' four light panels, and the flag and creature counters that `tick()` advances twelve
 * times a second (`ScrollThings`, `TwiddleFlags`, `AnimateTiles` in the original). The sheet is decoded once by the
 * host, at the map's 32 pixels and the party figures' 16.
 *
 * Any of upstream's twelve sets (`load`): the host reads its sheets; here what upstream decides by the set. Only
 * Standard has class figures (graphics.ts CLASS_FIGURE_SETS); the moons are painted for the sets moonArt.ts has a
 * style for, else they are the UI sheet's third row; the scroll counts in the sheet's own pixels per tile.
 */
import { Shape, CLASS_COUNT, CLASS_FALLBACK_TILE, FIRST_CLASS_TILE, classFallbackTile, isClassTile } from '../../third_party/ultima3/web/src/game/tiles.ts';
import { TILE_COLUMNS, TILE_ROWS, EXODUS_INDEX, EXODUS_PANEL_COLUMN, twiddleFlags, fileStem } from '../../third_party/ultima3/web/src/ui/graphics.ts';
import { MOON_STYLES, moonPixel } from '../../third_party/ultima3/web/src/ui/moonArt.ts';
import { N, CELL, TILE_MASKED, TILE_FLIP, rgb } from './native.ts';
import { tileText } from './textTiles.ts';

const FLAG_SHAPES = [Shape.Castle, Shape.Town, Shape.Frigate];
/** Sprite ids for the sixteen moons (Trammel's eight, then Felucca's). */
const MOON_SPRITE = 0;

export class NativeTiles {
  name = 'Standard';
  hasClassFigures = true;
  /** The sheet's own tile size, in its pixels: what the scroll counts in (Standard's sheet is 768 wide). */
  private sourceTile = 64;
  private swapped = new Uint8Array(TILE_COLUMNS * TILE_ROWS);
  /** Vertical scroll in the sheet's pixels, by shape (water, lava, force field, moon gate). */
  private scroll = new Uint8Array(256);
  /** Whether to put letters in the host's text grid (only the test scripts read it). */
  private readonly letters = N.args.includes('--script');
  private exodusFrame = 0;
  private exodusSkip = 0;
  private twiddle = [3, 2, 1];
  private animPhase = 16;
  private animSkip = 5;
  private moonsMade = false;

  constructor() {
    this.makeMoons(); // at start-up, not in the frame that first shows the game
  }

  /** Switch to the named set (help.ts TILE_SETS); false if the host cannot load it, and the one in use stays. */
  load(name: string): boolean {
    if (name !== this.name && !N.tileSet(fileStem(name))) return false;
    this.name = name;
    this.hasClassFigures = name === 'Standard';
    this.sourceTile = N.tileSource();
    this.scroll.fill(0);
    this.makeMoons();
    return true;
  }

  /** The sheet cell (column * 16 + row) of a tile index, honouring the animation frame. (`GetTileRectForIndex`) */
  private cellOf(index: number, frameOverride?: boolean): number {
    if (index === EXODUS_INDEX) return EXODUS_PANEL_COLUMN * TILE_ROWS + this.exodusFrame;
    if (!this.hasClassFigures && isClassTile(index)) index = classFallbackTile(index);
    const swapped = frameOverride ?? this.swapped[index] === 1;
    return (Math.floor(index / TILE_ROWS) * 2 + (swapped ? 1 : 0)) * TILE_ROWS + (index % TILE_ROWS);
  }

  /** Upstream's drawShape: a shape (tile index * 2, or 0x5D for a door) at pixel (dx, dy), `size` square. */
  drawShape(shape: number, dx: number, dy: number, size: number, opts: { masked?: boolean; flip?: boolean; altFrame?: boolean; flags?: number } = {}): void {
    const cell = shape === Shape.Door ? this.cellOf(Shape.Door >> 1, true) : this.cellOf(shape >> 1, opts.altFrame ? true : undefined);
    const flags = (opts.masked ? TILE_MASKED : 0) | (opts.flip ? TILE_FLIP : 0) | (opts.flags ?? 0);
    // The letter is only for the tests' text grid: what the text-mode map showed for this shape.
    const letter = this.letters && size === 2 * CELL ? tileText(shape)[0].charCodeAt(0) : 0;
    N.tile(cell, dx, dy, size, flags, this.scroll[shape & 255], letter);
  }

  /** A shape as one small square of the map page, w x h pixels: the tile's average colour (the host's few-pixel path). */
  drawSquare(shape: number, dx: number, dy: number, w: number, h: number): void {
    const cell = shape === Shape.Door ? this.cellOf(Shape.Door >> 1, true) : this.cellOf(shape >> 1);
    N.tile(cell, dx, dy, w, 0, 0, 0, h);
  }

  /** A moon's phase (0..7), one cell: painted for the set (moonArt.ts), or the UI sheet's third row. */
  drawMoon(moon: 0 | 1, phase: number, dx: number, dy: number): void {
    if (!MOON_STYLES[this.name]) return N.piecePx(moon * 8 + (phase & 7), 2, dx, dy);
    if (!this.moonsMade) this.makeMoons();
    N.sprite(MOON_SPRITE + moon * 8 + (phase & 7), dx, dy);
  }

  /** The sixteen moons, painted once on the 16-pixel grid moonArt.ts uses, which is the screen's own cell. */
  private makeMoons(): void {
    const style = MOON_STYLES[this.name];
    if (!style) return;
    const rgba = new Uint8Array(CELL * CELL * 4);
    for (let column = 0; column < 16; column++) {
      const lit = rgb(column < 8 ? style.trammel : style.felucca);
      const dark = rgb(style.dark);
      for (let y = 0; y < CELL; y++) {
        for (let x = 0; x < CELL; x++) {
          const on = moonPixel(column & 7, x, y);
          const c = on === null ? 0 : on ? lit : dark; // black off the disc, as the painted strip is
          const i = (y * CELL + x) * 4;
          rgba[i] = (c >> 16) & 255;
          rgba[i + 1] = (c >> 8) & 255;
          rgba[i + 2] = c & 255;
          rgba[i + 3] = 255;
        }
      }
      N.defineSprite(MOON_SPRITE + column, CELL, CELL, rgba);
    }
    this.moonsMade = true;
  }

  /** Upstream's tick(): one idle tick of the tile animations. */
  tick(): void {
    const step = Math.max(1, Math.round(this.sourceTile / 32));
    const scrollBy = (shape: number, amount: number) => {
      this.scroll[shape] = (this.scroll[shape] + amount) % this.sourceTile;
    };
    scrollBy(Shape.ForceField, step * 2);
    scrollBy(Shape.MoonGate, step * 2);
    scrollBy(Shape.Water, step);
    scrollBy(Shape.Lava, step);

    if ((this.exodusSkip ^= 1) === 1) this.exodusFrame = (this.exodusFrame + 3) & 3;

    twiddleFlags(this.twiddle).forEach((flap, i) => {
      if (flap) this.swap(FLAG_SHAPES[i]);
    });

    for (;;) {
      if (--this.animSkip < 1) {
        this.animSkip = 5;
        return;
      }
      if (--this.animPhase < 0) this.animPhase = 19;
      let shape = this.animPhase * 2 + 32;
      if (shape >= 0x44) this.swap(shape - 0x2a);
      if (shape === 0x20) this.swap(Shape.Ranger);
      if (shape === 62) shape = 24;
      if (shape > 62) shape += 64;
      this.swap(shape);
      if (shape >= 0x2e && shape <= 0x3c) {
        const v = ((shape >> 1) - 23) * 2 + 80;
        this.swap(v * 2);
        this.swap((v + 1) * 2);
      }
    }
  }

  private swap(shape: number): void {
    const index = shape >> 1;
    if (index >= this.swapped.length) return;
    this.swapped[index] ^= 1;
    for (let c = 0; c < CLASS_COUNT; c++) if (CLASS_FALLBACK_TILE[c] === index) this.swapped[FIRST_CLASS_TILE + c] ^= 1;
  }
}
