#!/usr/bin/env python3
"""
The Chinese characters' face: Source Han Serif SC Regular, cut down to exactly
the CJK characters the built site uses.

  python3 tools/cjk_subset.py --font PATH   # after a render that changed the Chinese
  python3 tools/cjk_subset.py --list        # the characters, and whether the face has each

PATH is SourceHanSerifSC-Regular.otf from Adobe's release 2.003R
(https://github.com/adobe-fonts/source-han-serif/releases/tag/2.003R,
09_SourceHanSerifSC.zip, OTF/SimplifiedChinese/). The font is not kept in the
repository; only the subset is.

It reads every page in _site, collects the CJK characters in them (the same
ranges as filters/cjk-lang.lua), writes assets/fonts/source-han-serif-sc.woff2
with exactly those, and rewrites the face's block at the end of
assets/fonts/fonts.css, whose unicode-range is the same characters. Render
again afterwards, so _site has both. tools/check fails while a page uses a
character the range lacks. --list exits 1 in that case too.

Needs fontTools with Brotli (fonttools, and brotli or brotlicffi).
"""
import argparse, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
FONTS = ROOT / "assets/fonts"
OUT = FONTS / "source-han-serif-sc.woff2"
CSS = FONTS / "fonts.css"
FAMILY = "Source Han Serif SC"
BLOCK_START = "/* Source Han Serif SC"   # the block's first line; from it to the end is this tool's
EXPECT_NAME = "SourceHanSerifSC-Regular"
EXPECT_VERSION = "Version 2.003"

CJK = re.compile("[\u2e80-\u2fdf\u3000-\u303f\u3040-\u30ff\u3100-\u312f\u3190-\u31ff"
                 "\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef"
                 "\U00020000-\U0003ffff]")


def site_chars():
    """Each CJK character in the built pages, with the pages it is on."""
    if not SITE.is_dir():
        sys.exit("cjk_subset: no _site; render first")
    found = {}
    for page in sorted(SITE.rglob("*.html")):
        if "site_libs" in page.parts:
            continue
        rel = page.relative_to(SITE).as_posix()
        for c in sorted(set(CJK.findall(page.read_text(encoding="utf-8", errors="replace")))):
            found.setdefault(c, []).append(rel)
    return found


def css_chars():
    """The characters the face's unicode-range in fonts.css covers."""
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
    """Code points as unicode-range terms, runs joined: U+4E00, U+5E06-5E07."""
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
        "/* Source Han Serif SC 400 (Adobe, release 2.003R) for the Chinese in the\n"
        "   text: only the characters the built site uses, and its unicode-range the\n"
        "   same. Written by tools/cjk_subset.py, which rebuilds the file and this\n"
        "   block; edit neither by hand. */\n"
        "@font-face {\n"
        "  font-family: '%s';\n"
        "  font-style: normal;\n"
        "  font-weight: 400;\n"
        "  font-display: swap;\n"
        "  src: url(%s) format('woff2');\n"
        "  unicode-range: %s;\n"
        "}\n" % (FAMILY, OUT.name, ranges(points))
    )


def main():
    ap = argparse.ArgumentParser(description="Rebuild the Chinese face's subset from the built site.")
    ap.add_argument("--font", help="SourceHanSerifSC-Regular.otf from Adobe's release 2.003R")
    ap.add_argument("--list", action="store_true", help="list the characters and stop")
    a = ap.parse_args()
    used = site_chars()
    if a.list:
        have = css_chars()
        for c, pages in used.items():
            print("  %s U+%04X %s  %s" % (c, ord(c), "in the face" if ord(c) in have else "MISSING", ", ".join(pages)))
        lacking = [c for c in used if ord(c) not in have]
        print("%d CJK character(s) on the site, %d missing from the face" % (len(used), len(lacking)))
        sys.exit(1 if lacking else 0)
    if not a.font:
        ap.error("--font is needed to rebuild the subset (or --list to look)")
    try:
        from fontTools import subset
        from fontTools.ttLib import TTFont
    except ImportError:
        sys.exit("cjk_subset: needs fontTools (pip install fonttools brotli)")

    font = TTFont(a.font, recalcTimestamp=False)
    name = font["name"]
    ps, version = str(name.getDebugName(6) or ""), str(name.getDebugName(5) or "")
    if ps != EXPECT_NAME or not version.startswith(EXPECT_VERSION):
        sys.exit("cjk_subset: %s is %s, %s; expected %s, %s" % (a.font, ps, version, EXPECT_NAME, EXPECT_VERSION))
    cmap = font.getBestCmap()
    absent = [c for c in used if ord(c) not in cmap]
    if absent:
        sys.exit("cjk_subset: the font has no glyph for %s" % " ".join(absent))

    points = sorted(ord(c) for c in used)
    if points:
        opts = subset.Options()
        opts.flavor = "woff2"
        opts.name_IDs = ["*"]          # keeps the copyright and licence records
        opts.name_languages = ["*"]
        opts.notdef_outline = True
        sub = subset.Subsetter(opts)
        sub.populate(unicodes=points)
        sub.subset(font)
        subset.save_font(font, str(OUT), opts)
    elif OUT.exists():
        OUT.unlink()

    css = CSS.read_text(encoding="utf-8")
    at = css.find(BLOCK_START)
    head = (css[:at] if at >= 0 else css).rstrip("\n") + "\n"
    css_new = head + (block(points) if points else "")
    if css_new != css:
        CSS.write_text(css_new, encoding="utf-8")
    size = OUT.stat().st_size if points else 0
    print("cjk_subset: %d character(s) (%s), %s %d bytes, fonts.css %s; render again so _site has them"
          % (len(points), "".join(chr(p) for p in points), OUT.relative_to(ROOT), size,
             "rewritten" if css_new != css else "unchanged"))


if __name__ == "__main__":
    main()
