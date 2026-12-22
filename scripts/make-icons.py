#!/usr/bin/env python3
# Copyright 2026 Andrew Brook
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
"""Draw the app's icons from one description, with the standard library only.

The mark: a white cloud with the sun behind it on a sky-blue field, and three
bars under the cloud that read as rain and as a voice level meter, since the
app answers weather questions by voice. The blues are the app's own (its
theme color lies between them).

Writes into public/, which the build copies to the site's root:
  favicon.svg            vector, for browsers that take one
  favicon.ico            16, 32 and 48 px, for the rest and for /favicon.ico
  apple-touch-icon.png   180 px, square and opaque (iOS rounds the corners)

Run `python3 scripts/make-icons.py` after changing the shapes below and commit
the outputs. tests/icons.test.ts checks that the files are what they claim.
"""
import math
import struct
import sys
import zlib
from pathlib import Path

GRID = 64.0  # the design grid; every shape below is in these units

SKY_TOP = (0x38, 0xBD, 0xF8)     # sky-400
SKY_BOTTOM = (0x02, 0x84, 0xC7)  # sky-600
SUN = (0xFD, 0xE0, 0x47)         # yellow-300
WHITE = (0xFF, 0xFF, 0xFF)

CORNER = 14.0                    # radius of the rounded field
SUN_AT = (44.0, 20.0, 10.0)      # cx, cy, r
CLOUD_CIRCLES = [(21.0, 31.5, 8.5), (32.0, 25.5, 11.5), (43.5, 32.0, 8.0)]
CLOUD_BASE = (21.0, 30.0, 43.5, 40.0)        # x0, y0, x1, y1: joins the outer circles, whose lowest points it shares
BARS = [(22.5, 45.5, 6.5), (32.0, 45.5, 11.0), (41.5, 45.5, 6.5)]  # cx, top, height
BAR_W = 5.0


def sd_circle(x, y, cx, cy, r):
    return math.hypot(x - cx, y - cy) - r


def sd_round_rect(x, y, x0, y0, x1, y1, r):
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    hx, hy = (x1 - x0) / 2 - r, (y1 - y0) / 2 - r
    dx, dy = abs(x - cx) - hx, abs(y - cy) - hy
    return math.hypot(max(dx, 0), max(dy, 0)) + min(max(dx, dy), 0) - r


def color_at(x, y, rounded):
    """The color and alpha at one point of the design grid."""
    if rounded and sd_round_rect(x, y, 0, 0, GRID, GRID, CORNER) > 0:
        return None
    for cx, top, h in BARS:
        if sd_round_rect(x, y, cx - BAR_W / 2, top, cx + BAR_W / 2, top + h, BAR_W / 2) <= 0:
            return WHITE
    x0, y0, x1, y1 = CLOUD_BASE
    if (x0 <= x <= x1 and y0 <= y <= y1) or any(sd_circle(x, y, *c) <= 0 for c in CLOUD_CIRCLES):
        return WHITE
    if sd_circle(x, y, *SUN_AT) <= 0:
        return SUN
    t = min(max(y / GRID, 0), 1)
    return tuple(round(a + (b - a) * t) for a, b in zip(SKY_TOP, SKY_BOTTOM))


def render(size, rounded, samples=4):
    """RGBA rows for a size x size picture, each pixel averaged over samples^2 points."""
    rows = []
    step = GRID / size
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r = g = b = a = 0
            for sy in range(samples):
                for sx in range(samples):
                    c = color_at((px + (sx + 0.5) / samples) * step, (py + (sy + 0.5) / samples) * step, rounded)
                    if c:
                        r += c[0]; g += c[1]; b += c[2]; a += 1
            n = samples * samples
            if a:
                row += bytes((round(r / a), round(g / a), round(b / a), round(255 * a / n)))
            else:
                row += b'\x00\x00\x00\x00'
        rows.append(bytes(row))
    return rows


def png(rows, size, alpha=True):
    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)
    if alpha:
        raw = b''.join(b'\x00' + r for r in rows)
        ctype = 6
    else:
        raw = b''.join(b'\x00' + bytes(v for i, v in enumerate(r) if i % 4 != 3) for r in rows)
        ctype = 2
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, ctype, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def ico(sizes):
    images = [png(render(s, rounded=True), s) for s in sizes]
    out = struct.pack('<HHH', 0, 1, len(images))
    offset = 6 + 16 * len(images)
    for s, data in zip(sizes, images):
        out += struct.pack('<BBBBHHII', s % 256, s % 256, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    return out + b''.join(images)


def svg():
    hexc = lambda c: '#%02x%02x%02x' % c
    cloud = ''.join(f'<circle cx="{cx:g}" cy="{cy:g}" r="{r:g}"/>' for cx, cy, r in CLOUD_CIRCLES)
    x0, y0, x1, y1 = CLOUD_BASE
    cloud += f'<rect x="{x0:g}" y="{y0:g}" width="{x1 - x0:g}" height="{y1 - y0:g}"/>'
    bars = ''.join(f'<rect x="{cx - BAR_W / 2:g}" y="{top:g}" width="{BAR_W:g}" height="{h:g}" rx="{BAR_W / 2:g}"/>'
                   for cx, top, h in BARS)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
        '<title>WeatherBot</title>'
        f'<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">'
        f'<stop offset="0" stop-color="{hexc(SKY_TOP)}"/><stop offset="1" stop-color="{hexc(SKY_BOTTOM)}"/>'
        '</linearGradient></defs>'
        f'<rect width="64" height="64" rx="{CORNER:g}" fill="url(#sky)"/>'
        f'<circle cx="{SUN_AT[0]:g}" cy="{SUN_AT[1]:g}" r="{SUN_AT[2]:g}" fill="{hexc(SUN)}"/>'
        f'<g fill="#fff">{cloud}{bars}</g>'
        '</svg>\n'
    )


def main():
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / 'public'
    out.mkdir(parents=True, exist_ok=True)
    (out / 'favicon.svg').write_text(svg())
    (out / 'favicon.ico').write_bytes(ico([16, 32, 48]))
    (out / 'apple-touch-icon.png').write_bytes(png(render(180, rounded=False), 180, alpha=False))
    for name in ('favicon.svg', 'favicon.ico', 'apple-touch-icon.png'):
        print(f'{name}: {(out / name).stat().st_size} bytes')


if __name__ == '__main__':
    main()
