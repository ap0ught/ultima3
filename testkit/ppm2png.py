#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""ppm2png.py IN.ppm [OUT.png] [SCALE]: a binary PPM (the u3 host's screen dumps) as a PNG, without PIL."""
import sys, zlib, struct

def read_ppm(path):
    data = open(path, 'rb').read()
    parts, i = [], 0
    while len(parts) < 4:
        while data[i:i+1].isspace(): i += 1
        j = i
        while not data[j:j+1].isspace(): j += 1
        parts.append(data[i:j]); i = j
    return int(parts[1]), int(parts[2]), data[i+1:]

def write_png(path, w, h, rgb, scale=1):
    rows = []
    for y in range(h):
        row = rgb[y*w*3:(y+1)*w*3]
        if scale > 1:
            row = b''.join(row[x*3:x*3+3] * scale for x in range(w))
        rows.extend([b'\0' + row] * scale)
    raw = b''.join(rows)
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w*scale, h*scale, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')
    open(path, 'wb').write(png)

src = sys.argv[1]
out = sys.argv[2] if len(sys.argv) > 2 else src.rsplit('.', 1)[0] + '.png'
w, h, rgb = read_ppm(src)
write_png(out, w, h, rgb, int(sys.argv[3]) if len(sys.argv) > 3 else 1)
