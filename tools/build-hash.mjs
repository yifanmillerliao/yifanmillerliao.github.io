// The identity of a build: one hash over every file in a rendered site, each
// file's path and content, so two builds hash alike exactly when they would
// publish the same thing.
//
//   node tools/build-hash.mjs <site>                    print the build's hash
//   node tools/build-hash.mjs --approved <site> <meta>  exit 0, saying so, if
//       <site> is the build the baseline in <meta> (a tools/check meta.json)
//       approved; exit 1, saying why not, otherwise
//
// tools/check records the hash with every run, and --baseline promotes the
// last run only when its hash is this build's; tools/release.sh skips its
// pixel run when the release build's hash is the baseline's.
//
// Two renders of the same commit differ only where NORMALISE says, and only
// there is the content normalised before hashing: each entry is the files it
// applies to, what it replaces, and why. Anything else that differs makes a
// different build. HASH_VERSION changes whenever the rules change, so a hash
// is only ever compared with one made the same way.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HASH_VERSION = 1;
// Found by rendering one commit twice, in this folder and in a fresh
// worktree, and comparing every file: these, and only these, differed. Both
// are the source files' modification times, which a checkout resets; the
// footer's "Updated" date is the commit's, so it does not differ.
const NORMALISE = [
  // A listing's sort key for "file modified", in milliseconds, on each card of
  // the home page and Projects. Never shown, and nothing sorts by it.
  { files: /\.html$/, match: /data-listing-file-modified-sort="\d*"/g, with: 'data-listing-file-modified-sort=""' },
  // Each page's last-modified time in the sitemap.
  { files: /^sitemap\.xml$/, match: /<lastmod>[^<]*<\/lastmod>/g, with: '<lastmod></lastmod>' },
];

function files(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? files(dir, r) : e.isFile() ? [r] : [];
  });
}

export function buildHash(dir) {
  const all = crypto.createHash('sha256');
  all.update(`build-hash v${HASH_VERSION}\n`);
  for (const rel of files(dir).sort()) {
    let data = fs.readFileSync(path.join(dir, rel));
    for (const n of NORMALISE) if (n.files.test(rel)) data = Buffer.from(data.toString('latin1').replace(n.match, n.with), 'latin1');
    all.update(`${rel}\0${crypto.createHash('sha256').update(data).digest('hex')}\n`);
  }
  return `v${HASH_VERSION}:${all.digest('hex')}`;
}

// Whether a baseline approved this build: a full run, both schemes, nothing
// failing but the differences a baseline exists to approve, of this build.
export function approves(meta, hash) {
  const id = meta && meta.identity, run = meta && meta.run;
  const when = meta && meta.when ? `${meta.when.slice(0, 16).replace('T', ' ')} UTC` : 'an unknown date';
  if (!id || !run) return { ok: false, why: 'the baseline was saved before builds were identified, so it cannot vouch for this one' };
  if (!run.full) return { ok: false, why: 'the baseline is not a full run of both schemes' };
  if (!run.clean) return { ok: false, why: `the run the baseline came from failed (${(run.failures || []).join(', ')})` };
  if (id.build !== hash) return { ok: false, why: `this build differs from the one the baseline approved (${id.short}, ${when})` };
  return { ok: true, why: `this build is the one the baseline approved (${id.short}, ${when})` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  if (a[0] === '--approved' && a.length === 3) {
    let meta = null; try { meta = JSON.parse(fs.readFileSync(a[2], 'utf8')); } catch { /* no baseline */ }
    const v = meta ? approves(meta, buildHash(a[1])) : { ok: false, why: `no baseline at ${a[2]}` };
    console.log(v.why); process.exit(v.ok ? 0 : 1);
  } else if (a.length === 1) console.log(buildHash(a[0]));
  else { console.error('usage: node tools/build-hash.mjs <site> | --approved <site> <baseline meta.json>'); process.exit(2); }
}
