#!/usr/bin/env python3
"""
The handwritten face of a title's written words: Caveat Brush, cut down to
the letters they use.

  /opt/anaconda3/bin/python3 tools/scrawl_font.py --font PATH   # after a title-display changes
  python3 tools/scrawl_font.py --list                           # the letters, and whether the face has each

PATH is CaveatBrush-Regular.ttf, version 1.096, from Google Fonts' repository
(https://github.com/google/fonts/tree/main/ofl/caveatbrush), kept in
tools/local/fonts/; only the subset is in the repository.

The letters are those between *…* in every project's title-display
(tools/title_display.py), and the space. It writes
assets/fonts/caveat-brush-subset.woff2 with exactly those and rewrites the
face's block in assets/fonts/fonts.css, whose unicode-range is the same.
Render again afterwards. tools/check fails while a title's written words use
a letter the range lacks; --list exits 1 in that case too.

The font is under the SIL Open Font License with no Reserved Font Name, so
the subset keeps its name; its copyright and licence records are kept.

Needs fontTools with Brotli (Anaconda's Python has both) to rebuild.
"""
import argparse, pathlib, re, sys

sys.dont_write_bytecode = True       # no __pycache__ beside the tools
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from title_display import displays   # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
FONTS = ROOT / "assets/fonts"
OUT = FONTS / "caveat-brush-subset.woff2"
CSS = FONTS / "fonts.css"
FAMILY = "Caveat Brush"
BLOCK_START = "/* The handwritten face"
BLOCK_END = "/* end of the handwritten face */\n"
EXPECT_NAME = "CaveatBrush-Regular"
EXPECT_VERSION = "Version 1.096"


def written_chars():
    found, _ = displays()
    chars = {" "}
    for _, parts in found.values():
        for kind, text in parts:
            if kind == "scrawl":
                chars.update(text)
    return sorted(chars)


def css_chars():
    text = CSS.read_text(encoding="utf-8")
    at = text.find(BLOCK_START)
    if at < 0:
        return set()
    m = re.search(r"unicode-range:([^;]+);", text[at:])
    have = set()
    for a, b in re.findall(r"U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?", m.group(1) if m else ""):
        have.update(range(int(a, 16), int(b or a, 16) + 1))
    return have


def ranges(points):
    out, run = [], []
    for p in sorted(points):
        if run and p == run[-1] + 1:
            run.append(p)
            continue
        if run:
            out.append(run)
        run = [p]
    if run:
        out.append(run)
    return ", ".join("U+%04X" % r[0] if len(r) == 1 else "U+%04X-%04X" % (r[0], r[-1]) for r in out)


def block(points):
    return (
        "/* The handwritten face: Caveat Brush 1.096 (Impallari Type), cut down to\n"
        "   the letters of the titles' written words (title-display), its\n"
        "   unicode-range the same. Written by tools/scrawl_font.py, which rebuilds\n"
        "   the file and this block; edit neither by hand. */\n"
        "@font-face {\n"
        "  font-family: '%s';\n"
        "  font-style: normal;\n"
        "  font-weight: 400;\n"
        "  font-display: swap;\n"
        "  src: url(%s) format('woff2');\n"
        "  unicode-range: %s;\n"
        "}\n" % (FAMILY, OUT.name, ranges(points)) + BLOCK_END
    )


def put_block(css, text):
    at = css.find(BLOCK_START)
    if at < 0:
        return css.rstrip("\n") + "\n" + text
    end = css.find(BLOCK_END, at)
    end = len(css) if end < 0 else end + len(BLOCK_END)
    return css[:at] + text + css[end:]


def main():
    ap = argparse.ArgumentParser(description="Rebuild the titles' handwritten face from their written words.")
    ap.add_argument("--font", help="CaveatBrush-Regular.ttf, version 1.096")
    ap.add_argument("--list", action="store_true", help="list the letters and stop")
    a = ap.parse_args()
    used = written_chars()
    if a.list:
        have = css_chars()
        lacking = [c for c in used if ord(c) not in have]
        print("%d characters, %d missing from the face: %s" % (len(used), len(lacking), "".join(used)))
        if lacking:
            print("missing: " + " ".join("%r U+%04X" % (c, ord(c)) for c in lacking))
        sys.exit(1 if lacking else 0)
    if not a.font:
        ap.error("--font is needed to rebuild the subset (or --list to look)")
    try:
        from fontTools import subset
        from fontTools.ttLib import TTFont
    except ImportError:
        sys.exit("scrawl_font: needs fontTools (Anaconda's Python, or pip install fonttools brotli)")
    font = TTFont(a.font, recalcTimestamp=False)
    name = font["name"]
    ps, version = str(name.getDebugName(6) or ""), str(name.getDebugName(5) or "")
    if ps != EXPECT_NAME or not version.startswith(EXPECT_VERSION):
        sys.exit("scrawl_font: %s is %s, %s; expected %s, %s" % (a.font, ps, version, EXPECT_NAME, EXPECT_VERSION))
    cmap = font.getBestCmap()
    absent = [c for c in used if ord(c) not in cmap]
    if absent:
        sys.exit("scrawl_font: the font has no glyph for %s" % " ".join("%r" % c for c in absent))
    points = [ord(c) for c in used]
    opts = subset.Options()
    opts.flavor = "woff2"
    opts.name_IDs = ["*"]
    opts.name_languages = ["*"]
    opts.notdef_outline = True
    opts.drop_tables += ["DSIG"]
    sub = subset.Subsetter(opts)
    sub.populate(unicodes=points)
    sub.subset(font)
    subset.save_font(font, str(OUT), opts)
    css = CSS.read_text(encoding="utf-8")
    css_new = put_block(css, block(points))
    if css_new != css:
        CSS.write_text(css_new, encoding="utf-8")
    print("scrawl_font: %d characters (%s), %s %d bytes, fonts.css %s; render again so _site has them"
          % (len(points), "".join(used), OUT.relative_to(ROOT), OUT.stat().st_size,
             "rewritten" if css_new != css else "unchanged"))


if __name__ == "__main__":
    main()
