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

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or
every page in _site. Each change is made once: running it again changes
nothing.
"""
import html, os, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
TOPICS = ROOT / "project-topics.tsv"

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


def main():
    table, missing, changed = topics(), set(), 0
    for page in pages():
        if not page.is_file():
            continue
        text = page.read_text(encoding="utf-8")
        if "quarto-listing" not in text:
            continue
        new = TAG_CLICK.sub(r"\1", text)
        if 'id="project-filter-bar"' in new:
            new = with_topics(new, table, missing)
        if new != text:
            page.write_text(new, encoding="utf-8")
            changed += 1
    for slug in sorted(missing):
        print("listings: no topic for projects/%s in project-topics.tsv" % slug, file=sys.stderr)
    print("listings: %d page(s) changed" % changed, file=sys.stderr)


if __name__ == "__main__":
    main()
