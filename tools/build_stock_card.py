#!/usr/bin/env python3
"""
Rebuild the stock-selection article's cover.

  /opt/anaconda3/bin/python3 tools/build_stock_card.py

A drawing on the left, a ketchup bottle covered in ML labels squeezed over a
dish of stock candlesticks (picture(): Miller's labels and board, the rest
drawn here in the site's colours), fading into the paper, and on the right what $1 grew to over the 78 quarters for three
portfolios after trading costs (tools/local/cover-sources/ml-cover-growth.csv,
aggregate results): the model's in terracotta, the spreadsheet's in forest,
holding everything in warm grey, the model's lead over the spreadsheet in
peach. Writes projects/ml-stock-selection/images/thumbnail.png, 1200x910,
drawn in headless Chrome at 2x and brought down to size here, with no
metadata. Needs Pillow and numpy (Anaconda's Python), Chrome, and IBM Plex
Mono, the covers' monospace, in tools/local/fonts/ (IBMPlexMono-400-latin.woff2
and -600-, Google Fonts' files); it stops if the face did not load.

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
# The chart's data is local-only (tools/local/ is not in the repository): the
# release audit never lets a new source file into the repository.
DATA = ROOT / "tools/local/cover-sources/ml-cover-growth.csv"
OUT = ROOT / "projects/ml-stock-selection/images/thumbnail.png"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# IBM Plex Mono 400 and 600, Google Fonts' latin files (version 2.3, OFL),
# kept local-only beside the other faces' sources.
FONTS = ROOT / "tools/local/fonts"

W, H = 1200, 910
PAPER, INK, LINE, MUT = "#F5F2EC", "#2B2723", "#E5DFD5", "#8C837A"
FOREST, TERRA, TERRA_T, PEACH = "#3D5A3C", "#C4623C", "#8A3A1B", "#EDBFA6"

# The picture: drawn here (picture()) on a 760x764 canvas, scaled to fill the
# height less its top three rows (CROP), and its left edge moved so its
# leftmost ML label (x 219 on the canvas) starts 10px right of the badge's
# widest reach. These numbers are the ones the first picture was placed with,
# so the labels and the board sit where the crops were measured.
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
WIDTHS = {"ml": 6.0, "spreadsheet": 4.6, "hold_all": 3.8}


# The picture's colours, the site's: the wall a pale tint of its sage, the
# counter its warm greys, the ketchup the red of the struck title
# ($scrawl-ink), the dish the cards' paper, the outlines its espresso, the
# candles its light sage and terracotta (the dark scheme's text tones).
WALL, COUNTER, COUNTER_FRONT = "#DCE2D6", "#D8CFC0", "#C9C1B4"
KETCHUP, KETCHUP_DARK, DISH, DISH_SHADE = "#B3261E", "#8A2A1E", "#FBF7EE", "#EDE7DB"
CAP, LABEL, UP, DOWN, BOARD_LINE = "#F5F2EC", "#FFFFFF", "#B3C7A3", "#EBA27F", "#57504A"

# Miller's nine ML labels (place, turn, size) and his board of ten
# candlesticks (x, wick top and length, body top and length, up or down),
# from his picture, ml-ketchup-v3.svg; the rest of the drawing is this one's.
ML_PATH = "M-43,23V-23H-23L-16,5L-9,-23H10V23H-3V-9L-11,23H-22L-30,-9V23Z M16,-23H30V11H47V23H16Z"
LABELS = [(255, 58, -12, .62), (304, 76, 17, .43), (385, 51, 9, .57), (247, 110, 15, .5), (319, 219, 20, .58),
          (382, 250, -14, .8), (460, 207, 12, .54), (442, 287, 13, .42), (389, 160, -5, 1.11)]
CANDLES = [(11, 19, 20, 24, 10, 1), (24, 22, 20, 25, 11, 0), (37, 13, 25, 17, 16, 1), (50, 6, 16, 11, 6, 1),
           (63, 9, 24, 13, 15, 0), (76, 23, 20, 27, 11, 0), (89, 18, 22, 23, 13, 1), (102, 5, 21, 11, 11, 1),
           (115, 9, 22, 13, 13, 0), (128, 11, 23, 16, 11, 1)]


def picture():
    """A ketchup bottle covered in ML labels, upside down and squeezed over a
    dish of stock candlesticks, on a 760x764 canvas. The bottle's body is
    fitted round the labels (turned 155 degrees about (360, 165), the labels
    within 108 x 168 of its centre); its nozzle points into the dish, whose
    front carries the board where Miller's picture had it."""
    ink = 'stroke="%s" stroke-width="5" stroke-linejoin="round"' % INK
    body = ("M-128,-150 C-128,-186 -100,-200 -60,-214 L-46,-228 L46,-228 L60,-214 "
            "C100,-200 128,-186 128,-150 Q114,10 128,150 Q128,192 88,192 L-88,192 "
            "Q-128,192 -128,150 Q-114,10 -128,-150 Z")
    bottle = f'''<g transform="translate(360 165) rotate(155)">
  <clipPath id="body"><path d="{body}"/></clipPath>
  <path d="{body}" fill="{KETCHUP}"/>
  <rect x="78" y="-240" width="60" height="440" fill="{KETCHUP_DARK}" clip-path="url(#body)"/>
  <path d="M-96,-118 Q-86,10 -96,136" fill="none" stroke="{LABEL}" stroke-opacity=".38" stroke-width="14" stroke-linecap="round"/>
  <path d="{body}" fill="none" {ink}/>
  <rect x="-54" y="-272" width="108" height="46" rx="8" fill="{CAP}" {ink}/>
  <path d="M-40,-258 H40 M-40,-243 H40" stroke="{INK}" stroke-width="3" stroke-opacity=".45"/>
  <path d="M-22,-272 L-11,-308 H11 L22,-272 Z" fill="{CAP}" {ink}/>
  <path d="M146,-30 q13,30 0,60 M166,-18 q8,18 0,36 M-146,-30 q-13,30 0,60 M-166,-18 q-8,18 0,36" fill="none" stroke="{INK}" stroke-width="4.5" stroke-linecap="round"/>
</g>'''
    stream = ("M489,441 C493,452 484,462 492,474 C498,483 490,488 500,494")
    labels = "".join(f'<g transform="translate({x} {y}) rotate({r}) scale({s})">'
                     f'<rect x="-50" y="-30" width="100" height="60" fill="{LABEL}"/>'
                     f'<path fill="{INK}" d="{ML_PATH}"/></g>' for x, y, r, s in LABELS)
    candles = "".join(f'<g transform="translate({x} 1)" fill="{UP if up else DOWN}">'
                      f'<rect x="-1.25" y="{wt}" width="2.5" height="{wl}"/><rect x="-4.7" y="{bt}" width="9.4" height="{bl}"/></g>'
                      for x, wt, wl, bt, bl, up in CANDLES)
    board = (f'<g transform="translate(361 536) rotate(1.5 125 57) scale(1.8 2.2)">'
             f'<rect width="139" height="52" fill="{INK}"/>'
             f'<path fill="none" stroke="{BOARD_LINE}" stroke-width=".7" d="M0 13h139M0 26h139M0 39h139M23 0v52M46 0v52M69 0v52M92 0v52M115 0v52"/>'
             f'{candles}</g>')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 764" width="760" height="764">
  <rect width="760" height="764" fill="{WALL}"/>
  <rect y="628" width="760" height="136" fill="{COUNTER}"/>
  <rect y="716" width="760" height="48" fill="{COUNTER_FRONT}"/>
  <path d="M0 628 H760 M0 716 H760" stroke="{INK}" stroke-width="3" stroke-opacity=".25"/>
  <ellipse cx="487" cy="664" rx="168" ry="13" fill="{COUNTER_FRONT}"/>
  <path d="M337,492 L366,652 Q487,676 608,652 L637,492 Z" fill="{DISH}" {ink}/>
  <path d="M352,520 L372,640" stroke="{DISH_SHADE}" stroke-width="10" stroke-linecap="round"/>
  <ellipse cx="487" cy="492" rx="150" ry="26" fill="{DISH}" {ink}/>
  <ellipse cx="487" cy="493" rx="134" ry="18" fill="{KETCHUP}" stroke="{KETCHUP_DARK}" stroke-width="3"/>
  <ellipse cx="503" cy="489" rx="46" ry="11" fill="{KETCHUP}" stroke="{KETCHUP_DARK}" stroke-width="3"/>
  {board}
  <path d="{stream}" fill="none" stroke="{INK}" stroke-width="27" stroke-linecap="round"/>
  <path d="{stream}" fill="none" stroke="{KETCHUP}" stroke-width="19" stroke-linecap="round"/>
  {bottle}
  {labels}
</svg>'''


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
        f'<text x="{LEFT}" y="{KEY_Y + j * KEY_STEP}" class="t" fill="{colour}">'
        f'<tspan class="b">{name}</tspan> {end[k]}</text>'
        for j, (k, name, colour) in enumerate((("ml", "ML", TERRA_T), ("spreadsheet", "SPREADSHEET", FOREST),
                                               ("hold_all", "HOLD ALL", MUT))))
    lines = "".join(f'<path d="{path(k)}" fill="none" stroke="{c}" stroke-width="{WIDTHS[k]}" '
                    f'stroke-linejoin="round" stroke-linecap="round"/>'
                    for k, c in (("hold_all", MUT), ("spreadsheet", FOREST), ("ml", TERRA)))
    return f'''<svg viewBox="0 0 {W} {H}" width="{W}" height="{H}" xmlns="http://www.w3.org/2000/svg" class="chart">
  {grid}
  <line x1="{LEFT}" x2="{RIGHT}" y1="{PLOT_BOTTOM}" y2="{PLOT_BOTTOM}" stroke="{INK}" stroke-width="2.2"/>
  {"".join(fills)}
  {lines}
  <text x="{LEFT}" y="{HEAD_Y}" class="h" fill="{FOREST}">PER $1 INVESTED</text>
  {key}
  <text x="{LEFT + 4}" y="{py(1) - 14:.1f}" class="t" fill="{MUT}">$1</text>
  <text x="{LEFT}" y="{YEAR_Y}" class="t" fill="{MUT}">{first}</text>
  <text x="{RIGHT}" y="{YEAR_Y}" class="t" fill="{MUT}" text-anchor="end">{last}</text>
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
  @font-face {{ font-family: "IBM Plex Mono"; font-weight: 400; font-display: block; src: url(plex-400.woff2) format("woff2"); }}
  @font-face {{ font-family: "IBM Plex Mono"; font-weight: 600; font-display: block; src: url(plex-600.woff2) format("woff2"); }}
  html, body {{ margin: 0; padding: 0; }}
  .card {{ position: relative; width: {W}px; height: {H}px; background: {paper}; overflow: hidden; }}
  .picture {{ position: absolute; inset: 0; -webkit-mask-image: {mask}; mask-image: {mask}; }}
  .drawing {{ position: absolute; left: {shift}px; top: -{lift:.2f}px; width: {pw:.2f}px; height: {ph:.2f}px; }}
  .drawing svg {{ display: block; width: 100%; height: 100%; }}
  .chart {{ position: absolute; inset: 0; display: block; }}
  text {{ font-family: "IBM Plex Mono"; font-weight: 400; }}
  text.h {{ font-size: {head}px; font-weight: 600; }}
  text.t {{ font-size: {text}px; }}
  tspan.b {{ font-weight: 600; }}
</style>
<div class="card"><div class="picture"><div class="drawing">{picture}</div></div>{chart}</div>
<script>
  Promise.all([document.fonts.load('400 41px "IBM Plex Mono"'), document.fonts.load('600 41px "IBM Plex Mono"')]).then(function () {{
    var faces = Array.from(document.fonts).filter(function (f) {{
      return f.family.replace(/"/g, "") === "IBM Plex Mono" && f.status === "loaded";
    }}).map(function (f) {{ return f.weight; }});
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
    for p in (DATA, *(FONTS / f"IBMPlexMono-{w}-latin.woff2" for w in ("400", "600"))):
        if not p.exists():
            sys.exit(f"build_stock_card: missing {p.relative_to(ROOT)}")
    svg, end = chart()
    with tempfile.TemporaryDirectory() as tmp:
        tmp = pathlib.Path(tmp)
        for w in ("400", "600"):
            shutil.copy(FONTS / f"IBMPlexMono-{w}-latin.woff2", tmp / f"plex-{w}.woff2")
        page = tmp / "cover.html"
        page.write_text(PAGE.format(W=W, H=H, paper=PAPER, mask=fade(), shift=SHIFT, lift=LIFT, pw=760 * SCALE,
                                    ph=764 * SCALE, head=HEAD_SIZE, text=TEXT_SIZE, chart=svg,
                                    picture=picture()), encoding="utf-8")
        dom = chrome("--dump-dom", page.as_uri()).stdout
        faces = (re.search(r'data-faces="([^"]*)"', dom) or [None, ""])[1].split()
        if not {"400", "600"} <= set(faces):
            sys.exit(f"build_stock_card: IBM Plex Mono did not load (loaded: {faces or 'none'}); nothing written")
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
