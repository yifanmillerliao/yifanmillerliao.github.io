#!/usr/bin/env bash
# Publish the site: push main, and put its build on gh-pages.
#
#   tools/release.sh                        check everything, ask, then push and publish
#   tools/release.sh --dry-run              everything up to the question; never pushes or publishes
#   tools/release.sh --dry-run --ref NAME   the same for a branch or commit not yet on main
#   tools/release.sh --full-check           run step 4's pixel check even when the
#                                           build is the one the baseline approved
#
# The site is built in a fresh git worktree of main, in a temporary folder, so
# only committed files can reach it: untracked drafts, notes and originals in
# this folder never do. The build needs nothing that git ignores (the photo
# originals and the portrait's are excluded from it anyway). The one thing it
# borrows from this folder is tools/check's baseline in _check/, so the
# release build is compared with the look last approved here.
#
# In order, each step stopping the release if it fails:
#   1. this folder is on main with no uncommitted changes to tracked files, and
#      main contains origin/main, so the push is a fast-forward;
#   2. Quarto is the pinned version, and _quarto.yml pins the same one;
#   3. the worktree renders, the build holds no originals or archives, and
#      the About page's secret section has its real handle, not "xxxx";
#   4. tools/check passes against the baseline, both colour schemes, and the
#      baseline has both. When the build is byte for byte the one the baseline
#      was saved from (tools/build-hash.mjs; the baseline was a full, passing
#      run of both schemes), there is nothing new to see, and the pixel run is
#      skipped, saying so; --full-check runs it anyway;
#   5. the pre-release audit passes (tools/local/audit.py, kept out of the
#      repository);
#   6. it lists what will change on the live site, and asks.
# Then it runs git push origin main, and quarto publish gh-pages --no-render
# from the worktree, and prints the new gh-pages commit with the command that
# puts the previous one back. A dry run reports every step that would stop a
# release and carries on, so one run shows everything there is to fix.

set -euo pipefail

QUARTO_VERSION=1.9.38   # the pinned Quarto; upgrade it here and in _quarto.yml together

REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO"

dry=0 ref=main full_check=0
while (( $# )); do
  case "$1" in
    --dry-run) dry=1 ;;
    --full-check) full_check=1 ;;
    --ref) ref=${2:?--ref needs a branch or commit}; shift ;;
    -h|--help) sed -n '2,/^$/s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) echo "tools/release.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
if [[ $ref != main ]] && (( ! dry )); then
  echo "tools/release.sh: --ref is for dry runs; a release always publishes main" >&2
  exit 2
fi

stops=()
step() { printf '\n== %s\n' "$*"; }
die()  { printf '\ntools/release.sh: %s\n' "$*" >&2; exit 1; }
stop() {
  if (( dry )); then
    stops+=("$*")
    printf '   !! a release would stop here: %s\n' "$*"
  else
    die "$*; nothing pushed or published"
  fi
}

logs="$REPO/_check/release"
mkdir -p "$logs"
tmp=${TMPDIR:-/tmp}
work=$(mktemp -d "${tmp%/}/site-release.XXXXXX")
cleanup() {
  git -C "$REPO" worktree remove --force "$work/site" >/dev/null 2>&1 || true
  rm -rf "$work"
  git -C "$REPO" worktree prune
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# ── 1. this folder ───────────────────────────────────────────────
step "1. this folder"
branch=$(git symbolic-ref --quiet --short HEAD || echo "a detached HEAD")
[[ $branch == main ]] || stop "this folder is on $branch, not main"
if ! git diff --quiet || ! git diff --cached --quiet; then
  stop "tracked files have uncommitted changes (see git status)"
fi
git fetch --quiet origin || die "git fetch origin failed"
sha=$(git rev-parse --verify --quiet "$ref^{commit}") || die "no branch or commit called $ref"
short=$(git rev-parse --short "$sha")
git merge-base --is-ancestor origin/main "$sha" ||
  stop "$ref does not contain origin/main, so the push would not be a fast-forward"
live=$(git rev-parse --verify --quiet origin/gh-pages) || die "origin has no gh-pages branch"
echo "   releasing $ref: $(git log -1 --format='%h %s' "$sha" | cut -c1-100)"
echo "   $(git rev-list --count "origin/main..$sha") commits ahead of origin/main"
echo "   the live site is gh-pages $(git rev-parse --short "$live"), $(git log -1 --format=%cd --date=format:'%Y-%m-%d %H:%M' "$live")"

# ── 2. Quarto ────────────────────────────────────────────────────
step "2. Quarto"
have=$(quarto --version 2>/dev/null || echo "not found")
if [[ $have == "$QUARTO_VERSION" ]]; then echo "   $have, the pinned version"
else stop "Quarto is $have; the site is pinned to $QUARTO_VERSION"; fi
# The same pin in _quarto.yml stops any render, preview included, under
# another version. The two must agree.
required=$(git show "$sha:_quarto.yml" | sed -n 's/^quarto-required: *"\{0,1\}\([^" ]*\)"\{0,1\} *$/\1/p')
[[ $required == "$QUARTO_VERSION" ]] ||
  stop "_quarto.yml pins quarto-required to '${required:-nothing}' and this script to $QUARTO_VERSION; change both together"

# ── 3. build ─────────────────────────────────────────────────────
step "3. build"
git worktree add --quiet --detach "$work/site" "$sha"
echo "   worktree of $short in $work/site"
if ( cd "$work/site" && quarto render ) >"$logs/render.log" 2>&1; then
  echo "   rendered: $(find "$work/site/_site" -type f | wc -l | tr -d ' ') files ($logs/render.log)"
else
  tail -20 "$logs/render.log" | sed 's/^/   /'
  die "quarto render failed (full log: $logs/render.log); nothing pushed or published"
fi
originals=$(cd "$work/site/_site" && find . -type f \( -path './photos-source/*' -o -path './assets/img/source/*' \
  -o -name 'main_page.jpeg' -o -name '*.docx' -o -name '*.zip' \) | head -5)
[[ -z $originals ]] || stop "the build contains originals or archives: $(echo $originals)"
# The game's last line names an Instagram handle; "xxxx" holds its place.
if grep -q 'xxxx' "$work/site/_site/assets/secret/secret.html" 2>/dev/null; then
  stop "the secret section's handle is still the placeholder (INS:xxxx in assets/secret/secret.html)"
fi

# ── 4. tools/check ───────────────────────────────────────────────
step "4. tools/check against this folder's baseline"
# The build the baseline approved needs no second look: the same files, byte
# for byte, as the full, passing run the baseline was saved from.
approved=""
if (( full_check )); then
  echo "   --full-check: running the pixel check whatever the build"
elif [[ -f $REPO/tools/build-hash.mjs ]]; then
  if approved=$(node "$REPO/tools/build-hash.mjs" --approved "$work/site/_site" "$REPO/_check/baseline/meta.json"); then
    echo "   pixel run skipped: $approved"
    echo "   (the same files byte for byte; tools/release.sh --full-check runs it anyway)"
  else
    echo "   $approved, so the full check runs"
    approved=""
  fi
fi
if [[ -z $approved ]]; then
  echo "   running, light and dark (a few minutes; progress in $logs/check.log)"
  if CHECK_STORE="$REPO/_check" "$work/site/tools/check" --no-render >"$logs/check.log" 2>&1; then
    check_ok=1
  else
    check_ok=0
  fi
  # This run's verdicts: the report up to its figures, without the list of
  # unused selectors (only its count).
  if grep -q '^tools/check ' "$logs/check.log"; then
    awk '/^tools\/check /{p=1} /^figures$/{p=0} /^script errors/{skip=0} p && !skip {print} /^site selectors that matched nothing/{skip=1}' "$logs/check.log" | sed 's/^/   /'
  else
    tail -20 "$logs/check.log" | sed 's/^/   /'
  fi
  (( check_ok )) || stop "tools/check found differences from the baseline (_check/last/report.txt; diff images in _check/last/diff/)"
  # A scheme the baseline lacks is reported, not failed, by tools/check; a
  # release needs both compared.
  if grep -q 'the baseline has no .* captures' "$logs/check.log"; then
    stop "the baseline lacks a colour scheme, so the release build was not compared in it"
  fi
fi

# ── 5. audit ─────────────────────────────────────────────────────
step "5. audit"
audit="$REPO/tools/local/audit.py"
mkdir "$work/live"
git archive "$live" | tar -x -C "$work/live"
if [[ ! -f $audit ]]; then
  stop "the pre-release audit is missing ($audit)"
elif python3 -I "$audit" "$REPO" origin/main "$sha" "$work/site/_site" "$work/live" | sed 's/^/   /'; then
  :
else
  stop "the audit found something new (above)"
fi

# ── 6. what changes on the live site ─────────────────────────────
step "6. what this changes on the live site"
python3 -I - "$work/site/_site" "$work/live" <<'PY'
import pathlib, re, sys
new, old = map(pathlib.Path, sys.argv[1:3])
def files(root):
    return {str(p.relative_to(root)): p for p in root.rglob("*") if p.is_file() and ".git" not in p.parts}
N, O = files(new), files(old)
for f in (".nojekyll",):          # quarto publish writes its own
    N.pop(f, None); O.pop(f, None)
# Pages published by `quarto publish` with a render carry the site's address in
# one line of script that tells internal links from external ones; a build
# published with --no-render asks the browser for it. Same behaviour.
link = re.compile(rb"var filterRegex = new RegExp\([^\n]*\);")
# The two fields tools/build-hash.mjs ignores: the source files' modification
# times, which every checkout resets (a listing card's sort key, the sitemap's
# lastmod). A file that differs only in them has not changed.
stamps = [(re.compile(rb'data-listing-file-modified-sort="\d*"'), b'data-listing-file-modified-sort=""'),
          (re.compile(rb"<lastmod>[^<]*</lastmod>"), b"<lastmod></lastmod>")]
def unstamped(data):
    for rx, rep in stamps: data = rx.sub(rep, data)
    return data
added, removed = sorted(set(N) - set(O)), sorted(set(O) - set(N))
changed, link_only, stamp_only, same = [], [], [], 0
for f in sorted(set(N) & set(O)):
    a, b = O[f].read_bytes(), N[f].read_bytes()
    if a == b: same += 1
    elif unstamped(a) == unstamped(b): stamp_only.append(f)
    elif link.sub(b"", unstamped(a)) == link.sub(b"", unstamped(b)): link_only.append(f)
    else: changed.append(f)
def show(title, items):
    if not items: return
    print(f"   {title}: {len(items)}")
    for f in items[:25]: print(f"      {f}")
    if len(items) > 25: print(f"      … {len(items) - 25} more")
show("changed", changed); show("added", added); show("removed", removed)
if link_only:
    print(f"   changed only in the external-link line (see the script): {len(link_only)}")
if stamp_only:
    print(f"   left out, differing only in the source files' timestamps (tools/build-hash.mjs): {len(stamp_only)}")
print(f"   unchanged: {same}")
if not (changed or added or removed or link_only):
    print("   the build is the same as the live site")
PY

# ── dry run: stop here ───────────────────────────────────────────
if (( dry )); then
  step "dry run: stopping before the question"
  if (( ${#stops[@]} )); then
    echo "   a release would have stopped at:"
    printf '     - %s\n' "${stops[@]}"
    exit 1
  fi
  echo "   every step passed. A release would now ask to push main ($short) to origin"
  echo "   and publish this build to gh-pages."
  exit 0
fi

# ── push and publish ─────────────────────────────────────────────
[[ -t 0 ]] || die "not run from a terminal, so there is no one to ask; nothing pushed or published"
step "push and publish"
echo "   This pushes main ($short) to origin, and replaces the live site"
echo "   (gh-pages $(git rev-parse --short "$live")) with the build above."
read -r -p "   Type 'publish' to go ahead, anything else to stop: " answer
[[ $answer == publish ]] || die "stopped; nothing pushed or published"
[[ $(git rev-parse main) == "$sha" ]] || die "main moved while the release ran; nothing pushed or published"

git push origin main || die "git push failed; nothing published"
( cd "$work/site" && quarto publish gh-pages --no-render --no-prompt --no-browser ) ||
  die "quarto publish failed after main was pushed; the live site should be unchanged (check: git fetch; git log -1 origin/gh-pages)"

git fetch --quiet origin
now=$(git rev-parse origin/gh-pages)
step "done"
echo "   main $short is on origin"
echo "   the live site is gh-pages $(git rev-parse --short "$now"), the build of $short"
echo "   to put the previous site back:"
echo "      git push --force origin $live:gh-pages"
