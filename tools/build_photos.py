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
  - adds an entry to photos.yml if the photo is new, keeping any words that
    are already there. Nothing written by hand is ever overwritten. An entry
    whose original is missing is listed and left as it is.
  - regenerates _photo-grid.qmd, the markup the photography page includes,
    _photo-strip.qmd, the first few photographs on the home page, and
    _photo-row.qmd, the first three on the About page.

--partials-only rewrites just those three files from photos.yml. It never
touches an image, an original or photos.yml, so a reorder in photos.yml shows
on the next render without a full run.

Originals are never copied into _site; see the resources block in _quarto.yml.
"""
import hashlib, os, re, struct, subprocess, sys, pathlib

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

FIELDS = ["id", "image", "mid", "full", "width", "height", "title", "description",
          "place", "date", "alt", "camera"]

def write_yaml(items):
    out = ["# One entry per photograph. File order is display order — reorder freely.",
           "#",
           "# Generated fields (id, image, mid, full, width, height) are rewritten by",
           "# tools/build_photos.py. The words are yours: title, description, place,",
           "# date, alt, camera. Leave a field empty and the page omits it.",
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

# How wide a gallery photograph is drawn, for srcset: every photograph is its
# column's width (styles/pages/photography-page.scss): three columns 26px
# apart from 861, two 22px apart from 600, one on a phone. So at 390 a
# photograph is drawn 350px wide, 1050 device pixels at 3x, and takes the
# 1200px copy; a portrait's 800px grid copy is only 516-621px across.
GAP_THREE, GAP_TWO = 26, 22
def px(v): return f"{v:.2f}".rstrip("0").rstrip(".") + "px"
GRID_SIZES = (f"(min-width: {COL_CAPPED}px) {px((COL_MAX - 2 * GAP_THREE) / 3)}, "
              f"(min-width: 861px) calc((100vw - {px(COL_WIDE + 2 * GAP_THREE)}) / 3), "
              f"(min-width: 600px) calc((100vw - {px(2 * PAD_PHONE + GAP_TWO)}) / 2), "
              f"calc(100vw - {px(2 * PAD_PHONE)})")

def srcset(it):
    """Every copy there is of a photograph, each at its own pixel width."""
    out = []
    for key in ("image", "mid", "full"):
        path = it.get(key)
        if path and (ROOT / path).exists():
            out.append(f"{esc(path)} {jpeg_size(ROOT / path)[0]}w")
    return ", ".join(out)

def write_partial(items):
    rows = []
    for it in items:
        if not it.get("image"): continue
        w, h = it.get("width", ""), it.get("height", "")
        ratio = f"{w} / {h}" if w and h else "3 / 2"
        gl = []
        if it.get("title"): gl.append("title: " + str(it["title"]).replace(";", ","))
        desc_bits = [b for b in (it.get("description"), " · ".join(
            [x for x in (it.get("place"), it.get("date"), it.get("camera")) if x])) if b]
        if desc_bits: gl.append("description: " + " — ".join(desc_bits).replace(";", ","))
        meta_left, meta_right = it.get("place", ""), it.get("date", "")
        cap = []
        if it.get("title"): cap.append(f'<span class="photo-cap__title">{esc(it["title"])}</span>')
        if it.get("description"): cap.append(f'<span class="photo-cap__desc">{esc(it["description"])}</span>')
        if meta_left or meta_right:
            cap.append('<span class="photo-cap__meta">'
                       f'<span>{esc(meta_left)}</span><span>{esc(meta_right)}</span></span>')
        # Caption beside a portrait, under a landscape.
        pos = "right" if (w and h and int(h) > int(w)) else "bottom"
        rows.append(
f'''<figure class="photo-item" id="{esc(it["id"])}">
  <a class="lightbox photo-item__link" href="{esc(it["full"])}" data-gallery="photos"
     data-desc-position="{pos}" data-glightbox="{esc("; ".join(gl))}">
    <img src="{esc(it["image"])}" srcset="{srcset(it)}"
         sizes="{GRID_SIZES}"
         width="{w}" height="{h}" style="aspect-ratio: {ratio}" loading="lazy" decoding="async"
         alt="{esc(it.get("alt",""))}">
  </a>
  {'<figcaption class="photo-cap">' + "".join(cap) + "</figcaption>" if cap else ""}
</figure>''')
    count, span = count_span(items)
    meta = f"{count} photograph{'s' if count != 1 else ''}" + (f", {span}" if span else "")
    write_if_changed(PARTIAL, 
        "```{=html}\n"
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
    write_yaml(items); write_partial(items); write_strip(items); write_row(items)
    print(f"  {len(items)} photographs · photos.yml, _photo-grid.qmd, _photo-strip.qmd and _photo-row.qmd rewritten")

if __name__ == "__main__":
    main()
