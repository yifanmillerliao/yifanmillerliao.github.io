#!/usr/bin/env python3
"""Build the About page's secret-section band: a pixel sunset that falls into a
night city, with the site's four marks as lit billboards on four roofs.

Deterministic: the same files every run, byte for byte. Needs numpy and Pillow.

Writes, for each scheme (light, dark):
  band-<scheme>.png        the whole band, billboards lit         (W x H art pixels)
  band-<scheme>-off.png    the same, billboards switched off
  sign-<scheme>-<mark>.png the lit billboard and its glow, to lay over the off band
and signs.json with each sprite's box in art pixels.

The page shows these at an integer scale with image-rendering: pixelated.
Row 0 is exactly the page colour of its scheme; the last four rows are exactly
GROUND across every column, the section's own background, so both seams disappear.
"""
import json, math, random, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

W, H = 720, 184
SKY_END = 150
GROUND = "#14112A"
CX = W // 2                      # the four signs sit around the centre

SCHEMES = {
    "light": dict(stops=[(0.00, "#F5F2EC"), (0.09, "#F5E7D8"), (0.20, "#F3CDB2"), (0.32, "#ECA9A5"),
                         (0.44, "#D27D9C"), (0.56, "#A05E96"), (0.68, "#674A8C"), (0.80, "#3D316A"),
                         (0.90, "#261E4A"), (1.00, "#1B1636")], cloud="#9A6A9E"),
    "dark": dict(stops=[(0.00, "#222120"), (0.12, "#272123"), (0.26, "#35232C"), (0.40, "#4C2A3E"),
                        (0.52, "#62334F"), (0.63, "#5A3664"), (0.74, "#433165"), (0.85, "#2C2450"),
                        (0.93, "#211B42"), (1.00, "#1B1636")], cloud="#6E4466"),
}
NEON = {"stats": "#FF8A3D", "camera": "#3DF2B0", "king": "#4FC3FF", "piano": "#B48CFF"}
OFF = "#2A2547"                  # an unlit tube
PLATE = "#110E24"

# 17 x 17 pixel drawings of the navbar's four marks, drawn for the grid rather
# than scaled down from the vector marks, so they stay readable at 2x on a phone
MARKS = {
 "stats": """
.................
.#...............
.#...............
.#...........#...
.#..........#.##.
.#.........#..##.
.#..##....#......
.#..##...#.......
.#......#........
.#.....#..##.....
.#....#...##.....
.#...#...........
.#..#............
.#.#.............
.#...............
.###############.
.................""",
 "camera": """
.................
.................
.................
.................
.....#######.....
....#.......#....
..###.......###..
.#.............#.
.#.....###.....#.
.#....#...#....#.
.#....#...#....#.
.#....#...#....#.
.#.....###.....#.
.#.............#.
..#############..
.................
.................""",
 "king": """
........#........
.......###.......
........#........
........#........
.......#.#.......
......#...#......
.....#.....#.....
....#.......#....
....#.......#....
....#.......#....
.....#.....#.....
......#...#......
.......#.#.......
......#####......
.....#######.....
....#########....
.................""",
 "piano": """
.................
.................
.................
.###############.
.#...###.###...#.
.#...###.###...#.
.#...###.###...#.
.#...###.###...#.
.#...###.###...#.
.#....#...#....#.
.#....#...#....#.
.#....#...#....#.
.#....#...#....#.
.###############.
.................
.................
.................""",
}
def mark(name):
    rows = MARKS[name].strip("\n").split("\n")
    return np.array([[1.0 if c == "#" else 0.0 for c in row] for row in rows], np.float32)

BAYER = (np.array([[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]]) + .5) / 16
def rgb(h): h = h.lstrip("#"); return np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)], np.float32)

def scene(seed=4):
    rng = random.Random(seed)
    far, near = [], []
    x = -4
    while x < W:
        w = rng.randint(9, 22); far.append((x, x + w, rng.randint(118, 138))); x += w + rng.randint(-2, 1)
    spots = [(CX - 70, 121, "stats"), (CX - 26, 131, "camera"), (CX + 22, 116, "king"), (CX + 68, 127, "piano")]
    x = -3
    while x < W:
        if spots and x + 30 >= spots[0][0] - 12:
            cx, top, name = spots.pop(0)
            x0 = cx - 13
            if x0 > x: near.append((x, x0, rng.randint(140, 156)))
            near.append((x0, x0 + 26, top, name)); x = x0 + 26 + rng.randint(1, 3); continue
        w = rng.randint(10, 26); near.append((x, x + w, rng.randint(134, 158))); x += w + rng.randint(0, 3)
    clouds = []
    for cx, cy, s in [(60, 50, .9), (180, 44, 1.0), (270, 58, .8), (358, 40, 1.15), (450, 62, .9), (545, 46, 1.05), (655, 56, .85)]:
        clouds.append([(cx + dx * s, cy + dy * s, r * s) for dx, dy, r in
                       [(0, 0, 9), (10, 2, 7), (-10, 2, 7), (18, 5, 5), (-18, 5, 5), (5, -5, 7), (-6, -3, 6)]])
    stars = [(rng.uniform(0, W), rng.uniform(.62, .97) * SKY_END, rng.random()) for _ in range(225)]
    windows = []
    for b in near:
        x0, x1, top = b[:3]
        for wy in range(top + 6 + (12 if len(b) > 3 else 0), H - 8, 4):
            for wx in range(x0 + 2, x1 - 2, 3):
                r = rng.random()
                if r < .32: windows.append((wx, wy, "#FFC857" if rng.random() < .7 else "#FFE29A"))
                elif r < .42: windows.append((wx, wy, "#5C4630"))
    return far, near, clouds, stars, windows

def stop_pair(stops, t):
    for (a, ca), (b, cb) in zip(stops, stops[1:]):
        if t <= b: return rgb(ca), rgb(cb), (t - a) / (b - a)
    return rgb(stops[-1][1]), rgb(stops[-1][1]), 0.0

def dither_glow(img, mask, col, radius, strength):
    g = np.asarray(Image.fromarray((mask * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius)), np.float32) / 255
    g = np.clip(g * 2.0, 0, 1)
    lv = np.zeros_like(g)
    for i in range(g.shape[0]):
        thr = BAYER[i % 4, np.arange(g.shape[1]) % 4]
        lv[i] = np.where(g[i] * .9 > thr, strength, np.where(g[i] > .15, strength * .45, 0))
    return img * (1 - lv[..., None]) + rgb(col) * lv[..., None]

def render(scheme, lit=True, seed=4):
    stops, cloud_body = SCHEMES[scheme]["stops"], SCHEMES[scheme]["cloud"]
    far, near, clouds, stars, windows = scene(seed)
    img = np.zeros((H, W, 3), np.float32)
    cols = np.arange(W)
    for y in range(H):                                     # sky: flat bands, dithered seams
        ca, cb, f = stop_pair(stops, min(1.0, (y + .5) / SKY_END))
        f2 = np.clip((f - .18) / .64, 0, 1)
        on = (f2 > BAYER[y % 4, cols % 4])[:, None]
        img[y] = np.where(on, cb, ca)
    glow = rgb("#4A3878")                                  # the city's glow just above the roofs
    for y in range(H):
        g = math.exp(-(((y + .5) - 136) / 16) ** 2) * .55
        on = (g > BAYER[y % 4, cols % 4] * .9)[:, None]
        img[y] = np.where(on, img[y] * .5 + glow * .5, img[y])
    for sx, sy, k in stars:
        if sy > 128: continue
        img[int(sy), int(sx)] = rgb("#F4EEFF") if k > .6 else rgb("#9F96CF")
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32) + .5
    for parts in clouds:                                   # lavender bodies, pink-lit undersides
        m = np.zeros((H, W), bool)
        for cx, cy, r in parts:
            m |= (xx - cx) ** 2 + ((yy - cy) / .62) ** 2 < r * r
        below = np.zeros_like(m); below[:-2] = m[2:]
        rim = m & ~below
        l = np.zeros_like(m); l[:, 1:] = m[:, :-1]; r_ = np.zeros_like(m); r_[:, :-1] = m[:, 1:]
        cym = sum(p[1] for p in parts) / len(parts)
        rim |= m & (~l | ~r_) & (yy > cym - 1)
        body = m & ~rim
        img[body] = img[body] * .62 + rgb(cloud_body) * .38
        img[rim] = rgb("#FFB1BE")
    for x0, x1, top in far:
        img[top:, max(0, x0):max(0, x1)] = rgb("#241D4B")
        for wy in range(top + 5, H - 10, 5):
            for wx in range(x0 + 2, x1 - 1, 4):
                if (wx * 7 + wy * 13) % 11 == 0 and 0 <= wx < W: img[wy, wx] = rgb("#7A5F8A")
    ground = rgb(GROUND)
    for b in near:
        x0, x1, top = b[:3]
        img[top:, max(0, x0):max(0, x1)] = ground
        if len(b) == 3 and (x1 - x0) > 14 and x0 % 3 == 0:  # an antenna now and then
            ax = (x0 + x1) // 2
            if 0 <= ax < W:
                img[top - 6:top, ax] = ground; img[top - 7, ax] = rgb("#FF5FA8")
    for wx, wy, c in windows:
        if 0 <= wx < W: img[wy:wy + 2, wx] = rgb(c)
    # the band's foot: the far city in the gaps between near buildings sinks into
    # the ground, dithered over the last 12 rows, so every column ends in GROUND
    for y in range(H - 12, H):
        t = min(1.0, (y - (H - 12) + .5) / 8)
        on = (t > BAYER[y % 4, cols % 4])[:, None]
        img[y] = np.where(on, ground, img[y])
    boxes = {}
    for b in near:                                         # billboards on stilts
        if len(b) < 4: continue
        x0, x1, top, name = b
        cx = (x0 + x1) // 2; pw, ph = 23, 21
        px0, py0 = cx - pw // 2, top - 4 - ph
        img[top - 4:top, px0 + 4] = ground; img[top - 4:top, px0 + pw - 5] = ground
        img[top - 2, px0 + 2:px0 + pw - 2] = ground
        col = rgb(NEON[name]) if lit else rgb(OFF)
        frame = np.zeros((H, W), np.float32)
        frame[py0, px0:px0 + pw] = 1; frame[py0 + ph - 1, px0:px0 + pw] = 1
        frame[py0:py0 + ph, px0] = 1; frame[py0:py0 + ph, px0 + pw - 1] = 1
        if lit:
            img = dither_glow(img, frame, NEON[name], 1.5, .26)
        img[py0:py0 + ph, px0:px0 + pw] = rgb(PLATE)
        edge = col * .55 + rgb(PLATE) * .45
        img = np.where(frame[..., None] > 0, edge, img)
        a = mark(name); ix, iy = px0 + 3, py0 + 2
        sub = img[iy:iy + 17, ix:ix + 17]
        img[iy:iy + 17, ix:ix + 17] = np.where(a[..., None] > 0, col, sub)
        if lit:
            for k, s_ in ((0, .35), (1, .18)):
                row = img[top + k, px0 - 1:px0 + pw + 1]
                img[top + k, px0 - 1:px0 + pw + 1] = row * (1 - s_) + col * s_
        boxes[name] = [px0 - 4, py0 - 4, pw + 8, ph + 4 + 4 + 2 + 4]   # x, y, w, h with the glow
    return Image.fromarray(np.clip(np.rint(img), 0, 255).astype(np.uint8)), boxes

def main(out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    meta = {"width": W, "height": H, "ground": GROUND, "signs": {}}
    for scheme in SCHEMES:
        on, boxes = render(scheme, lit=True)
        off, _ = render(scheme, lit=False)
        on.save(out / f"band-{scheme}.png"); off.save(out / f"band-{scheme}-off.png")
        for name, (x, y, w, h) in boxes.items():
            on.crop((x, y, x + w, y + h)).save(out / f"sign-{scheme}-{name}.png")
            meta["signs"][name] = {"x": x, "y": y, "w": w, "h": h}
    (out / "signs.json").write_text(json.dumps(meta, indent=1) + "\n")

if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "assets/img/secret")
