// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * native.ts: the u3 host's `__native` calls, typed (see host/u3.c). Coordinates: `text` and `piece` take cells
 * (40 x 24), everything else pixels of the 640 x 384 screen (16 to a cell). Colours are 0xRRGGBB numbers.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const __native: any;

export interface Native {
  log(s: string): void;
  now(): number;
  readonly args: string[];
  readonly headless: boolean;
  /** Where shot() writes (the host's --shots). */
  readonly shotsDir: string;
  readData(name: string): string;
  readFile(path: string): string;
  storageGet(key: string): string | null;
  storageSet(key: string, value: string): boolean;
  storageRemove(key: string): void;
  quit(code?: number): void;
  fill(px: number, py: number, w: number, h: number, rgb?: number): void;
  invert(px: number, py: number, w: number, h: number): void;
  blend(px: number, py: number, w: number, h: number, rgb: number, alpha: number): void;
  text(cx: number, cy: number, s: string, fg?: number, bg?: number): void;
  glyph32(px: number, py: number, ch: number, fg?: number, bg?: number): void;
  piece(column: number, row: number, cx: number, cy: number): void;
  picture(file: string, px: number, py: number, w: number, h: number): boolean;
  /** UI sheet piece at a pixel position. */
  piecePx(column: number, row: number, px: number, py: number): void;
  /**
   * Tile sheet cell (column * 16 + row) at pixel (px, py), `size` square (32, 16, or a few pixels as its average colour);
   * flags TILE_*; scroll in the sheet's pixels; letter: a char code for the test text grid (0 for none).
   */
  tile(cell: number, px: number, py: number, size: number, flags?: number, scroll?: number, letter?: number, height?: number): void;
  /** Load another tile set, by its file stem ("Macintosh BW"); false if it cannot, and the one in use stays. */
  tileSet(stem: string): boolean;
  /** The loaded sheet's own pixels per tile: what scroll offsets count in (64 for Standard, 16 for PC EGA). */
  tileSource(): number;
  /** A sprite made from the screen's pixels in that rectangle. */
  spriteCapture(id: number, px: number, py: number, w: number, h: number): void;
  /** An antialiased disc (width 0) or ring (line width, centred on the circle). */
  circle(cx: number, cy: number, radius: number, width: number, rgb: number): void;
  /** The frame's [light, dark] edge colours (upstream's chrome()). */
  chrome(): [number, number];
  /** The first-person dungeon (host/raster.c): composed at 600x512, kept at 300x256, shown anywhere. */
  dngBegin(): boolean;
  dngPiece(sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number, masked: number): void;
  /** A doorway filled with `rgb`, its edges stroked in `line` when given (a painted style's outline). */
  dngQuad(x1: number, y1a: number, y1b: number, x2: number, y2a: number, y2b: number, rgb: number, line?: number): void;
  dngFill(x: number, y: number, w: number, h: number, rgb: number): void;
  dngSecret(k: number): void;
  dngDim(alpha: number): void;
  dngFinish(): void;
  dngShow(px: number, py: number, w: number, h: number): void;
  defineSprite(id: number, w: number, h: number, rgba: Uint8Array): void;
  sprite(id: number, px: number, py: number): void;
  /** A rounded ring `thick` pixels wide inside (x, y, w, h), clipped to (cx, cy, cw, ch). */
  ring(x: number, y: number, w: number, h: number, thick: number, radius: number, rgb: number, cx: number, cy: number, cw: number, ch: number): void;
  save(px: number, py: number, w: number, h: number): number;
  restore(id: number): void;
  pad(): number;
  shot(name: string): boolean;
  grid(): string;
  /** The letters shown inverted (the cursor bar), each row's run separated by '|'. */
  inverse(): string;
  mem(): { rss: number; hwm: number; heap: number; writes: number };
  /** Sound (host/audio.c, through webaudio.ts). The output's rate. */
  readonly audioRate: number;
  /** A data file's bytes, or null. */
  readDataBuffer(name: string): ArrayBuffer | null;
  /** A new AudioContext's clock, or -1. */
  audioContext(): number;
  audioTime(ctx: number): number;
  audioSuspend(ctx: number, suspended: boolean): void;
  /** A PCM WAV decoded: [buffer, seconds], or null. */
  audioDecode(data: ArrayBuffer): [number, number] | null;
  /** A gain node others feed: a bus with its value. */
  audioBus(ctx: number, value: number): number;
  /** kind 0 setValueAtTime, 1 linearRampToValueAtTime, 2 cancelScheduledValues (value unused). */
  audioParam(bus: number, kind: number, value: number, time: number): void;
  audioParamValue(bus: number): number;
  /** A voice: source a buffer, or -1 - wave (sine, square, sawtooth, triangle); events are (kind, value, time) triples. */
  audioStart(ctx: number, source: number, rate: number, when: number, stop: number, gain: number, events: number[], bus: number): number;
  audioStop(voice: number, when: number): void;
  audioEnded(): number[] | null;
}

export const N: Native = __native;

export const TILE_MASKED = 1;
export const TILE_FLIP = 2;
export const TILE_GREEN = 4;

/** Pixels per cell. */
export const CELL = 16;

const colours = new Map<string, number>();
/** A CSS colour ('#4f4', '#40ff40', 'rgb(1,2,3)') as 0xRRGGBB; white for anything else. */
export function rgb(css: string | undefined): number {
  if (!css) return 0xffffff;
  let c = colours.get(css);
  if (c !== undefined) return c;
  const s = css.trim();
  let m: RegExpMatchArray | null;
  if (/^#[0-9a-f]{6}$/i.test(s)) c = parseInt(s.slice(1), 16);
  else if (/^#[0-9a-f]{3}$/i.test(s)) c = parseInt(s[1] + s[1] + s[2] + s[2] + s[3] + s[3], 16);
  else if ((m = s.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/))) c = (Number(m[1]) << 16) | (Number(m[2]) << 8) | Number(m[3]);
  else c = 0xffffff;
  colours.set(css, c);
  return c;
}
