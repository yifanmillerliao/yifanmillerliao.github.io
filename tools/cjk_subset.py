#!/usr/bin/env python3
"""
The Chinese characters' face: Adobe's Source Han Serif SC Regular, cut down to
exactly the CJK characters the built site uses, and renamed Site Han Serif SC.

  python3 tools/cjk_subset.py --font PATH   # after a render that changed the Chinese
  python3 tools/cjk_subset.py --list        # the characters, and whether the face has each

PATH is SourceHanSerifSC-Regular.otf from Adobe's release 2.003R
(https://github.com/adobe-fonts/source-han-serif/releases/tag/2.003R,
09_SourceHanSerifSC.zip, OTF/SimplifiedChinese/). The font is not kept in the
repository; only the subset is.

It reads every page in _site, collects the CJK characters in them (the same
ranges as filters/cjk-lang.lua), writes assets/fonts/site-han-serif-sc.woff2
with exactly those, and rewrites the face's block at the end of
assets/fonts/fonts.css, whose unicode-range is the same characters. Render
again afterwards, so _site has both. tools/check fails while a page uses a
character the range lacks. --list exits 1 in that case too.

The name. The font is under the SIL Open Font License with the Reserved Font
Name "Source", and under that licence a subset is a Modified Version, which
may not use a reserved name. So the subset is renamed, in its name table (the
family, full, PostScript and unique names; the Chinese-localized family name,
思源宋体, is dropped) and in its CFF table, and the stylesheet calls it the
same. Its copyright, trademark notice and licence records are kept as Adobe
wrote them, and so are its copyright line and reserved-name declaration in
assets/fonts/OFL.txt. The tool stops if "Source" is left in any other name.

Needs fontTools with Brotli (fonttools, and brotli or brotlicffi).
"""
import argparse, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
FONTS = ROOT / "assets/fonts"
OUT = FONTS / "site-han-serif-sc.woff2"
CSS = FONTS / "fonts.css"
FAMILY = "Site Han Serif SC"             # the subset's name: the original's, less the reserved "Source"
PS_NAME = "SiteHanSerifSC-Regular"
BLOCK_START = "/* The Chinese face"      # the block's first line ...
BLOCK_END = "/* end of the Chinese face */\n"   # ... and its last: between them is this tool's
KEEP_IDS = (0, 7, 13, 14)                # copyright, trademark notice, licence, licence URL: kept as written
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


def rename(font):
    """Give the subset its own name wherever the font names itself."""
    name = font["name"]
    name.names = [r for r in name.names if r.nameID not in (1, 2, 3, 4, 6, 16, 17, 18, 21, 22, 25)]
    version = str(name.getDebugName(5) or "").split(";")[0].replace("Version ", "")
    for nid, text in ((1, FAMILY), (2, "Regular"), (3, "%s;%s" % (version, PS_NAME)), (4, FAMILY), (6, PS_NAME)):
        name.setName(text, nid, 3, 1, 0x409)
    cff = font["CFF "].cff
    old = cff.fontNames[0]
    cff.fontNames = [PS_NAME]
    top = cff.topDictIndex[0]
    top.FullName, top.FamilyName = FAMILY + " Regular", FAMILY
    for fd in getattr(top, "FDArray", []):
        fd.FontName = fd.FontName.replace(old, PS_NAME)
    left = ["name %d: %r" % (r.nameID, r.toUnicode()) for r in name.names
            if r.nameID not in KEEP_IDS and ("source" in r.toUnicode().lower() or "思源" in r.toUnicode())]
    cff_names = [("FontName", cff.fontNames[0]), ("FullName", top.FullName), ("FamilyName", top.FamilyName)]
    cff_names += [("FDArray", fd.FontName) for fd in getattr(top, "FDArray", [])]
    left += ["CFF %s: %r" % (k, v) for k, v in cff_names if "source" in str(v).lower()]
    if left:
        sys.exit("cjk_subset: the reserved name is still in " + "; ".join(left))


def block(points):
    return (
        "/* The Chinese face: Adobe's Source Han Serif SC 400, release 2.003R, cut\n"
        "   down to the characters the built site uses, its unicode-range the same.\n"
        "   The font's licence reserves the name \"Source\" and a subset is a\n"
        "   modified version, so it is named Site Han Serif SC, here and in its own\n"
        "   name table; its copyright and licence records are kept. Written by\n"
        "   tools/cjk_subset.py, which rebuilds the file and this block; edit\n"
        "   neither by hand. */\n"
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
    """fonts.css with this tool's block replaced (or added at the end, or taken out)."""
    at = css.find(BLOCK_START)
    if at < 0:
        return (css.rstrip("\n") + "\n" + text) if text else css
    end = css.find(BLOCK_END, at)
    end = len(css) if end < 0 else end + len(BLOCK_END)
    return css[:at] + text + css[end:]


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
        rename(font)
        subset.save_font(font, str(OUT), opts)
    elif OUT.exists():
        OUT.unlink()

    css = CSS.read_text(encoding="utf-8")
    css_new = put_block(css, block(points) if points else "")
    if css_new != css:
        CSS.write_text(css_new, encoding="utf-8")
    size = OUT.stat().st_size if points else 0
    print("cjk_subset: %d character(s) (%s), %s %d bytes, fonts.css %s; render again so _site has them"
          % (len(points), "".join(chr(p) for p in points), OUT.relative_to(ROOT), size,
             "rewritten" if css_new != css else "unchanged"))


if __name__ == "__main__":
    main()
