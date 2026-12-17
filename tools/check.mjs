// The engine behind tools/check; see that file for how to run it.
//
// For every page in _site, at every width in VIEWPORTS, it loads the page in
// headless Chrome (served over HTTP by this script) and:
//   - captures it whole, a screen at a time, and compares the pixels with the
//     baseline's;
//   - reports any sideways overflow, with what sticks out;
//   - measures every line of text against the ground under its letters, using
//     the text's computed colour, and reports anything under 4.5:1.
// The home page is captured once more with the easter egg open.
//
// Once per run it also compares the site's own compiled CSS rules (between the
// two `--site-rules` markers in the stylesheet) with the baseline's, lists the
// site's selectors that matched nothing in any capture, and prints size
// figures: stylesheet lines, breakpoints, !important, colour literals outside
// the tokens file, and script lines.
//
// Captures are taken with transitions off, the paper texture off wherever it
// is drawn (it is noise, and it is what makes screenshots large), the navbar unpinned so it scrolls
// with the page, and the footer's "Updated" date blanked, so that two runs of
// the same site give the same pixels.

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, '_site');
// Baselines and results; CHECK_STORE moves them (tools/release.sh points it at
// the main folder's, so a build in a worktree is compared with the same baseline).
const STORE = process.env.CHECK_STORE ? path.resolve(process.env.CHECK_STORE) : path.join(ROOT, '_check');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const VIEWPORTS = [[1440, 900], [1280, 800], [1160, 800], [1024, 768], [860, 900], [600, 900], [390, 844], [320, 568]];
const MIN_CONTRAST = 4.5;
const TOKENS_FILE = 'styles/tokens.scss';

// ── arguments ──────────────────────────────────────────────────
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const SAVE = argv.includes('--baseline');
const pageFilter = opt('--pages') ? opt('--pages').split(',') : null;
const widthFilter = opt('--widths') ? opt('--widths').split(',').map(Number) : null;
const viewports = VIEWPORTS.filter(([w]) => !widthFilter || widthFilter.includes(w));
const partial = Boolean(pageFilter || widthFilter);
const BASE_DIR = path.join(STORE, 'baseline');
const FINAL_DIR = SAVE ? BASE_DIR : path.join(STORE, 'last');
const RUN_DIR = FINAL_DIR + '.partial';   // renamed into place when the run completes

// ── PNG ────────────────────────────────────────────────────────
function decodePNG(buf) {   // 8-bit RGB or RGBA, non-interlaced: what Chrome writes
  let i = 8, w = 0, h = 0, ct = 0; const idat = [];
  while (i < buf.length) {
    const n = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8), d = buf.subarray(i + 8, i + 8 + n);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; }
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    i += 12 + n;
  }
  const bpp = ct === 6 ? 4 : 3, raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp;
  const out = Buffer.alloc(w * h * 4); let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) { const s = x * bpp, o = (y * w + x) * 4; out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = bpp === 4 ? cur[s + 3] : 255; }
    [prev, cur] = [cur, prev];
  }
  return { w, h, data: out };
}
function encodePNG({ w, h, data }) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) data.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const chunk = (type, body) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(tb) >>> 0); return Buffer.concat([len, tb, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ── contrast ───────────────────────────────────────────────────
const LUT = Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
const lum = (r, g, b) => 0.2126 * LUT[r] + 0.7152 * LUT[g] + 0.0722 * LUT[b];
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();

// The 5th-percentile contrast between the run's colour and the ground under
// the pixels its letters cover. N is the capture, G the same with text hidden.
function measureRun(run, N, G, top) {
  const x0 = Math.max(0, Math.floor(run.x)), x1 = Math.min(N.w, Math.ceil(run.x + run.w));
  const y0 = Math.max(0, Math.floor(run.y - top)), y1 = Math.min(N.h, Math.ceil(run.y + run.h - top));
  const [fr, fg, fb, fa] = run.fg, out = []; let gr = 0, gg = 0, gb = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (run.excl && run.excl.some(([l, t, r, b]) => x + 0.5 >= l && x + 0.5 <= r && y + top + 0.5 >= t && y + top + 0.5 <= b)) continue;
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
async function launchChrome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-check-'));
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--force-color-profile=srgb', '--hide-scrollbars',
    // Software rendering, with images decoded before each frame is drawn: with
    // the GPU path, photographs came out resampled differently from one
    // session to the next.
    '--disable-gpu', '--disable-checker-imaging', '--run-all-compositor-stages-before-draw',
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
  const { targetInfos } = await send('Target.getTargets');
  const { sessionId } = await send('Target.attachToTarget', { targetId: targetInfos.find((t) => t.type === 'page').targetId, flatten: true });
  const s = (method, params) => send(method, params, sessionId);
  await s('Page.enable'); await s('Runtime.enable');
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const on = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  const evaluate = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('page: ' + JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; };
  const navigate = async (url) => {
    const loaded = new Promise((res, rej) => { const t = setTimeout(() => { off(); rej(new Error('load timeout: ' + url)); }, 60000); const off = on((m) => { if (m.method === 'Page.loadEventFired' && m.sessionId === sessionId) { clearTimeout(t); off(); res(); } }); });
    await s('Page.navigate', { url }); await loaded;
  };
  const shot = async (clip) => decodePNG(Buffer.from((await s('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false, clip: { ...clip, scale: 1 } })).data, 'base64'));
  const close = async () => { try { await Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 3000))]); } catch {} try { proc.kill(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
  return { s, on, evaluate, navigate, shot, close, sessionId };
}

// ── in the page ────────────────────────────────────────────────
// Steadies the page for capture and waits until everything has loaded.
const PREP = `(async () => {
  const st = document.createElement('style');
  st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}'
    + 'html{scroll-behavior:auto!important}#quarto-header{position:absolute!important;transform:none!important}'
    + ':root{--paper-texture:none!important}body{background-image:none!important}';
  document.head.appendChild(st);
  for (const p of document.querySelectorAll('.nav-footer-right p')) p.textContent = p.textContent.replace(/\\d{4}-\\d{2}-\\d{2}/, '0000-00-00');
  document.querySelectorAll('img[loading="lazy"]').forEach((i) => { i.loading = 'eager'; });
  await document.fonts.ready;
  // MathJax scales its formulas from the surrounding text's metrics, measured
  // when it typesets; if the web fonts arrive later, the formulas (and all
  // below them) land a fraction of a pixel off. Measure again, fonts loaded.
  if (window.MathJax && MathJax.startup && MathJax.startup.promise) {
    try { await MathJax.startup.promise; await document.fonts.ready; MathJax.startup.document.rerender(MathJax._.core.MathItem.STATE.METRICS); } catch (e) {}
  }
  await Promise.all([...document.images].map((i) => (i.complete ? Promise.resolve() : new Promise((r) => { i.onload = i.onerror = r; })).then(() => i.decode ? i.decode().catch(() => {}) : 0)));
  const urls = new Set();
  for (const el of document.querySelectorAll('*')) { const bi = getComputedStyle(el).backgroundImage; if (bi && bi !== 'none') for (const m of bi.matchAll(/url\\("?([^")]+)"?\\)/g)) if (!m[1].startsWith('data:')) urls.add(m[1]); }
  await Promise.all([...urls].map((u) => new Promise((r) => { const i = new Image(); i.onload = () => (i.decode ? i.decode().catch(() => {}) : Promise.resolve()).then(r); i.onerror = r; i.src = u; })));
  await new Promise((r) => setTimeout(r, 300));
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
function collect(rootSel, selectorParts) {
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
  const root = rootSel ? d.querySelector(rootSel) : d.body;
  const textRects = (el) => { const out = []; const tw = d.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n; while ((n = tw.nextNode())) { if (!n.nodeValue.trim()) continue; const rg = d.createRange(); rg.selectNodeContents(n); for (const q of rg.getClientRects()) if (q.width >= 1 && q.height >= 3) out.push([q.left + sx, q.top + sy, q.right + sx, q.bottom + sy]); } return out; };
  if (root) {
    const tw = d.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n;
    while ((n = tw.nextNode())) {
      if (!n.nodeValue.trim()) continue;
      const el = n.parentElement; if (!el || hidden(el) || el.closest('mjx-container, svg')) continue;
      const s = getComputedStyle(el), fill = s.webkitTextFillColor && s.webkitTextFillColor !== s.color ? s.webkitTextFillColor : s.color;
      const fg = rgba(fill); fg[3] *= opacity(el); const cb = clipBox(el);
      const rg = d.createRange(); rg.selectNodeContents(n);
      for (const q of rg.getClientRects()) {
        const cx = q.left + q.width / 2, cy = q.top + q.height / 2;
        if (q.width < 1 || q.height < 3 || cx < cb[0] || cx > cb[2] || cy < cb[1] || cy > cb[3]) continue;
        runs.push({ x: q.left + sx, y: q.top + sy, w: q.width, h: q.height, fg, key: keyOf(el), text: n.nodeValue.trim().slice(0, 40) });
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

// The site's own rules, flattened, from the compiled stylesheet.
function siteRules() {
  for (const sheet of document.styleSheets) {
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

// ── run ────────────────────────────────────────────────────────
const findPages = (dir, rel = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const r = path.posix.join(rel, e.name);
  if (e.isDirectory()) return e.name === 'site_libs' ? [] : findPages(path.join(dir, e.name), r);
  return e.name.endsWith('.html') && fs.statSync(path.join(dir, e.name)).size > 500 ? [r] : [];
});
const keyOfPage = (rel) => rel.replace(/\/index\.html$/, '').replace(/\.html$/, '').replace(/^projects\//, '') || 'index';

async function main() {
  if (!fs.existsSync(SITE)) throw new Error('no _site: render first');
  if (!SAVE && !fs.existsSync(path.join(BASE_DIR, 'meta.json'))) throw new Error('no baseline yet: run tools/check --baseline');
  const baseMeta = SAVE ? null : JSON.parse(fs.readFileSync(path.join(BASE_DIR, 'meta.json'), 'utf8'));
  let pages = findPages(SITE).sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
  if (pageFilter) pages = pages.filter((p) => pageFilter.some((f) => keyOfPage(p).includes(f)));
  if (SAVE && partial) throw new Error('a baseline must cover every page and width');
  // A page the baseline never captured cannot be compared, and a page it has
  // that this build lacks has gone from the site: both are differences.
  const baseKeys = new Set(baseMeta ? Object.keys(baseMeta.shots).map((k) => k.replace(/@\d+$/, '')) : []);
  const nowKeys = new Set(pages.map(keyOfPage));
  const newPages = baseMeta ? [...nowKeys].filter((k) => !baseKeys.has(k)) : [];
  const gonePages = baseMeta && !pageFilter ? [...baseKeys].filter((k) => k !== 'egg' && !nowKeys.has(k)) : [];
  fs.rmSync(RUN_DIR, { recursive: true, force: true }); fs.mkdirSync(RUN_DIR, { recursive: true });

  const server = await serve(), BASE = `http://127.0.0.1:${server.address().port}`;
  const b = await launchChrome();
  const errors = [];
  b.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(`${current}: ${m.params.exceptionDetails.exception?.description?.split('\n')[0] || m.params.exceptionDetails.text}`);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`${current}: console.error ${m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 160)}`);
  });
  let current = '', rules = null, parts = [], used = new Set(), pairs = [];
  const clashes = new Map();
  const results = [], meta = { when: new Date().toISOString(), commit: execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(), shots: {}, contrast: [] };
  const fontWarnings = new Set();

  const capture = async (key, w, vh, info, scroll) => {
    const dir = path.join(RUN_DIR, 'shots', `${key.replace(/\//g, '__')}@${w}`); fs.mkdirSync(dir, { recursive: true });
    const tops = []; if (scroll) { for (let y = 0; y < info.height; y += vh) tops.push(Math.min(y, Math.max(0, info.height - vh))); } else tops.push(0);
    const uniq = [...new Set(tops)], res = { key, w, height: info.height, overflow: info.overflow, offenders: info.offenders, diff: 0, noise: 0, changed: [], contrast: [], lowest: null, chunks: uniq.length };
    const done = new Set(), base = baseMeta && baseMeta.shots[`${key}@${w}`];
    for (let ci = 0; ci < uniq.length; ci++) {
      const top = uniq[ci];
      // The page's own scroll handlers (the contents' highlight, Quarto's margin
      // logic) run after the scroll; let them finish before either capture.
      if (scroll) await b.evaluate(`window.scrollTo(0, ${top}); new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 120))`);
      const clip = { x: 0, y: scroll ? top : 0, width: w, height: Math.min(vh, info.height - top) || vh };
      const N = await b.shot(clip);
      fs.writeFileSync(path.join(dir, String(ci).padStart(3, '0') + '.png'), encodePNG(N));
      if (base && ci < base.chunks) {
        const bf = path.join(BASE_DIR, 'shots', `${key.replace(/\//g, '__')}@${w}`, String(ci).padStart(3, '0') + '.png');
        if (fs.existsSync(bf)) {
          const B = decodePNG(fs.readFileSync(bf));
          if (B.w !== N.w || B.h !== N.h) { res.diff += N.w * N.h; res.changed.push(`screen ${ci + 1}: size ${B.w}×${B.h} → ${N.w}×${N.h}`); }
          else {
            let n = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; const D = { w: N.w, h: N.h, data: Buffer.from(N.data) };
            // Inside a raster image, Chrome's resampling can move a pixel by up
            // to ~30 levels between sessions; a real change to an image moves
            // far more. Elsewhere anything over 2 levels counts.
            const mask = new Uint8Array(N.w * N.h);
            for (const [l, t, r, bt] of info.images || []) for (let y = Math.max(0, t - top); y < Math.min(N.h, bt - top); y++) mask.fill(1, y * N.w + Math.max(0, l), y * N.w + Math.min(N.w, r));
            for (let i = 0; i < N.data.length; i += 4) {
              const dmax = Math.max(Math.abs(N.data[i] - B.data[i]), Math.abs(N.data[i + 1] - B.data[i + 1]), Math.abs(N.data[i + 2] - B.data[i + 2]));
              if (dmax > 2 && mask[i / 4] && dmax <= 32) { res.noise++; continue; }
              if (dmax > 2) {
                n++; const p = i / 4, x = p % N.w, y = (p / N.w) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
                D.data[i] = 255; D.data[i + 1] = 0; D.data[i + 2] = 0;
              } else { D.data[i] = 128 + (D.data[i] >> 1); D.data[i + 1] = 128 + (D.data[i + 1] >> 1); D.data[i + 2] = 128 + (D.data[i + 2] >> 1); }
            }
            if (n) {
              res.diff += n; res.changed.push(`screen ${ci + 1}: ${n}px in x ${x0}–${x1}, y ${top + y0}–${top + y1}`);
              const dd = path.join(RUN_DIR, 'diff'); fs.mkdirSync(dd, { recursive: true });
              fs.writeFileSync(path.join(dd, `${key.replace(/\//g, '__')}@${w}-${String(ci).padStart(3, '0')}.png`), encodePNG(D));
            }
          }
        }
      }
      await b.evaluate(HIDE_TEXT);
      const G = await b.shot(clip);
      await b.evaluate(SHOW_TEXT);
      info.runs.forEach((run, ri) => {
        const cy = run.y + run.h / 2;
        if (done.has(ri) || cy < top || cy >= top + clip.height) return;
        done.add(ri);
        const m = measureRun(run, N, G, top); if (!m) return;
        if (!res.lowest || m.ratio < res.lowest.ratio) res.lowest = { ...m, key: run.key, text: run.text };
        if (m.ratio < MIN_CONTRAST - 0.005) res.contrast.push({ ...m, key: run.key, text: run.text, y: Math.round(run.y) });
      });
    }
    if (base && base.chunks !== uniq.length) res.changed.push(`${base.chunks} screens → ${uniq.length}`);
    if (base && base.height !== info.height) res.changed.push(`height ${base.height} → ${info.height}px`);
    meta.shots[`${key}@${w}`] = { chunks: uniq.length, height: info.height };
    for (const c of res.contrast) c.id = `${key}@${w} ${c.key} ${c.text}`;
    meta.contrast.push(...res.contrast.map((c) => c.id));
    return res;
  };

  for (const [w, vh] of viewports) {
    for (const rel of pages) {
      const key = keyOfPage(rel); current = `${key} @${w}`;
      process.stderr.write(`  ${current}\n`);
      await b.s('Emulation.setDeviceMetricsOverride', { width: w, height: vh, deviceScaleFactor: 1, mobile: false });
      await b.navigate(`${BASE}/${rel}`);
      const prep = await b.evaluate(PREP); prep.fontErrors.forEach((f) => fontWarnings.add(f));
      if (!rules) {
        rules = await b.evaluate(`(${siteRules})()`); parts = (rules || []).flatMap((r) => testable(r.sel));
        const old = path.join(BASE_DIR, 'site-rules.json');
        if (!SAVE && rules && fs.existsSync(old)) pairs = reorderedPairs(JSON.parse(fs.readFileSync(old, 'utf8')), rules);
      }
      if (pairs.length) for (const i of await b.evaluate(`(${meets})(${JSON.stringify(pairs)})`)) clashes.set(i, (clashes.get(i) || []).concat(`${key} @${w}`));
      const info = await b.evaluate(`(${collect})(null, ${JSON.stringify(parts.map((p) => p.test))})`);
      info.matched.forEach((i) => used.add(i));
      results.push(await capture(key, w, vh, info, true));
      if (rel === 'index.html') {
        current = `egg @${w}`;
        await b.navigate(`${BASE}/${rel}`); await b.evaluate(PREP);
        await b.evaluate(`(async () => { for (const m of document.querySelectorAll('.brand-mark')) m.click();
          for (let i = 0; i < 100 && !document.querySelector('dialog.egg[open]'); i++) await new Promise((r) => setTimeout(r, 50));
          const img = document.querySelector('dialog.egg img'); if (img) { if (!img.complete) await new Promise((r) => { img.onload = img.onerror = r; }); if (img.decode) await img.decode().catch(() => {}); }
          await new Promise((r) => setTimeout(r, 300)); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
        const egg = await b.evaluate(`(${collect})('dialog.egg', ${JSON.stringify(parts.map((p) => p.test))})`);
        egg.matched.forEach((i) => used.add(i));
        if (pairs.length) for (const i of await b.evaluate(`(${meets})(${JSON.stringify(pairs)})`)) clashes.set(i, (clashes.get(i) || []).concat(`egg @${w}`));
        results.push(await capture('egg', w, vh, { ...egg, height: vh, images: egg.images }, false));
      }
    }
  }
  await b.close(); server.close();

  // CSS: the site's own rules against the baseline's
  const flat = (rules || []).flatMap((r) => r.decls.map((d) => `${r.ctx.join(' ')} ${r.sel} { ${d} }`.trim()));
  fs.writeFileSync(path.join(RUN_DIR, 'site-rules.txt'), flat.join('\n') + '\n');
  if (rules) fs.writeFileSync(path.join(RUN_DIR, 'site-rules.json'), JSON.stringify(rules));
  meta.rules = flat.length;
  const st = stats(rules);
  meta.stats = st;
  fs.writeFileSync(path.join(RUN_DIR, 'meta.json'), JSON.stringify(meta));

  // ── report ──
  const L = []; const say = (s = '') => L.push(s);
  const order = pages.map(keyOfPage); order.splice(1, 0, 'egg');
  say(`tools/check ${SAVE ? '(saving the baseline)' : `against the baseline from ${baseMeta.commit}, ${baseMeta.when.slice(0, 16).replace('T', ' ')} UTC`} — ${meta.commit}`);
  if (fontWarnings.size) say(`!! web fonts failed to load: ${[...fontWarnings].join(', ')}; the pixels are not comparable`);
  const ws = viewports.map(([w]) => w);
  if (!SAVE) {
    say(''); say('pixels that differ from the baseline');
    say('  ' + ''.padEnd(32) + ws.map((w) => String(w).padStart(8)).join(''));
    for (const k of order) { const row = ws.map((w) => { const r = results.find((x) => x.key === k && x.w === w); return r ? String(r.diff).padStart(8) : ''.padStart(8); }); if (row.join('').trim()) say('  ' + k.padEnd(32) + row.join('')); }
    for (const r of results) for (const c of r.changed.slice(0, 6)) say(`  ${r.key} @${r.w}: ${c}`);
    if (newPages.length) say(`  pages the baseline does not have, so not compared: ${newPages.join(', ')}`);
    if (gonePages.length) say(`  pages in the baseline that this build does not have: ${gonePages.join(', ')}`);
    if (results.some((r) => r.diff)) say(`  diff images: ${path.relative(ROOT, path.join(RUN_DIR, 'diff'))}/`);
    const noise = results.reduce((n, r) => n + r.noise, 0);
    if (noise) say(`  (not counted: ${noise}px of resampling noise inside photographs, each within 32 levels)`);
  }
  say(''); const over = results.filter((r) => r.overflow > 0);
  say(over.length ? 'sideways overflow' : 'sideways overflow: none');
  for (const r of over) say(`  ${r.key} @${r.w}: +${r.overflow}px — ${r.offenders.join(' | ')}`);
  say(''); const low = results.filter((r) => r.contrast.length);
  const known = new Set(baseMeta ? baseMeta.contrast || [] : []);
  const fresh = results.flatMap((r) => r.contrast).filter((c) => !known.has(c.id));
  const lowest = results.filter((r) => r.lowest).sort((a, z) => a.lowest.ratio - z.lowest.ratio)[0];
  say(low.length ? `text under ${MIN_CONTRAST}:1 (${fresh.length} new${SAVE ? '' : `, ${results.flatMap((r) => r.contrast).length - fresh.length} already in the baseline`})`
    : `text under ${MIN_CONTRAST}:1: none${lowest ? ` (lowest ${lowest.lowest.ratio.toFixed(2)}:1, ${lowest.lowest.key} "${lowest.lowest.text}", ${lowest.lowest.fg} on ${lowest.lowest.ground}, ${lowest.key} @${lowest.w})` : ''}`);
  for (const r of low) { const seen = new Set(); for (const c of r.contrast) { const k = c.key + c.fg; if (seen.has(k)) continue; seen.add(k); say(`  ${r.key} @${r.w}: ${c.ratio.toFixed(2)}:1 ${c.key} "${c.text}" ${c.fg} on ${c.ground} at y ${c.y}${SAVE || !known.has(c.id) ? (SAVE ? '' : '  NEW') : ''}`); } }
  say('');
  if (!rules) say('site CSS: no --site-rules markers found');
  else if (SAVE) say(`site CSS: ${rules.length} rules, ${flat.length} declarations saved`);
  else {
    const before = fs.readFileSync(path.join(BASE_DIR, 'site-rules.txt'), 'utf8').split('\n').filter(Boolean);
    const count = (a) => a.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
    const A = count(before), B = count(flat), added = [], removed = [];
    for (const [k, n] of B) for (let i = 0; i < n - (A.get(k) || 0); i++) added.push(k);
    for (const [k, n] of A) for (let i = 0; i < n - (B.get(k) || 0); i++) removed.push(k);
    const same = before.length === flat.length && before.every((x, i) => x === flat[i]);
    say(same ? `site CSS: identical to the baseline (${rules.length} rules, ${flat.length} declarations, same order)`
      : `site CSS: ${added.length} declarations added, ${removed.length} removed${!added.length && !removed.length ? ', order changed' : ''} (${flat.length} now, ${before.length} before)`);
    for (const x of removed.slice(0, 12)) say(`  − ${x}`); if (removed.length > 12) say(`  − … ${removed.length - 12} more`);
    for (const x of added.slice(0, 12)) say(`  + ${x}`); if (added.length > 12) say(`  + … ${added.length - 12} more`);
    if (!same) {
      say(clashes.size ? `cascade: ${clashes.size} reordered pairs of equal weight can apply to the same element` : `cascade: no reordered pair of equal weight applies to the same element (${pairs.length} reordered pairs checked)`);
      for (const [i, where] of [...clashes].slice(0, 15)) say(`  ${pairs[i].desc} — ${where.slice(0, 3).join(', ')}${where.length > 3 ? ' …' : ''}`);
    }
  }
  if (rules && !partial) {
    const unused = parts.filter((_, i) => !used.has(i)).map((p) => p.part);
    say(''); say(`site selectors that matched nothing in any capture: ${unused.length}`);
    for (const u of [...new Set(unused)]) say(`  ${u}`);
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

  const report = L.join('\n').replaceAll(path.relative(ROOT, RUN_DIR), path.relative(ROOT, FINAL_DIR));
  fs.writeFileSync(path.join(RUN_DIR, 'report.txt'), report + '\n');
  fs.rmSync(FINAL_DIR, { recursive: true, force: true }); fs.renameSync(RUN_DIR, FINAL_DIR);
  console.log(report);
  const failed = (!SAVE && (results.some((r) => r.diff) || newPages.length || gonePages.length)) || clashes.size || over.length || (!SAVE && fresh.length) || errors.length || fontWarnings.size;
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('tools/check:', e.message); process.exit(2); });
