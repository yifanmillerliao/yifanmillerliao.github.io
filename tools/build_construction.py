#!/usr/bin/env python3
"""The home page's construction strip: pawns in hard hats laying a
chessboard, and a crane lowering a king under a cloth.

Writes the sprites the page lays out, one set per scheme, to
assets/img/build/{light,dark}/, and on request a reference composition of
the whole scene at a given width, which the page's layout must match pixel
for pixel.

One art pixel is 3 CSS pixels (U). The scene is as wide as the home column
rounded down to a multiple of U, and 50 art pixels tall; the ground (the
board's top edge) is row 40.

  python3 tools/build_construction.py                 # the sprites
  python3 tools/build_construction.py --reference 1008 [--scheme dark] [--lamp] [--hover] [--walker N]
  python3 tools/build_construction.py --layout 1008   # positions, as JSON
  python3 tools/build_construction.py --scene 404     # the 404 page's scene

Needs Pillow (Anaconda's Python has it). The PNGs carry no metadata chunks:
Pillow writes none unless asked. The page's layout is in
styles/pages/home-construction.scss, the colours' tokens in styles/tokens.scss
(tools/check compares every sprite's colours with them).
"""
import argparse, json, os
from PIL import Image

U = 3
H = 50
GROUND = 40
WIDE_MIN = 240          # art pixels: from 720px of scene, the wide layout

# Colour roles, light / dark. Each is a site token's value:
#   k $espresso   b $bodyink   m $mut   q $line-button   s hat (light $line-strong, dark $mut)
#   S light squares (the hero pill's second segment)   x the hat's highlight
#   t $terra   T $terra-text   h $terra-fill-hover   d $night-dot
ROLES = {
 "light": dict(k="#2B2723", b="#57504A", m="#8C837A", q="#C9C1B4", s="#D8D0C4", S="#E6DFD3", x="#EEE9E1",
               t="#C4623C", T="#8A3A1B", h="#74301A", d="#0089AF"),
 "dark":  dict(k="#F2E6CC", b="#DCCFB3", m="#8C837A", q="#7A7266", s="#8C837A", S="#45403A", x="#C2B8A6",
               t="#C4623C", T="#EBA27F", h="#D98762", d="#62E6FF"),
}

PAWN = [
 "...kkkkk...",
 "..kxxsssk..",
 "..ksssssk..",
 ".kkkkkkkkk.",
 "..kkkkkkk..",
 "..kbkkkkk..",
 "..kkkkkkk..",
 "...kkkkk...",
 "....kkk....",
 "..kkkkkkk..",
 "...kkkkk...",
 "....kkk....",
 "....kkk....",
 "...kbkkk...",
 "..kkkkkkk..",
 ".kkkkkkkkk.",
 "kkkkkkkkkkk",
]
TILE = ["kkkkkkk", "kbbbSSk", "kkkkkkk"]
PILE = [".kkkkkkk", ".kbbbSSk", "kkkkkkk.", "kSSbbbk.", ".kkkkkkk", ".kbbbSSk", ".kkkkkkk"]
BARROW = [
 "........kkkkkkk.....",
 "........kbbbSSk.....",
 "kk.....kkkkkkkkkkkk.",
 "..kk...kmmmmmmmmmmk.",
 "....kk.kmmmmmmmmmk..",
 "......kkkmmmmmmmk...",
 ".......k.kkkkkkk....",
 ".......k.....kkk....",
 ".......k....kqbqk...",
 ".......k....kbkbk...",
 ".......k....kqbqk...",
 "......kkk....kkk....",
]
KING = [
 "......k......",
 ".....kkk.....",
 "......k......",
 ".....TTT.....",
 "....TtttT....",
 "....TtttT....",
 ".....TtT.....",
 "....TtttT....",
 "...TttTttT...",
 "...TttTttT...",
 "..TtttTtttT..",
 "..TttTttTtT..",
 "..TttTttTtT..",
 ".TtttTttTttT.",
 ".TttTtttTttT.",
 ".TttTttttTtT.",
 "TtttTttttTttT",
 "TttTtttttTttT",
 "TTTTTTTTTTTTT",
]
KING_HOVER = [r.replace("t", "h") for r in KING]

QUESTION = [".kkk.", "k...k", "....k", "...k.", "..k..", ".....", "..k.."]

# the crane in each layout: jib to the left, jib to the right of the mast
CRANES = {"wide": dict(jib_l=14, jib_r=60), "narrow": dict(jib_l=8, jib_r=22)}
CRANE_HEIGHT = 26


def blank(w, h): return [["."] * w for _ in range(h)]

def stamp(g, spr, x, y):
    for j, row in enumerate(spr):
        for i, ch in enumerate(row):
            if ch != "." and 0 <= y + j < len(g) and 0 <= x + i < len(g[0]):
                g[y + j][x + i] = ch

def hline(g, x0, x1, y, ch):
    for x in range(max(0, x0), min(len(g[0]), x1)): g[y][x] = ch

def vline(g, x, y0, y1, ch):
    for y in range(max(0, y0), min(len(g), y1)): g[y][x] = ch

def walker():
    g = blank(31, len(PAWN))
    stamp(g, PAWN, 0, 0); stamp(g, BARROW, 11, len(PAWN) - len(BARROW))
    return g

def crane(g, x, ground, jib_l, jib_r, height=CRANE_HEIGHT, lamp=False):
    """A tower crane with its mast's left edge at x. Returns the trolley's x
    and the row under it where the cable starts."""
    top = ground - height
    for y in range(top, ground):
        g[y][x] = "m"; g[y][x + 4] = "m"
        k = (y - top) % 4
        g[y][x + 1 + min(k, 2) if k < 3 else x + 2] = "m"
    for y in range(top, ground, 4): hline(g, x, x + 5, y, "m")
    jy = top
    stamp(g, ["..m..", ".mmm.", "mbbbm"], x, jy - 5)
    vline(g, x + 2, jy - 7, jy - 4, "m")
    hline(g, x - jib_l, x + 5 + jib_r, jy - 2, "m"); hline(g, x - jib_l, x + 5 + jib_r, jy, "m")
    for xx in range(x - jib_l, x + 5 + jib_r):
        if (xx - x) % 2 == 0: g[jy - 1][xx] = "m"
    for i in range(1, jib_l + 1):
        yy = jy - 7 + round(5 * i / jib_l)
        if yy < jy - 2: g[yy][x + 2 - i] = "q"
    for i in range(1, jib_r + 1):
        yy = jy - 7 + round(5 * i / jib_r)
        if yy < jy - 2: g[yy][x + 2 + i] = "q"
    stamp(g, ["bbbb", "bbbb", "bbbb"], x - jib_l, jy + 1)
    hline(g, x - 2, x + 7, ground - 1, "b")
    if lamp: g[jy - 8][x + 2] = "d"
    tx = x + 5 + jib_r - 4
    stamp(g, ["kkk", ".k."], tx - 1, jy + 1)
    vline(g, tx, jy + 3, jy + 5, "m"); g[jy + 5][tx] = "m"
    return tx, jy + 3

def ground(g, laid, w):
    """The board: two rows of 4-pixel squares from 0 to `laid`, framed in b;
    from `laid` to the end only a dotted outline of what is still to come."""
    y = GROUND + 1
    for x in range(0, laid):
        for r in range(8):
            g[y + r][x] = "m" if ((x // 4) + (r // 4)) % 2 == 0 else "S"
    hline(g, 0, laid, GROUND, "b"); hline(g, 0, laid, GROUND + 9, "b"); vline(g, 0, GROUND, GROUND + 10, "b")
    for x in range(laid, w):
        if (x - laid) % 2 == 0: g[GROUND][x] = "q"; g[GROUND + 9][x] = "q"
    for r in range(0, 10, 2): g[GROUND + r][w - 1] = "q"


def layout(art_w):
    """Where everything goes, in art pixels from the scene's top left.
    Left-hand things are measured from the left edge, the crane and the king
    from the right edge."""
    wide = art_w >= WIDE_MIN
    if wide:
        laid = art_w - 140; mast = art_w - 74; c = CRANES["wide"]
        out = dict(layout="wide", laid=laid, mast=mast,
                   pile=(laid - 48, GROUND - 7), pawn=(laid - 30, GROUND - 17), tile=(laid - 14, GROUND - 3),
                   walker=(laid + 4, GROUND - 17), walker_travel=26)
    else:
        laid = art_w - 40; mast = art_w - 32; c = CRANES["narrow"]
        pile_x = laid - 14
        out = dict(layout="narrow", laid=laid, mast=mast, pile=(pile_x, GROUND - 7), pawn=None, tile=None,
                   walker=(3, GROUND - 17), walker_travel=max(0, pile_x - 2 - 31 - 3))
    tx = mast + 5 + c["jib_r"] - 4
    out.update(jib_l=c["jib_l"], jib_r=c["jib_r"], trolley=tx, king=(tx - 6, GROUND - CRANE_HEIGHT + 3 + 3),
               crane=(mast - c["jib_l"], GROUND - CRANE_HEIGHT - 7),
               lamp=(mast + 2, GROUND - CRANE_HEIGHT - 8))
    return out

def compose(art_w, lamp=False, hover=False, walker_step=0):
    L = layout(art_w); g = blank(art_w, H)
    crane(g, L["mast"], GROUND, L["jib_l"], L["jib_r"], lamp=lamp)
    stamp(g, KING_HOVER if hover else KING, *L["king"])
    ground(g, L["laid"], art_w)
    stamp(g, PILE, *L["pile"])
    if L["pawn"]: stamp(g, PAWN, *L["pawn"])
    if L["tile"]: stamp(g, TILE, *L["tile"])
    wx, wy = L["walker"]; stamp(g, walker(), wx + min(walker_step, L["walker_travel"]), wy)
    return g, L


def scene_404():
    """The 404 page's scene, in the strip's art and palette: a laid board 48
    art pixels wide, its two rows of squares in its frame (closed at both
    ends, as a board on its own), the hard-hat pawn standing in its middle,
    and a question mark in the m role above and to the right of its hat."""
    w = 48
    mark = [r.replace("k", "m") for r in QUESTION]
    pawn_x = (w - len(PAWN[0])) // 2                 # its 11 columns as near the middle as whole pixels go
    pawn_y = len(mark) + 1                           # a row clear between the mark and the hat
    board = pawn_y + len(PAWN)                       # the board's top edge, under the pawn
    g = blank(w, board + 10)
    stamp(g, mark, pawn_x + 9, 0)                    # beside the hat's right edge (column 8), above it
    stamp(g, PAWN, pawn_x, pawn_y)
    for x in range(w):
        for r in range(8):
            g[board + 1 + r][x] = "m" if ((x // 4) + (r // 4)) % 2 == 0 else "S"
    hline(g, 0, w, board, "b"); hline(g, 0, w, board + 9, "b")
    vline(g, 0, board, board + 10, "b"); vline(g, w - 1, board, board + 10, "b")
    return g

def render(g, scheme):
    R = ROLES[scheme]; h, w = len(g), len(g[0])
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0)); px = im.load()
    for y in range(h):
        for x in range(w):
            ch = g[y][x]
            if ch != ".":
                v = R[ch].lstrip("#"); px[x, y] = (int(v[0:2], 16), int(v[2:4], 16), int(v[4:6], 16), 255)
    return im

def crop(g):
    """The sprite's own box, and where that box sits in the grid."""
    xs = [x for row in g for x, c in enumerate(row) if c != "."]
    ys = [y for y, row in enumerate(g) if any(c != "." for c in row)]
    x0, x1, y0, y1 = min(xs), max(xs) + 1, min(ys), max(ys) + 1
    return [row[x0:x1] for row in g[y0:y1]], (x0, y0)

def sprites():
    """Every sprite, at one art pixel per pixel. The page scales them by U
    with image-rendering: pixelated."""
    out = {"pawn": PAWN, "tile": TILE, "pile": PILE, "walker": walker(), "king": KING, "king-hover": KING_HOVER}
    origins = {}
    for name, c in CRANES.items():
        g = blank(c["jib_l"] + 5 + c["jib_r"] + 4, H)
        crane(g, c["jib_l"], GROUND, c["jib_l"], c["jib_r"])
        out[f"crane-{name}"], origins[f"crane-{name}"] = crop(g)
    # the ground's repeating pieces: one period of the laid board, one of
    # the dotted outline, and the dotted outline's right-hand end
    tile = blank(8, 10)
    for x in range(8):
        for r in range(8): tile[1 + r][x] = "m" if ((x // 4) + (r // 4)) % 2 == 0 else "S"
        tile[0][x] = "b"; tile[9][x] = "b"
    out["ground-laid"] = tile
    out["ground-start"] = [["b"] for _ in range(10)]
    plan = blank(2, 10); plan[0][0] = "q"; plan[9][0] = "q"
    out["ground-planned"] = plan
    end = blank(1, 10)
    for r in range(0, 10, 2): end[r][0] = "q"
    out["ground-end"] = end
    return out, origins


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reference", type=int, metavar="PX", help="scene width in CSS px (a multiple of 3)")
    ap.add_argument("--layout", type=int, metavar="PX")
    ap.add_argument("--scheme", default="light", choices=ROLES)
    ap.add_argument("--lamp", action="store_true"); ap.add_argument("--hover", action="store_true")
    ap.add_argument("--walker", type=int, default=0, help="the walker's step, in art pixels from its start")
    ap.add_argument("--out", default="assets/img/build")
    ap.add_argument("--scene", choices=["404"], help="a scene of its own, in both schemes")
    a = ap.parse_args()
    if a.scene:
        g = scene_404()
        for scheme in ROLES:
            d = os.path.join(a.out, scheme); os.makedirs(d, exist_ok=True)
            render(g, scheme).save(os.path.join(d, "scene-404.png"), optimize=True)
        print(json.dumps({"scene-404": [len(g[0]), len(g)]})); return
    if a.layout:
        print(json.dumps(layout(a.layout // U))); return
    if a.reference:
        g, _ = compose(a.reference // U, a.lamp, a.hover, a.walker)
        im = render(g, a.scheme).resize((len(g[0]) * U, H * U), Image.NEAREST)
        fn = f"reference-{a.reference}-{a.scheme}{'-lamp' if a.lamp else ''}{'-hover' if a.hover else ''}.png"
        im.save(fn); print(fn); return
    spr, origins = sprites()
    for scheme in ROLES:
        d = os.path.join(a.out, scheme); os.makedirs(d, exist_ok=True)
        for name, g in spr.items():
            render(g, scheme).save(os.path.join(d, name + ".png"), optimize=True)
    print(json.dumps({"crane_origins": origins}))

if __name__ == "__main__":
    main()
