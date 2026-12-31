#!/usr/bin/env python3
"""
After every render (post-render in _quarto.yml): a project's title as it is
shown, a word struck out and others written over it by hand, on the title
block of its page and on its card (Projects, Home).

The front matter keeps the plain title, which the tab, search, the share card
and the listings' data read; `title-display`, one line, says how it is shown:

  title: "Would You Like Machine Learning with That?"
  title-display: "Would You Like ~~Ketchup~~ *Machine Learning* with That?"

~~…~~ is struck out (.title-strike, hidden from screen readers, who read the
plain title), *…* is written by hand (.title-scrawl, the handwritten face),
each drawn by styles/components/title-scrawl.scss. Left without its struck
words (and the space after each) and its marks, title-display has to read
exactly as title; when it does not, the title stays plain and this says so,
and tools/check fails while a title-display is not shown. The handwritten
face holds only the letters these write: after one changes,
tools/scrawl_font.py.

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or
every page in _site. Running it again changes nothing.
"""
import html, json, os, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
PROJECTS = ROOT / "projects"
MARK = re.compile(r"~~(.+?)~~|\*(.+?)\*")
QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"'})


def unquote(v):
    if len(v) > 1 and v[0] == v[-1] == '"':
        return json.loads(v)
    if len(v) > 1 and v[0] == v[-1] == "'":
        return v[1:-1].replace("''", "'")
    return v


def front_matter(path):
    """The page's title and title-display, each from its own line."""
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    out = {}
    for line in text[3:end].splitlines():
        m = re.match(r"(title|title-display):\s*(.+?)\s*$", line)
        if m:
            out[m.group(1)] = unquote(m.group(2))
    return out


def parse(display):
    """The display's parts in order: ("", text), ("strike", word), ("scrawl", words)."""
    parts, at = [], 0
    for m in MARK.finditer(display):
        if m.start() > at:
            parts.append(("", display[at:m.start()]))
        parts.append(("strike", m.group(1)) if m.group(1) is not None else ("scrawl", m.group(2)))
        at = m.end()
    if at < len(display):
        parts.append(("", display[at:]))
    return parts


def reading(parts):
    """What the shown title reads aloud: the parts that are not struck, each
    struck word's following space left out with it. None if a struck word has
    no space after it."""
    out, eat = [], False
    for kind, text in parts:
        if kind == "strike":
            if eat:
                return None
            eat = True
            continue
        if eat:
            if not text.startswith(" "):
                return None
            text, eat = text[1:], False
        out.append(text)
    return None if eat else "".join(out)


def displays():
    """{slug: (title, parts)} for every project whose page has a title-display;
    and the ones whose title-display does not read as their title."""
    found, wrong = {}, []
    for page in sorted(PROJECTS.glob("*/index.qmd")):
        fm = front_matter(page)
        if "title-display" not in fm:
            continue
        parts = parse(fm["title-display"])
        if not any(k == "scrawl" for k, _ in parts) or reading(parts) != fm.get("title", ""):
            wrong.append(page.parent.name)
            continue
        found[page.parent.name] = (fm["title"], parts)
    return found, wrong


def shown(rendered, title, parts):
    """The title's markup, from the text Quarto rendered (its quotes curled as
    it curled them) laid over the display's parts; None if the rendered text is
    not this title."""
    text = html.unescape(rendered)
    if text.translate(QUOTES) != title.translate(QUOTES):
        return None
    out, at, eat = [], 0, False
    for kind, part in parts:
        if kind == "strike":
            out.append('<span class="title-strike" aria-hidden="true">%s</span> ' % html.escape(part, quote=False))
            eat = True
            continue
        if eat:
            part, eat = part[1:], False
        piece = html.escape(text[at:at + len(part)], quote=False)
        at += len(part)
        out.append('<span class="title-scrawl">%s</span>' % piece if kind == "scrawl" else piece)
    return "".join(out)


H1 = re.compile(r'(<h1 class="title">)([^<]*)(</h1>)')


def card(slug):
    """A card linking to the project, up to its title's text."""
    return re.compile(r'(<a href="(?:\./|\.\./)*projects/' + re.escape(slug) +
                      r'/index\.html" class="quarto-grid-link">(?:(?!</a>).)*?'
                      r'<h5 class="no-anchor card-title listing-title">\s*)([^<]*?)(\s*</h5>)', re.S)


def pages():
    listed = os.environ.get("QUARTO_PROJECT_OUTPUT_FILES")
    if listed:
        return [ROOT / p for p in listed.splitlines() if p.endswith(".html")]
    return sorted(p for p in SITE.rglob("*.html") if "assets" not in p.relative_to(SITE).parts)


def main():
    found, wrong = displays()
    for slug in wrong:
        print("title_display: projects/%s: title-display does not read as its title once its struck words "
              "are left out (or has no *written* words); the title is shown plain" % slug, file=sys.stderr)
    changed, misses = 0, []
    for page in pages():
        if not page.is_file():
            continue
        text = page.read_text(encoding="utf-8")
        new = text
        rel = page.relative_to(SITE).as_posix() if page.is_relative_to(SITE) else page.name
        for slug, (title, parts) in found.items():
            if rel == "projects/%s/index.html" % slug:
                def h1(m):
                    markup = shown(m.group(2), title, parts)
                    if markup is None:
                        misses.append("%s (its title block)" % rel)
                        return m.group(0)
                    return m.group(1) + markup + m.group(3)
                new = H1.sub(h1, new, count=1)
            if "quarto-listing" in new:
                def one(m):
                    markup = shown(m.group(2), title, parts)
                    if markup is None:
                        misses.append("%s (the card for %s)" % (rel, slug))
                        return m.group(0)
                    return m.group(1) + markup + m.group(3)
                new = card(slug).sub(one, new)
        if new != text:
            page.write_text(new, encoding="utf-8")
            changed += 1
    for miss in misses:
        print("title_display: %s: the title there is not the page's title; left plain" % miss, file=sys.stderr)
    print("title_display: %d page(s) changed" % changed, file=sys.stderr)


if __name__ == "__main__":
    main()
