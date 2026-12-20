#!/usr/bin/env python3
"""
Lighter pages, after every render (project: post-render in _quarto.yml).

Three jobs on the rendered HTML, each on its own and each safe to run twice:

  math     Pandoc puts MathJax, and a polyfill before it, on every page it
           thinks may hold math, home and Projects included. MathJax stays
           only where the page has a `math` element (Pandoc's
           <span class="math inline|display">); the polyfill goes from every
           page (MathJax 3 runs without it in every browser the site supports).
  covers   A project card's cover, on any page with a listing, is served as
           WebP, near-lossless (about half the PNG's bytes, every pixel within
           2 levels), at most COVER_MAX wide. The widest a cover is drawn is
           557px (one card to a row at 599px; measured from 320 to 2560), so
           2x is 1114; the template's covers are 1200 and keep that size,
           since drawn from 1114 their lettering and pixel-art edges came out
           up to 199 levels apart from the PNG's (alike to the eye, past what
           tools/check forgives). A wider cover is made 1200. Made from
           the page's own image: at build time, next to it in _site, so no
           project's files change. Needs cwebp (libwebp); without it the
           covers stay PNG and a line says so. og:image keeps the PNG.
  strip    The home page's photo strip offers each photograph's 800px grid
           copy and 2000px full copy (srcset, written by tools/build_photos.py
           with the widths it is drawn at). On a phone a photograph's size is
           capped at what its grid copy covers at 3x (a 3x phone otherwise
           takes the 2000px copy for a landscape drawn 270-288px wide, 810-864
           device pixels against 800): at most 8% enlarged, for about a
           fifth of the bytes.
  images   In an article (a page under projects/), every image gets its width
           and height, read from the file, so nothing moves as images arrive;
           all but the first get loading="lazy" and decoding="async". The
           first stays eager: it is the one a reader may see at once.

  python3 tools/page_weight.py           what post-render runs
  python3 tools/page_weight.py --hero    remake the home hero's WebP copies,
                                         assets/img/hero-forest*.webp, from
                                         the JPEGs beside them (after the hero
                                         photograph changes); commit them

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or
every page in _site when run by hand.
"""
import os, pathlib, re, shutil, struct, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
COVER_MAX = 1200            # >= 2 x 557, the widest cover drawn (see above)
# Near-lossless: every pixel within 2 levels of the PNG's, full colour
# resolution. Lossy WebP, even at q95, halves the colour resolution, and the
# covers' thin coloured lines and lettering came out up to 40 levels off.
COVER_QUALITY = ["-near_lossless", "60", "-z", "6"]
HERO_QUALITY = ["-q", "82", "-m", "6"]

POLYFILL = re.compile(r'[ \t]*<script src="https://cdnjs\.cloudflare\.com/polyfill/v3/polyfill\.min\.js\?features=es6"></script>\n?')
MATHJAX = re.compile(r'[ \t]*<script defer="" src="https://cdn\.jsdelivr\.net/npm/mathjax@3/[^"]*" type="text/javascript"></script>\n?')
HAS_MATH = re.compile(r'class="math (?:inline|display)"')
IMG = re.compile(r"<img\b[^>]*>")
PHONE_DENSITY = 3           # the densest common phones
MAIN = re.compile(r'(<main\b[^>]*id="quarto-document-content"[^>]*>)(.*?)(</main>)', re.S)


def pages():
    listed = os.environ.get("QUARTO_PROJECT_OUTPUT_FILES")
    if listed:
        return [ROOT / p for p in listed.splitlines() if p.endswith(".html")]
    # Every page, but not the fragments the pages fetch (assets/secret/).
    return sorted(p for p in SITE.rglob("*.html") if "assets" not in p.relative_to(SITE).parts)


def size_of(path):
    """An image's intrinsic width and height, from its header."""
    b = path.read_bytes()[:65536]
    if b[:8] == b"\x89PNG\r\n\x1a\n":
        return struct.unpack(">II", b[16:24])
    if b[:4] == b"RIFF" and b[8:12] == b"WEBP":
        if b[12:16] == b"VP8X":
            return 1 + int.from_bytes(b[24:27], "little"), 1 + int.from_bytes(b[27:30], "little")
        if b[12:16] == b"VP8L":
            v = int.from_bytes(b[21:25], "little")
            return (v & 0x3FFF) + 1, ((v >> 14) & 0x3FFF) + 1
        if b[12:16] == b"VP8 ":
            w, h = struct.unpack("<HH", b[26:30])
            return w & 0x3FFF, h & 0x3FFF
    if b[:2] == b"\xff\xd8":
        i, data = 2, path.read_bytes()
        while i + 9 < len(data):
            if data[i] != 0xFF:
                break
            marker, n = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return w, h
            i += 2 + n
    if path.suffix.lower() == ".svg":
        t = b.decode("utf-8", "replace")
        m = re.search(r'viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)', t)
        if m:
            return round(float(m.group(1))), round(float(m.group(2)))
    return None


def attr(tag, name):
    m = re.search(r'\s%s="([^"]*)"' % re.escape(name), tag)
    return m.group(1) if m else None


def add_attrs(tag, pairs):
    extra = "".join(' %s="%s"' % (k, v) for k, v in pairs if attr(tag, k) is None)
    return tag[:-1].rstrip("/").rstrip() + extra + ">" if extra else tag


def trim_math(html):
    html = POLYFILL.sub("", html)
    if not HAS_MATH.search(html):
        html = MATHJAX.sub("", html)
    return html


def covers(html, page, cwebp, made):
    def one(m):
        tag = m.group(0)
        if "thumbnail-image" not in (attr(tag, "class") or ""):
            return tag
        src = attr(tag, "src")
        if not src or not re.search(r"\.(png|jpe?g)$", src, re.I):
            return tag
        source = (page.parent / src).resolve()
        if not source.is_file() or not cwebp:
            return tag
        target = source.with_suffix(".webp")
        if target not in made:
            wh = size_of(source)
            resize = ["-resize", str(COVER_MAX), "0"] if wh and wh[0] > COVER_MAX else []
            subprocess.run([cwebp, "-quiet", *COVER_QUALITY, *resize, "-metadata", "none", str(source), "-o", str(target)], check=True)
            made.add(target)
        return tag.replace('src="%s"' % src, 'src="%s"' % re.sub(r"\.(png|jpe?g)$", ".webp", src, flags=re.I))
    return IMG.sub(one, html)


def strip(html):
    """Cap the phone size of each strip photograph at its grid copy's 3x."""
    def one(m):
        tag = m.group(0)
        srcset, sizes = attr(tag, "srcset"), attr(tag, "sizes")
        if not srcset or not sizes or "/photos/grid/" not in srcset:
            return tag
        grid = re.search(r"/photos/grid/\S+ (\d+)w", srcset)
        parts = [p.strip() for p in sizes.split(",")]
        last = re.fullmatch(r"(\d+(?:\.\d+)?)px", parts[-1]) if parts else None
        if not grid or not last:
            return tag
        cap = int(grid.group(1)) // PHONE_DENSITY
        if float(last.group(1)) <= cap:
            return tag
        parts[-1] = "%dpx" % cap
        return tag.replace('sizes="%s"' % sizes, 'sizes="%s"' % ", ".join(parts))
    i = html.find('class="photo-strip"')
    if i < 0:
        return html
    j = html.find("</section>", i)
    return html[:i] + IMG.sub(one, html[i:j]) + html[j:]


def article_images(html, page):
    m = MAIN.search(html)
    if not m:
        return html
    count = [0]
    def one(im):
        tag, count[0] = im.group(0), count[0] + 1
        src = attr(tag, "src")
        pairs = []
        if src and not src.startswith(("http:", "https:", "data:")):
            file = (page.parent / src).resolve()
            wh = size_of(file) if file.is_file() else None
            if wh:
                pairs += [("width", wh[0]), ("height", wh[1])]
        if count[0] > 1:
            pairs += [("loading", "lazy"), ("decoding", "async")]
        return add_attrs(tag, pairs)
    body = IMG.sub(one, m.group(2))
    return html[:m.start(2)] + body + html[m.end(2):]


def hero():
    cwebp = shutil.which("cwebp")
    if not cwebp:
        sys.exit("page_weight: cwebp (libwebp) is needed to make the hero's WebP copies")
    for name in ("hero-forest", "hero-forest-mobile"):
        src = ROOT / "assets" / "img" / (name + ".jpg")
        subprocess.run([cwebp, "-quiet", *HERO_QUALITY, "-metadata", "none", str(src),
                        "-o", str(src.with_suffix(".webp"))], check=True)
        print("page_weight: wrote", src.with_suffix(".webp").relative_to(ROOT))


def main():
    if sys.argv[1:] == ["--hero"]:
        return hero()
    cwebp, made, changed = shutil.which("cwebp"), set(), 0
    if not cwebp:
        print("page_weight: no cwebp (libwebp) on this machine, so the card covers stay PNG", file=sys.stderr)
    for page in pages():
        if not page.is_file():
            continue
        html = page.read_text(encoding="utf-8")
        new = trim_math(html)
        if "thumbnail-image" in new:
            new = covers(new, page, cwebp, made)
        if 'class="photo-strip"' in new:
            new = strip(new)
        rel = page.relative_to(SITE).as_posix() if SITE in page.parents else ""
        if rel.startswith("projects/"):
            new = article_images(new, page)
        if new != html:
            page.write_text(new, encoding="utf-8")
            changed += 1
    print("page_weight: {} page(s) lightened, {} cover(s) made".format(changed, len(made)), file=sys.stderr)


if __name__ == "__main__":
    main()
