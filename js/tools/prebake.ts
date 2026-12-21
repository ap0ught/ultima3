// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * prebake.ts: the art upstream paints with Canvas 2D at run time, painted once at build time by upstream's own code
 * on Skia (@napi-rs/canvas, the 2D engine Chrome draws with), so the device only copies pixels:
 *
 *   <Set>-DungeonHalf.png       1500x256  a set's first-person dungeon (walls, chest, ladder, corridor) averaged 2:1:
 *                                         what the host composes the half-size view from. Upstream paints it when the
 *                                         set loads, ui/dungeonArt.ts paintDungeonSheet(DUNGEON_STYLES[set], mask)
 *                                         over Standard's mask; Lairware ships its own (the Mac's photographic sheet).
 *                                         PC VGA's style is Standard's, so it has none of its own (the host falls back)
 *   ref/Standard-DungeonShapes.png 3000x512 the full-size sheet, for reference
 *   Standard-DungeonHalfMask.png 1500x256 the mask averaged 2:1 as grey, white opaque (255 where the mask does not
 *                                         reach); apart from the colour, which a premultiplied canvas would lose
 *                                         wherever the mask is clear
 *   Standard-Chart.png          352x352   ui/chart.ts drawChart: Sosaria's chart under the map page, at the u3
 *                                         screen's size (5.5 pixels a square, as screen.ts mapArt asks for 16-pixel cells)
 *   Standard-Secrets.png        600x(80n) dungeonView.ts ShowSecret's writing for each secret message, one 80-pixel
 *                                         band each (the view's rows 242..322), on transparent: row k is Messages[k],
 *                                         row 24 + k the same in Castilian (i18n/es.json, i18n.ts secretBand)
 *
 *   <Set>-Tiles/Font/UI.png,    the tile sets' sheets and pictures that upstream ships as GIF or JPG, as PNG (the
 *   <Set>-Exodus/Fountain/...   host reads PNG), under the set's file stem (graphics.ts fileStem: "Macintosh BW");
 *                               its PNGs are copied as they are (build.sh graphics)
 *
 *   node build/prebake.mjs PUBLIC_DIR OUT_DIR
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { paintDungeonSheet, DUNGEON_STYLES } from '../../third_party/ultima3/web/src/ui/dungeonArt.ts';
import { drawChart } from '../../third_party/ultima3/web/src/ui/chart.ts';
import { isLandValue } from '../../third_party/ultima3/web/src/game/worldMap.ts';
import { MAP_SIDE } from '../../third_party/ultima3/web/src/game/automap.ts';
import { resourcesFromBundle, MapId } from '../../third_party/ultima3/web/src/data/resources.ts';
import { TILE_SETS } from '../../third_party/ultima3/web/src/ui/help.ts';
import { fileStem } from '../../third_party/ultima3/web/src/ui/graphics.ts';
import es from '../../i18n/es.json';

// Skia, from the image's /opt/js (an ES module does not look at NODE_PATH).
const { createCanvas, loadImage } = createRequire('/opt/js/')('@napi-rs/canvas');

// What upstream's painters ask the page for: a canvas element.
(globalThis as any).document = { createElement: () => createCanvas(300, 150) };

const [publicDir, outDir] = process.argv.slice(2);
mkdirSync(`${outDir}/ref`, { recursive: true });
const write = (name: string, canvas: any) => {
  writeFileSync(`${outDir}/${name}`, canvas.toBuffer('image/png'));
  console.log(`prebake: ${name} ${canvas.width}x${canvas.height}`);
};

// The dungeon sheets: each set's, as upstream paints it from the set's style over Standard's mask (Lairware's from its
// file), halved; and the halved mask, which every set shares.
const mask = await loadImage(readFileSync(`${publicDir}/graphics/Standard-DungeonMasks.png`));
const mc = createCanvas(mask.width, mask.height);
mc.getContext('2d').drawImage(mask, 0, 0);
const m = mc.getContext('2d').getImageData(0, 0, mask.width, mask.height).data;
const alphaAt = (x: number, y: number) => (x < mask.width && y < mask.height ? 255 - (m[(y * mask.width + x) * 4] + m[(y * mask.width + x) * 4 + 1] + m[(y * mask.width + x) * 4 + 2]) / 3 : 255);

/** A 3000x512 sheet averaged 2:1, opaque: 2x2 averages of the colour. */
function halved(sheet: any): any {
  const W = sheet.width;
  const H = sheet.height;
  const src = sheet.getContext('2d').getImageData(0, 0, W, H).data;
  const half = createCanvas(W / 2, H / 2);
  const hctx = half.getContext('2d');
  const out = hctx.createImageData(W / 2, H / 2);
  for (let y = 0; y < H / 2; y++) {
    for (let x = 0; x < W / 2; x++) {
      const o = (y * (W / 2) + x) * 4;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += src[((2 * y + (k >> 1)) * W + 2 * x + (k & 1)) * 4 + c];
        out.data[o + c] = Math.round(sum / 4);
      }
      out.data[o + 3] = 255;
    }
  }
  hctx.putImageData(out, 0, 0);
  return half;
}

// The mask averaged 2:1 as grey, white opaque (255 where the mask does not reach).
{
  const W = 3000;
  const H = 512;
  const halfMask = createCanvas(W / 2, H / 2);
  const mctx2 = halfMask.getContext('2d');
  const mout = mctx2.createImageData(W / 2, H / 2);
  for (let y = 0; y < H / 2; y++) {
    for (let x = 0; x < W / 2; x++) {
      const o = (y * (W / 2) + x) * 4;
      let a = 0;
      for (let k = 0; k < 4; k++) a += alphaAt(2 * x + (k & 1), 2 * y + (k >> 1));
      mout.data[o] = mout.data[o + 1] = mout.data[o + 2] = Math.round(a / 4);
      mout.data[o + 3] = 255;
    }
  }
  mctx2.putImageData(mout, 0, 0);
  write('Standard-DungeonHalfMask.png', halfMask);
}

for (const set of TILE_SETS) {
  const style = DUNGEON_STYLES[set];
  let sheet: any = null;
  if (set === 'Lairware') {
    const own = await loadImage(readFileSync(`${publicDir}/graphics/Lairware-DungeonShapes.jpg`));
    sheet = createCanvas(own.width, own.height);
    sheet.getContext('2d').drawImage(own, 0, 0);
  } else if (style && (set === 'Standard' || style !== DUNGEON_STYLES.Standard)) {
    sheet = paintDungeonSheet(style, mask as any) as any;
  }
  if (!sheet) continue;
  if (set === 'Standard') write('ref/Standard-DungeonShapes.png', sheet);
  write(`${fileStem(set)}-DungeonHalf.png`, halved(sheet));
}

// Each set's sheets and pictures that are not PNG, as PNG.
const index = new Set<string>(JSON.parse(readFileSync(`${publicDir}/graphics/index.json`, 'utf8')));
for (const set of TILE_SETS) {
  const stem = fileStem(set);
  for (const part of ['Tiles', 'Font', 'UI', 'Exodus', 'Fountain', 'Rod', 'Shrine', 'TimeLord']) {
    const file = ['png', 'gif', 'jpg'].map((e) => `${stem}-${part}.${e}`).find((f) => index.has(f));
    if (!file || file.endsWith('.png')) continue;
    const img = await loadImage(readFileSync(`${publicDir}/graphics/${file}`));
    const c = createCanvas(img.width, img.height);
    c.getContext('2d').drawImage(img, 0, 0);
    write(`${stem}-${part}.png`, c);
  }
}

// Sosaria's chart, at 5.5 pixels a square (22 cells of 16 pixels over 64 squares).
const resources = resourcesFromBundle(JSON.parse(readFileSync(`${publicDir}/data/resources.json`, 'utf8')));
const sq = (22 * 16) / MAP_SIDE;
const chart = createCanvas(Math.round(sq * MAP_SIDE), Math.round(sq * MAP_SIDE));
const raw = resources.maps.get(MapId.Sosaria);
drawChart(chart.getContext('2d') as any, sq, (x, y) => !!raw && isLandValue(raw[1 + y * MAP_SIDE + x]));
write('Standard-Chart.png', chart);

// The secret writing (dungeonView.ts secret()), for every message a dungeon wall can show (dungeon.ts
// secretMessage: Messages[which - 1], which = dungeon * 3 + 1..3, eight dungeons).
const BAND_TOP = 242;
const BAND = 80;
const count = 8 * 3;
const secrets = createCanvas(600, BAND * count * 2);
const ctx = secrets.getContext('2d');
// The Castilian as the message area would give it (i18n.ts msg): the line's entry, else a name; names of people stay
const castilian = (s: string) => {
  const k = s.replace(/\n+$/, '').trim();
  const t = (es.msg as Record<string, string>)[k] ?? (es.ui as Record<string, string>)[k] ?? k;
  return t.replace(/[¡¿]/g, '');
};
for (let k = 0; k < count * 2; k++) {
  const english = resources.strings.Messages[k % count];
  if (!english) continue;
  const text = k < count ? english : castilian(english);
  ctx.save();
  ctx.translate(0, k * BAND - BAND_TOP);
  ctx.beginPath();
  ctx.rect(0, BAND_TOP, 600, BAND);
  ctx.clip();
  // 48 pixels, upstream's size, unless that is wider than the wall: then as large as fits (a longer Castilian line)
  ctx.font = 'bold 48px sans-serif';
  const wide = ctx.measureText(text).width;
  if (k >= count && wide > 590) ctx.font = `bold ${Math.floor((48 * 590) / wide)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 0.6;
  ctx.fillStyle = '#fff';
  ctx.fillText(text, 301, 283);
  ctx.fillStyle = '#000';
  ctx.fillText(text, 299, 281);
  ctx.fillStyle = '#888';
  ctx.fillText(text, 300, 282);
  ctx.restore();
}
write('Standard-Secrets.png', secrets);
