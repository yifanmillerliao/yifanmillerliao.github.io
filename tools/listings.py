#!/usr/bin/env python3
"""
After every render (post-render in _quarto.yml): the project listings, as
built, made into what the site shows.

  - Tags: each card keeps its tags as plain labels. Quarto writes each one with
    a click handler that filters the listing; it is taken out, so a tag is
    part of its card like the rest of it.
  - Topics: on the Projects page each card gets its topic (data-topic) from
    project-topics.tsv, one line per project folder, and the filter bar the
    topics in that file's order (data-topics), which its chips follow
    (assets/html/projects-filter.html). A project with no line there is
    reported here, and tools/check fails until it has one.
  - Numbers: each card's badge is its project's own number (data-number),
    its place in the Projects page's listing in full (its `order`), the same
    on the home page and whatever the topic filter hides
    (styles/components/cards.scss shows it).
  - The home page's peek: the card in the cut-off place, the third, becomes a
    door to the Projects page, one link with one pill, its own content hidden
    from screen readers (styles/pages/home-page.scss).

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or
every page in _site. Each change is made once: running it again changes
nothing.
"""
import html, os, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
TOPICS = ROOT / "project-topics.tsv"
LISTINGS = SITE / "listings.json"

ITEM = re.compile(r'(<div class="g-col-1" data-index="(\d+)"[^>]*?)(>\s*<a href="(\./(?:\.\./)*)?projects/([^/"]+)/index\.html" class="quarto-grid-link">)')
TAG_CLICK = re.compile(r'(<div class="listing-category") onclick="window\.quartoListingCategory\([^)]*\); return false;"')
BAR = re.compile(r'(<div id="project-filter-bar"[^>]*?)(>)')


def pages():
    listed = os.environ.get("QUARTO_PROJECT_OUTPUT_FILES")
    if listed:
        return [ROOT / p for p in listed.splitlines() if p.endswith(".html")]
    return sorted(p for p in SITE.rglob("*.html") if "assets" not in p.relative_to(SITE).parts)


def topics():
    out = {}
    for line in TOPICS.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        slug, _, topic = line.partition("\t")
        out[slug.strip()] = topic.strip()
    return out


def with_topics(text, table, missing):
    used = []
    def one(m):
        head, slug = m.group(1), m.group(5)
        topic = table.get(slug)
        if not topic:
            missing.add(slug)
            return m.group(0)
        if topic not in used:
            used.append(topic)
        if "data-topic=" in head:
            return m.group(0)
        return head + ' data-topic="' + html.escape(topic) + '"' + m.group(3)
    text = ITEM.sub(one, text)
    order = [t for t in table.values() if t in used]
    order = list(dict.fromkeys(order))
    def bar(m):
        if "data-topics=" in m.group(1):
            return m.group(0)
        return m.group(1) + ' data-topics="' + html.escape("|".join(order)) + '"' + m.group(2)
    return BAR.sub(bar, text, count=1)


def numbers():
    """Each project's number: its place in the Projects page's listing, as
    Quarto writes that listing's items in order (listings.json)."""
    import json
    try:
        listings = json.loads(LISTINGS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    items = next((l["items"] for l in listings if l.get("listing") == "/projects.html"), [])
    out = {}
    for i, path in enumerate(items):
        m = re.match(r"/projects/([^/]+)/index\.html$", path)
        if m:
            out[m.group(1)] = "%02d" % (i + 1)
    return out


def with_numbers(text, table):
    def one(m):
        head, slug = m.group(1), m.group(5)
        number = table.get(slug) or "%02d" % (int(m.group(2)) + 1)
        if "data-number=" in head:
            return m.group(0)
        return head + ' data-number="' + number + '"' + m.group(3)
    return ITEM.sub(one, text)


PEEK_CLASS = "home-peek"


def home_peek(text):
    """The home listing's third card as the door to the Projects page."""
    if PEEK_CLASS in text or 'class="home-projects"' not in text:
        return text
    m = next((m for m in ITEM.finditer(text) if m.group(2) == "2"), None)
    if not m:
        return text
    start = m.start()
    a_open = text.index("<a ", m.start(3))
    a_end = text.index("</a>", a_open)
    card_open = text.index(">", a_open) + 1
    inner = text[card_open:a_end]
    # The card is hidden from screen readers, and at its own height (not
    # Bootstrap's h-100, a 100% height with !important): the peek cuts it.
    inner = re.sub(r'<div class="quarto-grid-item([^"]*?) h-100', r'<div aria-hidden="true" class="quarto-grid-item\1', inner, count=1)
    prefix = m.group(4) or "./"
    door = ('<a href="' + prefix + 'projects.html" class="' + PEEK_CLASS + '">' + inner +
            '<span class="home-peek__pill">View all projects<span aria-hidden="true"> →</span></span></a>')
    head = text[start:a_open].replace('<div class="g-col-1"', '<div class="g-col-1 home-peek-cell"', 1)
    return text[:start] + head + door + text[a_end + len("</a>"):]


def main():
    table, missing, changed, nums = topics(), set(), 0, numbers()
    for page in pages():
        if not page.is_file():
            continue
        text = page.read_text(encoding="utf-8")
        if "quarto-listing" not in text:
            continue
        new = TAG_CLICK.sub(r"\1", text)
        if 'id="project-filter-bar"' in new:
            new = with_topics(new, table, missing)
        new = with_numbers(new, nums)
        new = home_peek(new)
        if new != text:
            page.write_text(new, encoding="utf-8")
            changed += 1
    for slug in sorted(missing):
        print("listings: no topic for projects/%s in project-topics.tsv" % slug, file=sys.stderr)
    print("listings: %d page(s) changed" % changed, file=sys.stderr)


if __name__ == "__main__":
    main()
