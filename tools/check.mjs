// The engine behind tools/check; see that file for how to run it.
//
// For every page in _site, at every width in VIEWPORTS, in each colour scheme
// (light, then dark: the device's setting, which the site follows), it loads
// the page in headless Chrome (served over HTTP by this script) and:
//   - captures it whole, a screen at a time, and compares the pixels with the
//     baseline's;
//   - reports any sideways overflow, with what sticks out;
//   - measures every line of text against the ground under its letters, using
//     the text's computed colour, and reports anything under 4.5:1 (not text
//     inside aria-hidden, which is decoration and never read);
// The home page is captured once more with the easter egg open. Parts and
// overlays (STATES, OVERLAYS) are captured at 1280 and 390; the photography
// lightbox once more on a phone (PHONE: its user agent, touch, three device
// pixels to the CSS pixel), which is what puts glightbox in its mobile mode,
// with its label tested whole (PHONE_LABEL).
//
// The two schemes are two baselines in one folder: light captures are named
// `page@width`, dark ones `page@width.dark`. A baseline without dark captures
// (or without light ones) is reported as such and not compared.
//
// Once per run it also compares the site's own compiled CSS rules (between the
// two `--site-rules` markers in each scheme's stylesheet) with the baseline's, lists the
// site's selectors that matched nothing in any capture, and prints size
// figures: stylesheet lines, breakpoints, !important, colour literals outside
// the tokens file, and script lines. It also fails when a page uses a Chinese
// character that the Chinese face's subset lacks (cjkCoverage), or the About
// page's secret section one that its pixel face lacks (pixelCoverage), or a
// title-display is not shown or writes a letter its handwritten face lacks
// (titleDisplays), or a project has no topic (projectTopics), or the home
// page's peek is not laid out as a card or its photo credit crowds the doors
// or the words (homeLayout), or two cards in a row end their tags at
// different heights (cardTags), or the home page's construction strip
// has a colour that is no token's, or a PNG with metadata (constructionColours),
// or any image in the build carries metadata (imageMetadata).
//
// The About page is captured as a visitor first finds it, its secret section
// locked, and again unlocked (VARIANTS); the section's game and the navbar's
// dot are states (STATES).
//
// Fixed probes (PROBES) read the colour at points on the figure plates, the
// lightbox sheets, the hero and the photographs, and compare it with the
// baseline's: inside an image's box the pixel comparison forgives up to 32
// levels (resampling), which would let a dimmed plate or sheet through. The
// photo credit over the home hero is watched text: its lowest contrast is
// reported at every width, pass or fail.
//
// On the home page it also checks the browser's side of the schemes: what
// the page declares (color-scheme, theme-color), that Chrome's automatic
// darkening changes nothing, and that printing is light.
//
// The three web fonts, which the site loads from Google Fonts, are served
// from a saved copy in the store (fonts/; the first run saves them), so every
// run draws the same glyphs whatever the network or Google's servers hand out.
// Delete that folder to fetch them afresh, then look at what changed.
//
// Captures are taken with transitions off, the paper texture off wherever it
// is drawn (it is noise, and it is what makes screenshots large), the navbar unpinned so it scrolls
// with the page, and the footer's "Updated" date blanked, so that two runs of
// the same site give the same pixels. An article's Contents button (fixed at
// the bottom right on phones) would sit over different text in every screen
// of a page capture, so it is hidden there, and captured as a part instead,
// just past the title block where it first shows, with its sheet as an
// overlay; that it is hidden above that point is tested on its own.
//
// How a run is spread out. The work is a list of units (unitList): a page at
// a width in a scheme, a page's states at a width, an overlay, a behaviour
// test. Worker threads (--jobs; DEFAULT_JOBS) each drive a Chrome of their
// own and take the next unit as they finish one, longest first. Every unit
// gets a fresh browser context, so what it draws does not depend on what was
// drawn before it, and the results are put back in the order of the list:
// the report and the captures are the same whatever the number of workers
// (one worker and eight gave byte-identical captures, all 3,012). What made
// that so, besides the fresh contexts: no img.decode() in PREP, one raster
// thread, and a repaint once the page has settled and after each scroll
// (see PREP, launchChrome and captureShots).
//
// The three commands (see tools/check): --quick while working, the full check
// once the work is done, --baseline to approve it. A run records what it
// checked (identityOf: commit, Quarto, the build's hash, this check's hash)
// and whether it passed; --baseline makes the last full run the baseline
// when that run passed and checked this very build, instead of capturing
// again, and keeps the baseline it replaces as baseline-prev.

import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { buildHash } from './build-hash.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, '_site');
// Baselines and results; CHECK_STORE moves them (tools/release.sh points it at
// the main folder's, so a build in a worktree is compared with the same baseline).
const STORE = process.env.CHECK_STORE ? path.resolve(process.env.CHECK_STORE) : path.join(ROOT, '_check');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// The layout's tiers switch at 600, 861 and 1160 (styles/tokens.scss): each
// is checked on both sides, with the widths people use between them.
const VIEWPORTS = [[1440, 900], [1280, 800], [1160, 800], [1159, 800], [1024, 768], [861, 800], [860, 900], [600, 900], [599, 900], [390, 844], [320, 568]];
const MIN_CONTRAST = 4.5;
const TOKENS_FILE = 'styles/tokens.scss';

// ── arguments ──────────────────────────────────────────────────
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const SAVE = argv.includes('--baseline');
const QUICK = argv.includes('--quick');
const PROFILE = argv.includes('--profile');
// --quick: these widths, the first screens of each page, everything else in full.
const QUICK_WIDTHS = [1280, 861, 390], QUICK_SCREENS = 3;
// Workers, each with a Chrome of its own (--jobs N, or CHECK_JOBS). The
// results do not depend on how many; DEFAULT_JOBS is the fastest measured.
const DEFAULT_JOBS = 8;
const JOBS = Math.max(1, Math.floor(Number(opt('--jobs') || process.env.CHECK_JOBS || DEFAULT_JOBS)) || DEFAULT_JOBS);
const pageFilter = opt('--pages') ? opt('--pages').split(',') : null;
const widthFilter = opt('--widths') ? opt('--widths').split(',').map(Number) : QUICK ? QUICK_WIDTHS : null;
const viewports = VIEWPORTS.filter(([w]) => !widthFilter || widthFilter.includes(w));
const partial = Boolean(pageFilter || widthFilter);
// --scheme light|dark runs one scheme; with --baseline it replaces that
// scheme's half of the baseline and keeps the other's.
const SCHEMES = opt('--scheme') ? [opt('--scheme')] : ['light', 'dark'];
if (!SCHEMES.every((s) => s === 'light' || s === 'dark')) { console.error('tools/check: --scheme is light or dark'); process.exit(2); }
// A full run: every page and width, both schemes. Only a full run can become
// the baseline without capturing again.
const FULL = !partial && SCHEMES.length === 2;
// A capture's name: `page@width` in light (the names the light baseline has
// always had), `page@width.dark` in dark.
const sid = (key, w, scheme) => `${key}@${w}${scheme === 'dark' ? '.dark' : ''}`;
const schemeOf = (id) => (id.endsWith('.dark') ? 'dark' : 'light');
const rulesFile = (scheme, ext) => `site-rules${scheme === 'dark' ? '.dark' : ''}.${ext}`;
// In the store: the baseline, the one before it, the last full run, the last
// quick run, and the last partial run (--pages, --widths, --scheme).
const BASE_DIR = path.join(STORE, 'baseline'), PREV_DIR = path.join(STORE, 'baseline-prev'), LAST_DIR = path.join(STORE, 'last');
const FINAL_DIR = SAVE ? BASE_DIR : QUICK ? path.join(STORE, 'quick') : FULL ? LAST_DIR : path.join(STORE, 'partial');
const RUN_DIR = FINAL_DIR + '.partial';   // renamed into place when the run completes

// ── timing ─────────────────────────────────────────────────────
// Where a run's time goes, by phase, summed over the workers (--profile
// prints it; profile.json in the run's folder keeps it).
const PROF = {};
const pnow = () => Number(process.hrtime.bigint()) / 1e6;
const padd = (k, ms) => { const e = PROF[k] || (PROF[k] = { ms: 0, n: 0 }); e.ms += ms; e.n++; };
const timed = async (k, f) => { const t0 = pnow(); try { return await f(); } finally { padd(k, pnow() - t0); } };
const timedS = (k, f) => { const t0 = pnow(); try { return f(); } finally { padd(k, pnow() - t0); } };
const evalPhase = (expr) => expr === PREP ? 'navigation (settle)' : expr === HIDE_TEXT || expr === SHOW_TEXT ? 'text hide/show'
  : expr.startsWith('(async () => { window.scrollTo(0, ') ? 'scroll settle' : /^\(function (collect|probePoints|meets|siteRules|markTarget|whereTarget|markGraphics)\b/.test(expr) ? 'DOM checks' : 'other page scripts';

// ── PNG ────────────────────────────────────────────────────────
// The same pixels as before (RGBA, alpha 255 for RGB), each row's filter in
// a loop of its own.
function decodePNG(buf) {   // 8-bit RGB or RGBA, non-interlaced: what Chrome writes
  let i = 8, w = 0, h = 0, ct = 0, depth = 8, inter = 0; const idat = [];
  while (i < buf.length) {
    const n = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8);
    if (type === 'IHDR') { w = buf.readUInt32BE(i + 8); h = buf.readUInt32BE(i + 12); depth = buf[i + 16]; ct = buf[i + 17]; inter = buf[i + 20]; }
    else if (type === 'IDAT') idat.push(buf.subarray(i + 8, i + 8 + n));
    else if (type === 'IEND') break;
    i += 12 + n;
  }
  if (depth !== 8 || inter || (ct !== 2 && ct !== 6)) throw new Error(`PNG: only 8-bit RGB or RGBA, not interlaced (depth ${depth}, colour type ${ct})`);
  const bpp = ct === 6 ? 4 : 3, raw = zlib.inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat)), stride = w * bpp;
  const out = Buffer.alloc(w * h * 4);   // its own memory, so whole pixels can be read four bytes at a time
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const at = y * (stride + 1), f = raw[at], line = raw.subarray(at + 1, at + 1 + stride);
    if (f === 0) cur.set(line);
    else if (f === 1) { for (let x = 0; x < bpp; x++) cur[x] = line[x]; for (let x = bpp; x < stride; x++) cur[x] = (line[x] + cur[x - bpp]) & 255; }
    else if (f === 2) { for (let x = 0; x < stride; x++) cur[x] = (line[x] + prev[x]) & 255; }
    else if (f === 3) { for (let x = 0; x < bpp; x++) cur[x] = (line[x] + (prev[x] >> 1)) & 255; for (let x = bpp; x < stride; x++) cur[x] = (line[x] + ((cur[x - bpp] + prev[x]) >> 1)) & 255; }
    else if (f === 4) {
      for (let x = 0; x < bpp; x++) cur[x] = (line[x] + prev[x]) & 255;   // Paeth with no left neighbour is the one above
      for (let x = bpp; x < stride; x++) { const a = cur[x - bpp], b = prev[x], c = prev[x - bpp], p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); cur[x] = (line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255; }
    } else throw new Error(`PNG: filter ${f}`);
    const o = y * w * 4;
    if (bpp === 4) out.set(cur, o);
    else for (let x = 0, s = 0, d = o; x < w; x++, s += 3, d += 4) { out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2]; out[d + 3] = 255; }
    const tmp = prev; prev = cur; cur = tmp;
  }
  return { w, h, data: out };
}
// RGBA, no filters, the fastest compression: twice as fast as zlib's default
// for 12% more bytes, and the quickest to decode again.
function encodePNG({ w, h, data }) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) data.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const chunk = (type, body) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(tb) >>> 0); return Buffer.concat([len, tb, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

// ── contrast ───────────────────────────────────────────────────
const LUT = Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
const lum = (r, g, b) => 0.2126 * LUT[r] + 0.7152 * LUT[g] + 0.0722 * LUT[b];
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();

// The 5th-percentile contrast between the run's colour and the ground under
// the pixels its letters cover. N is the capture, G the same with text hidden.
// `top` and `left` are where the capture starts on the page.
// `k`: the capture's device pixels to a CSS pixel (a phone's 3; 1 elsewhere).
function measureRun(run, N, G, top, left = 0, k = 1) {
  const x0 = Math.max(0, Math.floor((run.x - left) * k)), x1 = Math.min(N.w, Math.ceil((run.x + run.w - left) * k));
  const y0 = Math.max(0, Math.floor((run.y - top) * k)), y1 = Math.min(N.h, Math.ceil((run.y + run.h - top) * k));
  const [fr, fg, fb, fa] = run.fg, out = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const px = (x + 0.5) / k + left, py = (y + 0.5) / k + top;
    if (run.excl && run.excl.some(([l, t, r, b]) => px >= l && px <= r && py >= t && py <= b)) continue;
    const i = (y * N.w + x) * 4;
    if (Math.abs(N.data[i] - G.data[i]) + Math.abs(N.data[i + 1] - G.data[i + 1]) + Math.abs(N.data[i + 2] - G.data[i + 2]) <= 30) continue;
    const r = G.data[i], g = G.data[i + 1], b = G.data[i + 2];
    const er = fa * fr + (1 - fa) * r, eg = fa * fg + (1 - fa) * g, eb = fa * fb + (1 - fa) * b;
    out.push([ratio(lum(Math.round(er), Math.round(eg), Math.round(eb)), lum(r, g, b)), r, g, b]);
  }
  if (out.length < 3) return null;
  out.sort((a, z) => a[0] - z[0]);
  const p = out[Math.floor(out.length * 0.05)];
  return { ratio: p[0], fg: hex(fr, fg, fb), ground: hex(p[1], p[2], p[3]) };
}

// What a graphic adds to the screen: N is the capture, H the same with the
// graphic hidden. Over the pixels it changes inside `box` (page coordinates),
// the 95th-percentile contrast between the pixel and what was under it, so a
// drawing's anti-aliased edges do not count against it but its core does.
function measureGraphic(box, N, H, top, left, k = 1) {
  const x0 = Math.max(0, Math.floor((box[0] - left) * k)), x1 = Math.min(N.w, Math.ceil((box[2] - left) * k));
  const y0 = Math.max(0, Math.floor((box[1] - top) * k)), y1 = Math.min(N.h, Math.ceil((box[3] - top) * k));
  const out = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * N.w + x) * 4;
    if (Math.abs(N.data[i] - H.data[i]) + Math.abs(N.data[i + 1] - H.data[i + 1]) + Math.abs(N.data[i + 2] - H.data[i + 2]) <= 3) continue;
    out.push([ratio(lum(N.data[i], N.data[i + 1], N.data[i + 2]), lum(H.data[i], H.data[i + 1], H.data[i + 2])), i]);
  }
  if (!out.length) return { ratio: 1, fg: '-', ground: '-', n: 0 };
  out.sort((a, z) => a[0] - z[0]);
  const [r, i] = out[Math.min(out.length - 1, Math.floor(out.length * 0.95))];
  return { ratio: r, fg: hex(N.data[i], N.data[i + 1], N.data[i + 2]), ground: hex(H.data[i], H.data[i + 1], H.data[i + 2]), n: out.length };
}

// ── a static server for _site ──────────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon', '.xml': 'application/xml', '.txt': 'text/plain' };
function serve() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(SITE, p);
    if (!f.startsWith(SITE) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ── Chrome over --remote-debugging-pipe ────────────────────────
// One browser per worker. Each unit gets a tab in a browser context of its
// own (a fresh renderer, cache and storage), so what it draws cannot depend
// on what the browser drew before: photographs are decoded at the size the
// unit first draws them, not at one a previous page left in the cache.
//
// Every page runs with its clock fixed inside the build's year (the footer's
// year, as built: the last commit's), mid-year: the footer's script shows the
// visitor's year once it is later (assets/html/scheme-toggle.html), so without
// this a run on New Year's Day would differ from the baseline. The clock moves
// on from there as time passes, for timers. CHECK_DEVICE_CLOCK=YYYY-MM-DD
// first sets the pages' clock to that day, as a device's would be, to show
// that the fixed one wins.
function buildYear() {
  const m = fs.existsSync(path.join(SITE, 'index.html')) && fs.readFileSync(path.join(SITE, 'index.html'), 'utf8').match(/class="footer-year">(\d{4})</);
  return m ? Number(m[1]) : new Date().getFullYear();
}
const CLOCK = (at) => `(() => { const R = Date, off = ${at} - R.now();
  function D(...a) { if (!new.target) return new R(R.now() + off).toString(); return a.length ? new R(...a) : new R(R.now() + off); }
  D.prototype = R.prototype; D.now = () => R.now() + off; D.parse = R.parse; D.UTC = R.UTC;
  Object.defineProperty(D, 'name', { value: 'Date' }); globalThis.Date = D; })()`;
async function launchChrome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-check-'));
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--force-color-profile=srgb', '--hide-scrollbars',
    // Software rendering, with images decoded before each frame is drawn: with
    // the GPU path, photographs came out resampled differently from one
    // session to the next.
    '--disable-gpu', '--disable-checker-imaging', '--run-all-compositor-stages-before-draw',
    // One raster thread: with several, which of them decodes an image first
    // (at the size drawn, or whole) varied from load to load, and with it a
    // photograph's pixels (the portrait, by up to 27 levels) and the edges of
    // rounded images (by one). With one, and the repaint at the end of PREP,
    // twenty loads of a page give one result.
    '--num-raster-threads=1',
    // A long run must not be slowed when the window is in the background.
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    `--user-data-dir=${dir}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  proc.stderr.on('data', () => {});
  const out = proc.stdio[3], inp = proc.stdio[4];
  let buf = Buffer.alloc(0), id = 1; const pending = new Map(), listeners = new Set();
  inp.on('data', (c) => {
    buf = Buffer.concat([buf, c]); let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const m = JSON.parse(buf.subarray(0, i).toString('utf8')); buf = buf.subarray(i + 1);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(p.method + ': ' + JSON.stringify(m.error))) : p.res(m.result); }
      else for (const l of [...listeners]) l(m);
    }
  });
  const send = (method, params = {}, sessionId) => { const m = { id: id++, method, params }; if (sessionId) m.sessionId = sessionId; out.write(JSON.stringify(m) + '\0'); return new Promise((res, rej) => pending.set(m.id, { res, rej, method })); };
  const on = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  const FONT_DIR = path.join(STORE, 'fonts');
  // A tab in a context of its own. `count` false: its font requests and script
  // errors are not the run's (the stylesheet read before the units start).
  const newTab = async ({ count = true } = {}) => {
    const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
    // In the background, as the browser's first tab is: the page has no
    // window focus, so a dialog that focuses its button on opening (the egg)
    // shows no focus ring, as it never has in a capture.
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, background: true });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = (method, params) => send(method, params, sessionId);
    const t = { s, sessionId, current: '', errors: [], fonts: { served: 0, saved: 0, errors: [] } };
    const offs = [];
    await s('Page.enable'); await s('Runtime.enable');
    // The clock (above launchChrome): a device's, if one is asked for, then
    // the build's year over it.
    if (process.env.CHECK_DEVICE_CLOCK) await s('Page.addScriptToEvaluateOnNewDocument', { source: CLOCK(Date.parse(`${process.env.CHECK_DEVICE_CLOCK}T12:00:00Z`)) });
    await s('Page.addScriptToEvaluateOnNewDocument', { source: CLOCK(Date.parse(`${buildYear()}-07-01T12:00:00Z`)) });
    // The device's scheme. The site follows it unless the visitor has chosen
    // one, and the context is new, so nobody has.
    t.setScheme = (scheme) => s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await t.setScheme('light');
    if (count) offs.push(on((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.exceptionThrown') t.errors.push(`${t.current}: ${m.params.exceptionDetails.exception?.description?.split('\n')[0] || m.params.exceptionDetails.text}`);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') t.errors.push(`${t.current}: console.error ${m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 160)}`);
    }));
    // Google Fonts, from the saved copy (see the top of this file).
    await s('Fetch.enable', { patterns: [{ urlPattern: 'https://fonts.googleapis.com/*' }, { urlPattern: 'https://fonts.gstatic.com/*' }] });
    offs.push(on(async (m) => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== sessionId) return;
      const { requestId, request } = m.params;
      try {
        const file = path.join(FONT_DIR, crypto.createHash('sha1').update(request.url).digest('hex'));
        let body, type;
        if (fs.existsSync(file)) {
          body = fs.readFileSync(file); type = JSON.parse(fs.readFileSync(file + '.json', 'utf8')).type; if (count) t.fonts.served++;
        } else {
          // The stylesheet Google returns depends on the browser asking, so ask as it does.
          const r = await fetch(request.url, { headers: { 'User-Agent': request.headers['User-Agent'] || '' } });
          if (!r.ok) throw new Error(`${r.status} ${request.url}`);
          body = Buffer.from(await r.arrayBuffer()); type = r.headers.get('content-type') || 'application/octet-stream';
          fs.mkdirSync(FONT_DIR, { recursive: true });
          fs.writeFileSync(file, body); fs.writeFileSync(file + '.json', JSON.stringify({ url: request.url, type, saved: new Date().toISOString() }));
          if (count) t.fonts.saved++;
        }
        await s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Access-Control-Allow-Origin', value: '*' }], body: body.toString('base64') });
      } catch (e) {
        if (count) t.fonts.errors.push(e.message.slice(0, 160));
        await s('Fetch.continueRequest', { requestId }).catch(() => {});
      }
    }));
    t.evaluate = (expr) => timed(evalPhase(expr), async () => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('page: ' + JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; });
    t.navigate = (url) => timed('navigation (load)', async () => {
      const loaded = new Promise((res, rej) => { const tm = setTimeout(() => { off(); rej(new Error('load timeout: ' + url)); }, 60000); const off = on((m) => { if (m.method === 'Page.loadEventFired' && m.sessionId === sessionId) { clearTimeout(tm); off(); res(); } }); });
      await s('Page.navigate', { url }); await loaded;
    });
    // A screenshot's pixels. Chrome's fast PNG: the same pixels as its
    // default one (compared on every kind of screen), in half the time.
    t.shot = async (clip) => {
      const r = await timed('capture (Chrome screenshot)', () => s('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false, clip: { ...clip, scale: 1 } }));
      const png = Buffer.from(r.data, 'base64');
      return { img: timedS('png decode', () => decodePNG(png)) };
    };
    t.close = async () => { for (const off of offs) off(); await send('Target.disposeBrowserContext', { browserContextId }).catch(() => {}); };
    return t;
  };
  const close = async () => { try { await Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 3000))]); } catch {} try { proc.kill(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
  return { newTab, close, pid: proc.pid };
}

// ── in the page ────────────────────────────────────────────────
// Steadies the page for capture and waits until everything has loaded.
const PREP = `(async () => {
  const st = document.createElement('style');
  // ::backdrop as well: the Contents sheet's fades in, and was captured part of
  // the way through, a different part each run.
  st.textContent = '*,*::before,*::after,::backdrop{transition:none!important;animation:none!important;caret-color:transparent!important}'
    + 'html{scroll-behavior:auto!important}#quarto-header{position:absolute!important;transform:none!important}'
    + ':root{--paper-texture:none!important}body{background-image:none!important}';
  document.head.appendChild(st);
  const pill = document.createElement('style'); pill.id = '__pill'; pill.textContent = '.contents-pill{display:none!important}';
  document.head.appendChild(pill);
  for (const p of document.querySelectorAll('.nav-footer-right p')) p.textContent = p.textContent.replace(/\\d{4}-\\d{2}-\\d{2}/, '0000-00-00');
  document.querySelectorAll('img[loading="lazy"]').forEach((i) => { i.loading = 'eager'; });
  await document.fonts.ready;
  // MathJax scales its formulas from the surrounding text's metrics, measured
  // when it typesets; if the web fonts arrive later, the formulas (and all
  // below them) land a fraction of a pixel off. Measure again, fonts loaded.
  if (window.MathJax && MathJax.startup && MathJax.startup.promise) {
    try { await MathJax.startup.promise; await document.fonts.ready; MathJax.startup.document.rerender(MathJax._.core.MathItem.STATE.METRICS); } catch (e) {}
  }
  // Every image loaded; not decoded by script. An img.decode() puts a decode
  // into Chrome's cache at a moment that depends on the machine's load, and
  // the screen came out drawn from it or from raster's own decode (a
  // photograph by up to 27 levels). Raster decodes what it draws in any case
  // (--disable-checker-imaging), so loaded is enough, and the same each time.
  await Promise.all([...document.images].map((i) => (i.complete ? Promise.resolve() : new Promise((r) => { i.onload = i.onerror = r; }))));
  const urls = new Set();
  for (const el of document.querySelectorAll('*')) { const bi = getComputedStyle(el).backgroundImage; if (bi && bi !== 'none') for (const m of bi.matchAll(/url\\("?([^")]+)"?\\)/g)) if (!m[1].startsWith('data:')) urls.add(m[1]); }
  await Promise.all([...urls].map((u) => new Promise((r) => { const i = new Image(); i.onload = i.onerror = r; i.src = u; })));
  // Everything has loaded; once the page has settled, paint it afresh, so
  // nothing of the first paint (drawn while images were still arriving) is
  // left on the screen. Repainting before the wait, not after, left the
  // corners of some rounded photographs a level apart from load to load.
  await new Promise((r) => setTimeout(r, 300));
  document.body.style.display = 'none'; document.body.offsetHeight; document.body.style.display = '';
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return { fontErrors: [...document.fonts].filter((f) => f.status === 'error').map((f) => f.family) };
})()`;
const HIDE_TEXT = `(() => { const st = document.createElement('style'); st.id = '__hide';
  st.textContent = '*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important}';
  document.head.appendChild(st); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`;
const SHOW_TEXT = `(() => { document.getElementById('__hide').remove(); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`;

// Everything the run needs from one state of a page: size and overflow, every
// visible line of text (and generated label, and formula) under `rootSel`, and
// which of the site's selectors match anything.
function collect(rootSel, selectorParts, watch = []) {
  const d = document, W = window, sx = W.scrollX, sy = W.scrollY;
  const memo = (fn) => { const m = new Map(); const g = (e) => { if (!e || e.nodeType !== 1) return fn.base; if (!m.has(e)) m.set(e, fn(e, g)); return m.get(e); }; return g; };
  const hidden = memo(Object.assign((e, up) => {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE|MJX-ASSISTIVE-MML)$/.test(e.tagName)) return true;
    const s = getComputedStyle(e);
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || parseFloat(s.opacity) === 0) return true;
    const r = e.getBoundingClientRect();
    if ((r.width <= 1 || r.height <= 1) && (s.overflow !== 'visible' || s.clip !== 'auto')) return true;
    return up(e.parentElement);
  }, { base: false }));
  const opacity = memo(Object.assign((e, up) => parseFloat(getComputedStyle(e).opacity) * up(e.parentElement), { base: 1 }));
  const clipBox = memo(Object.assign((e, up) => {
    const c = up(e.parentElement), s = getComputedStyle(e);
    if (e === d.documentElement || e === d.body || (s.overflowX === 'visible' && s.overflowY === 'visible')) return c;
    const r = e.getBoundingClientRect();
    return [Math.max(c[0], r.left), Math.max(c[1], r.top), Math.min(c[2], r.right), Math.min(c[3], r.bottom)];
  }, { base: [-1e9, -1e9, 1e9, 1e9] }));
  const rgba = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return [0, 0, 0, 0]; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const c0 = (c) => c.replace(/^"|"$/g, '').slice(0, 40);
  const keyOf = (e) => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '') + (e.id ? '#' + e.id : '');
  const runs = [];
  const textRects = (el) => { const out = []; const tw = d.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n; while ((n = tw.nextNode())) { if (!n.nodeValue.trim()) continue; const rg = d.createRange(); rg.selectNodeContents(n); for (const q of rg.getClientRects()) if (q.width >= 1 && q.height >= 3) out.push([q.left + sx, q.top + sy, q.right + sx, q.bottom + sy]); } return out; };
  // Every element the selector matches is a root (a part and the popup it opens).
  for (const root of rootSel ? [...d.querySelectorAll(rootSel)] : [d.body]) {
    const tw = d.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n;
    while ((n = tw.nextNode())) {
      if (!n.nodeValue.trim()) continue;
      // Text inside aria-hidden is decoration, never read (the home page's peek
      // card, greyed under its veil): no contrast is asked of it.
      const el = n.parentElement; if (!el || hidden(el) || el.closest('mjx-container, svg, [aria-hidden="true"]')) continue;
      const s = getComputedStyle(el), fill = s.webkitTextFillColor && s.webkitTextFillColor !== s.color ? s.webkitTextFillColor : s.color;
      const fg = rgba(fill); fg[3] *= opacity(el); const cb = clipBox(el);
      const rg = d.createRange(); rg.selectNodeContents(n);
      for (const q of rg.getClientRects()) {
        const cx = q.left + q.width / 2, cy = q.top + q.height / 2;
        if (q.width < 1 || q.height < 3 || cx < cb[0] || cx > cb[2] || cy < cb[1] || cy > cb[3]) continue;
        runs.push({ x: q.left + sx, y: q.top + sy, w: q.width, h: q.height, fg, key: keyOf(el), text: n.nodeValue.trim().slice(0, 40), watch: watch.findIndex((s) => el.closest(s)) });
      }
    }
    for (const m of root.querySelectorAll('mjx-container')) {
      if (hidden(m)) continue; const q = m.getBoundingClientRect(); if (q.width < 1 || q.height < 3) continue;
      const fg = rgba(getComputedStyle(m).color); fg[3] *= opacity(m);
      runs.push({ x: q.left + sx, y: q.top + sy, w: q.width, h: q.height, fg, key: 'formula', text: (m.querySelector('mjx-assistive-mml') || m).textContent.trim().slice(0, 40) });
    }
    // Generated labels (::before, ::after). An absolutely positioned one is
    // measured in its own box; any other in its element's box, clear of the
    // element's text and of its descendants' generated labels and formulas.
    const hasLabel = (el, p) => { const s = getComputedStyle(el, p), c = s.content; return c && c !== 'none' && c !== 'normal' && c !== '""' && !/^url\(/.test(c) && s.display !== 'none' && s.visibility !== 'hidden'; };
    const pad = (r, m) => [r[0] - m, r[1] - m, r[2] + m, r[3] + m];
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (el.closest('mjx-container, svg') || hidden(el)) continue;
      for (const p of ['::before', '::after']) {
        if (!hasLabel(el, p)) continue;
        const s = getComputedStyle(el, p), q = el.getBoundingClientRect(); if (q.width < 1 || q.height < 3) continue;
        const fg = rgba(s.webkitTextFillColor && s.webkitTextFillColor !== s.color ? s.webkitTextFillColor : s.color); fg[3] *= opacity(el);
        let box = [q.left + sx, q.top + sy, q.width, q.height], excl = null;
        if (s.position === 'absolute' && /px$/.test(s.width) && /px$/.test(s.height)) {
          const es = getComputedStyle(el), px = (v) => parseFloat(v) || 0;
          const w = px(s.width) + (s.boxSizing === 'border-box' ? 0 : px(s.paddingLeft) + px(s.paddingRight) + px(s.borderLeftWidth) + px(s.borderRightWidth));
          const h = px(s.height) + (s.boxSizing === 'border-box' ? 0 : px(s.paddingTop) + px(s.paddingBottom) + px(s.borderTopWidth) + px(s.borderBottomWidth));
          box = [q.left + sx + px(es.borderLeftWidth) + px(s.left), q.top + sy + px(es.borderTopWidth) + px(s.top), w, h];
        } else {
          excl = textRects(el).map((r) => pad(r, 3));
          for (const c of el.querySelectorAll('*')) if (c.matches('mjx-container') || hasLabel(c, '::before') || hasLabel(c, '::after')) { const r = c.getBoundingClientRect(); excl.push(pad([r.left + sx, r.top + sy, r.right + sx, r.bottom + sy], 2)); }
        }
        // Only the part a scrolling or clipping ancestor shows, as for text
        // (the search panel's last result, cut by the panel's foot, would
        // otherwise be measured against the scrim below it).
        const cb = clipBox(el);
        const x0 = Math.max(box[0], cb[0] + sx), y0 = Math.max(box[1], cb[1] + sy), x1 = Math.min(box[0] + box[2], cb[2] + sx), y1 = Math.min(box[1] + box[3], cb[3] + sy);
        if (x1 - x0 < 1 || y1 - y0 < 3) break;
        box = [x0, y0, x1 - x0, y1 - y0];
        runs.push({ x: box[0], y: box[1], w: box[2], h: box[3], fg, key: keyOf(el) + p, text: c0(s.content), excl });
        break;
      }
    }
  }
  const matched = [];
  selectorParts.forEach((sel, i) => { try { if (d.querySelector(sel)) matched.push(i); } catch {} });
  const vw = d.documentElement.clientWidth, offenders = [];
  if (d.documentElement.scrollWidth > vw) {
    for (const e of d.body.querySelectorAll('*')) {
      const q = e.getBoundingClientRect(); if (q.width === 0 || q.right <= vw + 0.5 || hidden(e)) continue;
      const cb = clipBox(e.parentElement); if (cb[2] <= vw + 0.5) continue;
      if (offenders.some((o) => o.el.contains(e))) continue;
      offenders.push({ el: e, desc: keyOf(e) + ' "' + (e.textContent || '').trim().slice(0, 30) + '" → ' + Math.round(q.right) + 'px' });
      if (offenders.length >= 3) break;
    }
  }
  // Photographs and other raster images, where resampling noise is allowed.
  const images = [];
  for (const e of d.querySelectorAll('img, *')) {
    if (hidden(e)) continue;
    const bi = e.tagName === 'IMG' ? 'img' : getComputedStyle(e).backgroundImage;
    if (bi !== 'img' && !/url\("?(?!data:)/.test(bi)) continue;
    const q = e.getBoundingClientRect(); if (q.width < 2 || q.height < 2) continue;
    images.push([Math.floor(q.left + sx), Math.floor(q.top + sy), Math.ceil(q.right + sx), Math.ceil(q.bottom + sy)]);
  }
  return { height: d.documentElement.scrollHeight, overflow: d.documentElement.scrollWidth - vw, offenders: offenders.map((o) => o.desc), runs, matched, images };
}

// The home page's layout, at each width and scheme it is captured in:
//   - in two columns (two cards on a row), four full cards, no peek, and the
//     pill to all the projects centred under the grid; in one column, no pill;
//   - the photo strip as far below the pill in two columns as below the peek
//     in one (the space after each, compared across every width captured);
//   - where the peek shows (one column), its card laid out as any card: its
//     cover as tall as the last card's where the cards are stacked, and as
//     tall as its own card side by side, as every card's;
//   - from 861, where the hero sits side by side, the photo credit at least
//     CREDIT_CLEAR clear of the doors and of the copy column's words (the
//     nearest distance between the boxes, the credit's visible lines only).
const CREDIT_CLEAR = 24;
function homeLayout() {
  const d = document, box = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
  const gap = (a, z) => Math.hypot(Math.max(0, a.left - z.right, z.left - a.right), Math.max(0, a.top - z.bottom, z.top - a.bottom));
  const out = {};
  const shown = (e) => e && e.getClientRects().length > 0 && getComputedStyle(e).display !== 'none';
  const cells = [...d.querySelectorAll('.home-projects .list.grid > [data-index]')].filter(shown), peek = cells.find((c) => c.classList.contains('home-peek-cell'));
  // Two columns: four full cards, no peek, and the pill to all the projects
  // centred under the grid.
  const grid = d.querySelector('.home-projects .list.grid'), more = d.querySelector('.home-projects__more');
  if (grid && cells.length && cells.length > 1 && Math.abs(cells[0].getBoundingClientRect().top - cells[1].getBoundingClientRect().top) < 1) {
    const gr = grid.getBoundingClientRect(), pill = shown(more) ? more.querySelector('a').getBoundingClientRect() : null;
    out.twoColumns = { cards: cells.filter((c) => !c.classList.contains('home-peek-cell')).length, peek: Boolean(peek),
      pill: pill ? { centre: +((pill.left + pill.right) / 2 - (gr.left + gr.right) / 2).toFixed(1), below: +(pill.top - gr.bottom).toFixed(1) } : null };
  } else if (shown(more)) out.strayPill = true;
  // The space from the pill (two columns) or the peek (one) to the photo strip.
  const strip = d.querySelector('.photo-strip'), last = shown(more) ? more.querySelector('a') : peek;
  if (strip && last) out.after = { from: shown(more) ? 'pill' : 'peek', gap: +(strip.getBoundingClientRect().top - last.getBoundingClientRect().bottom).toFixed(1) };
  if (peek) {
    const card = peek.querySelector('.quarto-grid-item'), img = peek.querySelector('img.thumbnail-image');
    const stacked = getComputedStyle(card).gridTemplateColumns.trim().split(/\s+/).length === 1;
    const pr = peek.getBoundingClientRect(), full = cells.filter((c) => c !== peek);
    const ref = full.find((c) => Math.abs(c.getBoundingClientRect().top - pr.top) < 1) || full[full.length - 1];
    const ks = getComputedStyle(card), inner = card.getBoundingClientRect().height - parseFloat(ks.borderTopWidth) - parseFloat(ks.borderBottomWidth);
    const want = stacked ? ref.querySelector('img.thumbnail-image').getBoundingClientRect().height : inner;
    out.peek = { cover: +img.getBoundingClientRect().height.toFixed(1), want: +want.toFixed(1), stacked };
  }
  const hero = d.querySelector('.home-hero'), credit = d.querySelector('.home-hero__credit'), doors = d.querySelector('.home-hero__doors'), copy = d.querySelector('.home-hero__copy');
  if (hero && credit && doors && copy && getComputedStyle(credit).position === 'absolute') {
    const lines = [...credit.querySelectorAll('.split__one, .split__half')].filter((e) => e.getClientRects().length && getComputedStyle(e).display !== 'none').map((e) => e.getBoundingClientRect());
    const cb = { left: Math.min(...lines.map((r) => r.left)), right: Math.max(...lines.map((r) => r.right)), top: Math.min(...lines.map((r) => r.top)), bottom: Math.max(...lines.map((r) => r.bottom)) };
    const ks = getComputedStyle(copy), kr = copy.getBoundingClientRect();
    const words = { left: kr.left + parseFloat(ks.paddingLeft), right: kr.right - parseFloat(ks.paddingRight), top: kr.top + parseFloat(ks.paddingTop), bottom: kr.bottom - parseFloat(ks.paddingBottom) };
    out.credit = { lines: new Set(lines.map((r) => Math.round(r.top))).size, doors: +gap(cb, box(doors.getBoundingClientRect())).toFixed(1), words: +gap(cb, words).toFixed(1) };
  }
  return out;
}

// The project cards' tags: where two cards share a row (the two-column tier),
// their last rows of tags at the same height. The peek is left out (its card
// is cut by its cell, its tags under the veil), and so is a card with no
// tags (the in-progress card).
function cardTags() {
  const cells = [...document.querySelectorAll('.quarto-listing .list.grid > [data-index]')]
    .filter((c) => c.offsetParent && !c.classList.contains('home-peek-cell') && c.querySelector('.listing-category'));
  const rows = {};
  for (const c of cells) { const k = Math.round(c.getBoundingClientRect().top + scrollY); (rows[k] = rows[k] || []).push(c); }
  return Object.values(rows).filter((r) => r.length > 1).map((r) => r.map((c) => ({
    n: c.dataset.number || c.dataset.index,
    last: +(Math.max(...[...c.querySelectorAll('.listing-category')].map((e) => e.getBoundingClientRect().bottom)) + scrollY).toFixed(1),
  })));
}

// The site's own rules, flattened, from the compiled stylesheet of one scheme.
// With a light and a dark theme Quarto links one stylesheet per scheme, marked
// data-mode, and in dark keeps the light one on underneath.
function siteRules(mode) {
  for (const sheet of document.styleSheets) {
    const m = sheet.ownerNode && sheet.ownerNode.dataset ? sheet.ownerNode.dataset.mode : null;
    if (m && m !== mode) continue;
    let list; try { list = sheet.cssRules; } catch { continue; }
    const rules = []; let on = false, found = false;
    const walk = (rs, ctx) => {
      for (const r of rs) {
        if (r instanceof CSSStyleRule) {
          const mark = r.style.getPropertyValue('--site-rules').trim();
          if (mark === 'start') { on = true; found = true; continue; }
          if (mark === 'end') { on = false; continue; }
          if (on) rules.push({ ctx, sel: r.selectorText, decls: [...r.style].map((p) => `${p}: ${r.style.getPropertyValue(p).trim()}${r.style.getPropertyPriority(p) ? ' !important' : ''}`) });
        } else if (r.cssRules) {
          const kind = r instanceof CSSMediaRule ? '@media' : r instanceof CSSContainerRule ? '@container' : r instanceof CSSSupportsRule ? '@supports' : '@group';
          walk(r.cssRules, ctx.concat(`${kind} ${r.conditionText || ''}`.trim()));
        }
      }
    };
    walk(list, []);
    if (found) return rules;
  }
  return null;
}

// Selector parts as they can be tested on a static page: no states, no
// generated boxes.
function testable(sel) {
  const parts = []; let depth = 0, cur = '';
  for (const ch of sel) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch; }
  parts.push(cur.trim());
  return parts.map((p) => ({ part: p, test: p.replace(/::?(before|after|backdrop|placeholder|selection|marker|-webkit-[a-z-]+|-moz-[a-z-]+)\b/g, '')
    .replace(/:(hover|focus-visible|focus-within|focus|active|visited|target)\b/g, '').trim().replace(/([>+~])$/, '$1 *') || '*' }));
}

// ── cascade order ──────────────────────────────────────────────
// Specificity of one selector part, as [ids, classes/attributes/pseudo-classes, types].
function splitTop(sel) { const parts = []; let depth = 0, cur = ''; for (const ch of sel) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch; } if (cur.trim()) parts.push(cur.trim()); return parts; }
function specificity(sel) {
  let a = 0, b = 0, c = 0, s = sel.replace(/:where\((?:[^()]|\([^()]*\))*\)/g, ' ');
  s = s.replace(/:(?:is|not|has|matches)\(((?:[^()]|\([^()]*\))*)\)/g, (m, args) => {
    const best = splitTop(args).map(specificity).sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]).pop() || [0, 0, 0];
    a += best[0]; b += best[1]; c += best[2]; return ' '; });
  c += (s.match(/::[\w-]+(\([^)]*\))?/g) || []).length; s = s.replace(/::[\w-]+(\([^)]*\))?/g, ' ');
  a += (s.match(/#[\w-]+/g) || []).length;
  b += (s.match(/\.[\w-]+/g) || []).length + (s.match(/\[[^\]]*\]/g) || []).length + (s.match(/:[\w-]+(\([^)]*\))?/g) || []).length;
  c += s.replace(/\[[^\]]*\]/g, ' ').replace(/:[\w-]+(\([^)]*\))?/g, ' ').replace(/[#.][\w-]+/g, ' ').split(/[\s>+~]+/).filter((t) => /^[a-zA-Z][\w-]*$/.test(t)).length;
  return [a, b, c];
}
// Pairs of the site's declarations that set one property to different values
// with equal specificity and importance, and that changed order since the
// baseline. Whether a pair can meet on one element is tested in the pages,
// leaving out elements where a stronger declaration of the same property
// (higher specificity, or !important against a normal pair) decides anyway.
function reorderedPairs(oldRules, newRules) {
  const decls = (rules) => { const seen = new Map(); return rules.flatMap((r) => r.decls.map((d) => {
    const m = d.match(/^([^:]+):\s*([\s\S]*?)( !important)?$/), k = `${r.ctx.join(' ')}|${r.sel}|${d}`, n = seen.get(k) || 0; seen.set(k, n + 1);
    return { id: `${k}#${n}`, ctx: r.ctx, sel: r.sel, prop: m[1], value: m[2], imp: Boolean(m[3]) }; })); };
  const A = decls(oldRules), B = decls(newRules), posA = new Map(A.map((d, i) => [d.id, i])), posB = new Map(B.map((d, i) => [d.id, i]));
  const byProp = new Map(); for (const d of B) if (posA.has(d.id)) (byProp.get(d.prop) || byProp.set(d.prop, []).get(d.prop)).push(d);
  const pairs = [], seen = new Set();
  const stronger = (prop, spec, imp) => B.filter((d) => d.prop === prop && (d.imp || !imp)).flatMap((d) => testable(d.sel).filter((p) => {
    if (d.imp && !imp) return true;
    const s = specificity(p.part); return s[0] - spec[0] || s[1] - spec[1] || s[2] - spec[2] ? (s[0] - spec[0] || s[1] - spec[1] || s[2] - spec[2]) > 0 : false;
  }).map((p) => ({ test: p.test, ctx: d.ctx })));
  for (const list of byProp.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const x = list[i], y = list[j];
    if (x.value === y.value || x.imp !== y.imp || (posA.get(x.id) < posA.get(y.id)) === (posB.get(x.id) < posB.get(y.id))) continue;
    for (const p of testable(x.sel)) for (const q of testable(y.sel)) {
      if (specificity(p.part).join() !== specificity(q.part).join()) continue;
      const k = [p.part, q.part, x.prop].join('|'); if (seen.has(k)) continue; seen.add(k);
      pairs.push({ a: p.test, b: q.test, ctxA: x.ctx, ctxB: y.ctx, over: stronger(x.prop, specificity(p.part), x.imp), desc: `${x.prop}: ${p.part} (${x.value}) ⇄ ${q.part} (${y.value})` });
    }
  }
  return pairs;
}
function meets(pairs) {   // in the page: which pairs can apply to one element here
  const holds = (ctx) => ctx.every((c) => c.startsWith('@media') ? matchMedia(c.slice(7)).matches : c.startsWith('@supports') ? CSS.supports(c.slice(10)) : true);
  const out = [];
  const decided = (e, over) => over.some((o) => { try { return holds(o.ctx) && e.matches(o.test); } catch { return false; } });
  pairs.forEach((p, i) => { try { if (holds(p.ctxA) && holds(p.ctxB) && [...document.querySelectorAll(p.a)].some((e) => e.matches(p.b) && !decided(e, p.over))) out.push(i); } catch {} });
  return out;
}

// ── size figures, from the sources ─────────────────────────────
function stats(rules) {
  const ls = (pattern) => { try { return execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', pattern], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return []; } };
  const scss = ls('*.scss').sort();
  const scripts = ls('assets/html/*.html').sort();
  const stripScss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const colourRx = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?)\(\s*[\d.]/g;
  const files = scss.map((f) => { const t = fs.readFileSync(path.join(ROOT, f), 'utf8'), code = stripScss(t);
    return { f, lines: t.split('\n').length - (t.endsWith('\n') ? 1 : 0), important: (code.match(/!important/g) || []).length, colours: f === TOKENS_FILE ? 0 : (code.match(colourRx) || []).length }; });
  const markup = [...ls('assets/html/*.html'), ...ls('*.qmd')];
  const markupColours = markup.map((f) => { const t = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, ''); return [f, (t.match(colourRx) || []).length]; }).filter(([, n]) => n);
  const js = scripts.map((f) => { const t = fs.readFileSync(path.join(ROOT, f), 'utf8'); const blocks = f.endsWith('.js') ? [t] : [...t.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    return [f, blocks.reduce((n, b) => n + b.split('\n').filter((l) => l.trim()).length, 0)]; }).filter(([, n]) => n);
  const widths = new Set(), containers = new Set();
  for (const r of rules || []) for (const c of r.ctx) {
    if (c.startsWith('@media')) for (const m of c.matchAll(/(min|max)-width:\s*([\d.]+)px/g)) widths.add(m[1] === 'max' ? Math.round(parseFloat(m[2]) + 0.02) : Math.round(parseFloat(m[2])));
    if (c.startsWith('@container')) for (const m of c.matchAll(/([\w-]*)\s*\(?width\s*[<>]=?\s*([\d.]+)px/g)) containers.add(`${m[2]}`);
  }
  const compiledImportant = (rules || []).reduce((n, r) => n + r.decls.filter((d) => d.endsWith('!important')).length, 0);
  return { files, markupColours, js, widths: [...widths].sort((a, b) => a - b), containers: [...containers].sort((a, b) => a - b), compiledImportant };
}

// ── probes ─────────────────────────────────────────────────────
const ARTICLE = 'lichess-evaluation-selection';   // the flagship article, used by the probes and the states
// A point on a part, read as the mean of a 5×5 patch. `at` is x, y inside the
// part's box: a number is pixels from the left/top (negative: from the
// right/bottom), a string a percentage. `on` is where it is read: the page
// (default), the open egg, or an overlay (OVERLAYS' name). `tol` is how many
// levels a channel may move: flat colours 2; photographs, resampled afresh
// each session, 12 (a 14% dim moves a mid-tone some 30). `from` reads it only
// from that width up.
const PROBES = [
  { page: ARTICLE, name: 'figure plate', sel: 'main figure img', at: [6, 6] },
  { page: 'chr7-crispr-screen-reanalysis', name: 'figure white', sel: 'main figure img', at: [6, 6] },
  { page: 'projects', name: 'card cover', sel: '.quarto-grid-item .thumbnail-image', at: [-8, -8], tol: 12 },
  { page: 'index', name: 'hero photo', sel: '.home-hero', at: ['96%', '8%'], tol: 12 },
  // Below 861 (the postcard) the photograph is its own element; a point
  // between the kicker and the credit, clear of both.
  { page: 'index', name: 'hero photo, stacked', sel: '.home-hero__photo', at: ['50%', '58%'], tol: 12 },
  // The wash settling into the page, bottom left, where the hero has a
  // ground of its own: side by side, from 861.
  { page: 'index', name: 'hero ground', sel: '.home-hero', at: [8, -8], from: 861 },
  { page: 'index', name: 'strip photo', sel: '.photo-strip img', at: ['50%', '50%'], tol: 12 },
  { page: 'about', name: 'portrait', sel: '.about-portrait img', at: ['50%', '30%'], tol: 12 },
  { page: 'photography', name: 'gallery photo', sel: '.photo-grid img', at: ['50%', '50%'], tol: 12 },
  // A card's paper, in its side margin, grain and all.
  { page: 'photography', name: 'card paper', sel: '.photo-item', at: [4, '50%'] },
  { page: 'index', on: 'egg', name: 'egg picture', sel: 'dialog.egg img', at: ['50%', '50%'], tol: 12 },
  { page: ARTICLE, on: 'lightbox', name: 'lightbox sheet', sel: '.ginner-container', at: [-12, -12] },
  { page: ARTICLE, on: 'lightbox', name: 'lightbox plate', sel: '.gslide-image img', at: [6, 6] },
  { page: 'chr7-crispr-screen-reanalysis', on: 'lightbox', name: 'lightbox frame', sel: '.gslide-image img', at: [6, 6] },
  // The photography page's lightbox has no sheet: the photograph hangs on
  // the page's own colour, read just outside its frame and label.
  { page: 'photography', on: 'lightbox', name: 'lightbox wall', sel: '.ginner-container', at: [-12, -12] },
  { page: 'photography', on: 'lightbox', name: 'lightbox photo', sel: '.gslide-image img', at: ['50%', '50%'], tol: 12 },
  { page: 'photography', on: 'lightbox-phone', name: 'lightbox wall', sel: '.ginner-container', at: [-12, -12] },
  { page: 'photography', on: 'lightbox-phone', name: 'lightbox photo', sel: '.gslide-image img', at: ['50%', '50%'], tol: 12 },
];
// Text whose lowest contrast is reported at every width: a label and the
// element the text sits in.
const WATCH = [['the hero\'s photo credit', '.home-hero__credit']];
// In the page: where each probe's point is, in page coordinates.
function probePoints(list) {
  const shows = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const pos = (v, size) => typeof v === 'string' ? size * parseFloat(v) / 100 : v < 0 ? size + v : v;
  return list.map((p) => {
    if (p.from && innerWidth < p.from) return { name: p.name, missing: true };
    const e = [...document.querySelectorAll(p.sel)].find(shows);
    if (!e) return { name: p.name, missing: true };
    const r = e.getBoundingClientRect();
    return { name: p.name, x: Math.round(r.left + scrollX + pos(p.at[0], r.width)), y: Math.round(r.top + scrollY + pos(p.at[1], r.height)) };
  });
}
const probesFor = (page, on) => PROBES.filter((p) => p.page === page && (p.on || 'page') === on);
// The mean of the 5×5 patch at a probe's point, if this capture holds it. A
// point within 2px of a screen's edge is read from the part of the patch the
// screen holds (at least 15 of its 25 pixels), or a point on the line between
// two screens would be read by neither.
function readProbe(pt, N, top, left, k = 1) {
  const x = Math.round((pt.x - left) * k), y = Math.round((pt.y - top) * k);
  if (x < 0 || y < 0 || x >= N.w || y >= N.h) return null;
  const sum = [0, 0, 0]; let n = 0;
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
    const yy = y + j, xx = x + i; if (yy < 0 || yy >= N.h || xx < 0 || xx >= N.w) continue;
    const k = (yy * N.w + xx) * 4; sum[0] += N.data[k]; sum[1] += N.data[k + 1]; sum[2] += N.data[k + 2]; n++;
  }
  return n >= 15 ? sum.map((v) => Math.round(v / n)) : null;
}

// ── states ─────────────────────────────────────────────────────
// The interactive parts in their other states, and the overlays, at two
// widths in each scheme. A part is captured clipped to itself (and the popup
// it opens, if any), an overlay as the screen, and both are compared with the
// baseline like a page, text contrast included.
//   - hover: a real pointer over the part;
//   - focus: keyboard focus, forced, so it shows the :focus-visible look (on
//     the part, or on its descendant named by `focus`);
//   - lit: all four marks pressed, without opening the egg;
//   - open: a closed callout opened by its header;
//   - question, reveal, result: the About page's game at its first question,
//     with a pick revealed, and finished.
// A part with `unlock` is on the About page with its secret section open (an
// egg found, stored as a visitor's browser would have it): 'unseen' while the
// section has not been seen, so the navbar's dot shows, 'seen' after. These
// load with less motion, so the band's signs are lit and nothing is caught
// mid-flicker, and wait for the section's words to arrive.
// Graphics that carry meaning without words (a mark's box and drawing, an
// icon, a quiet button's outline, a focus ring, the current page's rule) are
// measured by what they add: each is hidden, captured again, and its pixels
// compared with what was under them. 3:1 is required in dark; in light they
// are listed, since the light baseline is the approval there.
const STATE_WIDTHS = [1280, 390];
const MIN_GRAPHIC = 3;
// A graphic: [what, the part's own descendant that draws it (null: the part),
// the CSS that hides it, and the states it is measured in (all if absent)].
// A focus state measures the focus ring as well: an outline, or Bootstrap's
// box-shadow ring on nav links and the menu button.
const RING = ['focus ring', null, 'outline-color: transparent; box-shadow: none'];
const ICON = (sel) => ['icon', sel, 'visibility: hidden'];
const STATES = [
  { page: 'index', name: 'mark', sel: '.brand-mark', states: ['base', 'hover', 'focus'], graphics: [['box', null, 'border-color: transparent'], ICON('svg')] },
  { page: 'index', name: 'marks', sel: '.brand-marks', states: ['lit'], graphics: [['lit box', '.brand-mark', 'background-color: transparent; border-color: transparent'], ['lit drawing', '.brand-mark svg', 'visibility: hidden']] },
  { page: 'index', name: 'search', sel: '#quarto-search .aa-DetachedSearchButton', states: ['base', 'hover', 'focus'], graphics: [ICON('.aa-DetachedSearchButtonIcon')] },   // drawn by a mask on the icon's box (quarto-overrides.scss)
  { page: 'index', name: 'menu-button', sel: '.navbar-toggler', states: ['base', 'focus'], graphics: [ICON('.navbar-toggler-icon')] },
  { page: 'index', name: 'switch', sel: '.quarto-navbar-tools .scheme-toggle', states: ['base', 'hover', 'focus'], graphics: [ICON('svg')] },
  // The hero's three doors, each under the pointer and focused (the ring
  // inset); the peek's pill and the photo strip's, likewise; the peek's ring
  // is drawn on its pill (`ring`). The footer's row of pages.
  { page: 'index', name: 'door-1', sel: '.door--1', states: ['hover', 'focus'] },
  { page: 'index', name: 'door-2', sel: '.door--2', states: ['hover', 'focus'] },
  { page: 'index', name: 'door-3', sel: '.door--3', states: ['hover', 'focus'] },
  { page: 'index', name: 'peek', sel: '.home-peek', states: ['hover', 'focus'], ring: '.home-peek__pill' },
  { page: 'index', name: 'photos-pill', sel: '.photo-strip__more .home-pill', states: ['hover', 'focus'] },
  { page: 'index', name: 'footer-link', sel: '.nav-footer-center .nav-link:not([aria-current])', states: ['hover', 'focus'] },
  // The construction strip's king, its cloth darker under the pointer and
  // focused, the ring round it.
  { page: 'index', name: 'king', sel: '.build__king', states: ['hover', 'focus'] },
  // In the opened menu below the navbar's breakpoint.
  { page: 'index', name: 'nav-link', sel: '.navbar .nav-link:not(.active)', states: ['hover', 'focus'], menu: true },
  { page: 'index', name: 'nav-current', sel: '.navbar .nav-link.active', states: ['base'], menu: true, graphics: [['current rule', null, 'box-shadow: none']] },
  { page: 'index', name: 'switch-in-menu', sel: '.scheme-item .scheme-toggle', states: ['base', 'hover', 'focus'], menu: true, graphics: [ICON('svg')] },
  { page: 'index', name: 'egg-close', sel: 'dialog.egg .egg__close', states: ['base', 'hover', 'focus'], egg: true, graphics: [ICON('svg')] },
  // The crane's lamp, lit once the king has been found: its 3px square, the
  // glow left on in both captures (nine pixels against the glow's hundreds
  // would measure the glow).
  { page: 'index', name: 'lamp', sel: '.build__scene', states: ['base'], unlock: 'lamp', graphics: [['lamp', '.build__lamp', 'background-color: transparent']] },
  { page: 'projects', name: 'card', sel: '.quarto-grid-link', states: ['hover', 'focus'] },
  // A photograph's card, under the pointer and with its link focused (`focus`
  // names what takes the focus inside the part): the viewfinder over the
  // photograph, "View larger" in the label, the ring round the whole card.
  { page: 'photography', name: 'card', sel: '.photo-item', states: ['hover', 'focus'], focus: '.photo-item__link' },
  { page: 'projects', name: 'chip', sel: '.project-filter-button:not(.active)', states: ['base', 'hover', 'focus'] },
  { page: 'projects', name: 'chip-on', sel: '.project-filter-button.active', states: ['base', 'focus'], graphics: [['fill', null, 'background-color: transparent; border-color: transparent']] },
  { page: ARTICLE, name: 'toc-link', sel: '#TOC a.nav-link:not(.active)', states: ['hover', 'focus'] },
  { page: ARTICLE, name: 'toc-current', sel: '#TOC a.nav-link.active', states: ['base'], graphics: [['current rule', null, 'border-left-color: transparent']] },
  // Hovering a term or a note's number opens its note.
  { page: ARTICLE, name: 'term', sel: '.term-hover', states: ['base', 'hover'], popup: true, graphics: [['dotted rule', null, 'text-decoration-color: transparent']] },
  { page: ARTICLE, name: 'note-number', sel: 'a.footnote-ref', states: ['hover', 'focus'], popup: true },
  // A callout opened (they start closed).
  { page: ARTICLE, name: 'callout', sel: 'div.callout', states: ['open'] },
  // The Contents button, below 768 (hidden in the page captures, above).
  { page: ARTICLE, name: 'contents-pill', sel: '.contents-pill', states: ['base', 'hover', 'focus'], pill: true, graphics: [ICON('svg')] },
  // The secret section's navbar dot (in the bar, and in the phone menu), and
  // its game.
  { page: 'about', name: 'nav-dot', sel: '#quarto-header .nav-link[href$="about.html"]', states: ['base'], menu: true, unlock: 'unseen', graphics: [['dot', null, '--secret-dot: 0']] },
  { page: 'about', name: 'menu-dot', sel: '.navbar-toggler', states: ['base'], unlock: 'unseen', graphics: [['dot', '.navbar-toggler-icon', '--secret-dot: 0']] },
  { page: 'about', name: 'game', sel: '.secret .tot', states: ['question', 'reveal', 'result'], unlock: 'seen', tall: true },
];
// Pages in another state, captured whole like a page, at every width in each
// scheme, compared with the baseline, text contrast included.
const VARIANTS = [
  // The About page with its secret section open and seen (no dot), its game
  // at the first question.
  { page: 'about', name: 'unlocked', unlock: 'seen' },
];
// The About page's secret section: the storage a visitor's browser would hold
// (eggs-found; secret-seen; no game played, Miller's two drawn picks fixed
// here, A on the third question and B on the sixth, so every run captures the
// same game), and the wait for its words.
// 'lamp': the home page's king found instead, and the section seen, so the
// crane's lamp is lit and no dot shows.
const UNLOCK = (mode) => `(() => { localStorage.removeItem('this-or-that'); localStorage.setItem('this-or-that-v2', '{"answers":[],"draws":{"2":"A","5":"B"}}');
  ${mode ? `localStorage.setItem('eggs-found', '${mode === 'lamp' ? '["construction"]' : '["marks"]'}'); ${mode === 'unseen' ? "localStorage.removeItem('secret-seen');" : "localStorage.setItem('secret-seen', '1');"}` : "localStorage.removeItem('eggs-found'); localStorage.removeItem('secret-seen');"} })()`;
const SECRET_READY = `(async () => { for (let i = 0; i < 200 && !document.querySelector('.secret .tot__panel'); i++) await new Promise((r) => setTimeout(r, 25));
  return Boolean(document.querySelector('.secret .tot__panel')); })()`;
// The game played: the pick that is revealed, then the rest, to the result.
// These picks agree with Miller's on two of six, so the result shows its
// middle band and four questions picked differently, the third (words and a
// note) and the sixth (a picture) among them.
const PICKS = ['A', 'A', 'B', 'A', 'A', 'A'];
const PLAY = (from, to) => `(async () => { const wait = () => new Promise((r) => setTimeout(r, 30)), picks = ${JSON.stringify(PICKS)};
  for (let k = ${from}; k < ${to}; k++) {
    const n = document.querySelector('.tot__button--next'); if (n) { n.click(); await wait(); }
    const o = document.querySelector('.tot__option[data-opt="' + picks[k] + '"]:not(:disabled)'); if (o) { o.click(); await wait(); }
  }
  if (${to} >= picks.length) { const n = document.querySelector('.tot__button--next'); if (n) { n.click(); await wait(); } }
  if (document.activeElement) document.activeElement.blur();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`;
// A phone, as glightbox tells one: by its user agent (Safari on an iPhone),
// not by its width, with touch, and three device pixels to the CSS pixel. A
// narrow window never enters glightbox's mobile mode; on a phone it cut the
// photography lightbox's label to plain text with a "See more" link.
const PHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', platform: 'iPhone', scale: 3 };
// On a phone, the slide's label must be the card's hidden one, whole: in
// glightbox's mobile mode, with no "See more", and the same lines.
const PHONE_LABEL = `(() => {
  const lines = (e) => e ? [...e.children].map((c) => c.className + ': ' + c.textContent).join(' | ') : '';
  if (!(document.body.classList.contains('glightbox-mobile') && document.body.classList.contains('glightbox-touch'))) return 'glightbox is not in its mobile mode: ' + document.body.className;
  if (document.querySelector('.glightbox-container .desc-more')) return 'the label is cut to plain text, with a "See more" link';
  const card = document.querySelector('.photo-grid a.lightbox'), source = card && card.closest('figure').querySelector('.glightbox-desc .photo-lb');
  const shown = document.querySelector('.glightbox-container .gslide.current .gslide-desc .photo-lb');
  if (!shown) return 'the label has lost its lines: ' + ((document.querySelector('.glightbox-container .gslide.current .gslide-desc') || {}).textContent || 'none');
  return lines(shown) === lines(source) ? '' : "the label is not the card's: " + lines(shown) + " (the card's: " + lines(source) + ')';
})()`;
// Overlays, captured as the screen; `root` is what their text is read from;
// `phone`: opened on a phone (PHONE), and captured at its pixels.
const OVERLAYS = [
  { page: 'index', name: 'menu', widths: [390], open: 'menu', root: '#quarto-header' },
  // Below a 410px bar the search button goes (navbar-marks.scss), so not at 390.
  { page: 'index', name: 'search', widths: [1280], open: 'search', root: '.aa-DetachedOverlay' },
  { page: ARTICLE, name: 'lightbox', open: 'lightbox', sel: 'a.lightbox', root: '.glightbox-container', graphics: [ICON('.gclose svg')] },
  // An article whose figures carry their own white ground (figures-on-white).
  { page: 'chr7-crispr-screen-reanalysis', name: 'lightbox', open: 'lightbox', sel: 'a.lightbox', root: '.glightbox-container' },
  { page: 'photography', name: 'lightbox', open: 'lightbox', sel: '.photo-grid a.lightbox', root: '.glightbox-container', graphics: [ICON('.gclose svg')] },
  { page: 'photography', name: 'lightbox-phone', widths: [390], phone: true, open: 'lightbox', sel: '.photo-grid a.lightbox', root: '.glightbox-container', graphics: [ICON('.gclose svg')] },
  // An article's contents as a sheet, opened from the Contents button.
  { page: ARTICLE, name: 'contents', widths: [390], open: 'contents', root: 'dialog.contents-sheet',
    graphics: [ICON('.contents-sheet__close svg'), ['current rule', '.contents-sheet__list a.active', 'border-left-color: transparent']] },
];

// In the page: find the part (the first one showing), mark it, bring it into
// view, and return where it is, with the popup it has opened, if any.
function markTarget(sel) {
  const shows = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !e.closest('[hidden]'); };
  const el = [...document.querySelectorAll(sel)].find(shows);
  if (!el) return false;
  el.setAttribute('data-check', '');
  if (el.closest('#quarto-header, dialog')) window.scrollTo(0, 0); else el.scrollIntoView({ block: 'center' });
  return true;
}
function whereTarget() {
  const box = (e) => { const r = e.getBoundingClientRect(); return [r.left + scrollX, r.top + scrollY, r.right + scrollX, r.bottom + scrollY]; };
  const el = document.querySelector('[data-check]'), r = el.getBoundingClientRect();
  const pop = [...document.querySelectorAll('[data-tippy-root] .tippy-box')].find((p) => p.getBoundingClientRect().height > 0);
  return { box: box(el), cx: r.left + r.width / 2, cy: r.top + r.height / 2, pop: pop ? box(pop) : null, sx: scrollX, sy: scrollY, vw: document.documentElement.clientWidth, vh: innerHeight };
}
// Marks what draws each graphic, returns their boxes, padded for a ring.
function markGraphics(specs) {
  const root = document.querySelector('[data-check]') || document.body;
  return specs.map(([what, sel], gi) => [...(sel ? root.querySelectorAll(sel) : [root])].map((e) => {
    e.setAttribute('data-check-g', ((e.getAttribute('data-check-g') || '') + ' ' + gi).trim());
    const r = e.getBoundingClientRect(), s = getComputedStyle(e), pad = 2 + Math.max(0, parseFloat(s.outlineOffset) || 0) + (parseFloat(s.outlineWidth) || 0);
    return [r.left + scrollX - pad, r.top + scrollY - pad, r.right + scrollX + pad, r.bottom + scrollY + pad];
  }));
}
const RESET = `(async () => {
  if (window.tippy && tippy.hideAll) tippy.hideAll({ duration: 0 });
  for (const a of ['data-check', 'data-check-g']) document.querySelectorAll('[' + a + ']').forEach((e) => e.removeAttribute(a));
  document.querySelectorAll('.brand-mark').forEach((m) => m.setAttribute('aria-pressed', 'false'));
  if (document.activeElement) document.activeElement.blur();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
})()`;
const settle = (ms) => `new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), ${ms}))`;
// The Contents button shows once the title block, down to its author and date
// row, is off the top of the screen: the page is scrolled to just past that
// row, and the button captured there, where a reader first meets it.
const PAST_TITLE = `(async () => {
  const m = document.querySelector('#title-block-header .quarto-title-meta') || document.getElementById('title-block-header');
  window.scrollTo({ top: m ? Math.ceil(m.getBoundingClientRect().bottom + scrollY) + 1 : 0, behavior: 'instant' });
  const p = document.querySelector('.contents-pill');
  for (let i = 0; i < 40 && p && getComputedStyle(p).visibility === 'hidden'; i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
})()`;
const SHOW_PILL = `(async () => { const s = document.getElementById('__pill'); if (s) s.remove(); await ${PAST_TITLE}; })()`;
// The sheet is opened by script at the top of the page, where the button
// itself is hidden: the sheet covers the foot of the screen either way.
const OPEN = {
  contents: `(async () => { const s = document.getElementById('__pill'); if (s) s.remove();
    const p = document.querySelector('.contents-pill'); if (!p || !p.offsetWidth) return false; p.click();
    for (let i = 0; i < 40 && !document.querySelector('dialog.contents-sheet[open]'); i++) await new Promise((r) => setTimeout(r, 50));
    await ${settle(150)}; return Boolean(document.querySelector('dialog.contents-sheet[open]')); })()`,
  menu: `(async () => { const t = document.querySelector('.navbar-toggler'); if (!t || !t.offsetWidth) return false;
    if (!document.querySelector('#navbarCollapse.show')) t.click();
    for (let i = 0; i < 40 && !document.querySelector('#navbarCollapse.show'); i++) await new Promise((r) => setTimeout(r, 50));
    await ${settle(150)}; return true; })()`,
  egg: `(async () => { for (const m of document.querySelectorAll('.brand-mark')) m.click();
    for (let i = 0; i < 100 && !document.querySelector('dialog.egg[open]'); i++) await new Promise((r) => setTimeout(r, 50));
    const img = document.querySelector('dialog.egg img'); if (img && !img.complete) await new Promise((r) => { img.onload = img.onerror = r; });
    await ${settle(300)}; return Boolean(document.querySelector('dialog.egg[open]')); })()`,
  lightbox: (sel) => `(async () => { const a = document.querySelector(${JSON.stringify(sel)}); if (!a) return false; a.click();
    let img = null; for (let i = 0; i < 100 && !(img = document.querySelector('.glightbox-container .gslide.current img')); i++) await new Promise((r) => setTimeout(r, 50));
    if (img && !img.complete) await new Promise((r) => { img.onload = img.onerror = r; });
    await ${settle(400)}; return Boolean(img); })()`,
  search: `(async () => { const btn = document.querySelector('#quarto-search .aa-DetachedSearchButton'); if (!btn) return false; btn.click();
    let input = null; for (let i = 0; i < 60 && !(input = document.querySelector('.aa-DetachedOverlay input.aa-Input')); i++) await new Promise((r) => setTimeout(r, 50));
    if (!input) return false; input.focus(); return true; })()`,
};

// The theme's two lists in _quarto.yml: the dark one must be the light one
// with styles/tokens-dark.scss at the end.
function themeLists() {
  const y = fs.readFileSync(path.join(ROOT, '_quarto.yml'), 'utf8');
  const grab = (name) => { const m = y.match(new RegExp(`\\n {6}${name}:\\n((?: {8}- [^\\n]+\\n)+)`)); return m ? m[1].trim().split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim()) : null; };
  const light = grab('light'), dark = grab('dark');
  if (!light || !dark) return { ok: true, desc: 'one theme (no light and dark lists)' };
  const ok = dark.length === light.length + 1 && dark[dark.length - 1] === 'styles/tokens-dark.scss' && light.every((f, i) => f === dark[i]);
  return { ok, desc: ok ? `dark = light + styles/tokens-dark.scss (${light.length} files)` : `the dark list is not the light list plus styles/tokens-dark.scss at the end: light ${light.join(' ')} | dark ${dark.join(' ')}` };
}

// Chinese characters: every CJK character a page uses has to be in the Chinese
// face's subset, its unicode-range in the built assets/fonts/fonts.css, or it
// is drawn from whatever system font has it. tools/cjk_subset.py rebuilds the
// subset. The ranges are filters/cjk-lang.lua's.
const CJK = /[\u2E80-\u2FDF\u3000-\u303F\u3040-\u30FF\u3100-\u312F\u3190-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{3FFFF}]/gu;
function cjkCoverage(pages) {
  const css = fs.readFileSync(path.join(SITE, 'assets/fonts/fonts.css'), 'utf8');
  const face = css.split('@font-face').find((b) => /font-family:\s*'Site Han Serif SC'/.test(b)) || '';
  const have = new Set(), range = (face.match(/unicode-range:([^;]+);/) || [, ''])[1];
  for (const [, a, b] of range.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gi)) for (let c = parseInt(a, 16); c <= parseInt(b || a, 16); c++) have.add(c);
  const used = new Map();
  for (const rel of pages) for (const [ch] of fs.readFileSync(path.join(SITE, rel), 'utf8').matchAll(CJK)) used.set(ch, (used.get(ch) || new Set()).add(keyOfPage(rel)));
  const lacking = [...used].filter(([ch]) => !have.has(ch.codePointAt(0)));
  const pageCount = new Set([...used.values()].flatMap((s) => [...s])).size;
  if (lacking.length) return { ok: false, desc: `not in the Chinese face's subset: ${lacking.map(([ch, on]) => `${ch} (${[...on].join(', ')})`).join(', ')}; run tools/cjk_subset.py, then render` };
  return { ok: true, desc: used.size ? `${used.size} on ${pageCount} page${pageCount === 1 ? '' : 's'} (${[...used.keys()].join('')}), all in the Chinese face's subset` : 'none on the site' };
}

// Topics: every project the site builds has its topic in project-topics.tsv,
// one line per project folder, and every card on the Projects page carries
// one (tools/listings.py writes them in after the render).
function projectTopics() {
  const file = path.join(ROOT, 'project-topics.tsv');
  const listed = new Map(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.split('\t').map((x) => x.trim())) : []);
  const dir = path.join(SITE, 'projects');
  const built = fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'index.html'))) : [];
  const none = built.filter((slug) => !listed.get(slug));
  const page = path.join(SITE, 'projects.html');
  // The in-progress card (tools/listings.py, projects.qmd's upcoming:) has no
  // folder, so no topic and no number: it is counted apart, and the filter
  // shows it under All only.
  const all = fs.existsSync(page) ? [...fs.readFileSync(page, 'utf8').matchAll(/<div class="g-col-1[^"]*" data-index="\d+"[^>]*>/g)].map((m) => m[0]) : [];
  const cards = all.filter((c) => !/\sdata-upcoming=/.test(c)), upcoming = all.length - cards.length;
  const bare = cards.filter((c) => !/data-topic="[^"]+"/.test(c)).length;
  // and each card its project's own number (tools/listings.py), which its badge shows
  const unnumbered = cards.filter((c) => !/data-number="\d+"/.test(c)).length;
  if (none.length || bare || unnumbered) return { ok: false, desc: [none.length && `no topic in project-topics.tsv for ${none.join(', ')}`, bare && `${bare} card${bare === 1 ? '' : 's'} on the Projects page without one`, unnumbered && `${unnumbered} card${unnumbered === 1 ? '' : 's'} on the Projects page without a number`].filter(Boolean).join('; ') };
  return { ok: true, desc: `${built.length} projects, each with its topic (${[...new Set(built.map((sl) => listed.get(sl)))].join(', ')}) and its number${upcoming ? `; ${upcoming} in progress, without either` : ''}` };
}

// The home page's construction strip: its sprites, as tools/build_construction.py
// writes them (assets/img/build/{light,dark}/). Every colour in them is the
// value of one of the tokens it draws with, the scheme's own, the hat's
// highlight excepted (the script's role x); each pixel is drawn or clear,
// never part-way; and no PNG carries a chunk beyond its image's (no text, no
// time, no profile).
const BUILD_TOKENS = ['espresso', 'bodyink', 'mut', 'line-button', 'line-strong', 'terra', 'terra-text', 'terra-fill-hover', 'night-dot', 'door-2-bg'];
const PNG_IMAGE_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
function constructionColours() {
  const dir = path.join(ROOT, 'assets/img/build');
  if (!fs.existsSync(dir)) return { ok: true, desc: 'no construction strip' };
  const tokens = fs.readFileSync(path.join(ROOT, TOKENS_FILE), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'tools/build_construction.py'), 'utf8');
  const problems = [], used = { light: new Set(), dark: new Set() }, allowed = { light: new Set(), dark: new Set() };
  const lines = tokens.split('\n');
  for (const name of BUILD_TOKENS) {
    const line = lines.find((l) => l.startsWith(`$${name}:`)), hex = line ? line.split('//')[0].match(/#[0-9A-Fa-f]{6}\b/g) : null;
    if (!hex) { problems.push(`no colour for $${name} in ${TOKENS_FILE}`); continue; }
    allowed.light.add(hex[0].toUpperCase()); allowed.dark.add((hex[1] || hex[0]).toUpperCase());
  }
  for (const scheme of ['light', 'dark']) {
    const row = script.split('\n').find((l) => l.includes(`"${scheme}":`) && l.includes('dict(')) || '';
    const x = (row.match(/\bx="(#[0-9A-Fa-f]{6})"/) || [])[1];
    if (x) allowed[scheme].add(x.toUpperCase()); else problems.push(`no hat highlight for ${scheme} in tools/build_construction.py`);
  }
  let files = 0;
  for (const scheme of ['light', 'dark']) {
    const sd = path.join(dir, scheme);
    for (const f of fs.existsSync(sd) ? fs.readdirSync(sd).filter((n) => n.endsWith('.png')).sort() : []) {
      files++;
      const buf = fs.readFileSync(path.join(sd, f)), extra = new Set();
      for (let i = 8; i < buf.length;) { const n = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8); if (!PNG_IMAGE_CHUNKS.has(type)) extra.add(type); i += 12 + n; }
      if (extra.size) problems.push(`${scheme}/${f}: ${[...extra].join(', ')} chunk${extra.size === 1 ? '' : 's'}`);
      const { data } = decodePNG(buf), off = new Set();
      let partial = 0;
      for (let o = 0; o < data.length; o += 4) {
        if (data[o + 3] === 0) continue;
        if (data[o + 3] !== 255) { partial++; continue; }
        const hex = '#' + [data[o], data[o + 1], data[o + 2]].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
        if (allowed[scheme].has(hex)) used[scheme].add(hex); else off.add(hex);
      }
      if (off.size) problems.push(`${scheme}/${f}: ${[...off].join(' ')}, no token's ${scheme} value`);
      if (partial) problems.push(`${scheme}/${f}: ${partial} pixel${partial === 1 ? '' : 's'} part-way clear`);
    }
  }
  if (!files) problems.push('no sprites in assets/img/build (run tools/build_construction.py)');
  if (problems.length) return { ok: false, desc: problems.join('; ') };
  return { ok: true, desc: `${files} sprites, every colour a token's or the hat's highlight (${used.light.size} colours in light, ${used.dark.size} in dark), none with metadata` };
}

// Every image in the build without metadata (tools/clean_images.py takes it
// out after each render): no text, EXIF, XMP, time, physical size or other
// note in any PNG, JPEG, WebP, SVG, GIF or icon. What draws the image stays,
// and its colour information (an sRGB chunk, gamma and primaries, a profile).
const PNG_ALLOWED = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'acTL', 'fcTL', 'fdAT', 'sRGB', 'gAMA', 'cHRM', 'iCCP', 'cICP']);
function pngMetadata(b) {
  const out = [];
  for (let i = 8; i + 8 <= b.length;) { const n = b.readUInt32BE(i), kind = b.toString('latin1', i + 4, i + 8); if (!PNG_ALLOWED.has(kind) && kind[0] === kind[0].toLowerCase()) out.push(kind); i += 12 + n; }
  return out;
}
function jpegMetadata(b) {
  const out = [];
  for (let i = 2; i < b.length - 1 && b[i] === 0xFF;) {
    const m = b[i + 1];
    if (m === 0xDA || m === 0xD9) break;
    if ((m >= 0xD0 && m <= 0xD7) || m === 0x01) { i += 2; continue; }
    const n = b.readUInt16BE(i + 2), body = b.subarray(i + 4, i + 2 + n);
    if (m === 0xFE) out.push('comment');
    else if (m === 0xE2 && body.toString('latin1', 0, 12) !== 'ICC_PROFILE\0') out.push('APP2');
    else if (m >= 0xE1 && m <= 0xEF && m !== 0xE2 && m !== 0xEE) out.push(m === 0xE1 ? (body.toString('latin1', 0, 4) === 'Exif' ? 'EXIF' : 'XMP') : `APP${m - 0xE0}`);
    i += 2 + n;
  }
  return out;
}
function webpMetadata(b) {
  const out = [];
  for (let i = 12; i + 8 <= b.length;) { const kind = b.toString('latin1', i, i + 4).trim(), n = b.readUInt32LE(i + 4); if (kind === 'EXIF' || kind === 'XMP') out.push(kind); i += 8 + n + (n & 1); }
  return out;
}
function icoMetadata(b) {
  const out = [];
  for (let k = 0, n = b.readUInt16LE(4); k < n; k++) { const size = b.readUInt32LE(6 + 16 * k + 8), off = b.readUInt32LE(6 + 16 * k + 12), img = b.subarray(off, off + size); if (img.toString('latin1', 1, 4) === 'PNG') out.push(...pngMetadata(img)); }
  return out;
}
function imageMetadata() {
  const found = [], walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  let n = 0;
  for (const f of fs.existsSync(SITE) ? walk(SITE) : []) {
    const ext = path.extname(f).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.ico'].includes(ext)) continue;
    n++;
    const b = fs.readFileSync(f);
    const meta = ext === '.png' ? pngMetadata(b) : ext === '.jpg' || ext === '.jpeg' ? jpegMetadata(b) : ext === '.webp' ? webpMetadata(b) : ext === '.ico' ? icoMetadata(b)
      : ext === '.svg' ? [/<metadata\b/.test(b.toString('utf8')) && 'metadata', /<!--/.test(b.toString('utf8')) && 'comment'].filter(Boolean)
      : b.includes(Buffer.from([0x21, 0xFE])) ? ['comment'] : [];
    if (meta.length) found.push(`${path.relative(SITE, f)} (${[...new Set(meta)].join(', ')})`);
  }
  if (found.length) return { ok: false, desc: `${found.length} with metadata: ${found.slice(0, 8).join('; ')}${found.length > 8 ? '; …' : ''}` };
  return { ok: true, desc: `${n} in the build, none with metadata` };
}

// The secret section's pixel face: every character in its words (the
// fragment, assets/secret/secret.html: its text and its data- labels) and
// those the game writes has to be in the subset's unicode-range in the built
// assets/fonts/fonts.css. tools/pixel_font.py rebuilds the subset.
function pixelCoverage() {
  const frag = path.join(SITE, 'assets/secret/secret.html');
  if (!fs.existsSync(frag)) return { ok: true, desc: 'no secret section' };
  const css = fs.readFileSync(path.join(SITE, 'assets/fonts/fonts.css'), 'utf8');
  const face = css.split('@font-face').find((b) => /font-family:\s*'Departure Mono'/.test(b)) || '';
  const have = new Set(), range = (face.match(/unicode-range:([^;]+);/) || [, ''])[1];
  for (const [, a, b] of range.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gi)) for (let c = parseInt(a, 16); c <= parseInt(b || a, 16); c++) have.add(c);
  const html = fs.readFileSync(frag, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const unq = (t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));
  let text = '0123456789 /';
  for (const [, t] of html.matchAll(/>([^<]+)</g)) text += unq(t);
  for (const [, v] of html.matchAll(/\sdata-[\w-]+="([^"]*)"/g)) text += unq(v);
  const used = new Set([...text].filter((c) => c === ' ' || !/\s/.test(c)));
  const lacking = [...used].filter((c) => !have.has(c.codePointAt(0)));
  if (lacking.length) return { ok: false, desc: `not in the pixel face's subset: ${lacking.map((c) => JSON.stringify(c)).join(' ')}; run tools/pixel_font.py, then render` };
  return { ok: true, desc: `${used.size} characters in the secret section, all in the pixel face's subset` };
}

// A project title shown with a word struck out and others written by hand
// (tools/title_display.py): each page whose front matter has a title-display
// shows it on its title block and on its cards (Home, Projects), and every
// letter of the written words is in the handwritten face's subset, its
// unicode-range in the built assets/fonts/fonts.css (tools/scrawl_font.py).
function titleDisplays() {
  const dir = path.join(ROOT, 'projects');
  const slugs = fs.readdirSync(dir).filter((d) => {
    const q = path.join(dir, d, 'index.qmd');
    return fs.existsSync(q) && /^title-display:/m.test(fs.readFileSync(q, 'utf8').split(/\n---/)[0]);
  });
  const css = fs.readFileSync(path.join(SITE, 'assets/fonts/fonts.css'), 'utf8');
  const face = css.split('@font-face').find((b) => /font-family:\s*'Caveat Brush'/.test(b)) || '';
  const have = new Set(), range = (face.match(/unicode-range:([^;]+);/) || [, ''])[1];
  for (const [, a, b] of range.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gi)) for (let c = parseInt(a, 16); c <= parseInt(b || a, 16); c++) have.add(c);
  const unq = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));
  const plain = [], written = new Set();
  let shown = 0;
  for (const slug of slugs) {
    const page = path.join(SITE, 'projects', slug, 'index.html');
    if (!fs.existsSync(page)) continue;   // a draft: no page
    const h1 = (fs.readFileSync(page, 'utf8').match(/<h1 class="title">([\s\S]*?)<\/h1>/) || [, ''])[1];
    if (h1.includes('class="title-scrawl"')) shown++; else plain.push(`${slug}'s title block`);
    for (const list of ['index.html', 'projects.html']) {
      const file = path.join(SITE, list);
      if (!fs.existsSync(file)) continue;
      const m = fs.readFileSync(file, 'utf8').match(new RegExp(`projects/${slug}/index\\.html" class="quarto-grid-link">[\\s\\S]*?<h5 class="no-anchor card-title listing-title">([\\s\\S]*?)</h5>`));
      if (!m) continue;
      if (m[1].includes('class="title-scrawl"')) shown++; else plain.push(`${slug}'s card on ${list}`);
    }
  }
  for (const rel of findPages(SITE)) for (const [, s] of fs.readFileSync(path.join(SITE, rel), 'utf8').matchAll(/<span class="title-scrawl">([^<]*)<\/span>/g)) for (const c of unq(s)) written.add(c);
  const lacking = [...written].filter((c) => !have.has(c.codePointAt(0)));
  if (plain.length || lacking.length) return { ok: false, desc: [plain.length && `shown plain: ${plain.join(', ')} (tools/title_display.py says why)`, lacking.length && `not in the handwritten face's subset: ${lacking.map((c) => JSON.stringify(c)).join(' ')}; run tools/scrawl_font.py, then render`].filter(Boolean).join('; ') };
  return { ok: true, desc: slugs.length ? `${slugs.length} title${slugs.length === 1 ? '' : 's'} shown in ${shown} places, ${written.size} written letters, all in the handwritten face's subset` : 'none' };
}

// ── run ────────────────────────────────────────────────────────
const findPages =(dir, rel = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const r = path.posix.join(rel, e.name);
  if (e.isDirectory()) return e.name === 'site_libs' || r === 'assets' ? [] : findPages(path.join(dir, e.name), r);   // assets/: fragments, not pages
  return e.name.endsWith('.html') && fs.statSync(path.join(dir, e.name)).size > 500 ? [r] : [];
});
const keyOfPage = (rel) => rel.replace(/\/index\.html$/, '').replace(/\.html$/, '').replace(/^projects\//, '') || 'index';

// The run is a list of units, in the order one worker would take them: every
// page at every width in each scheme (the home page with its egg), then, per
// scheme and state width, each page's states and each overlay, then the
// behaviour tests. Workers take them longest first; their results are put
// back in this order, so the report and the captures do not depend on how
// many workers ran or which finished first.
function unitList(pages, statePages, pillRan) {
  const units = [];
  for (const scheme of SCHEMES) for (const [w, vh] of viewports) for (const rel of pages) units.push({ kind: 'page', scheme, w, vh, rel });
  for (const scheme of SCHEMES) for (const [w, vh] of viewports) VARIANTS.forEach((v, vi) => { if (statePages[v.page]) units.push({ kind: 'variant', scheme, w, vh, vi }); });
  const stateWidths = viewports.filter(([w]) => STATE_WIDTHS.includes(w));
  for (const scheme of SCHEMES) for (const [w, vh] of stateWidths) {
    for (const page of [...new Set(STATES.map((t) => t.page))]) if (statePages[page]) units.push({ kind: 'states', scheme, w, vh, page });
    OVERLAYS.forEach((o, oi) => { if ((!o.widths || o.widths.includes(w)) && statePages[o.page]) units.push({ kind: 'overlay', scheme, w, vh, oi }); });
  }
  if (statePages.index) units.push({ kind: 'switch' });
  if (pillRan) units.push({ kind: 'pill' });
  if (statePages.index) units.push({ kind: 'surfaces' });
  return units;
}

// ── a unit, in a worker ────────────────────────────────────────
// E: what every unit needs (workerData, then the stylesheet's selectors and
// the reordered pairs once they are read).
let E = null;
async function runUnit(t, u) {
  const out = { results: [], used: [], clashes: [], fontWarnings: [], missing: [], graphics: [], tests: null };
  const tag = (scheme) => (scheme === 'dark' ? ' dark' : '');
  const metrics = (w, vh) => t.s('Emulation.setDeviceMetricsOverride', { width: w, height: vh, deviceScaleFactor: 1, mobile: false });
  const partsJSON = JSON.stringify(E.partTests);
  const capture = (key, w, vh, info, scroll, scheme, k) => captureShots(t, key, w, vh, info, scroll, scheme, k);
  const measureGraphics = async (stateId, scheme, specs, res) => {
    if (!specs.length || !res.last) return;
    const { N, clip, k: scale } = res.last, boxes = await t.evaluate(`(${markGraphics})(${JSON.stringify(specs)})`);
    for (let gi = 0; gi < specs.length; gi++) {
      if (!boxes[gi].length) continue;
      const css = specs[gi][2].split(';').filter((d) => d.trim()).map((d) => `${d.trim()} !important`).join(';');
      await t.evaluate(`(() => { const st = document.createElement('style'); st.id = '__hideg'; st.textContent = '[data-check-g~="${gi}"]{${css}}'; document.head.appendChild(st); return ${settle(0)}; })()`);
      const H = (await t.shot(clip)).img;
      await t.evaluate(`(() => { document.getElementById('__hideg').remove(); return ${settle(0)}; })()`);
      boxes[gi].forEach((box, k) => {
        const m = measureGraphic(box, N, H, clip.y, clip.x, scale);
        out.graphics.push({ ...m, scheme, id: `${stateId}${scheme === 'dark' ? ' dark' : ''}: ${specs[gi][0]}${boxes[gi].length > 1 ? ` ${k + 1}` : ''}` });
      });
    }
  };
  // Clip to the part (and its popup), padded for rings and lifts, inside the screen.
  const regionOf = (at, pad = 12) => {
    const bx = at.pop ? [Math.min(at.box[0], at.pop[0]), Math.min(at.box[1], at.pop[1]), Math.max(at.box[2], at.pop[2]), Math.max(at.box[3], at.pop[3])] : at.box;
    const x = Math.max(at.sx, Math.floor(bx[0] - pad)), y = Math.max(at.sy, Math.floor(bx[1] - pad));
    return { x, y, width: Math.min(at.sx + at.vw, Math.ceil(bx[2] + pad)) - x, height: Math.min(at.sy + at.vh, Math.ceil(bx[3] + pad)) - y };
  };

  if (u.kind === 'rules') {
    // The site's compiled rules in each scheme, read once before the units.
    const rules = {};
    await metrics(u.w, u.vh);
    for (const scheme of SCHEMES) {
      await t.setScheme(scheme);
      await t.navigate(`${E.BASE}/${u.rel}`); await t.evaluate(PREP);
      rules[scheme] = await t.evaluate(`(${siteRules})(${JSON.stringify(scheme)})`);
    }
    return rules;
  }

  if (u.kind === 'page') {
    const { scheme, w, vh, rel } = u, key = keyOfPage(rel);
    await t.setScheme(scheme);
    t.current = `${key} @${w}${tag(scheme)}`;
    process.stderr.write(`  ${t.current}\n`);
    await metrics(w, vh);
    await t.navigate(`${E.BASE}/${rel}`);
    const prep = await t.evaluate(PREP); out.fontWarnings.push(...prep.fontErrors);
    const pairs = E.pairsBy[scheme] || [];
    if (pairs.length) for (const i of await t.evaluate(`(${meets})(${JSON.stringify(pairs)})`)) out.clashes.push([scheme, i, `${key} @${w}`]);
    const info = await t.evaluate(`(${collect})(null, ${partsJSON}, ${JSON.stringify(WATCH.map((x) => x[1]))})`);
    out.used.push(...info.matched);
    info.probes = await t.evaluate(`(${probePoints})(${JSON.stringify(probesFor(key, 'page'))})`);
    const layout = rel === 'index.html' ? await t.evaluate(`(${homeLayout})()`) : null;
    const tags = rel === 'index.html' || rel === 'projects.html' ? await t.evaluate(`(${cardTags})()`) : null;
    const res = await capture(key, w, vh, info, true, scheme);
    if (layout) res.layout = layout;
    if (tags) res.tags = tags;
    out.results.push(res);
    if (rel === 'index.html') {
      t.current = `egg @${w}${tag(scheme)}`;
      await t.navigate(`${E.BASE}/${rel}`); await t.evaluate(PREP);
      await t.evaluate(`(async () => { for (const m of document.querySelectorAll('.brand-mark')) m.click();
        for (let i = 0; i < 100 && !document.querySelector('dialog.egg[open]'); i++) await new Promise((r) => setTimeout(r, 50));
        const img = document.querySelector('dialog.egg img'); if (img && !img.complete) await new Promise((r) => { img.onload = img.onerror = r; });
        await new Promise((r) => setTimeout(r, 300)); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
      const egg = await t.evaluate(`(${collect})('dialog.egg', ${partsJSON})`);
      egg.probes = await t.evaluate(`(${probePoints})(${JSON.stringify(probesFor('index', 'egg'))})`);
      out.used.push(...egg.matched);
      if (pairs.length) for (const i of await t.evaluate(`(${meets})(${JSON.stringify(pairs)})`)) out.clashes.push([scheme, i, `egg @${w}`]);
      out.results.push(await capture('egg', w, vh, { ...egg, height: vh, images: egg.images }, false, scheme));
    }
    return out;
  }

  if (u.kind === 'states') {
    // One page's parts in their states, at one width, in one scheme (see STATES).
    const { scheme, w, vh, page } = u, rel = E.statePages[page];
    await t.s('DOM.enable'); await t.s('CSS.enable');
    await t.setScheme(scheme);
    await metrics(w, vh);
    let loaded = false, extra = null, unlocked = null;
    for (const st of STATES.filter((x) => x.page === page)) {
      // The secret section's parts: its storage set, then a fresh page.
      if ((st.unlock || null) !== unlocked) {
        unlocked = st.unlock || null;
        await t.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: unlocked ? 'reduce' : 'no-preference' }] });
        await t.navigate(`${E.BASE}/${rel}`); await t.evaluate(UNLOCK(unlocked)); loaded = false;
      }
      for (const state of st.states) {
        const key = `${page}~${st.name}~${state}`; t.current = `${key} @${w}${tag(scheme)}`;
        // A fresh page for the egg, the menu and the Contents button, and after them.
        const needs = st.egg ? 'egg' : st.menu ? 'menu' : st.pill ? 'pill' : null;
        if (!loaded || (extra && needs !== extra)) {
          await t.navigate(`${E.BASE}/${rel}`);
          // (the home page's lamp has no section to wait for)
          if (unlocked && unlocked !== 'lamp' && !(await t.evaluate(SECRET_READY))) { out.missing.push([`${st.name} (the section did not load)`, `@${w}`]); break; }
          await t.evaluate(PREP); loaded = true; extra = null;
        }
        await t.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
        await t.evaluate(RESET);
        if (needs === 'egg' && extra !== 'egg') { await t.evaluate(OPEN.egg); extra = 'egg'; }
        if (needs === 'pill' && extra !== 'pill') { await t.evaluate(SHOW_PILL); extra = 'pill'; }
        let found = await t.evaluate(`(${markTarget})(${JSON.stringify(st.sel)})`);
        if (!found && needs === 'menu' && extra !== 'menu' && await t.evaluate(OPEN.menu)) { extra = 'menu'; found = await t.evaluate(`(${markTarget})(${JSON.stringify(st.sel)})`); }
        if (!found) { out.missing.push([st.name, `@${w}`]); continue; }
        process.stderr.write(`  ${t.current}\n`);
        await t.evaluate(settle(60));
        let at = await t.evaluate(`(${whereTarget})()`), forced = null;
        if (state === 'hover') {
          await t.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.cx, y: at.cy });
          await t.evaluate(st.popup ? `(async () => { for (let i = 0; i < 30 && ![...document.querySelectorAll('[data-tippy-root] .tippy-box')].some((p) => p.getBoundingClientRect().height > 0); i++) await new Promise((r) => setTimeout(r, 50)); await ${settle(200)}; })()` : settle(60));
        } else if (state === 'focus') {
          const { root } = await t.s('DOM.getDocument', { depth: 0 });
          const { nodeId } = await t.s('DOM.querySelector', { nodeId: root.nodeId, selector: st.focus ? `[data-check] ${st.focus}` : '[data-check]' });
          forced = nodeId; await t.s('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
          await t.evaluate(settle(60));
        } else if (state === 'open') {
          await t.evaluate(`(async () => { const h = document.querySelector('[data-check] .callout-header'); if (h) h.click();
            for (let i = 0; i < 40 && !document.querySelector('[data-check] .callout-collapse.show'); i++) await new Promise((r) => setTimeout(r, 25));
            await ${settle(60)}; })()`);
        } else if (state === 'lit') {
          await t.evaluate(`(() => { document.querySelectorAll('.brand-mark').forEach((m) => m.setAttribute('aria-pressed', 'true')); return ${settle(60)}; })()`);
        } else if (state === 'reveal') {
          await t.evaluate(PLAY(0, 1)); await t.evaluate(settle(60));
        } else if (state === 'result') {
          await t.evaluate(PLAY(1, PICKS.length)); await t.evaluate(settle(60));
        }
        at = await t.evaluate(`(${whereTarget})()`);
        // A part that grows in its state (`tall`: the game, whose result is
        // longer than its question) is brought into view again as it now is,
        // and one taller than the screen is captured whole on a screen grown
        // to hold it.
        let grown = false;
        const recentre = `(async () => { document.querySelector('[data-check]').scrollIntoView({ block: 'center' }); await ${settle(60)}; })()`;
        if (st.tall) { await t.evaluate(recentre); at = await t.evaluate(`(${whereTarget})()`); }
        if (st.tall && at.box[3] - at.box[1] + 24 > at.vh) {
          await metrics(w, Math.ceil(at.box[3] - at.box[1] + 24)); grown = true;
          await t.evaluate(recentre);
          at = await t.evaluate(`(${whereTarget})()`);
        }
        const info = await t.evaluate(`(${collect})('[data-check], [data-tippy-root]', ${partsJSON})`);
        out.used.push(...info.matched);
        const res = await capture(key, w, vh, { ...info, height: vh, overflow: 0, offenders: [] }, regionOf(at), scheme);
        out.results.push(res);
        if (grown) await metrics(w, vh);
        await measureGraphics(`${page} ${st.name} ${state} @${w}`, scheme, [...(st.graphics || []).filter((g) => !g[3] || g[3].includes(state)), ...(state === 'focus' ? [st.ring ? [RING[0], st.ring, RING[2]] : RING] : [])], res);
        if (forced) await t.s('CSS.forcePseudoState', { nodeId: forced, forcedPseudoClasses: [] });
      }
    }
    return out;
  }

  if (u.kind === 'variant') {
    // A page in another state (VARIANTS), captured whole like a page.
    const { scheme, w, vh } = u, v = VARIANTS[u.vi], rel = E.statePages[v.page], key = `${v.page}~${v.name}`;
    t.current = `${key} @${w}${tag(scheme)}`;
    process.stderr.write(`  ${t.current}\n`);
    await t.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
    await metrics(w, vh);
    await t.navigate(`${E.BASE}/${rel}`); await t.evaluate(UNLOCK(v.unlock));
    await t.navigate(`${E.BASE}/${rel}`);
    if (!(await t.evaluate(SECRET_READY))) { out.missing.push([`${key} (the section did not load)`, `@${w}`]); return out; }
    const prep = await t.evaluate(PREP); out.fontWarnings.push(...prep.fontErrors);
    const info = await t.evaluate(`(${collect})(null, ${partsJSON})`);
    out.used.push(...info.matched);
    info.probes = [];
    out.results.push(await capture(key, w, vh, info, true, scheme));
    return out;
  }

  if (u.kind === 'overlay') {
    const { scheme, w, vh } = u, o = OVERLAYS[u.oi], rel = E.statePages[o.page];
    await t.s('DOM.enable'); await t.s('CSS.enable');
    await t.setScheme(scheme);
    if (o.phone) {
      await t.s('Emulation.setUserAgentOverride', { userAgent: PHONE.userAgent, platform: PHONE.platform });
      await t.s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await t.s('Emulation.setDeviceMetricsOverride', { width: w, height: vh, deviceScaleFactor: PHONE.scale, mobile: true });
    } else await metrics(w, vh);
    const key = `${o.page}~${o.name}`; t.current = `${key} @${w}${tag(scheme)}`;
    await t.navigate(`${E.BASE}/${rel}`); await t.evaluate(PREP);
    const ok = await t.evaluate(o.open === 'lightbox' ? OPEN.lightbox(o.sel) : OPEN[o.open]);
    if (!ok) { out.missing.push([key, `@${w}`]); return out; }
    if (o.open === 'search') {
      // A query with matches, so the results and their highlights show.
      await t.s('Input.insertText', { text: 'chess' });
      await t.evaluate(`(async () => { for (let i = 0; i < 60 && !document.querySelector('.aa-DetachedOverlay .aa-Item'); i++) await new Promise((r) => setTimeout(r, 50)); await ${settle(300)}; })()`);
    }
    if (o.phone) { const cut = await t.evaluate(PHONE_LABEL); out.tests = { phoneTest: cut ? [`${scheme}: ${cut}`] : [] }; }
    process.stderr.write(`  ${t.current}\n`);
    const sy = await t.evaluate('scrollY');
    const info = await t.evaluate(`(${collect})(${JSON.stringify(o.root)}, ${partsJSON})`);
    out.used.push(...info.matched);
    info.probes = await t.evaluate(`(${probePoints})(${JSON.stringify(probesFor(o.page, o.name))})`);
    const res = await capture(key, w, vh, { ...info, height: vh, overflow: 0, offenders: [] }, { x: 0, y: sy, width: w, height: vh }, scheme, o.phone ? PHONE.scale : 1);
    out.results.push(res);
    await t.evaluate(`document.querySelectorAll('[data-check]').forEach((e) => e.removeAttribute('data-check'))`);
    await measureGraphics(`${o.page} ${o.name} @${w}`, scheme, o.graphics || [], res);
    return out;
  }

  if (u.kind === 'switch') {
    // The light/dark switch (assets/html/scheme-toggle.html), which works
    // Quarto's own: it flips the scheme, remembers a choice against the device,
    // forgets one that matches it, and the site then follows the device again.
    const switchTest = []; const index = `${E.BASE}/${E.statePages.index}`;
    t.current = 'the light/dark switch';
    await metrics(1280, 800);
    await t.setScheme('light');
    await t.navigate(index);
    const look = `({ dark: document.body.classList.contains('quarto-dark'), stored: localStorage.getItem('quarto-color-scheme'), label: (document.querySelector('.quarto-navbar-tools .scheme-toggle') || { getAttribute: () => null }).getAttribute('aria-label') })`;
    const click = `(async () => { const s = document.querySelector('.quarto-navbar-tools .scheme-toggle'); if (s) s.click(); await new Promise((r) => setTimeout(r, 100)); return ${look}; })()`;
    const expect = (what, got, want) => { if (Object.keys(want).some((k) => got[k] !== want[k])) switchTest.push(`${what}: ${JSON.stringify(got)}`); };
    await t.evaluate('localStorage.clear()');
    expect('light device, first visit', await t.evaluate(look), { dark: false, stored: null, label: 'Dark mode' });
    expect('click: dark, remembered', await t.evaluate(click), { dark: true, stored: 'alternate', label: 'Light mode' });
    await t.navigate(index);
    expect('reload: still dark', await t.evaluate(look), { dark: true, stored: 'alternate' });
    expect('click: light, the device\'s, forgotten', await t.evaluate(click), { dark: false, stored: null, label: 'Dark mode' });
    await t.setScheme('dark'); await t.evaluate(settle(100));
    expect('device turns dark: followed', await t.evaluate(look), { dark: true, stored: null, label: 'Light mode' });
    await t.evaluate('localStorage.clear()');
    out.tests = { switchTest }; return out;
  }

  if (u.kind === 'pill') {
    // The Contents button on a phone (assets/html/contents-sheet.html), which a
    // capture cannot show hidden: at the top of an article it is hidden and out
    // of the tab order, past the title block it shows, back at the top it goes
    // again; and it fades, unless the reader has asked for less motion.
    const pillTest = [];
    t.current = 'the Contents button';
    await metrics(390, 844);
    await t.setScheme('light');
    await t.navigate(`${E.BASE}/${E.statePages[ARTICLE]}`);
    const look = `(async () => { await new Promise((r) => setTimeout(r, 400));
      const p = document.querySelector('.contents-pill'); if (!p) return { exists: false };
      const s = getComputedStyle(p); p.focus(); const focusable = document.activeElement === p; p.blur();
      return { exists: true, shown: s.visibility === 'visible' && s.opacity === '1', focusable, fade: s.transitionDuration }; })()`;
    const expect = (what, got, want) => { if (Object.keys(want).some((k) => got[k] !== want[k])) pillTest.push(`${what}: ${JSON.stringify(got)}`); };
    expect('at the top', await t.evaluate(look), { exists: true, shown: false, focusable: false });
    await t.evaluate(PAST_TITLE);
    const past = await t.evaluate(look);
    expect('past the title block', past, { shown: true, focusable: true });
    if (past.fade === '0s') pillTest.push('no fade without reduced motion');
    await t.evaluate(`window.scrollTo({ top: 0, behavior: 'instant' })`);
    expect('back at the top', await t.evaluate(look), { shown: false, focusable: false });
    await t.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
    const still = await t.evaluate(`getComputedStyle(document.querySelector('.contents-pill')).transitionDuration`);
    if (still !== '0s') pillTest.push(`with reduced motion it still fades (${still})`);
    await t.setScheme('light');
    out.tests = { pillTest }; return out;
  }

  if (u.kind === 'surfaces') {
    // The browser's side of the schemes, on the home page at 1280, in the four
    // cases: the device light or dark, with nothing saved or the other scheme
    // chosen. What the page declares (the color-scheme meta and :root) is the
    // scheme it shows; theme-color is that scheme's ground; Chrome's automatic
    // darkening changes nothing on top; and printing takes the light colours.
    const surfaces = [];
    t.current = 'browser surfaces';
    const page = `${E.BASE}/${E.statePages.index}`, full = { x: 0, y: 0, width: 1280, height: 800 };
    await metrics(1280, 800);
    const look = `({ dark: document.body.classList.contains('quarto-dark'), meta: (document.querySelector('meta[name="color-scheme"]') || {}).content || null,
      root: getComputedStyle(document.documentElement).colorScheme, theme: (document.querySelector('meta[name="theme-color"]') || {}).content || null,
      bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().toUpperCase(), text: getComputedStyle(document.body).color })`;
    let lightRef = null;
    for (const device of ['light', 'dark']) for (const chosen of [null, device === 'light' ? 'dark' : 'light']) {
      const name = `device ${device}${chosen ? `, ${chosen} chosen` : ''}`;
      await t.setScheme(device);
      await t.navigate(page);
      await t.evaluate(chosen ? `localStorage.setItem('quarto-color-scheme', '${chosen === 'dark' ? 'alternate' : 'default'}')` : 'localStorage.clear()');
      await t.navigate(page); await t.evaluate(PREP);
      const l = await t.evaluate(look), shows = l.dark ? 'dark' : 'light', want = l.dark ? 'only dark' : 'only light';
      const same = (x, y) => (x || '').split(/\s+/).sort().join(' ') === y.split(' ').sort().join(' ');   // "only light" is computed "light only"
      if (shows !== (chosen || device)) surfaces.push(`${name}: shows ${shows}`);
      if (!same(l.meta, want) || !same(l.root, want)) surfaces.push(`${name}: shows ${shows}, declares meta "${l.meta}", :root "${l.root}"`);
      if (!l.theme || l.theme.toUpperCase() !== l.bg) surfaces.push(`${name}: theme-color ${l.theme} for a ${l.bg} page`);
      if (!l.dark && !lightRef) lightRef = l;
      // Chrome's auto-dark, on and off: the screen must not change.
      const A = (await t.shot(full)).img;
      await t.s('Emulation.setAutoDarkModeOverride', { enabled: true }); await t.evaluate(settle(200));
      const B = (await t.shot(full)).img;
      await t.s('Emulation.setAutoDarkModeOverride', {}); await t.evaluate(settle(100));
      let n = 0;
      for (let i = 0; i < A.data.length; i += 4) if (Math.max(Math.abs(A.data[i] - B.data[i]), Math.abs(A.data[i + 1] - B.data[i + 1]), Math.abs(A.data[i + 2] - B.data[i + 2])) > 8) n++;
      if (n > A.w * A.h * 0.002) surfaces.push(`${name}: Chrome's auto-dark changes ${n}px`);
      // Printing: the light colours, whatever shows.
      await t.s('Emulation.setEmulatedMedia', { media: 'print', features: [{ name: 'prefers-color-scheme', value: device }] });
      await t.evaluate(settle(100));
      const pr = await t.evaluate(look);
      await t.setScheme(device);
      if (lightRef && (pr.bg !== lightRef.bg || pr.text !== lightRef.text)) surfaces.push(`${name}: prints with ground ${pr.bg} and text ${pr.text}, not light's`);
    }
    await t.evaluate('localStorage.clear()');
    out.tests = { surfaces }; return out;
  }
  throw new Error(`unknown unit ${u.kind}`);
}

// Captures one page, part or overlay, a screen at a time, and compares each
// screen with the baseline's. `scroll`: true for the whole page a screen at a
// time (with --quick, its first QUICK_SCREENS), false for the first screen,
// or a region of the page ({ x, y, width, height }) already in view.
//
// Pixels that equal the baseline's are not encoded again: the run's file is a
// hard link to the baseline's (the same pixels; a copy where linking fails).
// Otherwise the screen is encoded (encodePNG, which later runs decode fastest).
// `k`: device pixels to a CSS pixel. A phone's capture (k 3) is kept at its
// own pixels; the parts' boxes, in CSS pixels, are scaled to them.
async function captureShots(t, key, w, vh, info, scroll, scheme, k = 1) {
  const id = sid(key, w, scheme), file = id.replace(/\//g, '__');
  const dir = path.join(E.RUN_DIR, 'shots', file); fs.mkdirSync(dir, { recursive: true });
  const region = typeof scroll === 'object' ? scroll : null; const scrolls = scroll === true;
  const tops = []; if (scrolls) { for (let y = 0; y < info.height; y += vh) tops.push(Math.min(y, Math.max(0, info.height - vh))); } else tops.push(region ? region.y : 0);
  const uniq = [...new Set(tops)], taken = scrolls && E.QUICK ? uniq.slice(0, QUICK_SCREENS) : uniq;
  const res = { id, key, w, scheme, height: info.height, overflow: info.overflow, offenders: info.offenders, diff: 0, noise: 0, changed: [], contrast: [], lowest: null, chunks: uniq.length };
  const done = new Set(), base = E.compared.includes(scheme) && E.baseShots[id];
  res.unbased = E.compared.includes(scheme) && !base;
  let lastN = null, lastG = null, reach = 0;
  res.probes = {}; res.watch = {};
  for (let ci = 0; ci < taken.length; ci++) {
    const top = taken[ci];
    // The page's own scroll handlers (the contents' highlight, Quarto's margin
    // logic) run after the scroll; let them finish before either capture.
    // Then paint the screen afresh (visibility, so nothing moves or scrolls):
    // a part painted ahead, before it scrolled into view, kept the corners of
    // rounded images (a project card's cover) up to five levels apart from
    // load to load.
    if (scrolls) await t.evaluate(`(async () => { window.scrollTo(0, ${top}); await new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 120));
      document.body.style.visibility = 'hidden'; document.body.offsetHeight; await new Promise((r) => requestAnimationFrame(r));
      document.body.style.visibility = ''; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
    const clip = region || { x: 0, y: scrolls ? top : 0, width: w, height: Math.min(vh, info.height - top) || vh };
    reach = Math.max(reach, clip.y + clip.height);
    const N = (await t.shot(clip)).img;
    for (const pt of info.probes || []) if (!pt.missing && !(pt.name in res.probes)) { const v = readProbe(pt, N, clip.y, clip.x, k); if (v) res.probes[pt.name] = v; }
    const name = String(ci).padStart(3, '0') + '.png', dest = path.join(dir, name);
    let kept = false;
    if (base && ci < base.chunks) {
      const bf = path.join(E.BASE_DIR, 'shots', file, name);
      if (fs.existsSync(bf)) {
        const B = timedS('png decode', () => decodePNG(timedS('file read (baseline)', () => fs.readFileSync(bf))));
        if (B.w !== N.w || B.h !== N.h) { res.diff += N.w * N.h; res.changed.push(`screen ${ci + 1}: size ${B.w}×${B.h} → ${N.w}×${N.h}`); }
        else if (timedS('pixel diff', () => N.data.equals(B.data))) {
          kept = timedS('file write', () => { try { fs.linkSync(bf, dest); } catch { fs.copyFileSync(bf, dest); } return true; });
        } else {
          const d = timedS('pixel diff', () => pixelDiff(N, B, info.images || [], top, k));
          res.noise += d.noise;
          if (d.n) {
            const c = (v) => Math.round(v / k);
            res.diff += d.n; res.changed.push(`screen ${ci + 1}: ${d.n}${k === 1 ? 'px' : ` device px (${k} to the px)`} in x ${c(d.x0)}–${c(d.x1)}, y ${top + c(d.y0)}–${top + c(d.y1)}`);
            const dd = path.join(E.RUN_DIR, 'diff'); fs.mkdirSync(dd, { recursive: true });
            const D = timedS('pixel diff', () => diffImage(N, B, d.mask));
            const enc = timedS('png encode', () => encodePNG(D));
            timedS('file write', () => fs.writeFileSync(path.join(dd, `${file}-${String(ci).padStart(3, '0')}.png`), enc));
          }
        }
      }
    }
    if (!kept) { const enc = timedS('png encode', () => encodePNG(N)); timedS('file write', () => fs.writeFileSync(dest, enc)); }
    // The text, hidden, for the ground under it: only when this screen holds
    // a line not yet measured.
    const pending = info.runs.some((run, ri) => { const cy = run.y + run.h / 2; return !done.has(ri) && cy >= top && cy < top + clip.height; });
    let G = null;
    if (pending) {
      await t.evaluate(HIDE_TEXT);
      G = (await t.shot(clip)).img;
      await t.evaluate(SHOW_TEXT);
    }
    lastN = N; lastG = G;
    timedS('contrast measurement', () => info.runs.forEach((run, ri) => {
      const cy = run.y + run.h / 2;
      if (done.has(ri) || cy < top || cy >= top + clip.height) return;
      done.add(ri);
      const m = measureRun(run, N, G, top, clip.x, k); if (!m) return;
      if (!res.lowest || m.ratio < res.lowest.ratio) res.lowest = { ...m, key: run.key, text: run.text };
      if (run.watch >= 0) { const label = WATCH[run.watch][0]; if (!res.watch[label] || m.ratio < res.watch[label].ratio) res.watch[label] = { ratio: m.ratio, fg: m.fg, ground: m.ground }; }
      if (m.ratio < MIN_CONTRAST - 0.005) res.contrast.push({ ...m, key: run.key, text: run.text, y: Math.round(run.y) });
    }));
  }
  if (region) Object.defineProperty(res, 'last', { value: { N: lastN, G: lastG, clip: region, k } });   // for the graphics, not the report
  if (base && base.chunks !== uniq.length) res.changed.push(`${base.chunks} screens → ${uniq.length}`);
  if (base && base.height !== info.height) res.changed.push(`height ${base.height} → ${info.height}px`);
  res.metaShot = { chunks: uniq.length, height: info.height };
  // Probes against the baseline's readings. With --quick, a probe below the
  // screens taken is not read, and not missed.
  res.probeChanges = []; res.probeNew = 0;
  for (const pt of info.probes || []) {
    const v = res.probes[pt.name], def = PROBES.find((p) => p.name === pt.name && p.page === (key === 'egg' ? 'index' : key.split('~')[0]));
    const was = base && base.probes ? base.probes[pt.name] : null;
    if (E.QUICK && !pt.missing && !v && pt.y >= reach) continue;
    // A part that is not at this width (the stacked photograph on a wide
    // screen) is a change only if the baseline found it here.
    if (pt.missing || !v) { if (was) res.probeChanges.push(`${pt.name}: not found`); continue; }
    if (!was) { res.probeNew++; continue; }
    if (was.some((c, i) => Math.abs(c - v[i]) > ((def && def.tol) || 2))) res.probeChanges.push(`${pt.name} ${hex(...was)} → ${hex(...v)}`);
  }
  if (Object.keys(res.probes).length) res.metaShot.probes = res.probes;
  for (const c of res.contrast) c.id = `${id} ${c.key} ${c.text}`;
  return res;
}

// Pixels that differ from the baseline's: inside a raster image, Chrome's
// resampling can move a pixel by up to ~30 levels between sessions; a real
// change to an image moves far more. Elsewhere anything over 2 levels counts.
// Whole pixels are compared four bytes at a time; only the ones that differ
// are looked at channel by channel.
function pixelDiff(N, B, images, top, k = 1) {
  const W = N.w, H = N.h, nd = N.data, bd = B.data;
  const n32 = new Uint32Array(nd.buffer, nd.byteOffset, W * H), b32 = new Uint32Array(bd.buffer, bd.byteOffset, W * H);
  let mask = null;
  const inImage = (p) => {
    if (!mask) { mask = new Uint8Array(W * H); for (const [l, t, r, bt] of images) for (let y = Math.max(0, Math.floor((t - top) * k)); y < Math.min(H, Math.ceil((bt - top) * k)); y++) mask.fill(1, y * W + Math.max(0, Math.floor(l * k)), y * W + Math.min(W, Math.ceil(r * k))); }
    return mask[p];
  };
  let n = 0, noise = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  const marks = new Uint8Array(W * H);   // 1: a counted difference, 2: noise
  for (let p = 0; p < W * H; p++) {
    if (n32[p] === b32[p]) continue;
    const i = p * 4;
    const dmax = Math.max(Math.abs(nd[i] - bd[i]), Math.abs(nd[i + 1] - bd[i + 1]), Math.abs(nd[i + 2] - bd[i + 2]));
    if (dmax <= 2) continue;
    if (dmax <= 32 && inImage(p)) { noise++; marks[p] = 2; continue; }
    n++; marks[p] = 1; const x = p % W, y = (p / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { n, noise, x0, y0, x1, y1, mask: marks };
}
// The diff image: counted differences red, noise as captured, the rest faded.
function diffImage(N, B, marks) {
  const D = { w: N.w, h: N.h, data: Buffer.from(N.data) }, d = D.data;
  for (let p = 0, i = 0; p < N.w * N.h; p++, i += 4) {
    if (marks[p] === 2) continue;
    if (marks[p] === 1) { d[i] = 255; d[i + 1] = 0; d[i + 2] = 0; }
    else { d[i] = 128 + (d[i] >> 1); d[i + 1] = 128 + (d[i + 1] >> 1); d[i + 2] = 128 + (d[i + 2] >> 1); }
  }
  return D;
}

// ── identity ───────────────────────────────────────────────────
// What a run checked: the commit, the Quarto that built it, the build itself
// (tools/build-hash.mjs) and this check (its three files), so --baseline can
// tell whether the last run was of this build, by this check.
function identityOf() {
  const git = (...a) => { try { return execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).trim(); } catch { return null; } };
  let quarto = null; try { quarto = execFileSync('quarto', ['--version'], { encoding: 'utf8' }).trim(); } catch { /* not installed */ }
  const check = crypto.createHash('sha256');
  for (const f of ['tools/check', 'tools/check.mjs', 'tools/build-hash.mjs']) check.update(`${f}\0`).update(fs.readFileSync(path.join(ROOT, f)));
  return { commit: git('rev-parse', 'HEAD'), short: git('rev-parse', '--short', 'HEAD'), quarto, build: buildHash(SITE), check: check.digest('hex').slice(0, 16) };
}
// The baseline goes to baseline-prev, the one before it is deleted, and `from`
// becomes the baseline. Nothing else in the store is touched.
function rotateBaseline(from) {
  fs.rmSync(PREV_DIR, { recursive: true, force: true });
  if (fs.existsSync(BASE_DIR)) fs.renameSync(BASE_DIR, PREV_DIR);
  fs.renameSync(from, BASE_DIR);
}
// --baseline without capturing again: the last run becomes the baseline when
// it was a full run of both schemes, passed (nothing failed but differences
// from the baseline, which saving one approves), and checked this build with
// this check under this Quarto. Returns why not, or null when promoted.
function promote(identity) {
  let last = null; try { last = JSON.parse(fs.readFileSync(path.join(LAST_DIR, 'meta.json'), 'utf8')); } catch { return 'there is no last full run'; }
  const id = last.identity, run = last.run;
  if (!id || !run) return 'the last run was made before runs were identified';
  if (!run.full) return 'the last run was not a full run of both schemes';
  if (!run.clean) return `the last run failed (${run.failures.join(', ')})`;
  if (id.build !== identity.build) return 'the last run checked a different build';
  if (id.check !== identity.check) return 'the last run was made by a different version of tools/check';
  if (id.quarto !== identity.quarto) return `the last run was built with Quarto ${id.quarto}, this one with ${identity.quarto}`;
  fs.rmSync(path.join(LAST_DIR, 'diff'), { recursive: true, force: true });
  rotateBaseline(LAST_DIR);
  const when = `${last.when.slice(0, 16).replace('T', ' ')} UTC`;
  console.log(`tools/check --baseline: promoted the last run (${id.short}, ${when}) to the baseline, without capturing again`);
  console.log(`  it was a full run of both schemes, it passed, and it checked this build (${identity.build.slice(0, 15)}) with this check and Quarto ${identity.quarto}`);
  console.log(`  its report: ${path.relative(ROOT, path.join(BASE_DIR, 'report.txt'))}; the previous baseline is ${path.relative(ROOT, PREV_DIR)}/`);
  return null;
}

// ── workers ────────────────────────────────────────────────────
// Each worker thread drives one Chrome and runs the units it is sent, one at a
// time, each in a fresh tab of its own context.
async function workerMain() {
  E = workerData;
  const chrome = await launchChrome();
  const fonts = { served: 0, saved: 0, errors: [] };
  parentPort.on('message', async (m) => {
    try {
      if (m.type === 'setup') { Object.assign(E, m.setup); parentPort.postMessage({ type: 'ready' }); return; }
      if (m.type === 'unit') {
        const t = await chrome.newTab({ count: m.unit.kind !== 'rules' });
        const t0 = pnow(), out = await runUnit(t, m.unit);
        if (m.unit.kind !== 'rules') { out.errors = t.errors; out.fonts = t.fonts; out.ms = pnow() - t0; }
        await t.close();
        parentPort.postMessage({ type: 'done', index: m.index, out });
        return;
      }
      if (m.type === 'finish') { await chrome.close(); parentPort.postMessage({ type: 'finished', prof: PROF, pid: chrome.pid }); }
    } catch (e) { parentPort.postMessage({ type: 'error', message: e.message, stack: e.stack }); }
  });
  parentPort.postMessage({ type: 'up', pid: chrome.pid });
}

async function main() {
  const started = pnow();
  if (!fs.existsSync(SITE)) throw new Error('no _site: render first');
  if (SAVE && QUICK) throw new Error('--quick never saves a baseline; run the full check, then --baseline');
  if (SAVE && partial) throw new Error('a baseline must cover every page and width');
  const identity = identityOf();
  if (SAVE && SCHEMES.length === 2) {
    const why = promote(identity);
    if (!why) process.exit(0);
    process.stderr.write(`tools/check --baseline: capturing afresh, since ${why}\n`);
  }
  if (!SAVE && !fs.existsSync(path.join(BASE_DIR, 'meta.json'))) throw new Error('no baseline yet: run tools/check --baseline');
  const baseMeta = SAVE ? null : JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'meta.json'), 'utf8'));
  let pages = findPages(SITE).sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
  if (pageFilter) pages = pages.filter((p) => pageFilter.some((f) => keyOfPage(p).includes(f)));
  // A scheme the baseline has no captures of is not compared, and says so.
  const baseHas = (scheme) => Boolean(baseMeta) && Object.keys(baseMeta.shots).some((k) => schemeOf(k) === scheme);
  const compared = SCHEMES.filter(baseHas), uncompared = SAVE ? [] : SCHEMES.filter((s) => !baseHas(s));
  // A page the baseline never captured cannot be compared, and a page it has
  // that this build lacks has gone from the site: both are differences.
  const baseKeys = new Set(baseMeta ? Object.keys(baseMeta.shots).filter((k) => compared.includes(schemeOf(k)) && !k.includes('~')).map((k) => k.replace(/\.dark$/, '').replace(/@\d+$/, '')) : []);
  const nowKeys = new Set(pages.map(keyOfPage));
  const newPages = compared.length ? [...nowKeys].filter((k) => !baseKeys.has(k)) : [];
  const gonePages = compared.length && !pageFilter ? [...baseKeys].filter((k) => k !== 'egg' && !nowKeys.has(k)) : [];
  fs.rmSync(RUN_DIR, { recursive: true, force: true }); fs.mkdirSync(RUN_DIR, { recursive: true });

  const server = await serve(), BASE = `http://127.0.0.1:${server.address().port}`;
  const statePages = {}; for (const name of new Set([...STATES, ...OVERLAYS, ...VARIANTS].map((t) => t.page).concat('index', ARTICLE))) { const rel = pages.find((p) => keyOfPage(p) === name); if (rel) statePages[name] = rel; }
  const pillRan = Boolean(statePages[ARTICLE]) && viewports.some(([w]) => w < 768);
  const units = unitList(pages, statePages, pillRan);
  // Longest first, so no worker is left with the lichess article at the end:
  // a page's cost is its screens in the baseline (or a guess), a state
  // group's its states.
  const cost = (u) => u.kind === 'page' ? 3 + ((baseMeta && baseMeta.shots[sid(keyOfPage(u.rel), u.w, u.scheme)] || {}).chunks || 4) * (QUICK ? 0 : 1) + (QUICK ? 3 : 0)
    : u.kind === 'states' ? 2 * STATES.filter((x) => x.page === u.page).reduce((n, x) => n + x.states.length, 0) : u.kind === 'overlay' ? 4 : u.kind === 'variant' ? 10 : 12;
  const queue = units.map((u, i) => i).sort((a, b) => cost(units[b]) - cost(units[a]) || a - b);
  const jobs = Math.min(JOBS, units.length);
  const env = { BASE, RUN_DIR, BASE_DIR, SAVE, QUICK, compared, baseShots: baseMeta ? baseMeta.shots : {}, statePages, partTests: [], pairsBy: {} };
  const workers = [];
  const fail = (e) => { for (const w of workers) w.terminate(); server.close(); throw e; };
  const ask = (w, msg, type) => new Promise((res, rej) => { const h = (m) => { if (m.type === 'error') { w.off('message', h); rej(new Error(m.message)); } else if (m.type === type) { w.off('message', h); res(m); } }; w.on('message', h); w.postMessage(msg); });
  for (let i = 0; i < jobs; i++) {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: env, argv: process.argv.slice(2) });
    // A worker that dies takes its unit with it: the run cannot complete.
    w.on('error', (e) => { console.error(`tools/check: a worker failed: ${e.message}`); process.exit(2); });
    workers.push(w);
  }
  await Promise.all(workers.map((w) => new Promise((res, rej) => { w.once('message', (m) => (m.type === 'up' ? res() : rej(new Error(m.message)))); w.once('error', rej); }))).catch(fail);
  // The site's compiled rules, per scheme, from the first page at the first
  // width; the selectors the pages test come from the first scheme's.
  const rulesBy = (await ask(workers[0], { type: 'unit', index: -1, unit: { kind: 'rules', rel: pages[0], w: viewports[0][0], vh: viewports[0][1] } }, 'done').catch(fail)).out;
  let parts = [];
  const pairsBy = {};
  for (const scheme of SCHEMES) {
    const rules = rulesBy[scheme];
    if (!parts.length && rules) parts = rules.flatMap((r) => testable(r.sel));
    const old = path.join(BASE_DIR, rulesFile(scheme, 'json'));
    pairsBy[scheme] = !SAVE && rules && compared.includes(scheme) && fs.existsSync(old) ? reorderedPairs(JSON.parse(fs.readFileSync(old, 'utf8')), rules) : [];
  }
  await Promise.all(workers.map((w) => ask(w, { type: 'setup', setup: { partTests: parts.map((p) => p.test), pairsBy } }, 'ready'))).catch(fail);
  // Units to workers, each sent the next one as it finishes.
  const outs = new Array(units.length); let next = 0;
  await Promise.all(workers.map(async (w) => { while (next < queue.length) { const i = queue[next++]; outs[i] = (await ask(w, { type: 'unit', index: i, unit: units[i] }, 'done')).out; } })).catch(fail);
  const finished = await Promise.all(workers.map((w) => ask(w, { type: 'finish' }, 'finished')));
  server.close();
  for (const f of finished) for (const [k, v] of Object.entries(f.prof)) { const e = PROF[k] || (PROF[k] = { ms: 0, n: 0 }); e.ms += v.ms; e.n += v.n; }

  // Back in the order of the unit list.
  const results = [], used = new Set(), clashesBy = {}, errors = [], fontWarnings = new Set(), missing = new Map(), graphics = [];
  const fonts = { served: 0, saved: 0, errors: [] };
  let switchTest = [], pillTest = [], surfaces = [], phoneTest = [], phoneRan = false;
  for (const o of outs) {
    results.push(...o.results); o.used.forEach((i) => used.add(i));
    for (const [scheme, i, where] of o.clashes) { const c = clashesBy[scheme] || (clashesBy[scheme] = new Map()); c.set(i, (c.get(i) || []).concat(where)); }
    errors.push(...o.errors); o.fontWarnings.forEach((f) => fontWarnings.add(f));
    for (const [k, v] of o.missing) missing.set(k, (missing.get(k) || []).concat(v));
    graphics.push(...o.graphics);
    fonts.served += o.fonts.served; fonts.saved += o.fonts.saved; fonts.errors.push(...o.fonts.errors);
    if (o.tests && o.tests.switchTest) switchTest = o.tests.switchTest;
    if (o.tests && o.tests.pillTest) pillTest = o.tests.pillTest;
    if (o.tests && o.tests.phoneTest) { phoneRan = true; phoneTest.push(...o.tests.phoneTest); }
    if (o.tests && o.tests.surfaces) surfaces = o.tests.surfaces;
  }
  const meta = { when: new Date().toISOString(), commit: identity.short, identity, shots: {}, contrast: [] };
  for (const r of results) { meta.shots[r.id] = r.metaShot; meta.contrast.push(...r.contrast.map((c) => c.id)); }
  const b = { fonts };

  // CSS: each scheme's own rules against the baseline's
  const flatOf = (rules) => (rules || []).flatMap((r) => r.decls.map((d) => `${r.ctx.join(' ')} ${r.sel} { ${d} }`.trim()));
  meta.rules = {};
  for (const scheme of SCHEMES) {
    const rules = rulesBy[scheme], flat = flatOf(rules);
    if (!rules) continue;
    fs.writeFileSync(path.join(RUN_DIR, rulesFile(scheme, 'txt')), flat.join('\n') + '\n');
    fs.writeFileSync(path.join(RUN_DIR, rulesFile(scheme, 'json')), JSON.stringify(rules));
    meta.rules[scheme] = flat.length;
  }
  const st = stats(rulesBy[SCHEMES[0]]);
  meta.stats = st;
  // UI graphics under 3:1: enforced in dark, listed in light.
  const lowG = graphics.filter((g) => g.ratio < MIN_GRAPHIC - 0.005);
  meta.graphics = lowG.filter((g) => g.scheme === 'dark').map((g) => g.id);
  // Saving one scheme keeps the other scheme's half of the old baseline.
  if (SAVE && SCHEMES.length === 1 && fs.existsSync(path.join(BASE_DIR, 'meta.json'))) {
    const other = SCHEMES[0] === 'light' ? 'dark' : 'light', old = JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'meta.json'), 'utf8'));
    for (const [k, v] of Object.entries(old.shots)) if (schemeOf(k) === other) {
      meta.shots[k] = v;
      fs.cpSync(path.join(BASE_DIR, 'shots', k.replace(/\//g, '__')), path.join(RUN_DIR, 'shots', k.replace(/\//g, '__')), { recursive: true });
    }
    meta.contrast.push(...(old.contrast || []).filter((c) => schemeOf(c.split(' ')[0]) === other));
    if (other === 'dark') meta.graphics = old.graphics || [];
    for (const ext of ['txt', 'json']) { const f = path.join(BASE_DIR, rulesFile(other, ext)); if (fs.existsSync(f)) fs.copyFileSync(f, path.join(RUN_DIR, rulesFile(other, ext))); }
    const was = typeof old.rules === 'number' ? { light: old.rules } : old.rules || {};   // older baselines: one number, light's
    if (was[other]) meta.rules[other] = was[other];
  }

  // ── report ──
  const L = []; const say = (s = '') => L.push(s);
  const order = pages.map(keyOfPage); order.splice(1, 0, 'egg');
  const where = (r) => `${r.key} @${r.w}${r.scheme === 'dark' ? ' dark' : ''}`;
  say(`tools/check${QUICK ? ' --quick' : ''} ${SAVE ? `(saving the baseline${SCHEMES.length === 1 ? `, ${SCHEMES[0]} only` : ''})` : `against the baseline from ${baseMeta.commit}, ${baseMeta.when.slice(0, 16).replace('T', ' ')} UTC`} — ${meta.commit} — ${SCHEMES.join(' and ')}`);
  if (QUICK) say(`quick: the first ${QUICK_SCREENS} screens of each page at ${viewports.map(([w]) => w).join(', ')}, with the states, overlays and tests at those widths; not a full check`);
  if (fontWarnings.size) say(`!! web fonts failed to load: ${[...fontWarnings].join(', ')}; the pixels are not comparable`);
  const fontDir = path.join(STORE, 'fonts'), fontShown = path.relative(ROOT, fontDir).startsWith('..') ? fontDir : path.relative(ROOT, fontDir);   // a worktree's store is elsewhere
  say(`fonts: from the saved copy in ${fontShown}/ (${b.fonts.served} requests served${b.fonts.saved ? `, ${b.fonts.saved} files fetched and saved this run` : ''})`);
  for (const e of [...new Set(b.fonts.errors)].slice(0, 5)) say(`!! font not served from the copy: ${e}`);
  const ws = viewports.map(([w]) => w);
  if (!SAVE) {
    for (const scheme of uncompared) { say(''); say(`${scheme}: the baseline has no ${scheme} captures, so ${scheme} pixels and CSS are not compared`); }
    for (const scheme of compared) {
      say(''); say(`pixels that differ from the baseline, ${scheme}`);
      say('  ' + ''.padEnd(32) + ws.map((w) => String(w).padStart(8)).join(''));
      for (const k of order) { const row = ws.map((w) => { const r = results.find((x) => x.key === k && x.w === w && x.scheme === scheme); return r ? (r.unbased ? 'new' : String(r.diff)).padStart(8) : ''.padStart(8); }); if (row.join('').trim()) say('  ' + k.padEnd(32) + row.join('')); }
      const newPagesShots = results.filter((x) => x.scheme === scheme && !x.key.includes('~') && x.unbased);
      if (newPagesShots.length) say(`  new: ${newPagesShots.length} captures the baseline does not have (a new width or page), so not compared`);
      // States and overlays: a row only where something differs.
      const st = results.filter((x) => x.scheme === scheme && x.key.includes('~')), stKeys = [...new Set(st.map((x) => x.key))];
      for (const k of stKeys) { const rs = st.filter((x) => x.key === k); if (!rs.some((x) => x.diff)) continue; say('  ' + k.slice(0, 31).padEnd(32) + ws.map((w) => { const r = rs.find((x) => x.w === w); return r ? String(r.diff).padStart(8) : ''.padStart(8); }).join('')); }
      const unbased = st.filter((x) => !baseMeta.shots[x.id]);
      if (st.length) say(`  states and overlays: ${st.length - unbased.length} compared${st.some((x) => x.diff) ? '' : ', none differ'}${unbased.length ? `; ${unbased.length} the baseline does not have, so not compared` : ''}`);
      for (const r of results.filter((x) => x.scheme === scheme)) for (const c of r.changed.slice(0, 6)) say(`  ${where(r)}: ${c}`);
    }
    if (newPages.length) say(`  pages the baseline does not have, so not compared: ${newPages.join(', ')}`);
    if (gonePages.length) say(`  pages in the baseline that this build does not have: ${gonePages.join(', ')}`);
    if (results.some((r) => r.diff)) say(`  diff images: ${path.relative(ROOT, path.join(RUN_DIR, 'diff'))}/`);
    const noise = results.reduce((n, r) => n + r.noise, 0);
    if (noise) say(`  (not counted: ${noise}px of resampling noise inside photographs, each within 32 levels)`);
  }
  // Probes and watched text
  const probeRows = results.filter((r) => r.probeChanges && r.probeChanges.length), probeCount = results.reduce((n, r) => n + Object.keys(r.probes || {}).length, 0), probeNew = results.reduce((n, r) => n + (r.probeNew || 0), 0);
  say('');
  say(probeRows.length ? 'probes that changed (fixed points on plates, sheets, the hero and photographs)' : `probes: ${probeCount} read${SAVE ? ' and saved' : `, none changed${probeNew ? ` (${probeNew} the baseline has no reading for)` : ''}`}`);
  for (const r of probeRows) say(`  ${where(r)}: ${r.probeChanges.join('; ')}`);
  for (const [label] of WATCH) {
    const rows = results.filter((r) => r.watch && r.watch[label]);
    if (!rows.length) continue;
    say(`watched: ${label}, lowest contrast`);
    for (const scheme of SCHEMES) { const rs = rows.filter((r) => r.scheme === scheme); if (rs.length) say(`  ${scheme}: ${rs.map((r) => `${r.w} ${r.watch[label].ratio.toFixed(2)}:1`).join(', ')}`); }
  }
  // The home page's layout (homeLayout): the peek's cover, the credit's room.
  const homes = results.filter((r) => r.layout), homeBad = [];
  for (const r of homes) {
    const { peek, credit } = r.layout;
    if (peek && Math.abs(peek.cover - peek.want) > 1) homeBad.push(`${where(r)}: the peek's cover ${peek.cover}px, a card's ${peek.want}px`);
    const two = r.layout.twoColumns;
    if (two && (two.cards !== 4 || two.peek || !two.pill || Math.abs(two.pill.centre) > 1 || two.pill.below <= 0)) homeBad.push(`${where(r)}: two columns should show four cards, no peek and the pill centred under them: ${JSON.stringify(two)}`);
    if (r.layout.strayPill) homeBad.push(`${where(r)}: the two-column pill shows in one column`);
    if (credit && (credit.doors < CREDIT_CLEAR || credit.words < CREDIT_CLEAR)) homeBad.push(`${where(r)}: the credit ${credit.doors}px from the doors, ${credit.words}px from the words (${credit.lines} line${credit.lines === 1 ? '' : 's'})`);
  }
  const afters = homes.filter((r) => r.layout.after), gaps = afters.map((r) => r.layout.after.gap);
  if (gaps.length && Math.max(...gaps) - Math.min(...gaps) > 1) {
    const by = (f) => [...new Set(afters.filter((r) => r.layout.after.from === f).map((r) => r.layout.after.gap))].join('/');
    homeBad.push(`the photo strip ${by('pill') || '-'}px below the pill in two columns, ${by('peek') || '-'}px below the peek in one: they should be the same`);
  }
  if (homes.length) {
    say('');
    if (homeBad.length) { say('home layout'); for (const m of homeBad) say(`  ${m}`); }
    else {
      const cr = homes.filter((r) => r.layout.credit), low = cr.reduce((m, r) => Math.min(m, r.layout.credit.doors, r.layout.credit.words), Infinity);
      const two = [...new Set(cr.filter((r) => r.layout.credit.lines > 1).map((r) => r.w))].sort((a, z) => a - z);
      const twos = [...new Set(homes.filter((r) => r.layout.twoColumns).map((r) => r.w))].sort((a, z) => a - z), ones = [...new Set(homes.filter((r) => r.layout.peek).map((r) => r.w))].sort((a, z) => a - z);
      say(`home layout: in two columns (${twos.join(', ') || 'none'}) four cards and the pill centred under them; in one column (${ones.join(', ') || 'none'}) the peek's cover as a card's; the photo strip ${gaps.length ? Math.min(...gaps).toFixed(1) + 'px' : '-'} below the pill or the peek; the credit at least ${CREDIT_CLEAR}px clear of the doors and the words from 861 (lowest ${low === Infinity ? '-' : low.toFixed(1) + 'px'}; on two lines at ${two.length ? two.join(', ') : 'none'})`);
    }
  }
  // The cards' tags (cardTags): a row's last rows of tags at one height.
  const tagged = results.filter((r) => r.tags), tagBad = [];
  for (const r of tagged) for (const row of r.tags) {
    const lo = Math.min(...row.map((c) => c.last)), hi = Math.max(...row.map((c) => c.last));
    if (hi - lo > 1) tagBad.push(`${where(r)}: cards ${row.map((c) => `${c.n} at ${c.last}`).join(', ')}`);
  }
  if (tagged.length) {
    const pairs = tagged.reduce((n, r) => n + r.tags.length, 0);
    say(tagBad.length ? 'card tags: the last rows of tags not at one height in a row' : `card tags: the last rows of tags at one height in all ${pairs} rows of two cards (Home and Projects, every width captured)`);
    for (const m of tagBad) say(`  ${m}`);
  }
  say(''); const over = results.filter((r) => r.overflow > 0);
  say(over.length ? 'sideways overflow' : 'sideways overflow: none');
  for (const r of over) say(`  ${where(r)}: +${r.overflow}px — ${r.offenders.join(' | ')}`);
  say(''); const low = results.filter((r) => r.contrast.length);
  const known = new Set(baseMeta ? baseMeta.contrast || [] : []);
  const fresh = results.flatMap((r) => r.contrast).filter((c) => !known.has(c.id));
  const lowest = results.filter((r) => r.lowest).sort((a, z) => a.lowest.ratio - z.lowest.ratio)[0];
  say(low.length ? `text under ${MIN_CONTRAST}:1 (${fresh.length} new${SAVE ? '' : `, ${results.flatMap((r) => r.contrast).length - fresh.length} already in the baseline`})`
    : `text under ${MIN_CONTRAST}:1: none${lowest ? ` (lowest ${lowest.lowest.ratio.toFixed(2)}:1, ${lowest.lowest.key} "${lowest.lowest.text}", ${lowest.lowest.fg} on ${lowest.lowest.ground}, ${where(lowest)})` : ''}`);
  for (const r of low) { const seen = new Set(); for (const c of r.contrast) { const k = c.key + c.fg; if (seen.has(k)) continue; seen.add(k); say(`  ${where(r)}: ${c.ratio.toFixed(2)}:1 ${c.key} "${c.text}" ${c.fg} on ${c.ground} at y ${c.y}${SAVE || !known.has(c.id) ? (SAVE ? '' : '  NEW') : ''}`); } }
  say('');
  const knownG = new Set(baseMeta ? baseMeta.graphics || [] : []);
  const freshG = lowG.filter((g) => g.scheme === 'dark' && !knownG.has(g.id));
  const lowestG = [...graphics].sort((a, z) => a.ratio - z.ratio)[0];
  if (!graphics.length) say('UI graphics: none measured');
  else say(lowG.length ? `UI graphics under ${MIN_GRAPHIC}:1 (${freshG.length} new in dark; light listed, not enforced)`
    : `UI graphics under ${MIN_GRAPHIC}:1: none (${graphics.length} measured; lowest ${lowestG.ratio.toFixed(2)}:1, ${lowestG.id}, ${lowestG.fg} on ${lowestG.ground})`);
  for (const g of lowG) say(`  ${g.id} ${g.ratio.toFixed(2)}:1, ${g.fg} on ${g.ground}${g.n ? '' : ' (nothing drawn)'}${g.scheme === 'dark' && !knownG.has(g.id) && !SAVE ? '  NEW' : ''}`);
  if (missing.size) say(`  parts not on the page at a width (not captured there): ${[...missing].map(([k, v]) => `${k} ${[...new Set(v)].join(' ')}`).join(', ')}`);
  let clashCount = 0;
  for (const scheme of SCHEMES) {
    const rules = rulesBy[scheme], flat = flatOf(rules), label = `site CSS, ${scheme}`;
    say('');
    if (!rules) { say(`${label}: no stylesheet with --site-rules markers${scheme === 'dark' ? ' (the site has no dark theme)' : ''}`); continue; }
    const old = path.join(BASE_DIR, rulesFile(scheme, 'txt'));
    if (SAVE) { say(`${label}: ${rules.length} rules, ${flat.length} declarations saved`); continue; }
    if (!compared.includes(scheme) || !fs.existsSync(old)) { say(`${label}: ${rules.length} rules, ${flat.length} declarations; no baseline to compare with`); continue; }
    const before = fs.readFileSync(old, 'utf8').split('\n').filter(Boolean);
    const count = (a) => a.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
    const A = count(before), B = count(flat), added = [], removed = [];
    for (const [k, n] of B) for (let i = 0; i < n - (A.get(k) || 0); i++) added.push(k);
    for (const [k, n] of A) for (let i = 0; i < n - (B.get(k) || 0); i++) removed.push(k);
    const same = before.length === flat.length && before.every((x, i) => x === flat[i]);
    say(same ? `${label}: identical to the baseline (${rules.length} rules, ${flat.length} declarations, same order)`
      : `${label}: ${added.length} declarations added, ${removed.length} removed${!added.length && !removed.length ? ', order changed' : ''} (${flat.length} now, ${before.length} before)`);
    for (const x of removed.slice(0, 12)) say(`  − ${x}`); if (removed.length > 12) say(`  − … ${removed.length - 12} more`);
    for (const x of added.slice(0, 12)) say(`  + ${x}`); if (added.length > 12) say(`  + … ${added.length - 12} more`);
    if (!same) {
      const clashes = clashesBy[scheme] || new Map(), pairs = pairsBy[scheme] || [];
      clashCount += clashes.size;
      say(clashes.size ? `cascade: ${clashes.size} reordered pairs of equal weight can apply to the same element` : `cascade: no reordered pair of equal weight applies to the same element (${pairs.length} reordered pairs checked)`);
      for (const [i, at] of [...clashes].slice(0, 15)) say(`  ${pairs[i].desc} — ${at.slice(0, 3).join(', ')}${at.length > 3 ? ' …' : ''}`);
    }
  }
  if (parts.length && !partial) {
    const unused = parts.filter((_, i) => !used.has(i)).map((p) => p.part);
    say(''); say(`site selectors that matched nothing in any capture: ${unused.length}`);
    for (const u of [...new Set(unused)]) say(`  ${u}`);
  }
  if (statePages.index) {
    say(''); say(switchTest.length ? 'the light/dark switch' : 'the light/dark switch: flips, remembers, forgets a choice that matches the device, then follows the device');
    for (const f of switchTest) say(`  ${f}`);
  }
  if (pillRan) {
    say(''); say(pillTest.length ? 'the Contents button' : 'the Contents button: hidden at the top of an article and out of the tab order, shown past its title block, hidden again back at the top; fades, but not with reduced motion');
    for (const f of pillTest) say(`  ${f}`);
  }
  if (phoneRan) {
    say(''); say(phoneTest.length ? 'the photography lightbox on a phone' : 'the photography lightbox on a phone: in glightbox\'s mobile mode, the label whole, as the card\'s (its lines, not cut to plain text, no "See more")');
    for (const f of phoneTest) say(`  ${f}`);
  }
  if (statePages.index) {
    say(''); say(surfaces.length ? 'browser surfaces' : 'browser surfaces: in all four cases (device light or dark, nothing saved or the other chosen) the page declares the scheme it shows, theme-color is its ground, auto-dark changes nothing, and printing is light');
    for (const f of surfaces) say(`  ${f}`);
  }
  say(''); say(errors.length ? 'script errors' : 'script errors: none');
  for (const e of [...new Set(errors)].slice(0, 20)) say(`  ${e}`);
  say(''); say('figures');
  for (const f of st.files) say(`  ${f.f.padEnd(34)} ${String(f.lines).padStart(5)} lines  ${String(f.important).padStart(3)} !important  ${String(f.colours).padStart(3)} colour literals`);
  say(`  ${'stylesheets'.padEnd(34)} ${String(st.files.reduce((n, f) => n + f.lines, 0)).padStart(5)} lines  ${String(st.files.reduce((n, f) => n + f.important, 0)).padStart(3)} !important  ${String(st.files.reduce((n, f) => n + f.colours, 0)).padStart(3)} colour literals (outside ${TOKENS_FILE})`);
  say(`  compiled: ${st.compiledImportant} !important declarations in the site's rules`);
  say(`  breakpoints (media widths): ${st.widths.length} — ${st.widths.join(', ')}`);
  say(`  container-query widths: ${st.containers.length} — ${st.containers.join(', ')}`);
  if (st.markupColours.length) say(`  colour literals in markup and scripts: ${st.markupColours.map(([f, n]) => `${f} ${n}`).join(', ')}`);
  say(`  script lines (non-blank): ${st.js.reduce((n, [, c]) => n + c, 0)} — ${st.js.map(([f, n]) => `${f} ${n}`).join(', ')}`);
  const tl = themeLists();
  say(`  theme lists: ${tl.ok ? '' : '!! '}${tl.desc}`);
  const cjk = cjkCoverage(findPages(SITE));
  say(`  Chinese characters: ${cjk.ok ? '' : '!! '}${cjk.desc}`);
  const pixel = pixelCoverage();
  say(`  pixel face: ${pixel.ok ? '' : '!! '}${pixel.desc}`);
  const titles = titleDisplays();
  say(`  title display: ${titles.ok ? '' : '!! '}${titles.desc}`);
  const topics = projectTopics();
  say(`  project topics: ${topics.ok ? '' : '!! '}${topics.desc}`);
  const build = constructionColours();
  say(`  construction strip: ${build.ok ? '' : '!! '}${build.desc}`);
  const images = imageMetadata();
  say(`  images: ${images.ok ? '' : '!! '}${images.desc}`);

  // What failed, apart from differences from the baseline (which saving one
  // approves): a run with none of these can become the baseline as it is.
  const failures = [];
  if (clashCount) failures.push('cascade');
  if (over.length) failures.push('sideways overflow');
  if (homeBad.length) failures.push('home layout');
  if (tagBad.length) failures.push('card tags');
  if (!SAVE && fresh.length) failures.push('text contrast');
  if (!SAVE && freshG.length) failures.push('graphics contrast');
  if (errors.length) failures.push('script errors');
  if (fontWarnings.size || b.fonts.errors.length) failures.push('fonts');
  if (!themeLists().ok) failures.push('theme lists');
  if (!cjk.ok) failures.push('Chinese characters');
  if (!pixel.ok) failures.push('pixel face');
  if (!titles.ok) failures.push('title display');
  if (!topics.ok) failures.push('project topics');
  if (!build.ok) failures.push('construction strip');
  if (!images.ok) failures.push('image metadata');
  if (switchTest.length) failures.push('the light/dark switch');
  if (pillTest.length) failures.push('the Contents button');
  if (phoneTest.length) failures.push('the photography lightbox on a phone');
  if (surfaces.length) failures.push('browser surfaces');
  const differs = !SAVE && Boolean(results.some((r) => r.diff) || newPages.length || gonePages.length || probeRows.length);
  meta.run = { full: FULL, quick: QUICK, schemes: SCHEMES, clean: !failures.length, differs, failures };
  const secs = Math.round((pnow() - started) / 1000);
  say(''); say(`time: ${secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`}, ${jobs} worker${jobs === 1 ? '' : 's'}`);
  const report = L.join('\n').replaceAll(path.relative(ROOT, RUN_DIR), path.relative(ROOT, FINAL_DIR));
  fs.writeFileSync(path.join(RUN_DIR, 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(RUN_DIR, 'report.txt'), report + '\n');
  const unitMs = units.map((u, i) => ({ unit: u.kind === 'page' ? `${keyOfPage(u.rel)} @${u.w} ${u.scheme}` : u.kind === 'states' ? `${u.page} states @${u.w} ${u.scheme}` : u.kind === 'overlay' ? `${OVERLAYS[u.oi].page}~${OVERLAYS[u.oi].name} @${u.w} ${u.scheme}` : u.kind, ms: Math.round(outs[i].ms) }));
  fs.writeFileSync(path.join(RUN_DIR, 'profile.json'), JSON.stringify({ wallMs: Math.round(pnow() - started), jobs, phases: PROF, units: unitMs }, null, 1));
  if (SAVE) rotateBaseline(RUN_DIR);
  else { fs.rmSync(FINAL_DIR, { recursive: true, force: true }); fs.renameSync(RUN_DIR, FINAL_DIR); }
  console.log(report);
  if (PROFILE) {
    process.stderr.write(`\nprofile (summed over ${jobs} workers; wall ${(pnow() - started) / 1000 | 0} s)\n`);
    for (const [k, v] of Object.entries(PROF).sort((a, z) => z[1].ms - a[1].ms)) process.stderr.write(`  ${k.padEnd(34)} ${(v.ms / 1000).toFixed(1).padStart(8)} s  ${String(v.n).padStart(7)}×\n`);
  }
  const failed = differs || failures.length;
  process.exit(failed ? 1 : 0);
}

if (isMainThread) main().catch((e) => { console.error('tools/check:', e.message); process.exit(2); });
else workerMain().catch((e) => { parentPort.postMessage({ type: 'error', message: e.message, stack: e.stack }); });
