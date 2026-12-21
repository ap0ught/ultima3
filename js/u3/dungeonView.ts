// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * dungeonView.ts: upstream's DungeonRenderer (ui/dungeonView.ts) for the u3 host: the first-person dungeon view,
 * composed by the host at upstream's 600x512 (host/raster.c r_dng_*) from the tile set's sheet, which upstream paints
 * at run time and the port paints at build time with upstream's own painter (js/tools/prebake.ts; Lairware's is
 * the Mac's photographic sheet).
 *
 * The wall pieces' rectangles come from upstream's exported `sheetRegions()`. The door, chest and ladder tables are
 * private to upstream's module, so they are copied here, unchanged. What the renderer does with them is upstream's,
 * line for line; only the canvas calls became host calls.
 *
 * The composed view is kept by the host: drawn again only when what it shows changes (upstream composes it on every
 * paint, twelve times a second).
 */
import { sheetRegions } from '../../third_party/ultima3/web/src/ui/dungeonView.ts';
import type { DungeonDrawOp } from '../../third_party/ultima3/web/src/game/dungeon.ts';
import { DUNGEON_STYLES, type DungeonStyle } from '../../third_party/ultima3/web/src/ui/dungeonArt.ts';
import { N, rgb } from './native.ts';

// Chest and ladder placement for locations 0..20 (upstream's CH_*).
const CH_L = [112, 0, 264, 56, 131, 226, 0, 75, 207, 272, 66, 103, 141, 188, 226, 28, 75, 113, 179, 216, 254];
const CH_T = [208, 208, 208, 168, 168, 168, 168, 168, 168, 168, 148, 148, 148, 148, 148, 148, 148, 148, 148, 148, 148];
const CH_R = [186, 36, 300, 74, 169, 244, 18, 93, 225, 300, 74, 112, 159, 197, 234, 46, 84, 121, 187, 225, 272];
const CH_B = [240, 240, 240, 184, 184, 184, 184, 184, 184, 184, 156, 156, 156, 156, 156, 156, 156, 156, 156, 156, 156];
const CH_SIDE = [0, 2, 1, 1, 0, 2, 2, 2, 1, 1, 1, 1, 0, 2, 2, 0, 2, 2, 1, 1, 0];
// Door polygons (upstream's DX1, DX2, DY1..DY4).
const DX1 = [
  74, 0, 300, 0, 114, 300, 20, 88, 212, 280, 36, 79, 135, 221, 264, 24, 87, 118, 182, 213, 276, 40, 87, 114, 143, 186, 213, 260, 118, 136,
  164, 182,
];
const DX2 = [
  226, 40, 260, 37, 186, 263, 48, 102, 198, 252, 64, 108, 164, 192, 236, 48, 101, 124, 176, 199, 252, 54, 100, 127, 156, 173, 200, 246, 126,
  140, 160, 174,
];
const DY1 = [
  256, 256, 256, 191, 191, 191, 182, 179, 179, 182, 159, 159, 159, 159, 159, 154, 153, 153, 153, 153, 154, 143, 143, 143, 143, 143, 143,
  143, 140, 138, 138, 140,
];
const DY2 = [
  64, 75, 75, 95, 95, 95, 96, 100, 100, 96, 112, 112, 112, 112, 112, 112, 110, 110, 110, 110, 112, 120, 120, 120, 120, 120, 120, 120, 122,
  124, 124, 122,
];
const DY3 = [
  64, 92, 92, 95, 95, 95, 102, 106, 106, 102, 112, 112, 112, 112, 112, 116, 114, 115, 115, 114, 116, 120, 120, 120, 120, 120, 120, 120, 124,
  126, 126, 124,
];
const DY4 = [
  256, 220, 220, 191, 191, 191, 170, 168, 168, 170, 159, 159, 159, 159, 159, 149, 147, 148, 148, 147, 149, 143, 143, 143, 143, 143, 143,
  143, 137, 134, 134, 137,
];

const REGIONS = sheetRegions();
const WALLS = REGIONS.slice(0, 32);
const piece = (name: string) => REGIONS.find((r) => r.name === name)!;
const CHEST = piece('chest');
const RUNG = piece('ladder rung');
const RAIL = piece('ladder rail');

export class NativeDungeonView {
  /** The tile set's painted style (dungeonArt.ts), for its doorways; null for Lairware's photographic sheet. */
  style: DungeonStyle | null = DUNGEON_STYLES.Standard;

  private last = '';

  /** Compose afresh next time (another tile set's sheet). */
  forget(): void {
    this.last = '';
  }

  /**
   * Compose the view for the draw list, unless it is what was composed last. `torch` below 3 dims it; `secret` is
   * a message's number in the Messages table (its band of the baked writing), or -1. False if the sheet is missing.
   */
  render(ops: DungeonDrawOp[], torch: number, secret: number): boolean {
    const key = `${JSON.stringify(ops)}|${torch < 3}|${secret}`;
    if (key === this.last) return true;
    if (!N.dngBegin()) return false;
    for (const op of ops) {
      switch (op.kind) {
        case 'wall':
          this.wall(op.location);
          break;
        case 'door':
          this.door(op.location);
          break;
        case 'chest':
          this.chest(op.location);
          break;
        case 'ladder':
          this.ladder(op.location, op.down);
          break;
      }
    }
    if (secret >= 0) N.dngSecret(secret);
    if (torch < 3) N.dngDim(Math.round(0.57 * 256));
    N.dngFinish();
    this.last = key;
    return true;
  }

  /** Mirrors `DrawWall()`. */
  private wall(location: number): void {
    if (location > 31) return;
    const r = WALLS[location];
    N.dngPiece(r.sx, r.sy, r.w, r.h, r.dx!, r.dy!, r.w, r.h, r.masked ? 1 : 0);
  }

  /** Mirrors `DrawDoor()`: a black trapezoid in the wall (a painted style may fill and outline it its own way). */
  private door(location: number): void {
    const line = this.style?.doorLine;
    N.dngQuad(DX1[location] * 2, DY1[location] * 2, DY2[location] * 2, DX2[location] * 2, DY3[location] * 2, DY4[location] * 2, rgb(this.style?.doorFill ?? '#000'), line ? rgb(line) : undefined);
  }

  /** Mirrors `DrawChest()`. */
  private chest(location: number): void {
    if (location > 20) return;
    let sx = CHEST.sx;
    let sw = CHEST.w;
    const half = sw / 2;
    if (CH_SIDE[location] === 1) sw -= half;
    if (CH_SIDE[location] === 2) {
      sx += half - 1;
      sw -= half - 1;
    }
    const dx = CH_L[location] * 2;
    const dy = CH_T[location] * 2;
    const dw = (CH_R[location] + 1) * 2 - dx;
    const dh = (CH_B[location] + 1) * 2 - dy;
    N.dngPiece(sx, CHEST.sy, sw, CHEST.h, dx, dy, dw, dh, 0);
  }

  /** Mirrors `DrawLadder()`: rails and a rung drawn from two small textures. */
  private ladder(location: number, down: boolean): void {
    if (location > 20) return;
    const left = CH_L[location] * 2;
    let top = CH_T[location] * 2;
    const right = CH_R[location] * 2;
    let bottom = CH_B[location] * 2;
    top = bottom - (bottom - top) * 1.5;
    let base = bottom;
    if (!down) {
      const swap = 512 - bottom;
      bottom = 512 - top;
      top = swap;
      base = top;
    }
    const side = CH_SIDE[location];
    const height = ((bottom - top) * 1.25 - (bottom - top)) / 2;
    const width = (bottom - top) / 12;
    const rung = (bottom - top) / 2 + top - width / 2;
    let half = left + (right - left) / 2;
    if (side === 1) half = right;
    if (side === 2) half = left;
    // The hole in the floor or ceiling.
    N.dngFill(left - width - 2, base - height, right - left + 2 * width + 4, 2 * height, 0);
    const rail = (x: number) => N.dngPiece(RAIL.sx, RAIL.sy, RAIL.w, RAIL.h, x, top, width, bottom - top, 0);
    const bar = (x1: number, x2: number) => N.dngPiece(RUNG.sx, RUNG.sy, RUNG.w, RUNG.h, x1, rung, x2 - x1, width, 0);
    if (side === 0 || side === 1) {
      rail(left);
      bar(left, half + 1);
    }
    if (side === 0 || side === 2) {
      rail(right - width);
      bar(half, right);
    }
  }
}
