#!/usr/bin/env node
// build-diff.mjs - compare two build output directories (dist/ or .next/ of BEFORE and AFTER). Zero dependencies.
// Usage: node build-diff.mjs <distA> <distB> [--size-tolerance-pct 0] [--json out.json] [--ignore <regex>] [--no-preset]
//
// Names: content hashes in file names are normalised so renamed-by-hash files pair up:
//   app.3f9a1c2b.js / index-BkX9_a1Z.js -> app.[hash].js ; a basename that IS a hash (Turbopack: chunks/3djwy_n57a2jb.js)
//   -> chunks/[hash].js ; the Next.js build id directory (static/<BUILD_ID>/…) -> static/[buildId]/….
// Contents: in text files (js, mjs, cjs, css, html, json, txt, rsc, map) every hashed file name and the build id found in
//   this build are replaced by [hash]/[buildId] before comparing — a chunk that only REFERENCES renamed chunks is identical.
// Pairing: 1) same normalised name, unique on both sides; 2) same normalised content (a renamed file);
//   3) what is left under one normalised name (N chunks/[hash].js on each side) is reported as ONE group line
//   (count and total size before/after), so the change can still be attributed to a lot.
// Preset (auto when <dist>/BUILD_ID exists, i.e. Next.js): ignores cache/, server/route-cache/ (written by `next start`
//   at runtime, not by the build: compare builds copied BEFORE serving them, or rely on this), trace, *.nft.json, BUILD_ID, types/ and
//   diagnostics/ (generated for the type check and build diagnostics), and the manifests (*-manifest.json|js in the root
//   and in server/, Next's own manifest names deeper under server/, *_client-reference-manifest.js, *.meta.json): they
//   list chunk names and build ids, nothing a user runs. Folders and manifests are anchored to the build root: a page of
//   the application named like one of them (server/app/cache/page.js, server/pages/types/…, server/pages/manifest.js)
//   is compared.
//   --no-preset keeps them. --ignore adds a regex on the relative path.
// Exit 1 if files were added/removed or changed (CONTENT_ONLY included: a same-size change still needs an explanation).
// Exit 2: usage, a folder that does not exist, or no file to compare on either side (nothing compared is not "identical").
import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib'; import crypto from 'node:crypto';
import { parseArgs } from './lib/args.mjs';
const { opt: val, flag, positionals: pos } = parseArgs(process.argv.slice(2), { values: ['size-tolerance-pct', 'json', 'ignore'], flags: ['no-preset'] });
const [A, B] = pos.map(p => path.resolve(p));
const tol = Number(val('size-tolerance-pct') ?? 0);
if (!A || !B) { console.error('usage: build-diff.mjs <distA> <distB> [--size-tolerance-pct N] [--json f] [--ignore re] [--no-preset]'); process.exit(2); }
for (const d of [A, B]) if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) { console.error(`build-diff: no such folder ${d}`); process.exit(2); }

const NEXT = fs.existsSync(path.join(A, 'BUILD_ID')) || fs.existsSync(path.join(B, 'BUILD_ID'));
const PRESET = NEXT && !flag('no-preset')
  ? new RegExp([
    '^(cache|types|diagnostics|server/route-cache)/', '^(trace|BUILD_ID)$', '\\.nft\\.json$', '\\.meta\\.json$',
    '^(server/)?[^/]*-manifest\\.(json|js)$', '_client-reference-manifest\\.js$',
    // Turbopack writes one set of manifests per route, under server/app/<route>/ and server/pages/<page>/
    '^server/.*/(app-build|app-paths|build|client-build|pages|middleware|middleware-build|next-font|react-loadable|server-reference)-manifest\\.json$',
  ].join('|'))
  : null;
const EXTRA = val('ignore') ? new RegExp(val('ignore')) : null;
const TEXT = /\.(m?js|cjs|css|html?|json|txt|rsc|map|svg|xml)$/;
const HASH_SUFFIX = /([.-])[A-Za-z0-9_]{8,}(?=\.[a-z0-9]+(\.map)?$)/;            // name.<hash>.ext / name-<hash>.ext
const HASH_BASE = /^(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{8,}$/;  // a basename that is only a hash

function load(root) {
  const buildId = fs.existsSync(path.join(root, 'BUILD_ID')) ? fs.readFileSync(path.join(root, 'BUILD_ID'), 'utf8').trim() : null;
  const files = [];
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = (rel ? rel + '/' : '') + e.name;
      if (e.isDirectory()) { if (e.name === 'node_modules') continue; if (PRESET && PRESET.test(r + '/')) continue; walk(r); continue; }
      if ((PRESET && PRESET.test(r)) || (EXTRA && EXTRA.test(r))) continue;
      files.push(r);
    }
  };
  walk('');
  const tokens = new Set(buildId ? [buildId] : []);
  const key = r => {
    let k = buildId ? r.split('/').map(s => s === buildId ? '[buildId]' : s).join('/') : r;
    const dir = k.includes('/') ? k.slice(0, k.lastIndexOf('/') + 1) : '', base = k.slice(dir.length);
    const ext = /(\.[a-z0-9]+(\.map)?)$/.exec(base)?.[1] ?? '';
    const stem = base.slice(0, base.length - ext.length);
    if (HASH_BASE.test(stem)) { tokens.add(stem); return dir + '[hash]' + ext; }
    const m = HASH_SUFFIX.exec(base);
    if (m) { tokens.add(base.slice(m.index + 1, base.length - ext.length)); return dir + base.replace(HASH_SUFFIX, '$1[hash]'); }
    return k;
  };
  const rows = files.map(r => ({ file: r, key: key(r) }));
  const tok = [...tokens].filter(t => t.length >= 8).sort((x, y) => y.length - x.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = tok.length ? new RegExp(tok.join('|'), 'g') : null;
  for (const row of rows) {
    const buf = fs.readFileSync(path.join(root, row.file));
    row.size = buf.length;
    row.gzip = zlib.gzipSync(buf, { level: 9 }).length;
    row.rawSha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
    const norm = re && TEXT.test(row.file) ? Buffer.from(buf.toString('utf8').replace(re, m => m === buildId ? '[buildId]' : '[hash]')) : buf;
    row.sha = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
  }
  return { rows, buildId, tokens: tokens.size };
}

const la = load(A), lb = load(B);
if (!la.rows.length && !lb.rows.length) { console.error(`build-diff: no file to compare in ${A} nor in ${B}`); process.exit(2); }
const out = [];
const byKey = rows => { const m = new Map(); for (const r of rows) m.set(r.key, [...(m.get(r.key) || []), r]); return m; };
let ka = byKey(la.rows), kb = byKey(lb.rows);
const usedA = new Set(), usedB = new Set();
// 1) unique normalised names
for (const [k, xs] of ka) {
  const ys = kb.get(k);
  if (xs.length === 1 && ys?.length === 1) {
    const x = xs[0], y = ys[0]; usedA.add(x); usedB.add(y);
    const pct = x.size ? ((y.size - x.size) / x.size) * 100 : 0;
    const status = x.sha === y.sha ? 'IDENTICAL' : Math.abs(pct) > tol ? 'CHANGED' : 'CONTENT_ONLY';
    out.push({ key: k, status, sizeA: x.size, sizeB: y.size, deltaPct: +pct.toFixed(2), gzipA: x.gzip, gzipB: y.gzip, nameA: x.file, nameB: y.file });
  }
}
// 2) same normalised content among the rest (renamed files)
const restB = new Map();
for (const y of lb.rows) if (!usedB.has(y)) restB.set(y.sha, [...(restB.get(y.sha) || []), y]);
for (const x of la.rows) {
  if (usedA.has(x)) continue;
  const y = restB.get(x.sha)?.find(c => !usedB.has(c));
  if (y) { usedA.add(x); usedB.add(y); out.push({ key: x.key, status: 'IDENTICAL', renamed: x.file !== y.file, sizeA: x.size, sizeB: y.size, deltaPct: 0, nameA: x.file, nameB: y.file }); }
}
// 3) groups left under one normalised name; 4) added / removed
const leftA = byKey(la.rows.filter(r => !usedA.has(r))), leftB = byKey(lb.rows.filter(r => !usedB.has(r)));
for (const k of new Set([...leftA.keys(), ...leftB.keys()])) {
  const xs = leftA.get(k) || [], ys = leftB.get(k) || [];
  const sA = xs.reduce((s, r) => s + r.size, 0), sB = ys.reduce((s, r) => s + r.size, 0);
  if (xs.length && ys.length) out.push({ key: k, status: 'GROUP_CHANGED', countA: xs.length, countB: ys.length, sizeA: sA, sizeB: sB, deltaPct: +((sA ? (sB - sA) / sA : 0) * 100).toFixed(2), filesA: xs.map(r => r.file), filesB: ys.map(r => r.file) });
  else for (const r of xs.length ? xs : ys) out.push({ key: k, status: xs.length ? 'REMOVED' : 'ADDED', size: r.size, file: r.file });
}
out.sort((x, y) => x.key.localeCompare(y.key));
let bad = 0, totA = 0, totB = 0, gzA = 0, gzB = 0;
for (const r of la.rows) { totA += r.size; gzA += r.gzip; } for (const r of lb.rows) { totB += r.size; gzB += r.gzip; }
for (const r of out) {
  if (r.status === 'IDENTICAL') continue;
  bad++;
  if (r.status === 'GROUP_CHANGED') console.log(`${r.status.padEnd(16)} ${r.key}  ${r.countA} file(s) ${r.sizeA} B -> ${r.countB} file(s) ${r.sizeB} B (${r.deltaPct}%)`);
  else if (r.status === 'ADDED' || r.status === 'REMOVED') console.log(`${r.status.padEnd(16)} ${r.file}  ${r.size} B`);
  else console.log(`${r.status.padEnd(16)} ${r.key}  ${r.sizeA} -> ${r.sizeB} (${r.deltaPct}%) gzip ${r.gzipA} -> ${r.gzipB}`);
}
const ident = out.filter(r => r.status === 'IDENTICAL').length;
console.log(`files A=${la.rows.length} B=${lb.rows.length}${PRESET ? ' (Next.js preset: cache/trace/manifests ignored)' : ''} | hashed names normalised A=${la.tokens} B=${lb.tokens} | total ${totA} -> ${totB} B (${(((totB - totA) / (totA || 1)) * 100).toFixed(2)}%) | gzip ${gzA} -> ${gzB} B | identical ${ident}/${out.length} (${out.filter(r => r.renamed).length} renamed)`);
if (val('json')) fs.writeFileSync(val('json'), JSON.stringify({ preset: PRESET ? 'next' : null, buildIdA: la.buildId, buildIdB: lb.buildId, rows: out }, null, 2));
process.exit(bad ? 1 : 0);
