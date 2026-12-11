// lockfiles.mjs — dependency-free readers for package-lock.json (v2/v3) and pnpm-lock.yaml (v9; measured
// against pnpm 12.14, and for the YAML against js-yaml 4, the reader of pnpm 9 to 11: references/findings.md).
// Normalised model:  Map<key = "name@version", { name, version, registryVersion, integrity, resolved,
//                     hasInstallScript (true|false|null=unknown), deps: {name: versionOrRange},
//                     paths: [where it appears], places: [{ path, resolved, integrity, hasInstallScript, inBundle, ambiguous,
//                     backslash (npm key written with "\"), link (npm link) }],
//                     bin (npm: {bin: path} | null), hasBin (pnpm: true when the package declares bins) }>
// plus `direct`: { name -> { spec, version, type } } for the root importer, and (package-lock) `strays`: the keys
// outside node_modules that carry a resolved or an integrity (see readNpm).
// A package-lock may hold the same name@version at several node_modules paths, each with its OWN resolved, integrity
// and hasInstallScript: `places` keeps every one of them (lockfile-diff checks each), while the entry's own
// integrity/resolved are those of its first place; hasInstallScript is true when ANY place has one, inBundle only when
// EVERY place is bundled. A pnpm entry has one place (path = its key).
// registryVersion: the version to look up on the registry and to expect in the tarball path — the key's version when it
// is a semver version, else (a pnpm entry keyed by its tarball URL, "name@https://…") pnpm's own `version:` field when
// it is one, else the version in the file name of the first non-bundled place's tarball (`<base>-<version>.tgz`: a
// package-lock "version": "latest" resolved to …/lodash-2.0.0.tgz installs lodash 2.0.0, which is what must be checked),
// else null. registryVersionFrom says which: 'key' | 'version-field' | 'tarball' | null. An entry left without one
// cannot be checked against the registry: lockfile-diff refuses it (high `version-not-a-version`) when one of its
// places is on the registry.
// A pnpm resolution is read by its `type` (or its repo/directory/path), as pnpm does: a git or directory resolution is
// that, whatever `tarball` it also carries; such a place is `ambiguous` (lockfile-diff: high `pnpm-ambiguous-resolution`).
// readNpm also returns `workspaces` (the root's, as written) and takes the lists a link target is matched against
// (options.workspaces; default: the lockfile's own); `workspaceLinks` ([{ path, folder, name }]: the links read as the
// project itself, not entries). readPnpm reads the document pnpm installs from (pnpmDocuments), adds the env
// lockfile's packages as places `env-lockfile:<key>`, returns `documentProblems` for a leading document that is not an
// env lockfile, and `importers`, `importerDeps`, `links` (pnpmImporterDeps). An integrity that is not a string (a
// list, a mapping) is none, its place marked `integrityNotString` (lockfile-diff: high `integrity-not-a-string`).
// readNpm returns `offRegistrySpecs` ([{ from, name, spec }], from: "." the root, a workspace folder, or a package's
// name): the dependencies an entry asks for from elsewhere than the registry (specOffRegistry).
// What is read here is what the lockfile says will be downloaded or linked. Whether the lockfile is consistent (every
// dependency locked, each locked version what its requester asks for, overrides applied) is not: the package manager
// decides that at the frozen install (docs adr/0014).
import { readFileSync, statSync } from 'node:fs';
import { basename, posix } from 'node:path';
import { parseYaml } from './lib/yaml.mjs';
import { valid as semverValid } from './semver-mini.mjs';

// ---------------------------------------------------------------- YAML: lib/yaml.mjs (shared with pm-lib.mjs)
// plain scalars stay strings here (numbers: false): versions and lockfileVersion are compared as written.
const parseYamlSubset = text => parseYaml(text, { numbers: false });

// ---------------------------------------------------------------- SRI helpers
// "sha1-xx sha512-yy" -> Map {sha1 => Set {xx}, sha512 => Set {yy}}. Two SRI strings conflict only if they share an
// algorithm whose digests differ (a sha1-only entry next to a sha512 entry for the same version is normal in old
// lockfiles). Every digest counts: npm (ssri) accepts bytes that match ANY digest of the strongest algorithm, so
// "sha512-EVIL sha512-REAL" is not "sha512-REAL" (it conflicts with it), and sriAmbiguous says it carries two.
const sri = s => {
  const m = new Map();
  for (const x of String(s || '').trim().split(/\s+/).filter(Boolean)) {
    const k = x.slice(0, x.indexOf('-'));
    if (!m.has(k)) m.set(k, new Set());
    m.get(k).add(x.slice(x.indexOf('-') + 1));
  }
  return m;
};
const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));
export function sriConflict(a, b) { const A = sri(a), B = sri(b); return [...A.keys()].some(k => B.has(k) && !sameSet(A.get(k), B.get(k))); }
export const sriComparable = (a, b) => { const A = sri(a), B = sri(b); return [...A.keys()].some(k => B.has(k)); };
export const sriAmbiguous = s => [...sri(s).values()].some(d => d.size > 1);

// ---------------------------------------------------------------- the version a tarball's file name gives
// tarballVersion(name, resolved) -> "<v>" when the URL's last path segment is "<base>-<v>.tgz" with <v> a plain semver
// version (no leading "v", no space), else null. Whether the URL is on the registry, under the name's own path, is
// checked by lib/lock-source.mjs against that version.
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function tarballVersion(name, resolved) {
  let file;
  try { file = decodeURIComponent(new URL(resolved).pathname.split('/').at(-1)); } catch { return null; }
  const base = name.startsWith('@') ? name.split('/')[1] : name;
  const m = new RegExp(`^${escapeRe(base)}-(.+)\\.tgz$`).exec(file);
  return m && semverValid(m[1]) && !/^v|\s/.test(m[1]) ? m[1] : null;
}
// fills registryVersion from a place's tarball when neither the key nor a version field gave one
function fromTarball(p) {
  if (p.registryVersion) return;
  for (const pl of p.places) {
    const v = !pl.inBundle && pl.resolved ? tarballVersion(p.name, pl.resolved) : null;
    if (v) { p.registryVersion = v; p.registryVersionFrom = 'tarball'; return; }
  }
}

// ---------------------------------------------------------------- package-lock.json
// Keys are read as npm reads them on Windows too: "node_modules\\lodash" is node_modules/lodash there. Such a place is
// read under its "/" path and marked `backslash` (lockfile-diff: high `lockfile-path-backslash`).
// A link ("node_modules/x": { resolved: "<folder>", link: true }) installs that folder: its place's resolved is
// "directory:<folder>" (an off-registry source, as a pnpm directory resolution), with the name, version and
// hasInstallScript of the folder's own entry. A link to one of the root's workspaces, under that workspace's own name,
// is the project itself: not an entry.
// A key outside node_modules (a workspace's or a linked folder's sources) is not an entry; one that carries a resolved
// or an integrity anyway is listed in `strays` (lockfile-diff: high `lockfile-entry-outside-node-modules`).
// A place is `inBundle` (it comes inside its bundler's tarball: no resolved, integrity nor registry lookup of its own)
// only when npm marks it so, an enclosing package entry under node_modules declares bundleDependencies, and it carries
// neither resolved nor integrity. npm ignores the mark elsewhere (on a top-level package, under a package that bundles
// nothing: it fetches `resolved`), and so does this reader: such a place is checked like any other.
const nameFromPath = p => p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length);
const parentOf = p => { const i = p.lastIndexOf('/node_modules/'); return i < 0 ? null : p.slice(0, i); };
// the root's "workspaces" (an array, or { packages }), as npm reads them (@npmcli/map-workspaces: globs relative to the
// root, "!" excluding): which folder is one of the project's own. Read here: "*" (one segment, not a dot one), "**" (any
// number of them), "{a,b}" (each alternative, nested too), "./" and a trailing "/". Anything else ("..", an absolute
// path, "\", "?", "[…]", extglobs, "{1..3}") is not read: such a pattern names no workspace (fail closed: a link to
// it is checked as a folder), and an exclusion that is not read excludes every folder.
const GLOB_UNREAD = /\.\.|^\/|^[A-Za-z]:|\\|[?[\]()!+@]/;
// Bounds, far above what a project writes, that keep the worst case well under a second: the patterns of one list
// expand to BRACE_BUDGET patterns at most ("{a,b}" 26 times: 2^26), a pattern has GLOB_MAX_LENGTH characters and
// GLOB_MAX_SEGMENTS segments at most, a folder FOLDER_MAX_LENGTH characters and FOLDER_MAX_SEGMENTS segments at most.
// Past them a pattern is not read (names no workspace; an exclusion not read excludes every folder) and a folder is no
// workspace (a link to it is checked as a folder): fail closed.
const BRACE_BUDGET = 1024, GLOB_MAX_LENGTH = 256, GLOB_MAX_SEGMENTS = 32, FOLDER_MAX_LENGTH = 512, FOLDER_MAX_SEGMENTS = 64;
function expandBraces(p, budget = { left: BRACE_BUDGET }) {
  const m = /\{([^{}]*)\}/.exec(p);
  if (!m) return --budget.left < 0 ? null : [p];
  const alternatives = m[1].split(',');
  if (alternatives.length < 2) return null;
  const out = [];
  for (const a of alternatives) {
    const e = expandBraces(p.slice(0, m.index) + a + p.slice(m.index + m[0].length), budget);
    if (!e) return null;
    for (const x of e) out.push(x);
  }
  return out;
}
function globSegments(p, budget) {
  if (typeof p !== 'string' || p.length > GLOB_MAX_LENGTH || GLOB_UNREAD.test(p)) return null;
  const all = expandBraces(p.replace(/^(\.\/)+/, '').replace(/\/+$/, ''), budget);
  if (!all || all.some(x => /[{}]/.test(x))) return null;
  const segs = all.map(x => x.split('/'));
  return segs.some(s => s.length > GLOB_MAX_SEGMENTS || s.some(x => x === '' || x === '.')) ? null : segs;
}
// one segment against a pattern segment whose only wildcard is "*" (no "/"); a dot segment only by a dot pattern.
// Greedy with one backtrack point (the last "*"): O(pattern × segment), never exponential (a regex of "a*a*…b" was).
function segmentMatch(p, s) {
  if (s.startsWith('.') && !p.startsWith('.')) return false;
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < s.length) {
    if (i < p.length && p[i] === '*') { star = i++; mark = j; }
    else if (i < p.length && p[i] === s[j]) { i++; j++; }
    else if (star >= 0) { i = star + 1; j = ++mark; }
    else return false;
  }
  while (p[i] === '*') i++;
  return i === p.length;
}
// segments against pattern segments ("**": any number of segments, none a dot one), by dynamic programming over
// (pattern position, target position): O(pattern × target) segment matches, whatever the "**" (recursion over them
// was exponential)
function globMatch(pattern, target) {
  const T = target.length;
  let next = new Uint8Array(T + 1); // next[t]: the rest of the pattern matches target.slice(t)
  next[T] = 1;
  for (let k = pattern.length - 1; k >= 0; k--) {
    const p = pattern[k], cur = new Uint8Array(T + 1);
    if (p === '**') {
      cur[T] = next[T];
      for (let t = T - 1; t >= 0; t--) cur[t] = next[t] || (!target[t].startsWith('.') && cur[t + 1]) ? 1 : 0;
    } else for (let t = 0; t < T; t++) cur[t] = next[t + 1] && segmentMatch(p, target[t]) ? 1 : 0;
    next = cur;
  }
  return next[0] === 1;
}
export const workspaceList = ws => (Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : []).filter(g => typeof g === 'string');
// (folder) -> true when it is one of the project's workspaces for every list given (the base lockfile's, the project's
// package.json's): a folder inside the project ("a/b", no "..", no absolute path) matched by an included pattern and
// by no excluded one
export function workspaceMatcher(...lists) {
  const read = lists.map(ws => {
    const globs = workspaceList(ws), budget = { left: BRACE_BUDGET };
    return {
      include: globs.filter(g => !g.startsWith('!')).map(g => globSegments(g, budget)).filter(Boolean).flat(),
      exclude: globs.filter(g => g.startsWith('!')).map(g => globSegments(g.slice(1), budget)),
    };
  });
  return folder => {
    const f = String(folder ?? '');
    if (!f || f.length > FOLDER_MAX_LENGTH || /^\/|^[A-Za-z]:|\\/.test(f)) return false;
    const target = f.replace(/^(\.\/)+/, '').split('/');
    if (target.length > FOLDER_MAX_SEGMENTS) return false;
    // npm (map-workspaces) never takes a folder under node_modules for a workspace
    if (target.some(x => x === '' || x === '.' || x === '..' || x === 'node_modules')) return false;
    return read.every(({ include, exclude }) => include.some(p => globMatch(p, target)) && !exclude.some(e => !e || e.some(p => globMatch(p, target))));
  };
}
// workspaces: the lists of workspace globs a link must match to be the project itself (default: the lockfile's own
// root "workspaces"; lockfile-diff gives the base lockfile's and the project's package.json's, never the new
// lockfile's alone: a lockfile cannot vouch for its own links)
function readNpm(text, { workspaces: lists } = {}) {
  const lock = JSON.parse(text);
  if (!lock.packages) throw new Error('package-lock without "packages" (lockfileVersion 1) is not supported; regenerate with npm >= 7');
  const pkgs = new Map(), direct = {}, strays = [], workspaceLinks = [];
  const root = lock.packages[''] || {};
  const byPath = new Map(Object.entries(lock.packages).map(([k, e]) => [k.replace(/\\/g, '/'), e]));
  const isWorkspace = workspaceMatcher(...(lists ?? [root.workspaces]));
  const bundles = e => e && !e.link && (e.bundleDependencies === true || e.bundledDependencies === true || e.bundleDependencies?.length > 0 || e.bundledDependencies?.length > 0);
  const hasBundler = path => { for (let q = parentOf(path); q; q = parentOf(q)) if (q.includes('node_modules/') && bundles(byPath.get(q))) return true; return false; };
  for (const [rawPath, raw] of Object.entries(lock.packages)) {
    if (rawPath === '') continue;
    const path = rawPath.replace(/\\/g, '/');
    if (!path.includes('node_modules/')) {
      // workspace project sources (e.g. "packages/foo"), a linked folder: not fetched, unless it says where from
      if (raw.resolved != null || raw.integrity != null) strays.push({ path: rawPath, resolved: raw.resolved ?? null, integrity: raw.integrity ?? null });
      continue;
    }
    let e = raw, linkTo = null;
    if (raw.link) {
      linkTo = String(raw.resolved ?? '').replace(/\\/g, '/');
      e = byPath.get(linkTo) || {};
      const own = nameFromPath(path);
      if (!path.includes('/node_modules/') && isWorkspace(linkTo) && (e.name ?? own) === own) { workspaceLinks.push({ path, folder: linkTo, name: own }); continue; }
    }
    // a name that is not text is no lockfile npm writes: refused rather than read as some name
    if (e.name != null && typeof e.name !== 'string') throw new Error(`${rawPath}: "name" is not text`);
    const name = e.name || nameFromPath(path);
    const key = `${name}@${e.version}`;
    const place = {
      path, resolved: linkTo != null ? `directory:${linkTo}` : e.resolved ?? null, integrity: linkTo != null ? null : integrityOf(e.integrity), hasInstallScript: !!e.hasInstallScript,
      inBundle: linkTo == null && !!e.inBundle && e.resolved == null && e.integrity == null && hasBundler(path),
      ...(rawPath !== path && { backslash: true }), ...(linkTo != null && { link: true }),
      ...(linkTo == null && e.integrity != null && typeof e.integrity !== 'string' && { integrityNotString: true }),
    };
    const prev = pkgs.get(key);
    if (prev) {
      prev.paths.push(path);
      prev.places.push(place);
      if (place.hasInstallScript) prev.hasInstallScript = true;
      if (!place.inBundle) prev.inBundle = false;
      if (!prev.integrity && place.integrity) prev.integrity = place.integrity;
      continue;
    }
    pkgs.set(key, {
      name, version: e.version, registryVersion: semverValid(e.version) ? e.version : null, registryVersionFrom: semverValid(e.version) ? 'key' : null,
      integrity: place.integrity, resolved: place.resolved,
      hasInstallScript: !!e.hasInstallScript,
      deps: { ...(e.dependencies || {}), ...(e.optionalDependencies || {}) }, paths: [path], places: [place], inBundle: place.inBundle,
      peers: e.peerDependencies || {}, peersMeta: e.peerDependenciesMeta || {}, bin: e.bin ?? null,
    });
  }
  for (const p of pkgs.values()) fromTarball(p);
  const offRegistrySpecs = [];
  for (const [rawPath, e] of Object.entries(lock.packages)) {
    const path = rawPath.replace(/\\/g, '/');
    const from = path === '' ? '.' : path.includes('node_modules/') ? e.name || nameFromPath(path) : path;
    offRegistrySpecs.push(...npmOffRegistrySpecs(e).map(s => ({ from, ...s })));
  }
  for (const [type, f] of NPM_DEP_FIELDS) for (const [name, spec] of Object.entries(isMap(root[f]) ? root[f] : {})) direct[name] = { spec, version: byPath.get(`node_modules/${name}`)?.version ?? null, type };
  return { kind: 'npm', lockfileVersion: lock.lockfileVersion, pkgs, direct, installScriptsTracked: true, strays, workspaces: root.workspaces ?? null, workspaceLinks, offRegistrySpecs };
}
// A dependency spec that names a source other than the registry (a URL, git, a folder, a tarball file), or that is
// not text. At a frozen install npm fetches such a source itself when the entry it finds is not that source, and
// installs it when its manifest gives the locked version: bytes no entry of the lockfile names (measured:
// references/findings.md). Told from the text alone and wider than npm's own reading: any ":", "/" or "\", a
// leading ".", a tarball's file name; `npm:<name>@<range or tag>` is the registry under another name.
export function specOffRegistry(spec) {
  if (typeof spec !== 'string') return true;
  const alias = /^npm:(?:@[^/@\s:\\]+\/)?[^/@\s:\\]+(?:@(.*))?$/.exec(spec.trim());
  const s = alias ? alias[1] ?? '' : spec.trim();
  return /[:/\\]/.test(s) || s.startsWith('.') || /\.(tgz|tar\.gz|tar)$/i.test(s);
}
// those of one package-lock entry or package.json, every dependency field: [{ name, spec }] (a spec that is not text, as JSON)
export function npmOffRegistrySpecs(e) {
  const out = [];
  for (const [, f] of NPM_DEP_FIELDS) for (const [name, spec] of Object.entries(isMap(e) && isMap(e[f]) ? e[f] : {})) if (specOffRegistry(spec)) out.push({ name, spec: typeof spec === 'string' ? spec : JSON.stringify(spec) ?? String(spec) });
  return out;
}
const NPM_DEP_FIELDS = [['prod', 'dependencies'], ['dev', 'devDependencies'], ['optional', 'optionalDependencies'], ['peer', 'peerDependencies']];
// an integrity as written, when it is a string; anything else (a list, a mapping) is none, and the place says so
const integrityOf = x => typeof x === 'string' ? x : null;

// ---------------------------------------------------------------- pnpm-lock.yaml
// key forms (v9): "name@1.2.3", "@scope/name@1.2.3", "name@https://…", "name@file:…"; snapshot keys add "(peer@x)" suffixes.
export function splitPnpmKey(k) {
  const base = k.replace(/\(.*$/, '');
  const at = base.indexOf('@', 1);
  return { name: base.slice(0, at), version: base.slice(at + 1) };
}
// where a pnpm resolution points: { resolved, ambiguous }. pnpm reads a resolution by its `type` (git, directory; none
// for a tarball): a git or directory resolution that also carries a `tarball` must not pass for that tarball.
function pnpmSource(res) {
  const typed = res.type != null || res.repo != null || res.directory != null || res.path != null;
  if (!typed) return { resolved: res.tarball ?? null, ambiguous: false };
  const type = res.type != null ? String(res.type) : res.repo != null ? 'git' : 'directory';
  const where = res.directory ?? res.path;
  const resolved = type === 'git' ? `git+${res.repo}#${res.commit}`
    : type === 'directory' ? `directory:${where}`
    : `${type}:${res.repo ?? where ?? ''}`;
  return { resolved, ambiguous: res.tarball != null };
}
// The documents of a pnpm-lock.yaml: { env, main } (env: the text of the env lockfile, or null). pnpm (>= 11; 12
// measured) may write an "env lockfile" before the lockfile proper, "---\n<env>\n---\n<main>", the env document
// recording configDependencies and packageManagerDependencies. pnpm installs the project from the LAST document
// (measured: a first document `importers: {.: {}}` before one locking lodash 2.0.0 installs 2.0.0, with its install
// script). It cuts the text, not as a YAML parser would: at the "\n---\n" after a leading "---\n" (the strings its
// lockfile/src/yaml_documents.rs holds). Only that shape is read: LF, exactly two "---" lines, the first one opening
// the file, or a single "---" opening it. Any other document marker ("---" elsewhere, or followed by text, "...", a
// third document, a CR or a BOM around one) throws: this reader would not know which document pnpm installs from.
// A marker is a line that starts with it: a "---" indented inside a block scalar is text.
export function pnpmDocuments(text) {
  const markers = [...text.matchAll(/^(?:---|\.\.\.)(?=[ \t\r]|$)/gm)].map(m => m.index);
  if (!markers.length) return { env: null, main: text };
  if (text.startsWith('---\n') && markers.length === 1) return { env: null, main: text.slice(4) };
  const [, second] = markers;
  if (text.startsWith('---\n') && markers.length === 2 && second > 4 && text.startsWith('---\n', second)) return { env: text.slice(4, second), main: text.slice(second + 4) };
  throw new Error(`pnpm-lock: YAML document markers at offsets ${markers.join(', ')} in a shape pnpm does not write ("---\\n<env lockfile>\\n---\\n<lockfile>", LF): which document pnpm installs from is not known`);
}
// the env lockfile's shape: what is not it (another lockfile, a decoy) is reported, never taken for it
const ENV_KEYS = new Set(['lockfileVersion', 'importers', 'packages', 'snapshots']);
const ENV_IMPORTER_KEYS = new Set(['configDependencies', 'packageManagerDependencies']);
const isMap = x => x != null && typeof x === 'object' && !Array.isArray(x);
function notEnvLockfile(doc) {
  if (!isMap(doc)) return 'not a mapping';
  const keys = Object.keys(doc).filter(k => !ENV_KEYS.has(k));
  if (keys.length) return `keys ${keys.join(', ')}`;
  if (doc.importers != null) {
    if (!isMap(doc.importers)) return 'importers is not a mapping';
    const others = Object.keys(doc.importers).filter(k => k !== '.');
    if (others.length) return `importers ${others.join(', ')}`;
    const imp = doc.importers['.'];
    if (imp != null && !isMap(imp)) return 'importers["."] is not a mapping';
    const fields = Object.keys(imp ?? {}).filter(k => !ENV_IMPORTER_KEYS.has(k));
    if (fields.length) return `importers["."] ${fields.join(', ')}`;
  }
  for (const k of ['packages', 'snapshots']) if (doc[k] != null && !isMap(doc[k])) return `${k} is not a mapping`;
  return null;
}
// one entry of a `packages:` mapping, at place `path`
function pnpmEntry(k, e, path) {
  const { name, version } = splitPnpmKey(k);
  const res = e?.resolution || {};
  const { resolved, ambiguous } = pnpmSource(res);
  const hasInstallScript = e?.requiresBuild === true ? true : null; // pnpm >= 9 no longer records requiresBuild => unknown
  const own = e?.version == null ? null : String(e.version);
  const from = semverValid(version) ? 'key' : semverValid(own) ? 'version-field' : null;
  const integrity = integrityOf(res.integrity);
  const p = {
    name, version, registryVersion: from === 'key' ? version : from ? own : null, registryVersionFrom: from,
    integrity, resolved, hasInstallScript,
    deps: {}, paths: [], places: [{ path, resolved, integrity, hasInstallScript, inBundle: false, ambiguous, ...(res.integrity != null && integrity == null && { integrityNotString: true }) }], deprecated: e?.deprecated ?? null,
    peers: e?.peerDependencies || {}, peersMeta: e?.peerDependenciesMeta || {}, hasBin: e?.hasBin === true,
  };
  fromTarball(p);
  return p;
}
// The lockfile proper is the main document (pnpmDocuments). The env lockfile's packages (config dependencies, the
// package manager itself: pnpm installs and runs them too) are entries as well, each at a place "env-lockfile:<key>"
// (one name@version in both documents has two places, checked against each other). A first document that is not the
// env lockfile's shape is listed in `documentProblems` (lockfile-diff: high `pnpm-lockfile-extra-document`).
function readPnpm(text) {
  const { env, main } = pnpmDocuments(text);
  const parsed = parseYamlSubset(main);
  const lock = isMap(parsed) ? parsed : {};
  const pkgs = new Map(), direct = {}, documentProblems = [];
  // two keys of one name@version (pnpm writes one): both places are kept, so that they are checked against each other
  const addEntry = p => {
    const key = `${p.name}@${p.version}`, prev = pkgs.get(key);
    if (!prev) return pkgs.set(key, p);
    prev.places.push(...p.places);
    if (p.hasInstallScript) prev.hasInstallScript = true;
  };
  for (const [k, e] of Object.entries(lock.packages || {})) addEntry(pnpmEntry(k, e, k));
  if (env != null) {
    const envLock = parseYamlSubset(env);
    const why = notEnvLockfile(envLock);
    if (why) documentProblems.push(`a first YAML document that is not pnpm's env lockfile (${why}): pnpm installs from the second one, this one is no env lockfile`);
    for (const [k, e] of Object.entries((isMap(envLock) && isMap(envLock.packages) && envLock.packages) || {})) {
      addEntry(pnpmEntry(k, e, `env-lockfile:${k}`));
    }
  }
  for (const [k, s] of Object.entries(lock.snapshots || {})) {
    const { name, version } = splitPnpmKey(k);
    const p = pkgs.get(`${name}@${version}`);
    if (!p) continue;
    p.paths.push(k);
    Object.assign(p.deps, Object.fromEntries(Object.entries({ ...(s?.dependencies || {}), ...(s?.optionalDependencies || {}) }).map(([n, v]) => [n, String(v).replace(/\(.*$/, '')])));
  }
  const imp = (lock.importers || {})['.'] || {};
  for (const [type, f] of [['prod', 'dependencies'], ['dev', 'devDependencies'], ['optional', 'optionalDependencies']]) {
    for (const [name, d] of Object.entries(imp[f] || {})) direct[name] = { spec: d?.specifier ?? null, version: String(d?.version ?? '').replace(/\(.*$/, '') || null, type };
  }
  const importers = isMap(lock.importers) ? Object.keys(lock.importers) : [];
  return { kind: 'pnpm', lockfileVersion: lock.lockfileVersion, pkgs, direct, installScriptsTracked: false, documentProblems, importers, ...pnpmImporterDeps(lock) };
}
// The importers' dependencies (every importer) and the snapshots' links, read from the document pnpm installs:
// - `importerDeps` [{ importer, name, version, snapshot? }]: every one, as written (version: a string, or null).
// A snapshot's dependency written "link:<folder>" is installed as is too (measured: references/findings.md): it is listed
// like an importer's, marked `snapshot`, its requester the snapshot's name@version (without the peers' suffix, which
// moves when a peer does: two variants of one name@version vouch for each other's link, to the same folder under the
// same name only), its folder taken from the project root. One written in a `packages` entry is listed the same way,
// `snapshot` too: pnpm 9 and 10 install it from there (measured).
// - `links` [{ importer, name, version, target, snapshot? }]: the "link:<folder>" ones, with the folder they install, relative to
//   the project root (posix, "." the root), or target null when it leaves the project (a ".." past the root, an
//   absolute path, a "\"): lockfile-diff takes a link for the project only when its target is an importer of the base.
function pnpmImporterDeps(lock) {
  const importerDeps = [], links = [];
  for (const [importer, imp] of Object.entries(isMap(lock.importers) ? lock.importers : {})) {
    for (const f of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, d] of Object.entries((isMap(imp) && isMap(imp[f]) && imp[f]) || {})) {
        const version = isMap(d) && typeof d.version === 'string' ? d.version : null;
        importerDeps.push({ importer, name, version });
        if (version?.startsWith('link:')) links.push({ importer, name, version, target: pnpmLinkTarget(importer, version.slice(5)) });
      }
    }
  }
  for (const [key, s] of ['snapshots', 'packages'].flatMap(part => Object.entries(isMap(lock[part]) ? lock[part] : {}))) {
    const importer = key.replace(/\(.*$/, '');
    for (const f of ['dependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries((isMap(s) && isMap(s[f]) && s[f]) || {})) {
        if (typeof version !== 'string' || !version.startsWith('link:')) continue;
        importerDeps.push({ importer, name, version, snapshot: true });
        links.push({ importer, name, version, snapshot: true, target: pnpmLinkTarget('.', version.slice(5)) });
      }
    }
  }
  return { importerDeps, links };
}
// the folder a pnpm "link:<rel>" of importer `importer` installs, relative to the project root, or null outside it
function pnpmLinkTarget(importer, rel) {
  const outside = s => /\\|^\/|^[A-Za-z]:/.test(s);
  if (outside(rel) || outside(importer)) return null;
  const t = posix.normalize(posix.join(importer === '.' ? '.' : importer, rel)).replace(/\/+$/, '');
  return t === '..' || t.startsWith('../') ? null : t || '.';
}
// an importer key as pnpm writes it ("packages/x", "."), normalised as pnpmLinkTarget writes a target
export const pnpmImporterKey = k => pnpmLinkTarget('.', String(k));

// a lockfile larger than this is refused (lockfile-diff: lockfile-unreadable): the largest measured ones are tens of
// megabytes, and reading hundreds of them alone takes seconds
const LOCKFILE_MAX_BYTES = 64 * 1024 * 1024;
// options: { workspaces } (package-lock only, see readNpm)
export function readLockfile(file, options = {}) {
  const size = statSync(file).size;
  if (size > LOCKFILE_MAX_BYTES) throw new Error(`${size} bytes, more than the ${LOCKFILE_MAX_BYTES} read here`);
  const text = readFileSync(file, 'utf8');
  const b = basename(file);
  if (b.endsWith('.json')) return readNpm(text, options);
  if (b.endsWith('.yaml') || b.endsWith('.yml')) return readPnpm(text);
  // any other name (e.g. a saved copy): sniff the content
  if (/^\s*\{/.test(text)) return readNpm(text, options);
  if (/^\s*lockfileVersion:/m.test(text)) return readPnpm(text);
  throw new Error(`unknown lockfile type: ${file}`);
}
