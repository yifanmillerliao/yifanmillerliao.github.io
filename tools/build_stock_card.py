#!/usr/bin/env python3
"""
Rebuild the stock-selection article's cover.

  /opt/anaconda3/bin/python3 tools/build_stock_card.py

Miller's picture on the left (tools/local/cover-sources/ml-ketchup.svg) fading into
the paper, and on the right what $1 grew to over the 78 quarters for three
portfolios after trading costs (tools/local/cover-sources/ml-cover-growth.csv,
aggregate results): the model's in terracotta, the spreadsheet's in forest,
holding everything in warm grey, the model's lead over the spreadsheet in
peach. Writes projects/ml-stock-selection/images/thumbnail.png, 1200x910,
drawn in headless Chrome at 2x and brought down to size here, with no
metadata. Needs Pillow and numpy (Anaconda's Python) and Chrome. Its words
are in the site's own faces from assets/fonts/ (Spectral SC for words in
capitals, Source Serif 4 for numbers); it stops if they did not load.

The cover is cut four ways on the site, so everything that matters keeps to
the part all four show:
  - side by side, from 1160: the card's own height, `object-fit: cover`,
    centred; with today's words 89.8% of the width shows, x 61-1139, so the
    chart ends at RIGHT;
  - stacked, below 1160: whole, at 1.32;
  - the number badge, a fixed size in the top-left corner: on the narrowest
    card (266px, two columns at 600) it covers x 72-219, y 63-184; the
    picture sits so that its ML labels start right of that;
  - the share card (Open Graph, Twitter), cut to about 1.91:1 around the
    middle, y 141-769 (2:1, y 155-755): the chart's words and lines keep to
    y TOP-BOTTOM.
The type is sized for the narrowest card, where the cover shows at 0.22 of
its size: 41px is 9px there.
"""
import base64, csv, math, pathlib, re, shutil, subprocess, sys, tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
# Its two sources are local-only (tools/local/ is not in the repository): the
# release audit never lets a new original into the repository.
PICTURE = ROOT / "tools/local/cover-sources/ml-ketchup.svg"
DATA = ROOT / "tools/local/cover-sources/ml-cover-growth.csv"
OUT = ROOT / "projects/ml-stock-selection/images/thumbnail.png"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# The site's own faces, from assets/fonts/, so the cover's words match the
# page: Spectral SC 400 (the labels' face) for words in capitals, set in
# lowercase so they come out as even small capitals, and Source Serif 4 (the
# text face, variable) for numbers, with lining figures.
FONTS = ROOT / "assets/fonts"
FACE_FILES = {"sc": "spectral-sc-latin.woff2", "serif": "source-serif-4-normal-latin.woff2"}

W, H = 1200, 910
PAPER, INK, LINE, MUT = "#F5F2EC", "#2B2723", "#E5DFD5", "#8C837A"
FOREST, TERRA, TERRA_T, PEACH = "#3D5A3C", "#C4623C", "#8A3A1B", "#EDBFA6"

# The picture: its 760x764 drawing scaled to fill the height less its top
# three rows (the frame's light edge, CROP rows), and its left edge moved so
# its leftmost ML label (x 219 in the drawing) starts 10px right of the
# badge's widest reach.
CROP = 3
SCALE = (H + 0.5) / (764 - CROP)
LIFT = CROP * SCALE + 0.1
SHIFT = round(229 - 219 * SCALE)
# The fade into the paper, a cosine from FADE0 to FADE1: it ends before the
# candlestick board's right edge (x 612.7 in the drawing, 700 here), so the
# board dissolves rather than stopping at a line.
FADE0, FADE1 = 500, 686

# The chart, its words and its plot, in card pixels.
LEFT, RIGHT = 692, 1112          # the text column and the plot, on paper only
TOP, BOTTOM = 166, 748           # the share card's band, less a margin
HEAD_Y = 201                     # "PER $1 INVESTED", its baseline
KEY_Y, KEY_STEP = 262, 52        # the legend's first baseline and its rows
PLOT_TOP, PLOT_BOTTOM = 392, 700 # $YMAX and $0
YMAX = 5.4
YEAR_Y = 745                     # 2006 and 2025, their baseline
HEAD_SIZE, TEXT_SIZE = 46, 41
# The legend's names one step up: in small capitals at 41px the pale HOLD ALL
# stood 4.2px tall on the narrowest card (0.22 of the cover); the three names
# go up together so the rows stay even.
KEY_SIZE = 46
TRACK = ".07em"                 # the small capitals' letter-spacing, as the site's labels
WIDTHS = {"ml": 6.0, "spreadsheet": 4.6, "hold_all": 3.8}
# The lead-in: a stroke of the model's line that grows out of the candlestick
# board, over the picture's fade, and runs into the chart's first point ($1
# in 2006). Decoration, not data: the series, axes, gridlines, "$1", the years
# and the legend are as they were, and 2006 is still the first point. A cubic
# from LEAD_START through LEAD_C1 and LEAD_C2 to that point, clear at its
# start and at full strength by LEAD_FULL (a cosine, like the picture's
# fade), so it meets the three lines at $1 as one stroke.
# The points ride over the tops of the board's seventh and eighth candles:
# from the suggested (540, 735), (600, 735), (640, 660) the line cut through
# the seventh's body where both are still clearly seen; these cross only the
# eighth (fading out, about a fifth seen) and, nearly unseen, the sixth.
LEAD_START, LEAD_C1, LEAD_C2 = (542, 730), (572, 702), (626, 664)
LEAD_FULL = 670


def series():
    rows = list(csv.DictReader(DATA.open(encoding="utf-8")))
    data = {k: [float(r[k]) for r in rows] for k in ("ml", "spreadsheet", "hold_all")}
    years = rows[0]["quarter_end"][:4], rows[-1]["quarter_end"][:4]
    return data, years


def chart():
    data, (first, last) = series()
    n = len(data["ml"])
    px = lambda i: LEFT + (RIGHT - LEFT) * i / (n - 1)
    py = lambda v: PLOT_BOTTOM - (PLOT_BOTTOM - PLOT_TOP) * v / YMAX
    path = lambda k: " ".join(("M" if i == 0 else "L") + f"{px(i):.1f} {py(v):.1f}" for i, v in enumerate(data[k]))
    # The model's lead: the band between its line and the spreadsheet's where
    # it is ahead.
    lead = []
    run = []
    for i in range(n):
        if data["ml"][i] >= data["spreadsheet"][i]:
            run.append(i)
        elif run:
            lead.append(run); run = []
    if run:
        lead.append(run)
    fills = []
    for r in lead:
        top = " ".join(f"L{px(i):.1f} {py(data['ml'][i]):.1f}" for i in r)
        bottom = " ".join(f"L{px(i):.1f} {py(data['spreadsheet'][i]):.1f}" for i in reversed(r))
        fills.append(f'<path d="M{top[1:]} {bottom} Z" fill="{PEACH}" fill-opacity=".6"/>')
    grid = "".join(f'<line x1="{LEFT}" x2="{RIGHT}" y1="{py(v):.1f}" y2="{py(v):.1f}" stroke="{LINE}" stroke-width="1.6"/>'
                   for v in range(1, int(YMAX) + 1))
    end = {k: f"${data[k][-1]:.2f}" for k in data}
    key = "".join(
        f'<text x="{LEFT}" y="{KEY_Y + j * KEY_STEP}" fill="{colour}">'
        f'<tspan class="sc k">{name.lower()}</tspan><tspan class="n"> {end[k]}</tspan></text>'
        for j, (k, name, colour) in enumerate((("ml", "ML", TERRA_T), ("spreadsheet", "SPREADSHEET", FOREST),
                                               ("hold_all", "HOLD ALL", MUT))))
    (sx, sy), (c1x, c1y), (c2x, c2y) = LEAD_START, LEAD_C1, LEAD_C2
    ramp = "".join(f'<stop offset="{j / 10:.1f}" stop-color="{TERRA}" '
                   f'stop-opacity="{(1 - math.cos(math.pi * j / 10)) / 2:.3f}"/>' for j in range(11))
    lead = (f'<linearGradient id="lead" gradientUnits="userSpaceOnUse" x1="{sx}" y1="0" x2="{LEAD_FULL}" y2="0">{ramp}</linearGradient>'
            f'<path d="M{sx},{sy} C{c1x},{c1y} {c2x},{c2y} {px(0):.1f},{py(1):.1f}" fill="none" stroke="url(#lead)" '
            f'stroke-width="{WIDTHS["ml"]}" stroke-linecap="round" stroke-linejoin="round"/>')
    lines = "".join(f'<path d="{path(k)}" fill="none" stroke="{c}" stroke-width="{WIDTHS[k]}" '
                    f'stroke-linejoin="round" stroke-linecap="round"/>'
                    for k, c in (("hold_all", MUT), ("spreadsheet", FOREST), ("ml", TERRA)))
    return f'''<svg viewBox="0 0 {W} {H}" width="{W}" height="{H}" xmlns="http://www.w3.org/2000/svg" class="chart">
  {grid}
  <line x1="{LEFT}" x2="{RIGHT}" y1="{PLOT_BOTTOM}" y2="{PLOT_BOTTOM}" stroke="{INK}" stroke-width="2.2"/>
  {"".join(fills)}
  {lead}
  {lines}
  <text x="{LEFT}" y="{HEAD_Y}" class="sc h" fill="{FOREST}">per $1 invested</text>
  {key}
  <text x="{LEFT + 4}" y="{py(1) - 14:.1f}" class="n" fill="{MUT}">$1</text>
  <text x="{LEFT}" y="{YEAR_Y}" class="n" fill="{MUT}">{first}</text>
  <text x="{RIGHT}" y="{YEAR_Y}" class="n" fill="{MUT}" text-anchor="end">{last}</text>
</svg>''', end


def fade():
    """The mask's stops: the picture opaque to FADE0, gone at FADE1, a cosine
    between."""
    stops = []
    for j in range(11):
        t = j / 10
        stops.append(f"rgba(0,0,0,{(1 + math.cos(math.pi * t)) / 2:.3f}) {FADE0 + (FADE1 - FADE0) * t:.1f}px")
    return "linear-gradient(90deg, " + ", ".join(stops) + ")"


PAGE = '''<!doctype html><meta charset=utf-8>
<style>
  @font-face {{ font-family: "Spectral SC"; font-weight: 400; font-display: block; src: url(sc.woff2) format("woff2"); }}
  @font-face {{ font-family: "Source Serif 4"; font-weight: 200 900; font-display: block; src: url(serif.woff2) format("woff2"); }}
  html, body {{ margin: 0; padding: 0; }}
  .card {{ position: relative; width: {W}px; height: {H}px; background: {paper}; overflow: hidden; }}
  .picture {{ position: absolute; inset: 0; -webkit-mask-image: {mask}; mask-image: {mask}; }}
  .picture img {{ position: absolute; left: {shift}px; top: -{lift:.2f}px; width: {pw:.2f}px; height: {ph:.2f}px; }}
  .chart {{ position: absolute; inset: 0; display: block; }}
  text, tspan {{ font-variant-numeric: lining-nums; }}
  .sc {{ font-family: "Spectral SC"; font-weight: 400; letter-spacing: {track}; }}
  .n {{ font-family: "Source Serif 4"; font-weight: 400; letter-spacing: 0; font-size: {text}px; }}
  text.h {{ font-size: {head}px; }}
  tspan.k {{ font-size: {key}px; }}
</style>
<div class="card"><div class="picture"><img src="picture.svg" alt=""></div>{chart}</div>
<script>
  Promise.all([document.fonts.load('400 41px "Spectral SC"'), document.fonts.load('400 41px "Source Serif 4"')]).then(function () {{
    var faces = Array.from(document.fonts).filter(function (f) {{ return f.status === "loaded"; }})
      .map(function (f) {{ return f.family.replace(/"/g, "").replace(/ /g, "_"); }});
    document.body.setAttribute("data-faces", faces.join(" "));
  }});
</script>
'''


def chrome(*args):
    return subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
                           "--force-color-profile=srgb", "--allow-file-access-from-files",
                           f"--window-size={W},{H}", "--virtual-time-budget=15000", *args],
                          capture_output=True, text=True)


def main():
    try:
        import numpy as np
        from PIL import Image
    except ImportError:
        sys.exit("build_stock_card: needs Pillow and numpy (Anaconda's Python)")
    for p in (PICTURE, DATA, *(FONTS / n for n in FACE_FILES.values())):
        if not p.exists():
            sys.exit(f"build_stock_card: missing {p.relative_to(ROOT)}")
    svg, end = chart()
    with tempfile.TemporaryDirectory() as tmp:
        tmp = pathlib.Path(tmp)
        shutil.copy(PICTURE, tmp / "picture.svg")
        for k, name in FACE_FILES.items():
            shutil.copy(FONTS / name, tmp / f"{k}.woff2")
        page = tmp / "cover.html"
        page.write_text(PAGE.format(W=W, H=H, paper=PAPER, mask=fade(), shift=SHIFT, lift=LIFT, pw=760 * SCALE,
                                    ph=764 * SCALE, head=HEAD_SIZE, text=TEXT_SIZE, key=KEY_SIZE, track=TRACK, chart=svg), encoding="utf-8")
        dom = chrome("--dump-dom", page.as_uri()).stdout
        faces = (re.search(r'data-faces="([^"]*)"', dom) or [None, ""])[1].split()
        if not {"Spectral_SC", "Source_Serif_4"} <= set(faces):
            sys.exit(f"build_stock_card: the faces did not load (loaded: {faces or 'none'}); nothing written")
        shot = tmp / "cover@2x.png"
        chrome("--force-device-scale-factor=2", f"--screenshot={shot}", page.as_uri())
        big = Image.open(shot).convert("RGB")
        if big.size != (2 * W, 2 * H):
            sys.exit(f"build_stock_card: Chrome drew {big.size}, not {(2 * W, 2 * H)}; nothing written")
        small = big.resize((W, H), Image.LANCZOS)
        small.save(OUT, "PNG", optimize=True)   # Pillow writes the image's chunks only
    print(f"build_stock_card: wrote {OUT.relative_to(ROOT)} ({W}x{H}); legend {end['ml']}, "
          f"{end['spreadsheet']}, {end['hold_all']}; picture at x {SHIFT}, scale {SCALE:.4f}")


if __name__ == "__main__":
    main()
