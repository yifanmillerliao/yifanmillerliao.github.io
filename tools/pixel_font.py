#!/usr/bin/env python3
"""
The secret section's pixel face: Departure Mono, cut down to the characters
the section uses.

  python3 tools/pixel_font.py --font PATH   # after the section's words change
  python3 tools/pixel_font.py --list        # the characters, and whether the face has each

PATH is DepartureMono-Regular.otf from the official release 1.500
(https://github.com/rektdeckard/departure-mono/releases/tag/v1.500,
DepartureMono-1.500.zip). The font is not kept in the repository; only the
subset is.

The characters are every one in assets/secret/secret.html, its words and
its data- attributes (the board's labels), and the digits, space and slash
the game writes for its count and score. It writes
assets/fonts/departure-mono-subset.woff2 with exactly those and rewrites the
face's block in assets/fonts/fonts.css, whose unicode-range is the same.
Render again afterwards. tools/check fails while the fragment uses a
character the range lacks; --list exits 1 in that case too.

The font is under the SIL Open Font License with no Reserved Font Name, so
the subset keeps its name; its copyright and licence records are kept.

Needs fontTools with Brotli (fonttools, and brotli or brotlicffi).
"""
import argparse, html.parser, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
FRAGMENT = ROOT / "assets/secret/secret.html"
FONTS = ROOT / "assets/fonts"
OUT = FONTS / "departure-mono-subset.woff2"
CSS = FONTS / "fonts.css"
FAMILY = "Departure Mono"
BLOCK_START = "/* The pixel face"
BLOCK_END = "/* end of the pixel face */\n"
EXPECT_NAME = "DepartureMono-Regular"
EXPECT_VERSION = "Version 1.500"
WRITTEN = "0123456789 /"        # what the game's script writes besides the fragment's words


class Chars(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.found = set()

    def handle_data(self, data):
        self.found.update(data)

    def handle_starttag(self, tag, attrs):
        for k, v in attrs:
            if k.startswith("data-") and v:
                self.found.update(v)


def fragment_chars():
    p = Chars()
    p.feed(FRAGMENT.read_text(encoding="utf-8"))
    return sorted(c for c in p.found | set(WRITTEN) if c == " " or not c.isspace())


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
        "/* The pixel face: Departure Mono 1.500 (Helena Zhang), cut down to the\n"
        "   characters the About page's secret section uses, its unicode-range the\n"
        "   same. Written by tools/pixel_font.py, which rebuilds the file and this\n"
        "   block; edit neither by hand. */\n"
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
    ap = argparse.ArgumentParser(description="Rebuild the secret section's pixel face from its words.")
    ap.add_argument("--font", help="DepartureMono-Regular.otf from the release 1.500")
    ap.add_argument("--list", action="store_true", help="list the characters and stop")
    a = ap.parse_args()
    used = fragment_chars()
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
        sys.exit("pixel_font: needs fontTools (pip install fonttools brotli)")
    font = TTFont(a.font, recalcTimestamp=False)
    name = font["name"]
    ps, version = str(name.getDebugName(6) or ""), str(name.getDebugName(5) or "")
    if ps != EXPECT_NAME or not version.startswith(EXPECT_VERSION):
        sys.exit("pixel_font: %s is %s, %s; expected %s, %s" % (a.font, ps, version, EXPECT_NAME, EXPECT_VERSION))
    cmap = font.getBestCmap()
    absent = [c for c in used if ord(c) not in cmap]
    if absent:
        sys.exit("pixel_font: the font has no glyph for %s" % " ".join("%r" % c for c in absent))
    points = [ord(c) for c in used]
    opts = subset.Options()
    opts.flavor = "woff2"
    opts.name_IDs = ["*"]
    opts.name_languages = ["*"]
    opts.notdef_outline = True
    sub = subset.Subsetter(opts)
    sub.populate(unicodes=points)
    sub.subset(font)
    subset.save_font(font, str(OUT), opts)
    css = CSS.read_text(encoding="utf-8")
    css_new = put_block(css, block(points))
    if css_new != css:
        CSS.write_text(css_new, encoding="utf-8")
    print("pixel_font: %d characters, %s %d bytes, fonts.css %s; render again so _site has them"
          % (len(points), OUT.relative_to(ROOT), OUT.stat().st_size, "rewritten" if css_new != css else "unchanged"))


if __name__ == "__main__":
    main()
