#!/usr/bin/env python3
"""Render Vicar's app icons (scripts/desktop-icon/vicar.svg: a clerical collar
in a V on a brass tile) as PNGs for Android and iOS, with nothing but the standard library.

    python3 tool/icons.py      (from app/)
"""
import math
import os
import struct
import zlib

# scripts/desktop-icon/vicar.svg in its 512-unit box: the tile (x, y, size,
# corner radius) with its gradient, the edge below it, and the shapes on it
# (color, polygon, how far its round joins reach out).
TILE = (32, 28, 448, 104)
TOP, BOTTOM = (0xEC, 0xB9, 0x55), (0xD3, 0x94, 0x2F)
EDGE, EDGE_DOWN = (0x96, 0x64, 0x1A), 10
RIM, RIM_ALPHA = 6, 0.22
SHAPES = [
    ((0x1B, 0x17, 0x12), [(94, 138), (178, 138), (256, 318), (256, 392), (226, 392)], 10),
    ((0x3A, 0x30, 0x24), [(418, 138), (334, 138), (256, 318), (256, 392), (286, 392)], 10),
    ((0x1B, 0x17, 0x12), [(256, 296), (236, 290), (236, 402), (256, 402)], 0),
    ((0xFF, 0xFA, 0xF0), [(222, 138), (290, 138), (268, 206), (244, 206)], 10),
]


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def in_shape(px, py, points, reach):
    inside = False
    for (ax, ay), (bx, by) in zip(points, points[1:] + points[:1]):
        if reach and seg_dist(px, py, ax, ay, bx, by) <= reach:
            return True
        if (ay > py) != (by > py) and px < (bx - ax) * (py - ay) / (by - ay) + ax:
            inside = not inside
    return inside


def tile_dist(px, py):
    # Signed distance to the tile (negative inside).
    x, y, size, radius = TILE
    qx = abs(px - x - size / 2) - (size / 2 - radius)
    qy = abs(py - y - size / 2) - (size / 2 - radius)
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - radius


def color_at(px, py, full):
    """The icon's color there, or None outside. full: the tile fills everything."""
    for color, points, reach in reversed(SHAPES):
        if in_shape(px, py, points, reach):
            return color
    d = -1e9 if full else tile_dist(px, py)
    if d > 0:
        return EDGE if tile_dist(px, py - EDGE_DOWN) <= 0 else None
    t = max(0.0, min(1.0, (py - TILE[1]) / TILE[2]))
    c = [TOP[k] + (BOTTOM[k] - TOP[k]) * t for k in range(3)]
    if d > -RIM:
        c = [v + (255 - v) * RIM_ALPHA for v in c]
    return c


def alike(a, b):
    """The same color but for the gradient within one pixel."""
    return a is b or bool(a and b) and max(abs(p - q) for p, q in zip(a, b)) < 4


def render(n, full=False):
    """n×n pixels. full: a square without corners or edge (iOS rounds icons itself)."""
    x0, y0, size = TILE[:3] if full else (0, 0, 512)
    step = size / n
    sub = 4  # supersampling per axis
    rows = []
    for y in range(n):
        row = bytearray([0])
        for x in range(n):
            def at(i, j):
                return color_at(x0 + (x + (i + 0.5) / sub) * step, y0 + (y + (j + 0.5) / sub) * step, full)
            # Only a pixel on an edge needs every sample.
            ends = [at(0, 0), at(sub - 1, 0), at(0, sub - 1), at(sub - 1, sub - 1)]
            if all(alike(c, ends[0]) for c in ends):
                hits = ends if ends[0] else []
                of = 4
            else:
                hits = [c for c in (at(i, j) for j in range(sub) for i in range(sub)) if c]
                of = sub * sub
            if hits:
                row += bytes(round(sum(c[k] for c in hits) / len(hits)) for k in range(3))
                row.append(round(255 * len(hits) / of))
            else:
                row += bytes(4)
        rows.append(bytes(row))
    return png(n, n, b''.join(rows), alpha=not full)


def png(w, h, raw_rgba, alpha=True):
    if not alpha:
        # Drop the alpha channel (iOS rejects icons with one).
        out = bytearray()
        stride = 1 + w * 4
        for y in range(h):
            line = raw_rgba[y * stride:(y + 1) * stride]
            out.append(0)
            for x in range(w):
                out += line[1 + x * 4:1 + x * 4 + 3]
        raw, color = bytes(out), 2
    else:
        raw, color = raw_rgba, 6

    def chunk(kind, data):
        c = struct.pack('>I', len(data)) + kind + data
        return c + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, color, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    app = os.path.dirname(here)
    res = os.path.join(app, 'android/app/src/main/res')
    for name, n in [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96), ('xxhdpi', 144), ('xxxhdpi', 192)]:
        with open(os.path.join(res, f'mipmap-{name}/ic_launcher.png'), 'wb') as f:
            f.write(render(n))
    ios = os.path.join(app, 'ios/Runner/Assets.xcassets/AppIcon.appiconset')
    import json
    with open(os.path.join(ios, 'Contents.json')) as f:
        images = json.load(f)['images']
    done = {}
    for img in images:
        n = round(float(img['size'].split('x')[0]) * int(img['scale'][0]))
        name = img['filename']
        if name in done:
            continue
        done[name] = True
        with open(os.path.join(ios, name), 'wb') as f:
            f.write(render(n, full=True))
    print('icons written')


if __name__ == '__main__':
    main()
