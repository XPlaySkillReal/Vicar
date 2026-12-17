#!/usr/bin/env python3
"""Render Vicar's app icons (web/favicon.svg: a brass V on a dark rounded
square) as PNGs for Android and iOS, with nothing but the standard library.

    python3 tool/icons.py      (from app/)
"""
import math
import os
import struct
import zlib

BG = (0x15, 0x13, 0x0F)
FG = (0xD9, 0xA5, 0x4A)
# The V in the favicon's 32-unit box: polyline and stroke width.
V = [(8, 9), (16, 24), (24, 9)]
STROKE = 3.2


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def rrect_dist(px, py, size, radius):
    # Signed distance to a rounded square [0,size]^2 (negative inside).
    cx = cy = size / 2
    qx = abs(px - cx) - (size / 2 - radius)
    qy = abs(py - cy) - (size / 2 - radius)
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - radius


def render(n, rounded, v_scale=1.0):
    """n×n pixels. rounded: corner radius of the background in favicon units, or None
    for a full square (iOS rounds icons itself). v_scale shrinks the V around the centre."""
    s = n / 32
    rows = []
    sub = 4  # supersampling per axis
    for y in range(n):
        row = bytearray([0])
        for x in range(n):
            cov_bg = cov_v = 0
            for j in range(sub):
                for i in range(sub):
                    px = (x + (i + 0.5) / sub) / s
                    py = (y + (j + 0.5) / sub) / s
                    inside_bg = rounded is None or rrect_dist(px, py, 32, rounded) <= 0
                    if not inside_bg:
                        continue
                    cov_bg += 1
                    qx = 16 + (px - 16) / v_scale
                    qy = 16 + (py - 16) / v_scale
                    d = min(seg_dist(qx, qy, *V[0], *V[1]), seg_dist(qx, qy, *V[1], *V[2]))
                    if d <= STROKE / 2:
                        cov_v += 1
            total = sub * sub
            a_bg = cov_bg / total
            a_v = cov_v / total
            if a_bg == 0:
                row += bytes((0, 0, 0, 0))
                continue
            f = a_v / a_bg
            r, g, b = (round(BG[k] * (1 - f) + FG[k] * f) for k in range(3))
            row += bytes((r, g, b, round(255 * a_bg)))
        rows.append(bytes(row))
    return png(n, n, b''.join(rows), alpha=rounded is not None)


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
            f.write(render(n, rounded=7, v_scale=0.92))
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
            f.write(render(n, rounded=None, v_scale=0.85))
    print('icons written')


if __name__ == '__main__':
    main()
