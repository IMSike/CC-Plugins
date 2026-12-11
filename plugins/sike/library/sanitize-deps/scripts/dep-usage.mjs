#!/usr/bin/env node
// dep-usage.mjs — declared vs used dependencies: packages imported but NOT declared, declared but NOT used.
//
// usage: node dep-usage.mjs --root <worktree> [--json-out f] [--md-out f] [--registry <url>]
//   (--registry: where manifests of packages missing from node_modules are read — peers, bins; default the npm registry)
//        node dep-usage.mjs --root <worktree> --write undeclared [--only a,b]   -> declares them in package.json
//        node dep-usage.mjs --root <worktree> --write unused [--only a,b]       -> removes them from package.json
//   (--write recomputes the analysis; package.json formatting, key order and range style are kept; then
//    `apply-lot --no-set --kind U|R` relocks, runs the gates and commits — never edit by hand.)
//
// Workspaces: the root package.json plus the packages matched by its "workspaces" (or pnpm-workspace.yaml "packages");
// each tracked file belongs to the nearest one. A dependency declared at the root counts as declared everywhere.
//
// UNDECLARED: a bare specifier of a tracked file — import/export from, import(), require(), require.resolve(),
//   jest.mock()/vi.mock(), /// <reference types>, CSS @import/@use/@plugin — whose package is not declared in the
//   nearest package.json nor at the root (dependencies, devDependencies, optionalDependencies, peerDependencies).
//   It works only because another package pulls it (hoisting): it can disappear or change major with any relock.
//   -> "dependencies" if imported by application code at runtime (not a test, not a config file, not `import type`),
//      else "devDependencies"; version = the one already locked (nothing changes in the tree), project range style.
//   A bin used by package.json scripts / CI / hooks but provided by an undeclared package is listed too (dev), unless a
//   declared package provides the same bin (jest declared, jest-cli transitive: nothing to declare).
//   Not in the lockfile => "unresolved" (alias of a bundler/tsconfig not recognized, or truly missing): listed, never
//   written. tsconfig/jsconfig "paths" aliases, node builtins, relative/absolute/URL/`#`/`virtual:` specifiers ignored.
// UNUSED: a declared dependency (dependencies/devDependencies/optionalDependencies; never peerDependencies, a public
//   contract) with NO evidence of use:
//   - imported anywhere (application, tests, config files);
//   - one of its bins appears in package.json scripts, .github/workflows, Dockerfile*, Makefile, *.sh, .husky/*;
//   - its name (or the short name used by eslint/babel/prettier/stylelint/jest/postcss/commitlint configs:
//     eslint-plugin-x -> "x", @s/eslint-plugin -> "@s", jest-environment-x -> "x"…) appears in a tracked config or
//     text file (package.json fields other than the dependency maps included; lockfiles excluded);
//   - it is a non-optional peer dependency of another declared dependency (react-dom for a framework, eslint for a
//     plugin, typescript for ts-jest…), or `@types/x` of a used x, or typescript / @types/node in a TypeScript project.
//   Documentation-only mentions (*.md) are reported ("doc") and KEEP the package (a human decides).
//   A candidate is only a candidate: the removal lot (R) proves it with the full gate (+ visual): red => kept.
// MANIFESTS (bins, peer dependencies) come from node_modules, else from the registry for the locked version. A package
//   whose locked entry is off the registry (git, folder, other host: lib/lock-source.mjs, as lockfile-diff) is never
//   looked up by name; one the registry does not give (unreadable, 404, no semver version) is not guessed either. Both
//   are listed in `notChecked` (reason), and no verdict is drawn from what is not known: such a declared package with
//   no other evidence of use goes to `undecided`, not `unused`; a registry that could not be read for a declared
//   package (its peer dependencies unknown) sends EVERY candidate without evidence to `undecided`. `--write unused`
//   only removes `unused`.
// Exit 0 always (2 on usage error: an unknown option, or one left without its value, included).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
import { builtinModules } from 'node:module';
import { readLockfile } from './lockfiles.mjs';
import { SRC, CSS, TEST, CONFIG, trackedFiles, reader, esc } from './lib/source-files.mjs';
import { fetchManifest, registryArg } from './lib/registry.mjs';
import { isOffRegistry } from './lib/lock-source.mjs';
import { formatOf, stringifyPackageJson } from './lib/package-json.mjs';
import { parseArgs } from './lib/args.mjs';
import { valid as semverValid } from './semver-mini.mjs';

const { opt, positionals } = parseArgs(process.argv.slice(2), { values: ['root', 'write', 'only', 'json-out', 'md-out', 'registry'] });
if (positionals.length) { console.error(`unexpected argument(s): ${positionals.join(' ')}`); process.exit(2); }
const ROOT = resolve(opt('root', '.'));
const WRITE = opt('write'), ONLY = opt('only') ? new Set(opt('only').split(',')) : null;
if (WRITE && !['undeclared', 'unused'].includes(WRITE)) { console.error('--write undeclared|unused'); process.exit(2); }
const REGISTRY = registryArg(opt('registry'));

const tracked = trackedFiles(ROOT), read = reader(ROOT);
const jsonc = t => JSON.parse(t.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'\\])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1'));

// ---- workspaces
const rootPkg = JSON.parse(read('package.json'));
let wsGlobs = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages || [];
if (existsSync(join(ROOT, 'pnpm-workspace.yaml'))) wsGlobs = wsGlobs.concat([...read('pnpm-workspace.yaml').matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)].map(m => m[1]).filter(g => !g.startsWith('!')));
const globRe = g => new RegExp('^' + g.replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]+').replace(/\u0000/g, '.*') + '/package\\.json$');
const pkgDirs = ['', ...tracked.filter(f => f.endsWith('package.json') && f !== 'package.json' && wsGlobs.some(g => globRe(g).test(f))).map(f => dirname(f))];
const pkgs = Object.fromEntries(pkgDirs.map(d => [d, { dir: d, file: d ? `${d}/package.json` : 'package.json', json: JSON.parse(read(d ? `${d}/package.json` : 'package.json')) }]));
const ownerOf = f => pkgDirs.filter(d => d === '' || f.startsWith(d + '/')).sort((a, b) => b.length - a.length)[0];
const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const declaredIn = (p, n) => FIELDS.find(k => p.json[k]?.[n] != null) || null;
const wsNames = new Set(Object.values(pkgs).map(p => p.json.name).filter(Boolean));

// ---- lockfile (what is installed / resolvable) and manifests of declared packages
const LOCK = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json'].find(f => existsSync(join(ROOT, f)));
const L = LOCK ? readLockfile(join(ROOT, LOCK)) : { pkgs: new Map(), direct: {} };
const lockNames = new Map(); for (const p of L.pkgs.values()) if (!lockNames.has(p.name)) lockNames.set(p.name, p.version);
const lockedVersion = n => L.direct[n]?.version || lockNames.get(n) || null;
const manifestCache = new Map();
// name -> { name, version, reason, peersUnknown }: manifests not read (peersUnknown: the registry failed, not a choice)
const notChecked = new Map();
async function manifest(name) {
  if (manifestCache.has(name)) return manifestCache.get(name);
  let m = null;
  const local = join(ROOT, 'node_modules', name, 'package.json');
  if (existsSync(local)) { try { m = JSON.parse(readFileSync(local, 'utf8')); } catch {} }
  const v = lockedVersion(name);
  if (!m && v) {
    const locked = L.pkgs.get(`${name}@${v}`);
    const version = locked ? locked.registryVersion : semverValid(v) ? v : null;
    const skip = reason => notChecked.set(name, { name, version: v, reason, peersUnknown: false });
    if (locked && isOffRegistry(locked, REGISTRY, L.kind)) skip('off the registry (git, folder, another host, or bundled in its parent): not looked up by name');
    else if (!version) skip('no semver version in the lockfile: not looked up');
    else {
      try {
        m = await fetchManifest(REGISTRY, name, version);
        if (!m) notChecked.set(name, { name, version: v, reason: 'not on the registry (404)', peersUnknown: true });
      } catch (e) { notChecked.set(name, { name, version: v, reason: `registry unreadable: ${e.message}`, peersUnknown: true }); }
    }
  }
  manifestCache.set(name, m); return m;
}

// ---- aliases (tsconfig/jsconfig paths) and specifier -> package
const aliases = [];
for (const f of tracked.filter(f => /(^|\/)(tsconfig|jsconfig)[^/]*\.json$/.test(f))) {
  try { for (const k of Object.keys(jsonc(read(f)).compilerOptions?.paths || {})) aliases.push(k.replace(/\*.*$/, '')); } catch {}
}
const BUILTIN = new Set(builtinModules.flatMap(m => [m, m.split('/')[0]]));
const NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
function pkgOf(spec) {
  if (!spec || /^[./#]|^[a-z]+:|^~|^\$/i.test(spec) || spec.includes('${')) return null;
  if (aliases.some(a => a && (spec === a.replace(/\/$/, '') || spec.startsWith(a)))) return null;
  const parts = spec.split('/'), n = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (BUILTIN.has(n) || !NAME.test(n)) return null;
  return n;
}

// ---- imports
const RE_JS = [/\b(?:import|export)\s+(type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire(?:\.resolve)?\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\b(?:jest|vi)\.(?:mock|requireActual|importActual)\s*\(\s*['"]([^'"]+)['"]/g, /\/\/\/\s*<reference\s+types=['"]([^'"]+)['"]/g];
const RE_CSS = /@(?:import|use|forward|plugin|config|reference)\s+(?:url\()?['"]([^'"]+)['"]/g;
const uses = new Map(); // pkg -> [{file, owner, kind: app|test|config, typeOnly}]
const addUse = (n, u) => { if (!uses.has(n)) uses.set(n, []); uses.get(n).push(u); };
for (const f of tracked.filter(f => SRC.test(f) || CSS.test(f))) {
  const text = read(f), kind = TEST.test(f) ? 'test' : CONFIG.test(f) ? 'config' : 'app', owner = ownerOf(f);
  if (CSS.test(f)) { for (const m of text.matchAll(RE_CSS)) { const n = pkgOf(m[1].replace(/^~/, '')); if (n) addUse(n, { file: f, owner, kind, typeOnly: false }); } continue; }
  // test environment docblocks (`@jest-environment jsdom` -> jest-environment-jsdom, `@vitest-environment happy-dom`)
  // (jest: "jsdom" means the package jest-environment-jsdom; a full package name is used as is)
  for (const m of text.matchAll(/@(jest|vitest)-environment\s+([\w@./-]+)/g)) {
    const c = m[1] === 'jest' && !m[2].startsWith('jest-environment-') && !m[2].startsWith('@') && !['node'].includes(m[2]) ? `jest-environment-${m[2]}` : m[2];
    const n = m[2] === 'node' ? null : pkgOf(c); if (n) addUse(n, { file: f, owner, kind: 'test', typeOnly: false });
  }
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '');
  RE_JS.forEach((re, i) => { for (const m of code.matchAll(re)) {
    const spec = i === 0 ? m[2] : m[1], n = pkgOf(spec);
    if (n) addUse(n, { file: f, owner, kind, typeOnly: i === 0 ? !!m[1] : i === 4 });
  } });
}

// ---- text evidence (configs, scripts, CI, docs) and bins
const TEXT = tracked.filter(f => !/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(f) && !SRC.test(f) && !CSS.test(f)
  && /(\.(json|jsonc|ya?ml|toml|md|mdx|sh|bash|txt|ini|cfg|html|env\.example)$|(^|\/)(Dockerfile[^/]*|Makefile|Procfile)$|(^|\/)\.[^/]*rc$|(^|\/)\.husky\/)/.test(f));
const texts = TEXT.map(f => {
  let t = read(f);
  if (f.endsWith('package.json')) { try { const j = JSON.parse(t); for (const k of FIELDS) delete j[k]; delete j.name; t = JSON.stringify(j, null, 1); } catch {} }
  return { f, t, doc: /\.(md|mdx|txt)$/.test(f) };
}).concat(tracked.filter(f => (SRC.test(f) || CSS.test(f)) && CONFIG.test(f)).map(f => ({ f, t: read(f), doc: false })));
const runText = texts.filter(x => /(^|\/)(package\.json|Dockerfile[^/]*|Makefile|Procfile)$|\.(sh|bash|ya?ml)$|(^|\/)\.husky\//.test(x.f));
function shortNames(n) {
  const out = []; let m;
  if ((m = /^(@[^/]+)\/(eslint-plugin|eslint-config|prettier-plugin|stylelint-config|stylelint-plugin)$/.exec(n))) out.push(m[1]);
  if ((m = /^(@[^/]+\/)?(?:eslint-plugin|eslint-config|babel-plugin|babel-preset|prettier-plugin|stylelint-config|stylelint-plugin|jest-environment|jest-preset|postcss|remark|rehype|commitlint-config|config)-(.+)$/.exec(n))) out.push((m[1] || '') + m[2]);
  if ((m = /^@babel\/(?:plugin|preset)-(.+)$/.exec(n))) out.push('@babel/' + m[1]);
  if ((m = /^@commitlint\/config-(.+)$/.exec(n))) out.push('@commitlint/' + m[1]);
  return out;
}
function textEvidence(n) {
  const full = new RegExp(`(^|[\\s'"\`(=:,\\[])${esc(n)}(?=$|[\\s'"\`)/,\\]:@])`, 'm');
  const shorts = shortNames(n).map(s => new RegExp(`['"\`]${esc(s)}(?:/[^'"\`]*)?['"\`]`));
  const hits = [];
  for (const x of texts) if (full.test(x.t) || (!x.doc && shorts.some(r => r.test(x.t)))) hits.push({ file: x.f, doc: x.doc });
  return hits;
}

const report = { root: ROOT, lockfile: LOCK, workspaces: pkgDirs.map(d => d || '.'), aliases, undeclared: [], unresolved: [], unused: [], undecided: [], notChecked: [], kept: {} };

// ---- UNDECLARED
for (const [n, us] of uses) {
  const owners = [...new Set(us.map(u => u.owner))];
  for (const o of owners) {
    const p = pkgs[o];
    if (p.json.name === n || declaredIn(p, n) || declaredIn(pkgs[''], n)) continue;
    const mine = us.filter(u => u.owner === o);
    // a types-only package (no runtime package `n` in the tree, e.g. `import type { T } from 'some-types-only-name'`) is
    // provided by @types/n: declared => fine; locked but undeclared => it is @types/n that must be declared (dev)
    const tn = '@types/' + (n.startsWith('@') ? n.slice(1).replace('/', '__') : n);
    if (!lockNames.has(n) && (declaredIn(p, tn) || declaredIn(pkgs[''], tn))) continue;
    if (!lockNames.has(n) && lockNames.has(tn)) {
      report.undeclared.push({ name: tn, package: p.file, field: 'devDependencies', version: lockedVersion(tn), typesFor: n, files: [...new Set(mine.map(u => u.file))].slice(0, 8), pulledBy: [...L.pkgs.values()].filter(x => x.deps?.[tn]).map(x => `${x.name}@${x.version}`).slice(0, 5) });
      continue;
    }
    const runtime = mine.some(u => u.kind === 'app' && !u.typeOnly);
    const entry = { name: n, package: p.file, field: runtime ? 'dependencies' : 'devDependencies', version: lockedVersion(n), workspace: wsNames.has(n),
      files: [...new Set(mine.map(u => u.file))].slice(0, 8), pulledBy: [...L.pkgs.values()].filter(x => x.deps?.[n]).map(x => `${x.name}@${x.version}`).slice(0, 5) };
    (entry.version || entry.workspace ? report.undeclared : report.unresolved).push(entry);
  }
}
// bins used in scripts/CI but provided by an undeclared package
const declaredAll = new Set(Object.values(pkgs).flatMap(p => FIELDS.flatMap(k => Object.keys(p.json[k] || {}))));
// bins of an undeclared locked package: node_modules first, else the lockfile's `bin` (npm), else — the lockfile only
// says `hasBin` (pnpm) — the registry manifest of the locked version (a worktree without node_modules still finds them)
const binsOf = m => typeof m?.bin === 'string' ? [String(m.name || '').split('/').pop()] : Object.keys(m?.bin || {});
// Declared packages are scanned too: a bin that a declared package provides (jest, also provided by the transitive
// jest-cli) is never blamed on an undeclared one.
const binOwners = new Map(), declaredBins = new Set();
for (const n of new Set([...lockNames.keys(), ...declaredAll])) {
  const lp = L.pkgs.get(`${n}@${lockNames.get(n)}`);
  let bins = [];
  if (existsSync(join(ROOT, 'node_modules', n, 'package.json'))) bins = binsOf(await manifest(n));
  else if (lp?.bin) bins = Object.keys(lp.bin);
  else if (lp?.hasBin || (declaredAll.has(n) && !lp)) bins = binsOf(await manifest(n));
  for (const b of bins) {
    if (declaredAll.has(n)) declaredBins.add(b);
    else if (!binOwners.has(b)) binOwners.set(b, n);
  }
}
const scriptText = Object.values(pkgs).map(p => Object.values(p.json.scripts || {}).join('\n')).join('\n');
for (const [b, n] of binOwners) {
  if (declaredBins.has(b) || declaredAll.has(n) || report.undeclared.some(u => u.name === n)) continue;
  if (new RegExp(`(^|[\\s;&|(])(npx\\s+)?${esc(b)}(?=$|[\\s;&|)])`, 'm').test(scriptText)) report.undeclared.push({ name: n, package: 'package.json', field: 'devDependencies', version: lockedVersion(n), bin: b, files: ['package.json#scripts'], pulledBy: [...L.pkgs.values()].filter(x => x.deps?.[n]).map(x => `${x.name}@${x.version}`).slice(0, 5) });
}

// ---- UNUSED
const isTS = tracked.some(f => /(^|\/)tsconfig[^/]*\.json$/.test(f) || /\.(ts|tsx|mts|cts)$/.test(f));
const peersNeeded = new Map(); // name -> [declared dependants]
for (const p of Object.values(pkgs)) for (const k of FIELDS.slice(0, 3)) for (const d of Object.keys(p.json[k] || {})) {
  const m = await manifest(d); if (!m) continue;
  for (const peer of Object.keys(m.peerDependencies || {})) if (!m.peerDependenciesMeta?.[peer]?.optional) peersNeeded.set(peer, [...(peersNeeded.get(peer) || []), d]);
}
// declared packages whose manifest the registry did not give (error, 404): any candidate could be one of their peers
const peersUnknown = [...new Set(Object.values(pkgs).flatMap(p => FIELDS.slice(0, 3).flatMap(k => Object.keys(p.json[k] || {}))))].filter(d => notChecked.get(d)?.peersUnknown);
for (const p of Object.values(pkgs)) for (const k of FIELDS.slice(0, 3)) for (const n of Object.keys(p.json[k] || {})) {
  const ev = [];
  if (uses.has(n)) ev.push(`imported (${uses.get(n).length})`);
  const m = await manifest(n);
  const bins = m ? (typeof m.bin === 'string' ? [m.name.split('/').pop()] : Object.keys(m.bin || {})) : [];
  for (const b of bins) if (runText.some(x => new RegExp(`(^|[\\s;&|("'\`])(npx\\s+|pnpm\\s+(exec\\s+)?|npm\\s+exec\\s+)?${esc(b)}(?=$|[\\s;&|)"'\`])`, 'm').test(x.t))) { ev.push(`bin ${b}`); break; }
  const hits = textEvidence(n);
  if (hits.some(h => !h.doc)) ev.push(`referenced in ${hits.filter(h => !h.doc).map(h => h.file).slice(0, 3).join(', ')}`);
  if (peersNeeded.has(n)) ev.push(`peer of ${peersNeeded.get(n).slice(0, 3).join(', ')}`);
  if (n.startsWith('@types/')) {
    const base = n.slice(7).replace(/^(.+)__(.+)$/, '@$1/$2');
    if (uses.has(base) || declaredAll.has(base) || (n === '@types/node' && isTS)) ev.push(`types of ${base}`);
    if (texts.some(x => /tsconfig/.test(x.f) && x.t.includes(`"${n.slice(7)}"`))) ev.push('tsconfig types');
  }
  if (n === 'typescript' && isTS) ev.push('TypeScript project');
  if (ev.length) { report.kept[n] = ev; continue; }
  // what is not known gives no verdict: its own bins unread, or the peers of a declared package unread
  const own = notChecked.get(n);
  if (own || peersUnknown.length) {
    report.undecided.push({ name: n, package: p.file, field: k, spec: p.json[k][n], reason: own ? `manifest not read (${own.reason})` : `peer dependencies of ${peersUnknown.slice(0, 3).join(', ')} not read` });
    continue;
  }
  const docs = hits.filter(h => h.doc).map(h => h.file);
  report.unused.push({ name: n, package: p.file, field: k, spec: p.json[k][n], ...(docs.length ? { doc: docs.slice(0, 3), keep: true } : {}) });
}

report.notChecked = [...notChecked.values()].map(({ peersUnknown: _, ...x }) => x);

// ---- write
function rangeStyle(json) {
  const specs = FIELDS.slice(0, 3).flatMap(k => Object.values(json[k] || {})).filter(s => /^[\^~]?\d/.test(s));
  const c = { '^': 0, '~': 0, '': 0 }; for (const s of specs) c[/^[\^~]/.test(s) ? s[0] : '']++;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0][0];
}
function sortedKeys(o) { const k = Object.keys(o || {}); return k.every((x, i) => i === 0 || k[i - 1].localeCompare(x) <= 0); }
if (WRITE) {
  const todo = (WRITE === 'undeclared' ? report.undeclared.filter(u => u.version) : report.unused.filter(u => !u.keep)).filter(x => !ONLY || ONLY.has(x.name));
  const byFile = new Map(); for (const x of todo) byFile.set(x.package, [...(byFile.get(x.package) || []), x]);
  for (const [file, list] of byFile) {
    const raw = read(file), json = JSON.parse(raw), style = rangeStyle(json);
    for (const x of list) {
      if (WRITE === 'unused') { delete json[x.field][x.name]; if (!Object.keys(json[x.field]).length) delete json[x.field]; continue; }
      const sec = json[x.field] || (json[x.field] = {}), sorted = sortedKeys(sec);
      sec[x.name] = x.workspace && !x.version ? 'workspace:*' : style + x.version;
      if (sorted) json[x.field] = Object.fromEntries(Object.entries(sec).sort((a, b) => a[0].localeCompare(b[0])));
    }
    writeFileSync(join(ROOT, file), stringifyPackageJson(json, formatOf(raw)));   // indentation, CRLF and final newline kept
    console.log(`${file}: ${WRITE === 'unused' ? 'removed' : 'declared'} ${list.map(x => WRITE === 'unused' ? x.name : `${x.name}@${x.version} (${x.field})`).join(', ')}`);
  }
  if (!todo.length) console.log('nothing to write');
}

// ---- output
const md = ['# Dépendances déclarées / utilisées', '',
  `Workspaces : ${report.workspaces.join(', ')} · alias ignorés : ${aliases.join(', ') || 'aucun'}`, '',
  `## Utilisées mais non déclarées (${report.undeclared.length})`, '',
  ...(report.undeclared.length ? report.undeclared.map(u => `- \`${u.name}\` ${u.version ?? ''} → ${u.package} \`${u.field}\` — ${u.bin ? `bin \`${u.bin}\` dans les scripts` : u.files.join(', ')} ; arrive via ${u.pulledBy.join(', ') || '?'}`) : ['Aucune.']), '',
  ...(report.unresolved.length ? [`## Importées mais introuvables dans le lockfile (${report.unresolved.length}) — alias ou manquantes, à examiner`, '', ...report.unresolved.map(u => `- \`${u.name}\` (${u.package}) — ${u.files.join(', ')}`), ''] : []),
  `## Déclarées sans usage trouvé (${report.unused.length})`, '',
  ...(report.unused.length ? report.unused.map(u => `- \`${u.name}\` \`${u.spec}\` (${u.package} \`${u.field}\`)${u.keep ? ` — **gardée** : citée dans la documentation (${u.doc.join(', ')}), décision humaine` : ' — candidate au retrait (lot R)'}`) : ['Aucune.']), '',
  ...(report.undecided.length ? [`## Sans verdict (${report.undecided.length}) — manifeste non lu, jamais retirées par \`--write unused\``, '', ...report.undecided.map(u => `- \`${u.name}\` \`${u.spec}\` (${u.package} \`${u.field}\`) — ${u.reason}`), ''] : []),
  ...(report.notChecked.length ? [`## Manifestes non vérifiés (${report.notChecked.length})`, '', ...report.notChecked.map(u => `- \`${u.name}\` ${u.version ?? ''} — ${u.reason}`), ''] : [])].join('\n');
if (opt('json-out')) writeFileSync(opt('json-out'), JSON.stringify(report, null, 2));
if (opt('md-out')) writeFileSync(opt('md-out'), md);
if (!opt('json-out') && !opt('md-out') && !WRITE) console.log(md);
