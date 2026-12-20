#!/usr/bin/env python3
"""
The share tags Quarto writes, made consistent, after every render.

  Runs after every render (project: post-render in _quarto.yml).

  - Empty descriptions dropped. A page without a `description:` (home,
    Projects, Photography, About) gets
        <meta property="og:description" content="">
        <meta name="twitter:description" content="">
    from Quarto 1.9.38: it finds a paragraph for them, then writes the page's
    own description over it, which is empty. A card with no description tag
    simply has none; an empty one describes the page as nothing. Only those
    two exact lines are removed.
  - One title form. A shared page is titled "<page title> – Miller Liao"
    (the site's title), the home page "Miller Liao". Quarto adds the site's
    title itself only where a page has no `pagetitle:`; a page that sets one
    (Projects, Photography) is given it here.
  - The hero photograph's words. The pages without an image of their own
    share the hero photograph (_quarto.yml, open-graph), and with it the
    words the hero already has for it, its `photo:` in index.qmd, as the
    image's alt text.

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or every
page in _site when run by hand. Each change is made once: running it again
changes nothing.
"""
import html, os, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
EMPTY = ('<meta property="og:description" content="">\n',
         '<meta name="twitter:description" content="">\n')
DASH = " \u2013 "

def site_title():
    m = re.search(r'^website:\s*\n(?:\s*#.*\n)*\s+title:\s*"([^"]+)"', (ROOT / "_quarto.yml").read_text(encoding="utf-8"), re.M)
    return m.group(1) if m else ""

def hero_image():
    m = re.search(r'^\s+open-graph:\s*\n\s+image:\s*(\S+)', (ROOT / "_quarto.yml").read_text(encoding="utf-8"), re.M)
    return m.group(1).strip('"') if m else ""

def hero_alt():
    """The words the home page's hero has for its photograph (hero: photo:)."""
    front = (ROOT / "index.qmd").read_text(encoding="utf-8").split("\n---", 1)[0]
    m = re.search(r'^hero:\s*\n(?:.*\n)*?\s+photo:\s*"((?:[^"\\]|\\.)*)"', front, re.M)
    return m.group(1).replace('\\"', '"') if m else ""

def pages():
    listed = os.environ.get("QUARTO_PROJECT_OUTPUT_FILES")
    if listed:
        return [ROOT / p for p in listed.splitlines() if p.endswith(".html")]
    # Every page, but not the fragments the pages fetch (assets/secret/).
    return sorted(p for p in SITE.rglob("*.html") if "assets" not in p.relative_to(SITE).parts)

def titled(text, title):
    if not title:
        return text
    def one(m):
        value = html.unescape(m.group(2))
        if value == title or value.endswith(DASH + title):
            return m.group(0)
        return m.group(1) + html.escape(value + DASH + title, quote=True) + m.group(3)
    return re.sub(r'(<meta (?:property="og:title"|name="twitter:title") content=")([^"]*)(">)', one, text)

def with_alt(text, image, alt):
    if not image or not alt or "og:image:alt" in text:
        return text
    words = html.escape(alt, quote=True)
    for prop, attr in (("og:image", "property"), ("twitter:image", "name")):
        tag = re.search(r'<meta %s="%s" content="[^"]*/%s">\n' % (attr, prop, re.escape(image.lstrip("/"))), text)
        if tag:
            text = text[:tag.end()] + '<meta %s="%s:alt" content="%s">\n' % (attr, prop, words) + text[tag.end():]
    return text

def main():
    changed, title, image, alt = 0, site_title(), hero_image(), hero_alt()
    for page in pages():
        if not page.is_file():
            continue
        text = page.read_text(encoding="utf-8")
        tidy = text
        for tag in EMPTY:
            tidy = tidy.replace(tag, "")
        tidy = with_alt(titled(tidy, title), image, alt)
        if tidy != text:
            page.write_text(tidy, encoding="utf-8")
            changed += 1
    print("tidy_share_tags: {} page(s) tidied".format(changed), file=sys.stderr)

if __name__ == "__main__":
    main()
