#!/usr/bin/env python3
"""
Rebuild the photography page's images and data.

  python3 tools/build_photos.py                  # after adding photographs
  python3 tools/build_photos.py --partials-only  # run before every render

Reads the originals in photos-source/, and for each one:
  - renames it to YYYY-MM-DD-NN.jpg from its EXIF capture date (an id, not a
    claim: the camera clock stays on Beijing time abroad, so check the date
    field in photos.yml before publishing),
  - writes three web copies, converted to sRGB and stripped of every metadata
    segment, including the GPS coordinates several of these carry: grid (800px
    on its long edge), mid (1200px wide, or the original's width if less) and
    full (2000px on its long edge),
  - reads six exposure fields from its EXIF (aperture, shutter, ISO, focal
    length, camera body and lens; never the GPS block) and gives it a pin
    colour for its card,
  - reads its grid copy's four corners, under the viewfinder's brackets, and
    chooses the brackets' colour: black where the corners are light,
  - adds an entry to photos.yml if the photo is new, keeping any words that
    are already there. Nothing written by hand is ever overwritten. An entry
    whose original is missing is listed and left as it is.
  - regenerates _photo-grid.qmd, the markup the photography page includes,
    _photo-strip.qmd, the first few photographs on the home page, and
    _photo-row.qmd, the first three on the About page.

--partials-only rewrites just those three files from photos.yml. It never
touches an image, an original or photos.yml, so a reorder in photos.yml shows
on the next render without a full run (a pin a reorder has put next to its
own colour is chosen again in memory, and a full run stores it).

Originals are never copied into _site; see the resources block in _quarto.yml.
"""
import hashlib, math, os, random, re, struct, subprocess, sys, pathlib

ROOT   = pathlib.Path(__file__).resolve().parent.parent
SRC    = ROOT / "photos-source"
GRID   = ROOT / "assets/photos/grid"
MID    = ROOT / "assets/photos/mid"
FULL   = ROOT / "assets/photos/full"
DATA   = ROOT / "photos.yml"
PARTIAL= ROOT / "_photo-grid.qmd"
STRIP  = ROOT / "_photo-strip.qmd"
STRIP_N = 6                # the home strip shows the first N entries of photos.yml
ROW    = ROOT / "_photo-row.qmd"
ROW_N  = 3                 # the About page's row: the first N
GRID_W, MID_W, FULL_W = 800, 1200, 2000   # grid and full on the long edge, mid by width
SRGB = "/System/Library/ColorSync/Profiles/sRGB Profile.icc"

# The names a card shows for the camera and lens, from their raw EXIF values
# (Model; LensModel). A value not here is shown as it is, and the run warns.
BODIES = {
    "NIKON Z f":   "Nikon Z f",
    "NIKON Z 7_2": "Nikon Z 7II",
    "2203121C":    "Xiaomi 12S Ultra",          # Make "Xiaomi"
}
LENSES = {
    "NIKKOR Z 14-30mm f/4 S":       "NIKKOR Z 14-30mm f/4 S",
    "NIKKOR Z 24-120mm f/4 S":      "NIKKOR Z 24-120mm f/4 S",
    "NIKKOR Z 24-200mm f/4-6.3 VR": "NIKKOR Z 24-200mm f/4-6.3 VR",
    "TAMRON 28-75mm F/2.8 Di III VXD G2 A063Z":   "Tamron 28-75mm F/2.8 Di III VXD G2",
    "TAMRON 70-300mm F/4.5-6.3 Di III RXD A047Z": "Tamron 70-300mm F/4.5-6.3 Di III RXD",
}
# Raw EXIF values for a photograph whose original lost them, used only where
# its EXIF lacks the field (never over a value that is there), and then named
# through BODIES and LENSES like any other. 2024-06-10-01 was re-saved through
# Apple's image framework at some point (its XMP is "XMP Core 6.0.0"), which
# dropped Make, Model and LensModel; its exposure is intact. Miller: Nikon Z 7II
# with the Tamron 28-75mm G2, the lens of the other two Tamron 28-75 cards.
EXIF_FALLBACK = {
    "2024-06-10-01": {"model": "NIKON Z 7_2", "lens": "TAMRON 28-75mm F/2.8 Di III VXD G2 A063Z"},
}
# The viewfinder's colour for a photograph where Miller has chosen it over the
# measured one (the rule below stays as it is for every other photograph).
# 2024-12-29-01, the stone bridge: its bottom corners sit on the 0.18 line
# (0.171 and 0.176), so it measures a tie and white at the 345px card; the
# measured choice flips with card width (black at 236 and 532); and black reads
# better on its sky corners (0.49 and 0.51).
FINDER_CHOSEN = {
    "2024-12-29-01": "black",
}
# The viewfinder's colour over each photograph (finder: white or black). Its
# four corner patches are where the brackets sit on a card at the desktop
# width, 345 CSS px: a square from 8 to 32px in from both edges, scaled to the
# grid copy's own pixels (2.3-9.3% of its width, the same pixels vertically).
# Black when at least three patches' mean relative luminance (linear sRGB,
# Rec. 709 weights) is above 0.18, mid grey, where a white and a black line
# contrast equally; otherwise white. A tie stays white: the white bracket's dark
# halo holds it on a light corner.
FINDER_CARD, FINDER_FROM, FINDER_TO = 345, 8, 32
FINDER_GREY, FINDER_CORNERS = 0.18, 3
# A shutter speed under a second is shown as the nearest of these 1/N, in
# stops (they are a scale of thirds of a stop).
SHUTTER_N = [8000, 6400, 5000, 4000, 3200, 2500, 2000, 1600, 1250, 1000, 800, 640, 500,
             400, 320, 250, 200, 160, 125, 100, 80, 60, 50, 40, 30, 25, 20, 15, 13, 10,
             8, 6, 5, 4, 3, 2]
# The cards' thumbtacks, NAME: (BASE, HI, DARK). A card's pin is never the
# colour of any of the four before it in photos.yml (styles/pages/photography-page.scss).
PINS = {
    "red":    ("#D8483B", "#F28B7E", "#8E2A22"),
    "orange": ("#E8842C", "#F6B877", "#9A5216"),
    "yellow": ("#E7BE2E", "#F7E08A", "#9C7B12"),
    "green":  ("#4E9E58", "#93CE98", "#2C6334"),
    "cyan":   ("#2FA6B0", "#86D3D8", "#1A6A71"),
    "blue":   ("#3D69C4", "#8BA8E4", "#233F80"),
    "violet": ("#8656BF", "#BC9BE2", "#55307F"),
}
PIN_SPACING = 4

# ---------- JPEG / EXIF ----------------------------------------------------
def segments(d):
    i = 2
    while i < len(d) - 1 and d[i] == 0xFF:
        m = d[i + 1]
        if m in (0xD8, 0xD9) or 0xD0 <= m <= 0xD7:
            i += 2; continue
        ln = struct.unpack(">H", d[i + 2:i + 4])[0]
        yield i, m, d[i + 4:i + 2 + ln], ln
        if m == 0xDA: break
        i += 2 + ln

def strip_metadata(src, dst):
    """Copy the compressed image across without any APPn or comment segment."""
    d = pathlib.Path(src).read_bytes()
    out = bytearray(d[:2]); i = 2
    while i < len(d) - 1:
        if d[i] != 0xFF: break
        m = d[i + 1]
        if m == 0xD9: out += d[i:]; break
        if m == 0xDA: out += d[i:]; break
        ln = struct.unpack(">H", d[i + 2:i + 4])[0]
        drop = m in range(0xE1, 0xF0) or m == 0xFE      # APP1..APP15 and COM
        if not drop: out += d[i:i + 2 + ln]
        i += 2 + ln
    pathlib.Path(dst).write_bytes(bytes(out))

def exif_date(path):
    d = pathlib.Path(path).read_bytes()
    for _, m, body, _ in segments(d):
        if m == 0xE1 and body[:6] == b"Exif\0\0":
            t = body[6:]; le = t[:2] == b"II"
            u = lambda o, f: struct.unpack(("<" if le else ">") + f, t[o:o + struct.calcsize(f)])[0]
            def walk(off, depth=0):
                if depth > 3 or off + 2 > len(t): return None
                for k in range(u(off, "H")):
                    e = off + 2 + k * 12
                    tag, typ, cnt = u(e, "H"), u(e + 2, "H"), u(e + 4, "I")
                    if tag == 0x8769:
                        r = walk(u(e + 8, "I"), depth + 1)
                        if r: return r
                    if tag in (0x9003, 0x0132) and typ == 2:
                        return t[u(e + 8, "I"):u(e + 8, "I") + cnt].split(b"\0")[0].decode("ascii", "replace")
                return None
            try:
                v = walk(u(4, "I"))
                if v: return v[:10].replace(":", "-")
            except Exception: pass
    return None

IFD0_TAGS = {0x010F: "make", 0x0110: "model"}
EXIF_TAGS = {0x829D: "fnumber", 0x829A: "exposure", 0x8827: "iso", 0x920A: "focal", 0xA434: "lens"}
EXIF_IFD, GPS_IFD = 0x8769, 0x8825

def exif_fields(path):
    """The six exposure fields, raw, from IFD0 (Make, Model) and the Exif IFD
    (FNumber, ExposureTime, ISO, FocalLength, LensModel). The GPS IFD is
    never walked, and nothing else is kept."""
    d = pathlib.Path(path).read_bytes()
    for _, m, body, _ in segments(d):
        if m != 0xE1 or body[:6] != b"Exif\0\0":
            continue
        t = body[6:]; E = "<" if t[:2] == b"II" else ">"
        u = lambda o, f: struct.unpack(E + f, t[o:o + struct.calcsize(f)])[0]
        def value(e):
            typ, cnt = u(e + 2, "H"), u(e + 4, "I")
            size = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8}.get(typ, 1) * cnt
            off = e + 8 if size <= 4 else u(e + 8, "I")
            if typ == 2: return t[off:off + cnt].split(b"\0")[0].decode("ascii", "replace").strip()
            if typ == 3: return u(off, "H")
            if typ == 4: return u(off, "I")
            if typ == 5:
                n, dn = u(off, "I"), u(off + 4, "I")
                return n / dn if dn else None
            return None
        out = {}
        def walk(off, tags, depth):
            for k in range(u(off, "H")):
                e = off + 2 + k * 12
                tag = u(e, "H")
                if tag in tags:
                    out[tags[tag]] = value(e)
                elif tag == EXIF_IFD and depth == 0:
                    walk(u(e + 8, "I"), EXIF_TAGS, 1)
                # GPS_IFD is not followed: its coordinates are never read.
        try:
            walk(u(4, "I"), IFD0_TAGS, 0)
        except (struct.error, IndexError):
            pass
        return out
    return {}

def one_decimal(v):
    return ("%.1f" % v).rstrip("0").rstrip(".")

def shutter(t):
    if not t or t <= 0: return ""
    if t < 1:
        return "1/%d" % min(SHUTTER_N, key=lambda n: abs(math.log(n * t)))
    return one_decimal(t)

def named(raw, table, what, pid):
    if not raw: return ""
    if raw not in table:
        print(f"  {pid}: no name for the {what} {raw!r}; shown as it is")
        return raw
    return table[raw]

def exposure_fields(raw, pid):
    """photos.yml's six fields, from exif_fields()."""
    return {
        "aperture": one_decimal(raw["fnumber"]) if raw.get("fnumber") else "",
        "shutter": shutter(raw.get("exposure")),
        "iso": str(int(raw["iso"])) if raw.get("iso") else "",
        "focal": one_decimal(raw["focal"]) if raw.get("focal") else "",
        "body": named(raw.get("model"), BODIES, "body", pid),
        "lens": named(raw.get("lens"), LENSES, "lens", pid),
    }

def assign_pins(items):
    """Each card's pin, walking photos.yml in order: a stored pin is kept where
    it is not the colour of any of the four before it; otherwise, or where
    there is none, a colour is chosen among the allowed ones, seeded by the
    photograph's id so a rerun chooses the same. Returns the ids chosen anew."""
    chosen, recent = [], []
    for it in items:
        allowed = [n for n in PINS if n not in recent[-PIN_SPACING:]]
        pin = it.get("pin", "")
        if pin not in allowed:
            pin = random.Random(it["id"]).choice(allowed)
            chosen.append(it["id"])
        it["pin"] = pin
        recent.append(pin)
    return chosen

def dims(path):
    out = subprocess.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(path)],
                         capture_output=True, text=True).stdout
    w = re.search(r"pixelWidth:\s*(\d+)", out); h = re.search(r"pixelHeight:\s*(\d+)", out)
    return (int(w.group(1)), int(h.group(1))) if w and h else (0, 0)

def jpeg_size(path):
    """A JPEG's own pixel size, read from its frame header."""
    d = pathlib.Path(path).read_bytes()
    for _, m, body, _ in segments(d):
        if m in (0xC0, 0xC1, 0xC2):
            h, w = struct.unpack(">HH", body[1:5])
            return w, h
    return 0, 0

def web_copy(src, dst, long_edge=None, width=None):
    """A web copy: sips at quality 78, matched to sRGB, every metadata segment
    dropped. Sized by its long edge, or by its width (never wider than the
    original)."""
    tmp = f"/tmp/_pc_{os.getpid()}.jpg"
    size = ["-Z", str(long_edge)] if long_edge else ["--resampleWidth", str(min(width, dims(src)[0]))]
    cmd = ["sips", *size, "-s", "format", "jpeg", "-s", "formatOptions", "78"]
    if os.path.exists(SRGB):                      # several originals are Display P3
        cmd += ["--matchTo", SRGB]
    subprocess.run(cmd + [str(src), "--out", tmp], capture_output=True)
    dst.parent.mkdir(parents=True, exist_ok=True)
    strip_metadata(tmp, dst)
    os.remove(tmp)

def rgb_rows(path):
    """A JPEG's pixels as (width, height, row(y) -> bytes of B,G,R triples):
    sips decodes it into an uncompressed BMP, read here without a dependency."""
    tmp = f"/tmp/_pf_{os.getpid()}.bmp"
    subprocess.run(["sips", "-s", "format", "bmp", str(path), "--out", tmp], capture_output=True, check=True)
    d = pathlib.Path(tmp).read_bytes(); os.remove(tmp)
    off, = struct.unpack_from("<I", d, 10)
    w, h, _, bpp = struct.unpack_from("<iiHH", d, 18)
    assert bpp == 24, f"{path}: sips wrote a {bpp}-bit BMP"
    stride, H = (w * 3 + 3) // 4 * 4, abs(h)
    def row(y):
        y = y if h < 0 else H - 1 - y          # a negative height: top row first
        return d[off + y * stride: off + y * stride + w * 3]
    return w, H, row

def _lin(c):
    c /= 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
LUM = [(0.0722 * _lin(i), 0.7152 * _lin(i), 0.2126 * _lin(i)) for i in range(256)]   # B, G, R

def finder_colour(path):
    """white or black, and the four corners' mean luminance (TL, TR, BL, BR)."""
    w, h, row = rgb_rows(path)
    a, z = round(FINDER_FROM * w / FINDER_CARD), round(FINDER_TO * w / FINDER_CARD)
    def patch(x0, y0):
        tot = 0.0
        for y in range(y0, y0 + z - a):
            r = row(y)
            for x in range(x0, x0 + z - a):
                b, g, rr = r[3 * x], r[3 * x + 1], r[3 * x + 2]
                tot += LUM[b][0] + LUM[g][1] + LUM[rr][2]
        return tot / (z - a) ** 2
    lums = [patch(a, a), patch(w - z, a), patch(a, h - z), patch(w - z, h - z)]
    return ("black" if sum(v > FINDER_GREY for v in lums) >= FINDER_CORNERS else "white"), lums

# ---------- photos.yml -----------------------------------------------------
def read_yaml(path):
    """Small reader for the flat list this file holds. No dependency needed."""
    if not path.exists(): return []
    items, cur = [], None
    for raw in path.read_text().splitlines():
        if raw.startswith("- "):
            cur = {}; items.append(cur); raw = "  " + raw[2:]
        if cur is None or not raw.strip() or raw.strip().startswith("#"): continue
        m = re.match(r"\s+([a-z_]+):\s*(.*)$", raw)
        if m:
            v = m.group(2).strip()
            if len(v) > 1 and v[0] == v[-1] == '"': v = v[1:-1]
            cur[m.group(1)] = v
    return items

def q(s):  # always quote, so an apostrophe or colon in a caption is safe
    return '"' + str(s).replace("\\", "\\\\").replace('"', '\\"') + '"'

FIELDS = ["id", "image", "mid", "full", "width", "height", "pin",
          "aperture", "shutter", "iso", "focal", "body", "lens", "finder",
          "title", "description", "place", "date", "alt", "camera"]

def write_yaml(items):
    out = ["# One entry per photograph. File order is display order — reorder freely.",
           "#",
           "# Generated fields, everything before title (id, image, mid, full, width,",
           "# height, pin; aperture, shutter, iso, focal, body, lens from the original's",
           "# EXIF; finder, the viewfinder's colour, white or black, from the grid copy's",
           "# corners), are rewritten by tools/build_photos.py. The words are yours:",
           "# title, description, place, date, alt, camera. Leave a field empty and the",
           "# page omits it; camera, filled, replaces the card's body and lens.",
           "#",
           "# date is prefilled from EXIF. The camera clock stays on Beijing time",
           "# abroad, so a photo taken late in the day overseas can be dated a day",
           "# ahead. Correct it here; nothing regenerates it.",
           ""]
    for it in items:
        first = True
        for k in FIELDS:
            v = it.get(k, "")
            lead = "- " if first else "  "; first = False
            out.append(f"{lead}{k}: {q(v) if v != '' else '\"\"'}")
        out.append("")
    DATA.write_text("\n".join(out))

# ---------- page markup ----------------------------------------------------
def esc(s):
    return (str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;"))

# The wide pages' content column (home, photography), from Quarto's page grid
# at the site's sizes: below 861, the screen less main's 20px padding a side;
# from 861, the screen less the grid's 1.5em gutters (27.75px at the body's
# 18.5px) and main's 40px padding, up to the page column's widest, 1089.5px
# less that padding, which it reaches at 1145.
PAD_PHONE, GUTTER, PAD_WIDE, PAGE_MAX = 20, 27.75, 40, 1089.5
COL_WIDE = 2 * (GUTTER + PAD_WIDE)           # 135.5: what the screen loses from 861
COL_MAX = PAGE_MAX - 2 * PAD_WIDE            # 1009.5
COL_CAPPED = round(COL_MAX + COL_WIDE)       # 1145: the column stops growing here

# How wide a gallery photograph is drawn, for srcset: the column, less its
# card (styles/pages/photography-page.scss). From 861 the page's content is
# min(100vw - 80px, 1200px), three columns 34px apart; 600-860 the screen
# less 20px a side, two columns 24px apart; one column below. The card takes
# 32px off a column's width from 600 (its 1px frame, 7px of padding, the 1px
# gold line, 5px of card and the 2px bevel, each side) and 28px below 600
# (6px of padding and 4px of card).
GRID_SIZES = ("(min-width: 1280px) 345.33px, "
              "(min-width: 861px) calc((100vw - 148px) / 3 - 32px), "
              "(min-width: 600px) calc((100vw - 64px) / 2 - 32px), "
              "calc(100vw - 68px)")
def px(v): return f"{v:.2f}".rstrip("0").rstrip(".") + "px"

def srcset(it):
    """Every copy there is of a photograph, each at its own pixel width."""
    out = []
    for key in ("image", "mid", "full"):
        path = it.get(key)
        if path and (ROOT / path).exists():
            out.append(f"{esc(path)} {jpeg_size(ROOT / path)[0]}w")
    return ", ".join(out)

# ---------- the cards -------------------------------------------------------
# A hairline between two fields: drawn, not a character, and read out as a
# comma by a screen reader. Each field is one unbreakable unit (.photo-field),
# so a line that wraps breaks only between fields, at a hairline; the gallery's
# script then turns the hairline at a break into the break itself.
SEP = '<span class="photo-sep"><span class="visually-hidden">, </span></span>'
def field(x): return f'<span class="photo-field">{x}</span>'
MAGNIFIER = ('<svg class="photo-label__glass" viewBox="0 0 12 12" aria-hidden="true" focusable="false">'
             '<circle cx="4.6" cy="4.6" r="3.6" fill="none" stroke="currentColor" stroke-width="1.3"/>'
             '<path d="M7.7 7.7 10.8 10.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>')

def pin_defs():
    """The pins' blur and seven gradients, once, in a hidden SVG."""
    grads = "".join(
        f'<radialGradient id="pin-{n}" cx="38%" cy="32%" r="72%"><stop offset="0" stop-color="{hi}"/>'
        f'<stop offset=".55" stop-color="{base}"/><stop offset="1" stop-color="{dark}"/></radialGradient>'
        for n, (base, hi, dark) in PINS.items())
    return ('<svg class="pin-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>'
            '<filter id="pin-blur" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="1.1"/></filter>'
            + grads + '</defs></svg>')

def pin(name):
    base, hi, dark = PINS[name]
    return ('<svg class="photo-pin" viewBox="-12 -12 24 24" aria-hidden="true" focusable="false">'
            '<ellipse cx="1.4" cy="2.2" rx="6.1" ry="5.8" fill="rgba(0,0,0,.30)" filter="url(#pin-blur)"/>'
            f'<circle r="6" fill="url(#pin-{name})"/>'
            f'<circle r="6" fill="none" stroke="{dark}" stroke-width=".45" opacity=".8"/>'
            '<ellipse cx="-2.1" cy="-2.3" rx="1.9" ry="1.2" fill="rgba(255,255,255,.75)" transform="rotate(-35 -2.1 -2.3)"/>'
            '</svg>')

def date_fields(it):
    return [field(esc(x)) for x in (it.get("place"), it.get("date")) if x]

def exposure_line(it):
    f = []
    if it.get("aperture"): f.append(f'<i>f</i>/{esc(it["aperture"])}')
    if it.get("shutter"):  f.append(f'{esc(it["shutter"])}&nbsp;s')
    if it.get("iso"):      f.append(f'ISO&nbsp;{esc(it["iso"])}')
    if it.get("focal"):    f.append(f'{esc(it["focal"])}&nbsp;mm')
    return [field(x) for x in f]

def gear_fields(it):
    if it.get("camera"): return [field(esc(it["camera"]))]   # Miller's words replace the names
    return [field(esc(x)) for x in (it.get("body"), it.get("lens")) if x]

def card_label(it):
    """Under the gold frame: the title (if Miller writes one), the date line,
    the exposure, the gear. The last line and "View larger" share one place,
    so the cue takes its place on hover without moving the card; a card with
    only a date keeps a line's room for it."""
    lines = []
    if it.get("title"): lines.append(f'<span class="photo-label__title">{esc(it["title"])}</span>')
    if date_fields(it): lines.append(f'<span class="photo-label__line photo-label__date">{SEP.join(date_fields(it))}</span>')
    rows = []
    if exposure_line(it): rows.append(f'<span class="photo-label__line photo-label__exp">{SEP.join(exposure_line(it))}</span>')
    if gear_fields(it):   rows.append(f'<span class="photo-label__line photo-label__gear">{SEP.join(gear_fields(it))}</span>')
    last = rows.pop() if rows else '<span class="photo-label__line photo-label__spare"></span>'
    lines += rows
    cue = f'<span class="photo-label__cue" aria-hidden="true">{MAGNIFIER}View larger</span>'
    lines.append(f'<span class="photo-label__swap">{last}{cue}</span>')
    return '<figcaption class="photo-label">' + "".join(lines) + "</figcaption>"

def lightbox_label(it):
    """The same fields, larger, for the lightbox, and the description."""
    out = []
    if it.get("title"): out.append(f'<p class="photo-lb__title">{esc(it["title"])}</p>')
    if date_fields(it): out.append(f'<p class="photo-lb__date">{SEP.join(date_fields(it))}</p>')
    if exposure_line(it): out.append(f'<p class="photo-lb__exp">{SEP.join(exposure_line(it))}</p>')
    if gear_fields(it): out.append(f'<p class="photo-lb__gear">{SEP.join(gear_fields(it))}</p>')
    if it.get("description"): out.append(f'<p class="photo-lb__desc">{esc(it["description"])}</p>')
    return '<div class="photo-lb">' + "".join(out) + "</div>"

def write_partial(items):
    rows = []
    for it in items:
        if not it.get("image"): continue
        w, h = it.get("width", ""), it.get("height", "")
        ratio = f"{w} / {h}" if w and h else "3 / 2"
        alt = str(it.get("alt") or "").strip()
        name = "" if alt else f' aria-label="{esc(link_label(it))}"'
        rows.append(
f'''<figure class="photo-item{" photo-item--finder-black" if it.get("finder") == "black" else ""}" id="{esc(it["id"])}">
  {pin(it["pin"])}
  <a class="lightbox photo-item__link" href="{esc(it["full"])}" data-gallery="photos" data-glightbox="description: .photo-lb-{esc(it["id"])}"{name}>
    <span class="photo-frame"><span class="photo-bevel"><span class="photo-shot">
      <img src="{esc(it["image"])}" srcset="{srcset(it)}"
           sizes="{GRID_SIZES}"
           width="{w}" height="{h}" style="aspect-ratio: {ratio}" loading="lazy" decoding="async"
           alt="{esc(alt)}">
      <span class="photo-finder" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
    </span></span></span>
  </a>
  {card_label(it)}
  <div class="glightbox-desc photo-lb-{esc(it["id"])}" hidden>{lightbox_label(it)}</div>
</figure>''')
    count, span = count_span(items)
    meta = f"{count} photograph{'s' if count != 1 else ''}" + (f", {span}" if span else "")
    write_if_changed(PARTIAL,
        "```{=html}\n"
        + pin_defs() + "\n"
        f'<p class="photo-count mono">{esc(meta)}</p>\n'
        '<div class="photo-grid" data-columns="3">\n' + "\n".join(rows) + "\n</div>\n"
        "```\n")

def count_span(items):
    years = sorted({str(it.get("date", ""))[:4] for it in items if it.get("date")})
    span = years[0] if len(years) == 1 else (f"{years[0]}–{years[-1]}" if years else "")
    return len([i for i in items if i.get("image")]), span

def write_if_changed(path, text):
    # A running preview watches these files; an unchanged write would set it off.
    if not path.exists() or path.read_text() != text:
        path.write_text(text)

def link_label(it):
    """A link's name where its photograph has no alt text of its own."""
    name = str(it.get("place") or it.get("date") or "").strip()
    return f"Photograph, {name} — open in gallery" if name else "Photograph — open in gallery"

def write_strip(items):
    """The home page's strip: the first STRIP_N photographs, uncropped.

    Each one is a flex item that grows in proportion to its own aspect ratio
    and carries that ratio as aspect-ratio, so a row shares one height and
    fills its width exactly. custom.scss lays the rows out per width.
    """
    shown = [it for it in items if it.get("image") and it.get("width") and it.get("height")]
    _, span = count_span(items)
    first = shown[:STRIP_N]
    gap = 12
    ar = [int(it["width"]) / int(it["height"]) for it in first]
    half = (len(first) + 1) // 2
    rows = [list(range(half)), list(range(half, len(first)))]
    def item(i):
        it = first[i]; w, h = int(it["width"]), int(it["height"])
        # The width this photograph is drawn at, per layout, so srcset picks
        # the smallest copy sharp enough there (styles/pages/home-page.scss):
        # from 861 one row of six sharing the column, 12px apart; from 600 two
        # rows of three, each sharing it; on a phone 180px tall.
        row = rows[0] if i < half else rows[1]
        one = ar[i] / sum(ar)                            # its share of the row of six
        two = ar[i] / sum(ar[j] for j in row)            # its share of its row of three
        sizes = (f"(min-width: {COL_CAPPED}px) {px((COL_MAX - gap * (len(first) - 1)) * one)}, "
                 f"(min-width: 861px) calc((100vw - {px(COL_WIDE + gap * (len(first) - 1))}) * {one:.5f}), "
                 f"(min-width: 600px) calc((100vw - {px(2 * PAD_PHONE + gap * (len(row) - 1))}) * {two:.5f}), "
                 f"{px(180 * ar[i])}")
        return (f'    <a class="photo-strip__item" href="photography.html#{esc(it["id"])}"'
                f' style="--ar: {ar[i]:.5f}; aspect-ratio: {w} / {h}" aria-label="{esc(link_label(it))}">'
                f'<img src="{esc(it["image"])}"'
                f' srcset="{srcset(it)}"'
                f' sizes="{sizes}"'
                f' width="{w}" height="{h}" loading="lazy" decoding="async" alt=""></a>')
    body = "\n".join('  <div class="photo-strip__row">\n' + "\n".join(item(i) for i in r) + "\n  </div>"
                     for r in rows if r)
    label = f'<span class="mono">{esc(span)}</span>' if span else ""   # the years, or nothing
    more = "View all photos"   # the pill's words; its arrow is drawn beside them, hidden from screen readers
    write_if_changed(STRIP,
        "```{=html}\n"
        '<section class="photo-strip">\n'
        f'<div class="sechead">\n  <h2>Photographs</h2>{label}\n</div>\n'
        f'<div class="photo-strip__rows">\n{body}\n</div>\n'
        f'<p class="photo-strip__more"><a class="home-pill" href="photography.html">{esc(more)}<span aria-hidden="true"> →</span></a></p>\n'
        "</section>\n"
        "```\n")

def write_row(items):
    """The About page's row: the first ROW_N photographs, their grid copies.

    The same layout as the strip's single row: each item grows in proportion
    to its aspect ratio and keeps it, so the three share one height and fill
    the text column (styles/pages/about-page.scss). Each links to its place in
    the gallery; its alt text is photos.yml's, and where that is empty the
    link takes the strip's name instead.
    """
    shown = [it for it in items if it.get("image") and it.get("width") and it.get("height")][:ROW_N]
    def item(it):
        w, h = int(it["width"]), int(it["height"])
        alt = str(it.get("alt") or "").strip()
        name = "" if alt else f' aria-label="{esc(link_label(it))}"'
        return (f'  <a class="photo-row__item" href="photography.html#{esc(it["id"])}"'
                f' style="--ar: {w / h:.5f}; aspect-ratio: {w} / {h}"{name}>'
                f'<img src="{esc(it["image"])}" width="{w}" height="{h}" loading="lazy" decoding="async"'
                f' alt="{esc(alt)}"></a>')
    write_if_changed(ROW,
        "```{=html}\n"
        '<div class="photo-row">\n' + "\n".join(item(it) for it in shown) + "\n</div>\n"
        "```\n")

def partials_only():
    """Rewrite the three partials from photos.yml alone. Nothing else is touched."""
    items = [it for it in read_yaml(DATA) if it.get("id") and (GRID / f"{it['id']}.jpg").exists()]
    fresh = assign_pins(items)          # in memory only: photos.yml is never written here
    if fresh:
        print(f"  build_photos: {len(fresh)} pin(s) missing or beside their own colour, chosen for this render; a full run will store them")
    write_partial(items); write_strip(items); write_row(items)

# ---------- main -----------------------------------------------------------
def main():
    if "--partials-only" in sys.argv[1:]:
        partials_only(); return
    if not SRC.is_dir():
        sys.exit(f"no {SRC}")
    existing = {it["id"]: it for it in read_yaml(DATA) if it.get("id")}
    order    = [it["id"] for it in read_yaml(DATA) if it.get("id")]
    seen, used, fresh = {}, set(), []

    files = sorted(p for p in SRC.iterdir()
                   if p.is_file() and p.suffix.lower() in (".jpg", ".jpeg", ".png"))
    for p in files:
        sha = hashlib.sha1(p.read_bytes()).hexdigest()[:12]
        if sha in seen:
            print(f"  duplicate, skipped: {p.name} (same file as {seen[sha]})"); continue
        seen[sha] = p.name
        date = exif_date(p) or "0000-00-00"
        n = 1
        while f"{date}-{n:02d}" in used: n += 1
        pid = f"{date}-{n:02d}"; used.add(pid)
        if p.name != pid + p.suffix.lower():
            target = p.with_name(pid + ".jpg")
            p.rename(target); p = target
            print(f"  renamed → {p.name}")
        g, m, f = GRID / f"{pid}.jpg", MID / f"{pid}.jpg", FULL / f"{pid}.jpg"
        if not g.exists(): web_copy(p, g, long_edge=GRID_W)
        if not m.exists(): web_copy(p, m, width=MID_W)
        if not f.exists(): web_copy(p, f, long_edge=FULL_W)
        w, h = dims(g)          # the served file's own size, not the original's
        it = existing.get(pid, {})
        it.update({"id": pid, "image": f"assets/photos/grid/{pid}.jpg",
                   "mid": f"assets/photos/mid/{pid}.jpg",
                   "full": f"assets/photos/full/{pid}.jpg", "width": w, "height": h})
        raw = exif_fields(p)
        for k, v in EXIF_FALLBACK.get(pid, {}).items():
            if not raw.get(k): raw[k] = v          # only where the original lacks it
        it.update(exposure_fields(raw, pid))
        it.setdefault("date", date)
        for k in ("title", "description", "place", "alt", "camera"): it.setdefault(k, "")
        existing[pid] = it
        if pid not in order: fresh.append(pid)

    items = [existing[i] for i in order if i in existing] + [existing[i] for i in fresh]
    # An entry whose original is not in photos-source/ is kept as it is (no
    # new copy is made for it); to take a photograph off the site, delete its
    # entry here and its original.
    missing = [it["id"] for it in items if not (SRC / f"{it['id']}.jpg").exists()]
    for pid in missing:
        print(f"  no original for {pid}: left as it is")
    fresh = assign_pins(items)
    if fresh:
        print(f"  pins chosen for {len(fresh)} photograph(s): {', '.join(fresh)}")
    for it in items:
        if (GRID / f"{it['id']}.jpg").exists():
            it["finder"] = FINDER_CHOSEN.get(it["id"]) or finder_colour(GRID / f"{it['id']}.jpg")[0]
    black = [it["id"] for it in items if it.get("finder") == "black"]
    print(f"  viewfinder black on {len(black)}: {', '.join(black) or 'none'}"
          + (f" ({', '.join(FINDER_CHOSEN)} chosen, not measured)" if FINDER_CHOSEN else ""))
    write_yaml(items); write_partial(items); write_strip(items); write_row(items)
    print(f"  {len(items)} photographs · photos.yml, _photo-grid.qmd, _photo-strip.qmd and _photo-row.qmd rewritten")

if __name__ == "__main__":
    main()
