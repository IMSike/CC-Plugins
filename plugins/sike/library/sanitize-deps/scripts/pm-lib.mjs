// pm-lib.mjs — shared helpers for sanitize-deps scripts (no external deps).
// Lockfile graphs, package-manager detection, the lockfile's name, the lint tools' names, a cross-platform command
// runner; semver and YAML come from semver-mini.mjs and lib/yaml.mjs and are passed on.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml, yamlKeyOf } from './lib/yaml.mjs';
import { pnpmDocuments, splitPnpmKey } from './lockfiles.mjs';

// ---------------------------------------------------------------- semver
// Single semver implementation for all scripts: semver-mini.mjs (differentially tested against npm `semver`).
import { satisfies, validRange } from './semver-mini.mjs';
export { satisfies, validRange };

// ---------------------------------------------------------------- tiny YAML: lib/yaml.mjs (shared with lockfiles.mjs)
export { parseYaml, yamlKeyOf };

// ---------------------------------------------------------------- package graphs
// Graph: { nodes: Map<id,{id,name,version,children:Set<id>}>, roots:Set<id> }
function pnpmGraph(lockText) {
  // the lockfile proper: pnpm's env lockfile, a first document, records no project dependency
  const lock = parseYaml(pnpmDocuments(lockText).main) || {};
  const nodes = new Map(), roots = new Set();
  const ensure = (id) => {
    if (!nodes.has(id)) { const { name, version } = splitPnpmKey(id); nodes.set(id, { id, name, version, children: new Set() }); }
    return nodes.get(id);
  };
  const ref = (depName, val) => { // snapshot value -> id ; alias "real@1.0.0" handled
    val = String(val);
    if (val.startsWith('link:')) return null;
    if (/^\d/.test(val) || /^[a-z+]+:/.test(val)) return `${depName}@${val}`; // version or file:/git+...
    return val; // npm alias: "real-name@1.2.3"
  };
  for (const key of Object.keys(lock.snapshots || {})) ensure(key);
  for (const [key, snap] of Object.entries(lock.snapshots || {})) {
    for (const f of ['dependencies', 'optionalDependencies']) {
      for (const [d, v] of Object.entries((snap && snap[f]) || {})) { const id = ref(d, v); if (id) { ensure(id); nodes.get(key).children.add(id); } }
    }
  }
  for (const imp of Object.values(lock.importers || {})) {
    for (const f of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [d, spec] of Object.entries((imp && imp[f]) || {})) {
        const id = ref(d, spec && typeof spec === 'object' ? spec.version : spec);
        if (id) { ensure(id); roots.add(id); }
      }
    }
  }
  return { nodes, roots, raw: lock };
}
function npmGraph(lock) {
  const pk = lock.packages || {};
  const nodes = new Map(), roots = new Set();
  const nameOf = (p, v) => v.name || p.slice(p.lastIndexOf('node_modules/') + 13);
  const parentOf = (p) => { const i = p.lastIndexOf('/node_modules/'); return i < 0 ? '' : p.slice(0, i); };
  const follow = (p) => { let g = 0; while (pk[p] && pk[p].link && g++ < 20) p = pk[p].resolved; return pk[p] ? p : null; };
  const resolve = (from, dep) => {
    let base = from;
    for (;;) {
      const cand = (base ? base + '/' : '') + 'node_modules/' + dep;
      if (pk[cand]) return follow(cand);
      if (base === '') return null;
      base = base.includes('node_modules/') ? parentOf(base) : '';
    }
  };
  for (const [p, v] of Object.entries(pk)) {
    if (p === '' || v.link) continue;
    nodes.set(p, { id: p, name: nameOf(p, v), version: v.version, children: new Set() });
  }
  for (const [p, v] of Object.entries(pk)) {
    if (v.link) continue;
    const deps = { ...v.peerDependencies, ...v.optionalDependencies, ...v.dependencies, ...(p === '' ? v.devDependencies : {}) };
    for (const d of Object.keys(deps)) {
      const t = resolve(p, d);
      if (!t) continue;
      if (p === '' || !p.includes('node_modules/')) roots.add(t); // root or workspace package
      if (p !== '') nodes.get(p)?.children.add(t);
    }
  }
  return { nodes, roots, raw: lock };
}
// the lockfile the package manager reads in `dir`: npm takes npm-shrinkwrap.json over package-lock.json when both exist
export const lockName = (pm, dir) => pm === 'pnpm' ? 'pnpm-lock.yaml' : fs.existsSync(path.join(dir, 'npm-shrinkwrap.json')) ? 'npm-shrinkwrap.json' : 'package-lock.json';
export function loadGraph(pm, dir) {
  const text = fs.readFileSync(path.join(dir, lockName(pm, dir)), 'utf8');
  return pm === 'pnpm' ? pnpmGraph(text) : npmGraph(JSON.parse(text));
}
// formatters and linters: a lot of their own in the plan (B-lint), and the first units tried in a bisection
export const LINT_TOOLS = /^(prettier|prettier-plugin-.+|@prettier\/.+|eslint|eslint-.+|@eslint\/.+|@eslint-community\/.+|@typescript-eslint\/.+|typescript-eslint|@stylistic\/.+|stylelint|stylelint-.+|@biomejs\/.+|oxlint|@oxlint\/.+|lint-staged|@next\/eslint-plugin-next|@trivago\/prettier-plugin-.+|@ianvs\/prettier-plugin-.+)$/;
// find nodes named `target` (version in `selector` if given) reached through `chain` [{name,range}].
// anyDepth=true (npm nested overrides): each chain element may be any-depth ancestor; false (pnpm a>b): direct parent.
export function findInstances(graph, { target, selector, chain = [], anyDepth }) {
  const match = (n, s) => n.name === s.name && (!s.range || satisfies(n.version, s.range));
  let frontier = null;
  for (const step of chain) {
    const starts = frontier ? [...frontier] : [...graph.nodes.values()].filter((n) => match(n, step)).map((n) => n.id);
    if (frontier) { // step must be a descendant of previous frontier
      const next = new Set();
      for (const id of starts) for (const d of descendants(graph, id, anyDepth)) if (match(graph.nodes.get(d), step)) next.add(d);
      frontier = next;
    } else frontier = new Set(starts);
  }
  const pool = frontier
    ? [...new Set([...frontier].flatMap((id) => [...descendants(graph, id, anyDepth)]))].map((id) => graph.nodes.get(id))
    : [...graph.nodes.values()];
  return pool.filter((n) => n && n.name === target && (!selector || satisfies(n.version, selector)));
}
function descendants(graph, id, anyDepth) {
  const out = new Set(), stack = [...(graph.nodes.get(id)?.children || [])];
  if (!anyDepth) return new Set(stack);
  while (stack.length) { const c = stack.pop(); if (out.has(c)) continue; out.add(c); stack.push(...(graph.nodes.get(c)?.children || [])); }
  return out;
}
export function pathsTo(graph, id, max = 5) { // dependency chains root..id (names), BFS, up to `max`
  const parents = new Map();
  for (const n of graph.nodes.values()) for (const c of n.children) { if (!parents.has(c)) parents.set(c, []); parents.get(c).push(n.id); }
  const res = [], q = [[id]];
  while (q.length && res.length < max) {
    const p = q.shift(), head = p[0];
    if (graph.roots.has(head)) res.push(p.map((x) => graph.nodes.get(x)?.name ?? x));
    if (p.length > 30) continue;
    for (const par of parents.get(head) || []) if (!p.includes(par)) q.push([par, ...p]);
  }
  return res;
}

// ---------------------------------------------------------------- PM detection
export function detectPM(dir) {
  const ex = (f) => fs.existsSync(path.join(dir, f));
  const pkg = ex('package.json') ? JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) : {};
  const evidence = [];
  if (typeof pkg.packageManager === 'string') {
    const m = /^(npm|pnpm|yarn|bun)@([^+]+)/.exec(pkg.packageManager);
    if (m) evidence.push({ source: 'package.json#packageManager', pm: m[1], version: m[2] });
  }
  const de = pkg.devEngines?.packageManager;
  for (const e of Array.isArray(de) ? de : de ? [de] : []) if (e?.name) evidence.push({ source: 'package.json#devEngines.packageManager', pm: e.name, version: e.version });
  const locks = { 'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm', 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun' };
  for (const [f, pm] of Object.entries(locks)) if (ex(f)) evidence.push({ source: f, pm });
  if (ex('pnpm-workspace.yaml')) evidence.push({ source: 'pnpm-workspace.yaml', pm: 'pnpm' });
  let yarnFlavor;
  if (ex('yarn.lock')) yarnFlavor = /__metadata:/.test(fs.readFileSync(path.join(dir, 'yarn.lock'), 'utf8')) ? 'berry' : 'classic';
  const pms = [...new Set(evidence.map((e) => e.pm))];
  const declared = evidence.find((e) => e.source.startsWith('package.json'));
  const pm = declared?.pm ?? (pms.length === 1 ? pms[0] : null);
  return { pm, version: declared?.version ?? null, yarnFlavor, evidence, conflict: pms.length > 1 };
}

// ---------------------------------------------------------------- runner
export function run(cmd, args, { cwd, env } = {}) {
  const win = process.platform === 'win32';
  const q = (a) => (win ? (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a) : `'${a.replace(/'/g, `'\\''`)}'`);
  const r = spawnSync([cmd, ...args].map(q).join(' '), { cwd, env: { ...process.env, ...env }, shell: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
