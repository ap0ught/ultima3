#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""
spanishfonts.py: the Castilian letters for the tile sets' fonts, as Standard-Font-Spa.png has them for Standard.

Each of upstream's fonts is 96 glyphs across, white (or a monitor's green) on black. The port's sheet adds twelve
after them, in host/raster.c's order (EXTRA): ÁÉÍÓÚÑáéíóúñ, 108 glyphs of the font's width. Each is drawn from its
plain letter:
  - a small letter takes the accent in the empty rows above it (the í in place of its dot);
  - a capital, which fills the cell's height, first gives up rows it repeats (a stem, a bowl's sides), nearest its
    middle first, so it keeps its shape a little shorter, with the accent above it.
The work is done on the font's own grid: the Apple II fonts are 7x8 drawn two and three times over, so they are
read at 7x8 and drawn back at their size. A font with no lower case (Nintendo's) gets accented capitals in both.

  python3 tools/spanishfonts.py PUBLIC_GRAPHICS_DIR OUT_DIR   (writes OUT_DIR/<Set>-Font-Spa.png for each font)
"""
import json
import sys
from PIL import Image

LETTERS = 'AEIOUNaeioun'
ACUTE = [[0, 1], [1, 0]]
TILDE = [[0, 1, 1, 0, 1], [1, 0, 0, 1, 1]]
TILDE_NARROW = [[0, 1, 0, 1], [1, 0, 1, 0]]


def scale_of(im, gw):
    """The largest k (3, 2) such that the sheet is drawn in k x k blocks; else 1."""
    px = im.load()
    for k in (3, 2):
        if gw % k or im.height % k:
            continue
        if all(px[x, y] == px[x - x % k, y - y % k] for y in range(im.height) for x in range(im.width)):
            return k
    return 1


def accented(rows, ink, blank, base, u):
    """rows: the plain glyph (lists of pixels), on its own grid. Returns the accented one."""
    h, w = len(rows), len(rows[0])
    rows = [list(r) for r in rows]
    lit = lambda r: any(p != blank for p in r)
    if base == 'i':
        # the dot: the lit rows above the first blank row below the top, if the stem goes on under it
        top = next(i for i in range(h) if lit(rows[i]))
        end = top
        while end < h and lit(rows[end]):
            end += 1
        if any(lit(rows[i]) for i in range(end, h)):
            for i in range(top, end):
                rows[i] = [blank] * w
    top = next(i for i in range(h) if lit(rows[i]))
    bottom = max(i for i in range(h) if lit(rows[i]))
    tilde = base in 'Nn'
    tall = 2 * u
    gap = u if top >= tall + u else 0
    need = tall + gap - top
    if need > 0:
        # a capital: drop rows equal to the one above, nearest the middle first, then any, nearest the middle
        mid = (top + bottom) / 2
        drop = sorted((i for i in range(top + 1, bottom + 1) if rows[i] == rows[i - 1]), key=lambda i: abs(i - mid))[:need]
        if len(drop) < need:
            rest = sorted((i for i in range(top + 1, bottom) if i not in drop), key=lambda i: abs(i - mid))
            drop += rest[: need - len(drop)]
        kept = [r for i, r in enumerate(rows) if i not in drop]
        rows = [[blank] * w for _ in range(len(drop))] + kept
        top += len(drop)
    cols = [x for x in range(w) if any(rows[y][x] != blank for y in range(h))]
    centre = (min(cols) + max(cols) + 1) / 2
    shape = ACUTE if not tilde else (TILDE if w >= 5 * u + 1 else TILDE_NARROW)
    sw = len(shape[0]) * u
    x0 = max(0, min(w - sw, round(centre - sw / 2 + (u / 2 if not tilde else 0))))
    y0 = top - gap - tall
    for j, line in enumerate(shape):
        for i, on in enumerate(line):
            if on:
                for yy in range(u):
                    for xx in range(u):
                        rows[y0 + j * u + yy][x0 + i * u + xx] = ink
    return rows


def castilian(im):
    im = im.convert('RGBA')
    gw, gh = im.width // 96, im.height
    k = scale_of(im, gw)
    small = im.resize((im.width // k, gh // k), Image.NEAREST) if k > 1 else im
    sw, sh = gw // k, gh // k
    u = max(1, round(sh / 8))
    px = small.load()
    blank = px[0, 0]
    inks = {}
    for y in range(sh):
        for x in range(small.width):
            if px[x, y] != blank:
                inks[px[x, y]] = inks.get(px[x, y], 0) + 1
    ink = max(inks, key=inks.get)
    out = Image.new('RGBA', (sw * 108, sh), blank)
    out.paste(small, (0, 0))
    o = out.load()
    for n, base in enumerate(LETTERS):
        g = ord(base) - 32
        rows = [[px[g * sw + x, y] for x in range(sw)] for y in range(sh)]
        acc = accented(rows, ink, blank, base, u)
        for y in range(sh):
            for x in range(sw):
                o[(96 + n) * sw + x, y] = acc[y][x]
    return out.resize((gw * 108, gh), Image.NEAREST) if k > 1 else out


def main():
    src, dst = sys.argv[1], sys.argv[2]
    for f in sorted(json.load(open(f'{src}/index.json'))):
        stem, _, rest = f.rpartition('-')
        if not rest.startswith('Font.') or stem == 'Standard':
            continue
        out = castilian(Image.open(f'{src}/{f}'))
        out.save(f'{dst}/{stem}-Font-Spa.png')
        print(f'{stem}-Font-Spa.png {out.width}x{out.height}')


if __name__ == '__main__':
    main()
