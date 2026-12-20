#!/usr/bin/env python3
"""
After every render (post-render in _quarto.yml): in the footer's row of the
site's four pages (page-footer: center, in _quarto.yml), the link to the page
itself is marked aria-current="page", which styles/components/footer.scss
also shows. An article is none of the four, so none is marked there.

The files are the ones the render wrote (QUARTO_PROJECT_OUTPUT_FILES), or
every page in _site. Running it again changes nothing.
"""
import os, pathlib, posixpath, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "_site"
CENTER = re.compile(r'(<div class="nav-footer-center">)(.*?)(</div>)', re.S)
LINK = re.compile(r'<a class="nav-link" href="([^"]+)"(?! aria-current)')


def pages():
    listed = os.environ.get("QUARTO_PROJECT_OUTPUT_FILES")
    if listed:
        return [ROOT / p for p in listed.splitlines() if p.endswith(".html")]
    return sorted(p for p in SITE.rglob("*.html") if "assets" not in p.relative_to(SITE).parts)


def main():
    changed = 0
    for page in pages():
        if not page.is_file():
            continue
        text = page.read_text(encoding="utf-8")
        here = page.relative_to(SITE).as_posix() if SITE in page.parents else page.name
        folder = posixpath.dirname(here)
        def mark(m):
            def one(a):
                target = posixpath.normpath(posixpath.join(folder, a.group(1)))
                return a.group(0) + (' aria-current="page"' if target == here else "")
            return m.group(1) + LINK.sub(one, m.group(2)) + m.group(3)
        new = CENTER.sub(mark, text, count=1)
        if new != text:
            page.write_text(new, encoding="utf-8")
            changed += 1
    print("footer_links: %d page(s) marked" % changed, file=sys.stderr)


if __name__ == "__main__":
    main()
