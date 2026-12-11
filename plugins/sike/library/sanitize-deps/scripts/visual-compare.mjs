#!/usr/bin/env node
// visual-compare.mjs - compare two capture directories produced by capture.mjs (zero dependencies, Node >= 18).
//
// Usage:
//   node visual-compare.mjs <dirA> <dirB> [--out diffDir] [--noise noise.json] [--write-noise noise.json] [--json result.json]
//                           [--accept-flaky]
//
//   --write-noise F  : record what differs between A and B into F (merged with F if it exists: per-image MAX of
//                      diff pixels, set of DOM files that differed). Use it for BEFORE-vs-BEFORE runs (2-3 passes).
//   --noise F        : information only: an image whose diffPixels <= floor[image] is labelled WITHIN_NOISE, a
//                      DOM/console file already unstable in the noise runs is labelled FLAKY instead of DIFF. Both
//                      STILL count as regressions (a real change in an unstable zone would be absorbed silently):
//                      mask or stabilise the zone until the noise is 0. --accept-flaky lets them pass (human decision).
//   No tolerance on pixel values: any channel delta >= 1 counts (a #333 -> #334 change is a delta of 1 on one channel).
//   Runtime messages (console, page errors, failed requests, HTTP >= 400) are compared with their counts: one more
//   occurrence of the same message is a difference.
//
// A capture that failed or was skipped on either side (report.json: ok false) is MISSING, a regression: it was not compared.
// Exit code: 0 = every comparison IDENTICAL (or FLAKY/WITHIN_NOISE with --accept-flaky), 1 = regression(s), 2 = usage/IO error
//   (nothing compared included: a directory without report.json, no image on either side, a PNG that cannot be read).
//
// PNG support: 8-bit, non-interlaced, colour types 0/2/3/4/6 (Chromium screenshots are 8-bit RGB or RGBA,
// non-interlaced; this is checked on every file and anything else is rejected loudly, never silently mis-read).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseArgs } from './lib/args.mjs';

const { opt, flag, positionals: pos } = parseArgs(process.argv.slice(2), { values: ['out', 'noise', 'write-noise', 'json'], flags: ['accept-flaky'] });
if (pos.length !== 2) { console.error('usage: visual-compare.mjs <dirA> <dirB> [--out d] [--noise f] [--write-noise f] [--json f] [--accept-flaky]'); process.exit(2); }
const [A, B] = pos.map(p => path.resolve(p));
// a result file left by an earlier run would be read as this one's, should this one end before it writes its own
if (opt('json')) {
  const json = path.resolve(opt('json'));
  // one file has many names: through a link, a short name, and on Windows whatever the case
  const real = p => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const key = p => { const full = path.resolve(p), k = real(full) || path.join(real(path.dirname(full)) || path.dirname(full), path.basename(full)); return process.platform === 'win32' ? k.toLowerCase() : k; };
  const inside = d => key(json) === key(d) || key(json).startsWith(key(d) + path.sep);
  if (inside(A) || inside(B) || ['noise', 'write-noise'].some(o => opt(o) && key(opt(o)) === key(json))) fail(`--json ${opt('json')}: names a file this run reads or writes otherwise`);
  try { fs.rmSync(json, { force: true }); } catch (e) { fail(`--json ${opt('json')}: ${e.message}`); }
}
const outDir = opt('out') ? path.resolve(opt('out')) : null;
const noise = opt('noise') && fs.existsSync(opt('noise')) ? JSON.parse(fs.readFileSync(opt('noise'), 'utf8')) : { images: {}, dom: {}, runs: 0 };

const baseCache = new Map(); // dir -> server origin of its report.json (normOrigin)
const files = [...new Set([...walk(A), ...walk(B)])].filter(f => !f.endsWith('report.json')).sort();
const results = { images: [], dom: [], runtime: [] };
// nothing to compare is not "identical": a side that is not a capture.mjs output, or no image at all, is an error
for (const d of [A, B]) if (!fs.existsSync(path.join(d, 'report.json'))) fail(`no report.json in ${d}: not a capture.mjs output, nothing compared`);
if (!files.some(f => f.endsWith('.png'))) fail(`no image in ${A} nor in ${B}: nothing compared`);

// ---- images ----------------------------------------------------------------------------------------------------
for (const rel of files.filter(f => f.endsWith('.png'))) {
  const pa = path.join(A, rel), pb = path.join(B, rel);
  if (!fs.existsSync(pa) || !fs.existsSync(pb)) { results.images.push({ file: rel, status: 'MISSING', in: fs.existsSync(pa) ? 'A' : 'B' }); continue; }
  const ia = readPNG(pa), ib = readPNG(pb);
  const W = Math.max(ia.width, ib.width), H = Math.max(ia.height, ib.height);
  const diff = Buffer.alloc(W * H * 4);
  let n = 0, maxDelta = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    const inA = x < ia.width && y < ia.height, inB = x < ib.width && y < ib.height;
    let d = 0;
    if (inA && inB) {
      const oa = (y * ia.width + x) * 4, ob = (y * ib.width + x) * 4;
      for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(ia.data[oa + c] - ib.data[ob + c]));
      // background of the diff image: faded greyscale of A
      const g = 255 - Math.round((255 - (ia.data[oa] * 0.299 + ia.data[oa + 1] * 0.587 + ia.data[oa + 2] * 0.114)) * 0.15);
      diff[o] = diff[o + 1] = diff[o + 2] = g; diff[o + 3] = 255;
    } else { d = 256; }
    if (d > 0) {
      n++; if (d > maxDelta) maxDelta = d;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
      if (d === 256) { diff[o] = 255; diff[o + 1] = 0; diff[o + 2] = 255; } else { diff[o] = 255; diff[o + 1] = 0; diff[o + 2] = 0; }
      diff[o + 3] = 255;
    }
  }
  const floor = noise.images[rel] ?? 0;
  const sizeChanged = ia.width !== ib.width || ia.height !== ib.height;
  const status = n === 0 ? 'IDENTICAL' : (!sizeChanged && n <= floor) ? 'WITHIN_NOISE' : 'DIFF';
  const r = { file: rel, status, diffPixels: n, totalPixels: W * H, ratio: +(n / (W * H)).toExponential(3), maxChannelDelta: Math.min(maxDelta, 255),
    bbox: n ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null, noiseFloor: floor,
    size: { A: `${ia.width}x${ia.height}`, B: `${ib.width}x${ib.height}` }, colorType: { A: ia.colorType, B: ib.colorType } };
  if (n && outDir) {
    const dp = path.join(outDir, rel.replace(/\.png$/, '.diff.png'));
    fs.mkdirSync(path.dirname(dp), { recursive: true });
    fs.writeFileSync(dp, encodePNG(W, H, diff));
    r.diffImage = dp;
  }
  results.images.push(r);
}

// ---- DOM / a11y / text / layout ----------------------------------------------------------------------------------
for (const rel of files.filter(f => /\.(aria\.yml|txt|layout\.json)$/.test(f))) {
  const pa = path.join(A, rel), pb = path.join(B, rel);
  if (!fs.existsSync(pa) || !fs.existsSync(pb)) { results.dom.push({ file: rel, status: 'MISSING' }); continue; }
  // the server origin is not part of the page: BEFORE and AFTER run on different ports, and computed styles carry
  // absolute URLs (background-image: url("http://127.0.0.1:54929/…") vs :54930 = false DOM diff)
  const la = normOrigin(fs.readFileSync(pa, 'utf8'), A).split('\n'), lb = normOrigin(fs.readFileSync(pb, 'utf8'), B).split('\n');
  const changes = rel.endsWith('.layout.json') ? layoutDiff(la, lb) : lineDiff(la, lb);
  const flaky = !!noise.dom[rel];
  results.dom.push({ file: rel, status: changes.length === 0 ? 'IDENTICAL' : flaky ? 'FLAKY' : 'DIFF', changes: changes.slice(0, 20), changeCount: changes.length });
}

// ---- runtime signals: console errors/warnings, page errors, failed requests, HTTP >= 400 ---------------------------
{
  const ra = readReport(A), rb = readReport(B);
  for (const key of new Set([...ra.keys(), ...rb.keys()])) {
    const a = ra.get(key) || [], b = rb.get(key) || [];
    const added = multisetMinus(b, a), removed = multisetMinus(a, b);
    const flaky = !!noise.dom[`runtime:${key}`];
    // a capture that failed (ok: false) was not compared, even when it failed on both sides: MISSING, never IDENTICAL
    const failed = a.includes('capture-failed') || b.includes('capture-failed');
    results.runtime.push({ capture: key, status: failed ? 'MISSING' : !added.length && !removed.length ? 'IDENTICAL' : flaky ? 'FLAKY' : 'DIFF', added, removed, countA: a.length, countB: b.length });
  }
}

// ---- environment: comparing captures from different browser builds is meaningless (text rasterisation changes) ----
{
  const env = d => { const f = path.join(d, 'report.json'); if (!fs.existsSync(f)) return null; const r = JSON.parse(fs.readFileSync(f, 'utf8')); return { browser: r.browser, fixedTime: r.fixedTime, reducedMotion: r.reducedMotion, mocks: r.mocks?.sha256 ?? null }; };
  const ea = env(A), eb = env(B);
  if (ea && eb && JSON.stringify(ea) !== JSON.stringify(eb)) results.runtime.push({ capture: 'ENVIRONMENT', status: 'DIFF', added: [JSON.stringify(eb)], removed: [JSON.stringify(ea)] });
}

// ---- noise recording -----------------------------------------------------------------------------------------------
if (opt('write-noise')) {
  const f = opt('write-noise');
  const prev = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { images: {}, dom: {}, runs: 0 };
  for (const r of results.images) prev.images[r.file] = Math.max(prev.images[r.file] ?? 0, r.diffPixels ?? 0);
  for (const r of results.dom) if (r.status !== 'IDENTICAL') prev.dom[r.file] = true;
  for (const r of results.runtime) if (r.status !== 'IDENTICAL') prev.dom[`runtime:${r.capture}`] = [...r.added, ...r.removed];
  prev.runs++;
  fs.writeFileSync(f, JSON.stringify(prev, null, 2));
}

// ---- report ----------------------------------------------------------------------------------------------------
// FLAKY/WITHIN_NOISE count as regressions unless --accept-flaky: an unstable zone must be masked/stabilised (noise -> 0),
// otherwise a real change in that zone would be absorbed silently.
const ACCEPT_FLAKY = flag('accept-flaky');
const bad = [...results.images, ...results.dom, ...results.runtime].filter(r => r.status === 'DIFF' || r.status === 'MISSING' || (!ACCEPT_FLAKY && (r.status === 'FLAKY' || r.status === 'WITHIN_NOISE')));
for (const r of results.images) console.log(`${pad(r.status, 12)} img  ${r.file}  diffPx=${r.diffPixels ?? '-'} floor=${r.noiseFloor ?? '-'} maxDelta=${r.maxChannelDelta ?? '-'}${r.bbox ? ` bbox=${r.bbox.x},${r.bbox.y} ${r.bbox.w}x${r.bbox.h}` : ''}${r.size && r.size.A !== r.size.B ? ` size ${r.size.A} -> ${r.size.B}` : ''}`);
for (const r of results.dom) if (r.status !== 'IDENTICAL') console.log(`${pad(r.status, 12)} dom  ${r.file}  ${r.changeCount} change(s)\n${r.changes.slice(0, 6).map(c => '      ' + c).join('\n')}`);
for (const r of results.runtime) if (r.status !== 'IDENTICAL') console.log(`${pad(r.status, 12)} run  ${r.capture}  +${JSON.stringify(r.added)} -${JSON.stringify(r.removed)}`);
const domSame = results.dom.filter(r => r.status === 'IDENTICAL').length;
console.log(`\nimages: ${results.images.length} (${results.images.filter(r => r.status === 'IDENTICAL').length} identical) | dom files: ${results.dom.length} (${domSame} identical) | runtime: ${results.runtime.length} | REGRESSIONS: ${bad.length}`);
if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(results, null, 2));
process.exit(bad.length ? 1 : 0);

// ================================================================================================================
function fail(message) { console.error(message); process.exit(2); }
function readPNG(file) { try { return decodePNG(fs.readFileSync(file)); } catch (e) { fail(`${file}: ${e.message}`); } }
function walk(root, rel = '') {
  if (!fs.existsSync(root)) fail(`no such dir ${root}`);
  return fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? (e.name.startsWith('.') ? [] : walk(root, path.join(rel, e.name))) : [path.join(rel, e.name).replace(/\\/g, '/')]);
}
function pad(s, n) { return String(s).padEnd(n); }
// x minus y, counting occurrences: [e, e] minus [e] = [e]
function multisetMinus(x, y) {
  const left = new Map(); for (const v of y) left.set(v, (left.get(v) || 0) + 1);
  return x.filter(v => { const n = left.get(v) || 0; if (n) { left.set(v, n - 1); return false; } return true; });
}
// the server origin recorded by capture.mjs, read once per directory
function baseOf(dir) {
  if (!baseCache.has(dir)) {
    let base = null;
    try { base = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')).base; } catch {}
    baseCache.set(dir, base);
  }
  return baseCache.get(dir);
}
function normOrigin(text, dir) {
  const base = baseOf(dir);
  if (base) text = text.split(base).join('<origin>');
  return normAssets(text.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+/g, '<origin>'));
}
// Content-hashed build assets (bundler chunks, CSS, fonts, images: `<hash>.js`, `index-<hash>.js`, `main.<hash>.css`,
// `?v=<hash>`) get new names on every rebuild, whatever the dependency change. Measured: the source URL of a console
// message (same text, same page) differed only by the chunk name after a rebuild and was counted as a regression.
// The file name is cut on "." only: `-` and `_` belong to the hash alphabet of some bundlers (measured on real builds:
// `062gbbf87rrvl`, `2lxt0r_fagqv9`, `40cuvrj-3hb-g`, `20bc24kvaeof-`, `2u0g-037nhbim` — a fragment cut on `-` was
// left behind and made a false difference). A dot-segment made of [A-Za-z0-9_-] is a hash when one of its `-`/`_`
// words is >= 6 alphanumerics with a digit, or when it is >= 8 characters with >= 2 digits; consecutive hash segments
// collapse into ONE <hash>. For a hashed asset the query string and the `:line:col` position are dropped too (a
// rebuilt bundle moves code). Same normalization on both sides; the message text itself is still compared.
function normAssets(text) { // (function declaration: hoisted, used by top-level code above)
  const ASSET = /([^\s"'()<>?#\/]+)\.(m?js|cjs|css|map|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico)(\?[^\s"'()<>#:]*)?((?::\d+){1,2})?(?=[\s"'()<>#:]|$)/g;
  const isHash = s => /^[A-Za-z0-9_-]+$/.test(s) && (s.split(/[-_]/).some(w => /^(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{6,}$/.test(w)) || (s.length >= 8 && (s.match(/\d/g) || []).length >= 2));
  return text.replace(ASSET, (m, stem, ext, query, pos) => {
    const segs = stem.split('.'), out = [];
    for (const s of segs) { const h = isHash(s); if (!(h && out.at(-1) === '<hash>')) out.push(h ? '<hash>' : s); }
    return out.includes('<hash>') ? `${out.join('.')}.${ext}` : `${stem}.${ext}${pos || ''}`;
  })
    // stack frames inside a hashed bundle: the function name is a minifier output, renamed by a rebuild
    // (V8 `at name (url)` / `at async name (url)`, Firefox/WebKit `name@url`)
    .replace(/\bat (async )?[^\s()]+ \(([^()\s]*<hash>[^()\s]*)\)/g, 'at $1<fn> ($2)')
    .replace(/(^|\s)[^\s@()]+@([^\s@()]*<hash>\.\w+)/g, '$1<fn>@$2');
}
function readReport(dir) {
  const m = new Map(); const f = path.join(dir, 'report.json');
  if (!fs.existsSync(f)) return m;
  const rep = JSON.parse(fs.readFileSync(f, 'utf8'));
  // strip the server origin: BEFORE and AFTER are usually served on different ports
  const norm = s => normOrigin(s.split(rep.base).join('<origin>'), dir);
  for (const c of rep.captures) {
    m.set(`${c.viewport}/${c.route}`, [
      ...(c.console || []).map(x => `console.${x.type}: ${x.text} @${x.url}`), ...(c.pageErrors || []).map(x => `pageerror: ${x.split('\n')[0]}`),
      ...(c.failedRequests || []).map(x => `requestfailed: ${x.url} ${x.error}`), ...(c.badResponses || []).map(x => `http${x.status}: ${x.url}`),
      ...(c.ok === false ? ['capture-failed'] : []), ...(c.url != null || c.status != null ? [`document: HTTP ${c.status ?? '?'} ${c.url ?? '?'}`] : [])].map(norm));
  }
  return m;
}
function lineDiff(a, b) {
  // the common start and end are set aside first: the table below is quadratic, and two dumps differ by a few lines or
  // by none (measured: 7 s for two identical files of 30,000 lines)
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  a = a.slice(s, a.length - e); b = b.slice(s, b.length - e);
  // LCS-based minimal diff of what is left
  const n = a.length, m = b.length, L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) out.push(`+ ${b[j++]}`);
    else out.push(`- ${a[i++]}`);
  }
  return out;
}
function layoutDiff(la, lb) {
  const parse = ls => { const rows = JSON.parse(ls.join('\n')); const head = rows.shift(); return { head, map: new Map(rows.map(r => [r[0], r])) }; };
  const a = parse(la), b = parse(lb), out = [];
  for (const [k, ra] of a.map) {
    const rb = b.map.get(k);
    if (!rb) { out.push(`- ${k}`); continue; }
    const d = [];
    for (let i = 1; i < a.head.length; i++) if (String(ra[i]) !== String(rb[i])) d.push(`${a.head[i]}: ${ra[i]} -> ${rb[i]}`);
    if (d.length) out.push(`~ ${k} { ${d.join('; ')} }`);
  }
  for (const k of b.map.keys()) if (!a.map.has(k)) out.push(`+ ${k}`);
  return out;
}

// ---- minimal PNG codec -----------------------------------------------------------------------------------------
function decodePNG(buf) {
  const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let off = 8, w, h, depth, ct, interlace, palette = null, trns = null; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8), d = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ct = d[9]; interlace = d[12]; }
    else if (type === 'PLTE') palette = d; else if (type === 'tRNS') trns = d; else if (type === 'IDAT') idat.push(d); else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8) throw new Error(`unsupported bit depth ${depth} (only 8)`);
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct]; if (!ch) throw new Error(`unsupported colour type ${ct}`);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * ch, px = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride), p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++], line = Buffer.from(raw.subarray(p, p + stride)); p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? line[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (f !== 0) throw new Error(`bad filter ${f}`);
      line[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * ch;
      if (ct === 6) line.copy(px, o, s, s + 4);
      else if (ct === 2) { px[o] = line[s]; px[o + 1] = line[s + 1]; px[o + 2] = line[s + 2]; px[o + 3] = 255; }
      else if (ct === 0) { px[o] = px[o + 1] = px[o + 2] = line[s]; px[o + 3] = 255; }
      else if (ct === 4) { px[o] = px[o + 1] = px[o + 2] = line[s]; px[o + 3] = line[s + 1]; }
      else { const k = line[s]; px[o] = palette[k * 3]; px[o + 1] = palette[k * 3 + 1]; px[o + 2] = palette[k * 3 + 2]; px[o + 3] = trns && k < trns.length ? trns[k] : 255; }
    }
    prev = line;
  }
  return { width: w, height: h, data: px, colorType: ct };
}
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t, 'ascii'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6; ih[10] = ih[11] = ih[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function crc32(b) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < b.length; n++) { c = (crc ^ b[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
