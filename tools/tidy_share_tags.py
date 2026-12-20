#!/usr/bin/env python3
"""
Drop the empty share descriptions Quarto writes, after every render.

  Runs after every render (project: post-render in _quarto.yml).

A page without a `description:` (home, Projects, Photography, About) gets
    <meta property="og:description" content="">
    <meta name="twitter:description" content="">
from Quarto 1.9.38: it finds a paragraph for them, then writes the page's own
description over it, which is empty. A card with no description tag simply has
none; an empty one describes the page as nothing. Only those two exact lines
are removed; a page with a description keeps its tags as Quarto wrote them.

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or every
page in _site when run by hand. After a Quarto upgrade that stops writing the
empty tags, this finds nothing and changes nothing.
"""
import os, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
EMPTY = ('<meta property="og:description" content="">\n',
         '<meta name="twitter:description" content="">\n')

def pages():
    listed = os.environ.get("QUARTO_PROJECT_OUTPUT_FILES")
    if listed:
        return [ROOT / p for p in listed.splitlines() if p.endswith(".html")]
    # Every page, but not the fragments the pages fetch (assets/secret/).
    return sorted(p for p in SITE.rglob("*.html") if "assets" not in p.relative_to(SITE).parts)

def main():
    changed = 0
    for page in pages():
        if not page.is_file():
            continue
        text = page.read_text(encoding="utf-8")
        tidy = text
        for tag in EMPTY:
            tidy = tidy.replace(tag, "")
        if tidy != text:
            page.write_text(tidy, encoding="utf-8")
            changed += 1
    print("tidy_share_tags: empty descriptions dropped from {} page(s)".format(changed),
          file=sys.stderr)

if __name__ == "__main__":
    main()
