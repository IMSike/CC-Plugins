#!/usr/bin/env node
// lockfile-diff.mjs — supply-chain oriented diff of two lockfiles (package-lock.json v2/v3 or pnpm-lock.yaml v9).
// usage: node lockfile-diff.mjs <before> <after> [--registry https://registry.npmjs.org/] [--verify-registry]
//                               [--cooldown-days N] [--allow name@version,...]
//                               [--all] [--json-out f] [--md-out f] [--format json|md]
//   --all             : (with --verify-registry) verify EVERY entry of <after>, not only added ones — run it on the
//                       BASE lockfile (before == after) to catch removed/too-young/tampered versions already locked.
//   --cooldown-days N : (with --verify-registry; N a whole number) every added version younger than N days is a HIGH finding,
//                       unless listed in --allow (documented security exception). npm does not age-check
//                       versions already in a lockfile, so this is the only gate that sees all of them.
//                       A version the registry gives no publication date for is a HIGH `age-unknown` (fail closed).
//   --verify-registry : for every added/changed package, fetch the packument and check
//                       (a) lockfile integrity == registry dist.integrity for that version,
//                       (b) install scripts (needed for pnpm-lock, which no longer records requiresBuild),
//                       (c) version still published (not removed), age of the version,
//                       (d) publisher absent from the releases up to the version previously in the tree (10 max)
//                           (warn `new-publisher`; `verified[].newPublisher`, read by apply-lot for held signals).
//                       A packument the registry refuses to serve (401/403/5xx: no credentials are sent) or that the
//                       network does not bring (after retries) is a HIGH
//                       `registry-unreadable`, not a critical: only a 404 says the package is not there.
//                       An entry whose source is off the registry (git, directory, another host, not a URL) is never
//                       looked up by name: the registry's package of that name is not what the lockfile installs.
//                       Its source finding says it all (high when new or changed, info when unchanged, see below).
//                       Nor is a bundled one (inside its bundler's tarball, no source of its own). An entry whose version is not
//                       semver is looked up with pnpm's own `version:` field (a pnpm entry keyed by its tarball URL,
//                       "name@https://…"), else with the version its tarball's file name gives (<base>-<version>.tgz:
//                       warn `version-from-tarball`), and checked like any other (cooldown, integrity, scripts).
// An entry with a place on the registry (or with no `resolved` at all, so fetched from it) but no version to check
// there is a HIGH `version-not-a-version`, with or without --verify-registry: it cannot be checked, it does not pass.
// A pnpm resolution with a git or directory `type` (or repo/directory/path) that also carries a `tarball` is a HIGH
// `pnpm-ambiguous-resolution` (pnpm installs the git/directory source, the tarball only looks like a registry one),
// never demoted to information, even unchanged.
// Usage errors (exit 2): a third positional (a typo such as `-cooldown-days 7`), --cooldown-days or --allow without
// --verify-registry (they would check nothing).
// Every PLACE of an entry is checked: a package-lock may hold the same name@version at several node_modules paths, each
// with its own resolved, integrity and hasInstallScript (a nested copy resolved elsewhere, without integrity, running
// an install script, must not hide behind a clean hoisted one). Two places of one name@version with different resolved
// URLs or conflicting integrities are CRITICAL (`resolved-conflict-inside-lockfile`,
// `integrity-conflict-inside-lockfile`); a place without integrity is a HIGH `missing-integrity` unless that very
// place (same path) had none at the base either; an install script on any place counts.
// Where a place comes from (`resolved`, pnpm `resolution.tarball`) is checked the same way for both lockfile kinds
// (lib/lock-source.mjs): a URL, https, on the registry host and under the registry's path, and a tarball path that
// names the entry's own name and version (<registry path><name>/-/<base>-<version>.tgz). A git, directory, other-host
// or outside-the-registry-path source is `resolved-off-registry` (package-lock) or `pnpm-explicit-tarball-or-git`
// (pnpm-lock), a value that is no URL (or whose path cannot be decoded) `resolved-not-a-url`. An npm link
// ("link": true) is a directory source, `directory:<folder>`, with the folder entry's install script (a link to one
// of the root's workspaces, under its own name, is the project itself: not checked).
// Places already in <before> (same key, same path) with the SAME resolved URL whose only finding is their source being
// off the registry by the project's choice (resolved-off-registry, pnpm-explicit-tarball-or-git: git, a folder,
// another host; and the resolved-not-https that goes with them) are not reported one by one: they are not introduced
// by this change. They are listed once in an info `preexisting-off-registry` finding (and `preexistingResolved`), for
// the report's « à examiner ». Every other finding keeps its level even on an unchanged place (a tarball of another
// package on the registry host stays a CRITICAL resolved-name-version-mismatch, plain http on the registry host a HIGH
// resolved-not-https, a `resolved-not-a-url` — npm "resolved": "latest", a registry request in disguise, a relative
// pnpm tarball — a HIGH). New or changed places keep all the HIGH/CRITICAL checks. With before == after (--all on the
// base), every unchanged off-registry place lands in that info finding.
// Never demoted either, whatever the base: `lockfile-path-backslash` (a package-lock key with "\", which npm reads as
// "/" on Windows; the place is checked under its "/" path), `lockfile-entry-outside-node-modules` (a key outside
// node_modules that carries a resolved or an integrity), `integrity-ambiguous` (two digests of one algorithm: npm
// accepts bytes matching either), all HIGH. A place marked inBundle is skipped only when it truly comes inside a
// bundler's tarball (lockfiles.mjs: under a package that declares bundleDependencies) and says nothing of its own
// source; else it is checked like any other (npm fetches its `resolved`).
// --verify-registry with a registry that gives no dist.integrity compares with its dist.shasum (sha1); neither, or
// a lockfile integrity of another algorithm: HIGH `integrity-unverifiable` for an added version (warn on --all).
// A lockfile that cannot be read whole (a YAML line the reader cannot place, bad JSON) is a HIGH `lockfile-unreadable`
// and exit 3, never a pass on the part that was read.
// pnpm-lock: the document read is the one pnpm installs from (lockfiles.pnpmDocuments: after a leading env lockfile,
// `---\n…\n---\n`); the env lockfile's own packages are checked as places `env-lockfile:<key>`. A leading document that
// is not exactly an env lockfile is a HIGH `pnpm-lockfile-extra-document`, never demoted; any other layout of `---` /
// `...` markers is `lockfile-unreadable`.
// npm workspaces (which a link may point to and be the project itself) come from <before> and from the package.json
// beside <after> when there is one, never from <after> alone: a folder is a workspace only if every list holds it.
// A change of the root's workspaces between the two lockfiles is a HIGH `lockfile-workspaces-changed`; a package.json
// that cannot be read, or whose workspaces differ from <after>'s root, a HIGH `lockfile-workspaces-not-package-json`.
// A dependency that an entry of an npm <after>, or the package.json beside it, asks for from elsewhere than the
// registry (a URL, git, a folder, a tarball file) is a HIGH `dependency-spec-off-registry` unless <before> asked the
// same of the same requester: npm fetches such a source at install when the locked entry is not it.
// Such a source named by package.json's overrides, or by a workspace's own package.json and not by its entry, is a
// WARN `package-json-source-off-registry`: the repository's content, said and not checked.
// What <after> will download or link is checked here. Whether it is consistent (every dependency locked, each locked
// version what its requester asks for, overrides and peers applied) is not: the package manager decides that at the
// frozen install every check here goes with (npm ci, pnpm install --frozen-lockfile), which refuses such a lockfile
// and installs nothing from it (measured: references/findings.md; the scope is the repository's ADR 0014).
// pnpm `link:<folder>` (resolved from its importer; from the project root when a snapshot or a `packages` entry asks
// for it): outside the project, a HIGH `link-outside-project` even unchanged;
// to a folder that is no importer of <before>, a HIGH `link-not-workspace` when new or changed (info when unchanged);
// to an importer of <before>, a warn `new-workspace-link` when new. An integrity that is not a string is a HIGH
// `integrity-not-a-string`. An npm link to a workspace folder that no link of <before> pointed to is a warn
// `new-workspace-link` (the project's own code, not checked, named for the report).
// Exit code: 0 = nothing alarming, 2 = usage error, 3 = at least one HIGH/CRITICAL finding.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readLockfile, sriConflict, sriComparable, sriAmbiguous, workspaceList, pnpmImporterKey, npmOffRegistrySpecs, specOffRegistry } from './lockfiles.mjs';
import { parseArgs, COOLDOWN, usageError } from './lib/args.mjs';
import { fetchPackument, registryArg } from './lib/registry.mjs';
import { sourceFindings, placesOf, bundledOnly, OFF_REGISTRY, DEMOTABLE } from './lib/lock-source.mjs';

const { opt, num, flag, positionals } = parseArgs(process.argv.slice(2), { values: ['registry', 'cooldown-days', 'allow', 'json-out', 'md-out', 'format'], flags: ['verify-registry', 'all'] });
const [beforePath, afterPath] = positionals;
if (!beforePath || !afterPath) usageError('usage: lockfile-diff.mjs <before> <after> [--registry URL] [--verify-registry] [--cooldown-days N] [--allow name@version,...] [--all] [--json-out f] [--md-out f] [--format json|md]');
if (positionals.length > 2) usageError(`lockfile-diff.mjs takes two lockfiles, not ${positionals.length}: ${positionals.slice(2).join(' ')} (a misspelt option?)`);
const REGISTRY = registryArg(opt('registry'));
const VERIFY = flag('verify-registry');
for (const o of ['cooldown-days', 'allow']) if (opt(o) != null && !VERIFY) usageError(`--${o} needs --verify-registry: without it, nothing is checked against the registry`);
const ALL = flag('all');
const COOLDOWN_D = num('cooldown-days', null, COOLDOWN);
const ALLOW = new Set(String(opt('allow', '') || '').split(',').filter(Boolean));
const NOW = Date.now();

// a lockfile read in part would pass on what was read: refuse it (high, exit 3), with the reports apply-lot reads
function unreadable(file, e) {
  const finding = { level: 'high', code: 'lockfile-unreadable', pkg: file, detail: e.message };
  const summary = { added: 0, removed: 0, changedNames: 0, newNames: 0, goneNames: 0, critical: 0, high: 1 };
  const json = JSON.stringify({ summary, findings: [finding], verified: [], preexistingResolved: [] }, null, 2);
  if (opt('json-out')) writeFileSync(opt('json-out'), json);
  if (opt('format') === 'json') console.log(json);
  if (opt('md-out')) writeFileSync(opt('md-out'), `# lockfile diff\n\n**0 critical, 1 high**\n\n| level | code | package | detail |\n|---|---|---|---|\n| high | lockfile-unreadable | ${file} | ${e.message.replace(/\|/g, '\\|')} |\n`);
  console.error(`lockfile-diff: ${file} cannot be read whole: ${e.message}`);
  process.exit(3);
}
const readOrRefuse = (file, options) => { try { return readLockfile(file, options); } catch (e) { return unreadable(file, e); } };
const A = readOrRefuse(beforePath);
// the workspaces an npm link of <after> may point to without being checked: the base lockfile's, and the project's
// package.json's when one sits beside <after>; never the new lockfile's own (it would vouch for its own links)
const projectJson = join(dirname(afterPath), 'package.json');
let project = null;
if (existsSync(projectJson)) {
  try { project = JSON.parse(readFileSync(projectJson, 'utf8')); } catch (e) { project = { unreadable: e.message }; }
  if (project == null || typeof project !== 'object' || Array.isArray(project)) project = { unreadable: 'not a JSON object' };
}
const B = readOrRefuse(afterPath, { workspaces: [A.workspaces ?? null, ...(project && !project.unreadable ? [project.workspaces ?? null] : [])] });
const byName = m => { const r = new Map(); for (const p of m.values()) { if (!r.has(p.name)) r.set(p.name, new Map()); r.get(p.name).set(p.version, p); } return r; };
const an = byName(A.pkgs), bn = byName(B.pkgs);

const findings = []; // {level, code, pkg, detail}
const F = (level, code, pkg, detail) => findings.push({ level, code, pkg, detail });

// ---------------- set differences
const added = [], removed = [], changed = [], newNames = [], goneNames = [];
for (const [name, vers] of bn) {
  const old = an.get(name);
  if (!old) { newNames.push(name); for (const v of vers.keys()) added.push(`${name}@${v}`); continue; }
  const plus = [...vers.keys()].filter(v => !old.has(v)), minus = [...old.keys()].filter(v => !vers.has(v));
  if (plus.length || minus.length) changed.push({ name, from: [...old.keys()], to: [...vers.keys()], added: plus, removed: minus });
  for (const v of plus) added.push(`${name}@${v}`);
}
for (const [name, vers] of an) {
  if (!bn.has(name)) { goneNames.push(name); for (const v of vers.keys()) removed.push(`${name}@${v}`); continue; }
  for (const v of vers.keys()) if (!bn.get(name).has(v)) removed.push(`${name}@${v}`);
}
for (const n of newNames) F('warn', 'new-package-name', n, 'name absent from the previous tree: new attack surface (who publishes it? why is it pulled in?)');

// ---------------- per-place checks on the AFTER tree
// where a place comes from: [level, code, detail] (lib/lock-source.mjs: same checks for package-lock and pnpm-lock;
// only the code naming an off-registry source differs)
const sourceOf = (p, pl) => sourceFindings({ name: p.name, version: p.registryVersion, resolved: pl.resolved }, REGISTRY, B.kind);
const offRegistryPlace = (p, pl) => sourceOf(p, pl).some(([, code]) => OFF_REGISTRY.has(code));
// a git or directory source (an npm link, a pnpm directory resolution) has no tarball, hence no integrity to expect
const noTarball = pl => /^(git|directory:)/.test(pl.resolved || '');
// pre-existing gaps (same key, same path AND same resolved before and after: not introduced by this change) are counted
// once, in info findings, with the entries listed for the report; new or changed places are reported one by one.
// Only WHERE a place comes from is demoted that way (a git, directory or other-host source the project chose):
// a tarball of another package on the registry, or a registry entry over plain http, stays reported with its level.
const preexisting = { missingIntegrity: 0, weakIntegrity: 0, resolved: [] };
for (const [key, p] of B.pkgs) {
  const oldPlaces = A.pkgs.has(key) ? placesOf(A.pkgs.get(key)) : [];
  const all = placesOf(p);
  // a place that comes inside its bundler's tarball and says nothing of its own source: nothing of its own to check
  const places = all.filter(pl => !bundledOnly(pl));
  // which place a detail is about: the node_modules path, when a package-lock holds the entry at several paths
  const where = pl => B.kind === 'npm' && all.length > 1 ? ` [${pl.path}]` : '';
  const seen = new Set(), codesHere = new Set();
  const note = (level, code, detail) => { if (seen.has(`${code} ${detail}`)) return; seen.add(`${code} ${detail}`); codesHere.add(code); F(level, code, key, detail); };
  // a place on the registry (or with no resolved: fetched from it by name) needs a version to be checked there
  if (!p.registryVersion && places.some(pl => !offRegistryPlace(p, pl))) note('high', 'version-not-a-version', `version ${JSON.stringify(p.version ?? null)} is not semver and no tarball file name gives one: it cannot be checked against the registry`);
  else if (p.registryVersionFrom === 'tarball' && places.some(pl => !offRegistryPlace(p, pl))) note('warn', 'version-from-tarball', `version ${JSON.stringify(p.version ?? null)} is not semver: checked as ${p.registryVersion}, the version its tarball names`);
  for (const pl of places) {
    const prevPlace = oldPlaces.find(q => q.path === pl.path);
    // an ambiguous pnpm resolution (git/directory type plus a tarball) is never "unchanged": it is refused each time
    if (pl.ambiguous) note('high', 'pnpm-ambiguous-resolution', `resolution with a ${pl.resolved} source AND a tarball: pnpm installs the former`);
    // npm reads "\" as "/" on Windows: the place is checked under its "/" path, and the key itself refused each time
    if (pl.backslash) note('high', 'lockfile-path-backslash', `a key written with "\\": npm on Windows installs it at ${pl.path}`);
    // two digests of one algorithm: npm accepts bytes that match either of them
    if (pl.integrity && sriAmbiguous(pl.integrity)) note('high', 'integrity-ambiguous', `several digests of one algorithm, npm accepts either: ${pl.integrity}${where(pl)}`);
    const unchanged = !pl.ambiguous && !!prevPlace && !!pl.resolved && prevPlace.resolved === pl.resolved;
    const found = sourceOf(p, pl);
    const chosen = found.some(([, code]) => DEMOTABLE.has(code));
    for (const [level, code, detail] of found) {
      // resolved-not-https is part of an off-registry source (git+ssh:, http: on another host), not on the registry
      // host; a value that is no URL (npm "latest", a relative pnpm tarball) is never demoted
      const demoted = unchanged && (DEMOTABLE.has(code) || (code === 'resolved-not-https' && chosen));
      if (demoted) preexisting.resolved.push({ pkg: key, ...(where(pl) && { path: pl.path }), code, level, resolved: pl.resolved });
      else note(level, code, detail + where(pl));
    }
    // a place without integrity is pre-existing only when that very place had none at the base either (or, the entry
    // having moved to another path, when no place of it had one at the base, from the same source)
    // an integrity written as a list or a mapping: what the package manager makes of it is not known here
    if (pl.integrityNotString) note('high', 'integrity-not-a-string', `an integrity that is not a string${where(pl)}`);
    else if (!pl.integrity && !noTarball(pl)) {
      const hadNone = prevPlace ? !prevPlace.integrity : oldPlaces.length > 0 && oldPlaces.every(q => !q.integrity) && oldPlaces.some(q => q.resolved === pl.resolved);
      if (hadNone) preexisting.missingIntegrity++; else note('high', 'missing-integrity', `no integrity hash in lockfile${where(pl)}`);
    } else if (pl.integrity && !/sha512-/.test(pl.integrity)) {
      if (oldPlaces.some(q => q.integrity === pl.integrity)) preexisting.weakIntegrity++; else note('warn', 'weak-integrity', pl.integrity.slice(0, 20) + '… (sha1 only)' + where(pl));
    }
    // same name@version, different integrity => the bytes changed under an identical version: never legitimate on npmjs
    const olds = oldPlaces.filter(q => q.integrity && pl.integrity);
    const changedFrom = olds.find(q => sriConflict(q.integrity, pl.integrity));
    if (changedFrom) note('critical', 'integrity-changed-same-version', `${changedFrom.integrity.slice(0, 24)}… -> ${pl.integrity.slice(0, 24)}…${where(pl)}`);
    else if (olds.length && !olds.some(q => sriComparable(q.integrity, pl.integrity))) note('warn', 'integrity-algorithm-changed', `${olds[0].integrity.slice(0, 12)}… -> ${pl.integrity.slice(0, 12)}… (cannot compare; verify against registry)${where(pl)}`);
    const oldResolved = [...new Set(oldPlaces.map(q => q.resolved).filter(Boolean))];
    if (pl.resolved && oldResolved.length && !oldResolved.includes(pl.resolved)) note('high', 'resolved-changed-same-version', `${oldResolved.join(', ')} -> ${pl.resolved}${where(pl)}`);
  }
  // places of one name@version that disagree inside the lockfile: one of them is not the package it claims to be
  const urls = [...new Set(places.map(pl => pl.resolved).filter(Boolean))];
  if (urls.length > 1) note('critical', 'resolved-conflict-inside-lockfile', urls.join(' vs '));
  const ints = places.map(pl => pl.integrity).filter(Boolean);
  const clash = ints.flatMap((a, i) => ints.slice(i + 1).filter(b => sriConflict(a, b)).map(b => [a, b]))[0];
  if (clash) note('critical', 'integrity-conflict-inside-lockfile', clash.join(' vs '));
  // a place without integrity next to one that has it: said even when it is pre-existing (never silent)
  const bare = places.filter(pl => !pl.integrity && !noTarball(pl));
  if (ints.length && bare.length && !codesHere.has('missing-integrity')) note('warn', 'integrity-missing-at-some-places', `${bare.length} of ${places.length} places without integrity: ${bare.map(pl => pl.path).join(', ')}`);
  // install scripts (only package-lock records them): any place counts, bundled ones and links included (their scripts run too)
  if (B.installScriptsTracked && all.some(pl => pl.hasInstallScript)) {
    const before = an.get(p.name);
    const hadBefore = before && [...before.values()].some(x => placesOf(x).some(q => q.hasInstallScript));
    if (!before) note('high', 'new-package-with-install-script', 'new name AND runs code at install');
    else if (!hadBefore) note('high', 'gains-install-script', `previous versions in the tree had no install script${all.length > 1 ? ` [${all.filter(pl => pl.hasInstallScript).map(pl => pl.path).join(', ')}]` : ''}`);
  }
}
// the root's workspaces moved (they say which linked folders are the project itself), or differ from package.json's
const wsKey = ws => JSON.stringify([...workspaceList(ws)].sort());
if (B.kind === 'npm' && A.kind === 'npm' && wsKey(A.workspaces) !== wsKey(B.workspaces)) F('high', 'lockfile-workspaces-changed', afterPath, `root workspaces ${wsKey(A.workspaces)} -> ${wsKey(B.workspaces)}: a link to a new one is checked as a folder`);
if (B.kind === 'npm' && project?.unreadable) F('high', 'lockfile-workspaces-not-package-json', afterPath, `${projectJson} cannot be read: ${project.unreadable}`);
else if (B.kind === 'npm' && project && wsKey(project.workspaces) !== wsKey(B.workspaces)) F('high', 'lockfile-workspaces-not-package-json', afterPath, `root workspaces ${wsKey(B.workspaces)}, package.json ${wsKey(project.workspaces)}`);
// a pnpm-lock first document that is not the env lockfile: pnpm installs from the second one, whatever the first says
for (const why of B.documentProblems || []) F('high', 'pnpm-lockfile-extra-document', afterPath, why);
// pnpm "link:<folder>": the folder is installed as is, nothing here checks it. It is the project itself only when the
// base lockfile has an importer there (a workspace): a new or changed link to one is a warn. A link to any other folder
// is high when new or changed (listed as information when unchanged); a link leaving the project, always high.
if (B.kind === 'pnpm') {
  const baseImporters = new Set(A.kind === 'pnpm' ? (A.importers || []).map(pnpmImporterKey).filter(Boolean) : []);
  // an importer and a snapshot may bear the same name: one never vouches for the other
  const depKey = d => `${d.snapshot ? 's' : 'i'}\0${d.importer}\0${d.name}\0${d.version}`;
  const baseDeps = new Set(A.kind === 'pnpm' ? (A.importerDeps || []).map(depKey) : []);
  for (const l of B.links || []) {
    const pkg = `${l.importer}>${l.name}`, unchanged = baseDeps.has(depKey(l));
    if (l.target == null) F('high', 'link-outside-project', pkg, `${l.version}: a folder outside the project, installed as is, never checked`);
    else if (baseImporters.has(l.target)) { if (!unchanged) F('warn', 'new-workspace-link', pkg, `${l.version} -> ${l.target}: a workspace of the base, installed as the project's own code (not checked): read it`); }
    else if (!unchanged) F('high', 'link-not-workspace', pkg, `${l.version} -> ${l.target}: no importer of the base lockfile is there; the folder is installed as is, never checked`);
    else preexisting.resolved.push({ pkg, code: 'link-not-workspace', level: 'high', resolved: l.version });
  }
}
// an npm link to a workspace folder no link of the base pointed to: the project's own code, not checked, but new
const baseLinks = new Set((A.workspaceLinks || []).map(l => l.folder));
for (const l of B.workspaceLinks || []) if (!baseLinks.has(l.folder)) F('warn', 'new-workspace-link', l.path, `${l.path} -> ${l.folder}: a workspace folder no link of the base pointed to, installed as the project's own code (not checked): read it`);
// a dependency asked for from elsewhere than the registry (lockfiles.specOffRegistry), by an entry of the lockfile or
// by the package.json beside it: npm fetches that source itself at the frozen install when the entry it finds is not
// it, and installs it under the locked version. New for that requester: high. Already asked the same way in the base
// lockfile: the project's choice, whose entry is checked or listed with the others.
const specKey = s => `${s.from}\0${s.name}\0${s.spec}`;
const baseSpecs = new Set((A.offRegistrySpecs || []).map(specKey));
const ownSpecs = new Set((B.offRegistrySpecs || []).map(specKey));
const jsonSpecs = B.kind === 'npm' && project && !project.unreadable ? npmOffRegistrySpecs(project).map(s => ({ from: '.', ...s })).filter(s => !ownSpecs.has(specKey(s))) : [];
for (const s of [...(B.offRegistrySpecs || []), ...jsonSpecs]) {
  if (!baseSpecs.has(specKey(s))) F('high', 'dependency-spec-off-registry', `${ownSpecs.has(specKey(s)) ? s.from : 'package.json'}>${s.name}`, `asks for ${JSON.stringify(s.spec)}, not for the registry: npm fetches it at install when the locked entry is not that source, and nothing here checks it`);
}
// what the gate does not check (docs adr/0014, known limit): a source other than the registry named by package.json's
// overrides, or by a workspace's own package.json and not by its entry in the lockfile. npm fetches it at the frozen
// install when no entry is that source. Those files are the repository's content, not what a run writes: said, never refused.
if (B.kind === 'npm' && project && !project.unreadable) {
  const unchecked = (where, name, spec) => F('warn', 'package-json-source-off-registry', `${where}>${name}`, `asks for ${JSON.stringify(spec)}, not for the registry: npm fetches it at install when no locked entry is that source, and nothing here checks it`);
  const overrides = (o, trail) => { for (const [k, v] of Object.entries(o)) { if (v && typeof v === 'object' && !Array.isArray(v)) overrides(v, `${trail}>${k}`); else if (specOffRegistry(v)) unchecked(trail, k, v); } };
  if (project.overrides && typeof project.overrides === 'object') overrides(project.overrides, 'package.json>overrides');
  for (const l of B.workspaceLinks || []) {
    let own = null;
    try { own = JSON.parse(readFileSync(join(dirname(afterPath), l.folder, 'package.json'), 'utf8')); } catch { continue; }
    for (const s of npmOffRegistrySpecs(own)) if (!ownSpecs.has(specKey({ from: l.folder, ...s }))) unchecked(`${l.folder}/package.json`, s.name, s.spec);
  }
}
// a key outside node_modules that says where it comes from: whatever npm makes of it, nothing here checks it
for (const s of B.strays || []) F('high', 'lockfile-entry-outside-node-modules', s.path, `resolved ${JSON.stringify(s.resolved)}, integrity ${JSON.stringify(s.integrity)}: a workspace or linked folder carries neither`);
if (preexisting.missingIntegrity + preexisting.weakIntegrity) F('info', 'preexisting-integrity-gaps', afterPath, `${preexisting.missingIntegrity} unchanged entries without integrity, ${preexisting.weakIntegrity} sha1-only (npm writes no integrity for some entries; regenerate the lockfile to fill them)`);
if (preexisting.resolved.length) {
  const list = [...new Map(preexisting.resolved.map(r => [`${r.pkg} ${r.path ?? ''}`, r])).values()];
  F('info', 'preexisting-off-registry', afterPath, `${list.length} unchanged entries resolved outside the registry checks (${[...new Set(preexisting.resolved.map(r => r.code))].join(', ')}): ${list.map(r => `${r.pkg}${r.path ? ` [${r.path}]` : ''} <- ${r.resolved}`).join('; ')}`);
}
if (!B.installScriptsTracked) F('info', 'install-scripts-not-in-lockfile', afterPath, 'pnpm-lock v9 does not record requiresBuild: use --verify-registry (or pnpm ignored-builds / allowBuilds)');

// ---------------- optional registry verification of added versions
const verified = [];
if (VERIFY) {
  // an entry from git, a directory or another host is not the registry's package of that name: asking the registry
  // would report it missing (critical package-not-on-registry, stopping the run on a base it does not concern) or
  // check another package's data. Its source finding already reports it (high when new, info when unchanged). An
  // entry is looked up when at least one of its (non-bundled) places comes from the registry; only those places'
  // integrities are compared with the registry's.
  const registryPlaces = p => placesOf(p).filter(pl => !bundledOnly(pl) && !offRegistryPlace(p, pl));
  const candidates = (ALL ? [...B.pkgs.keys()] : added).map(k => B.pkgs.get(k)).filter(p => p && registryPlaces(p).length);
  // no version to look up (not semver, no tarball file name giving one): already a high version-not-a-version above
  const todo = candidates.filter(p => p.registryVersion);
  const addedKeys = new Set(added);
  const docs = new Map(); let i = 0;
  const names = [...new Set(todo.map(p => p.name))];
  await Promise.all(Array.from({ length: 8 }, async () => { while (i < names.length) { const n = names[i++]; try { docs.set(n, await fetchPackument(REGISTRY, n)); } catch (e) { docs.set(n, { unreadable: e.message }); } } }));
  for (const p of todo) {
    const version = p.registryVersion;
    const d = docs.get(p.name), m = d?.versions?.[version];
    const rec = { pkg: `${p.name}@${version}` };
    if (!d) { F('critical', 'package-not-on-registry', rec.pkg, '404'); continue; }
    // 401/403/5xx/network: not a fact about the package (a private registry asking for credentials this script does not send)
    if (d.unreadable) { F('high', 'registry-unreadable', rec.pkg, d.unreadable); continue; }
    if (!m) { F('critical', d.time?.[version] ? 'version-removed-from-registry' : 'version-never-published', rec.pkg, d.time?.[version] ?? ''); continue; }
    // compare the raw age (a version 6.96 days old is under a 7-day cooldown); round only for display
    const published = Date.parse(d.time?.[version] ?? '');
    const age = Number.isFinite(published) ? (NOW - published) / 8.64e7 : null;
    rec.ageDays = age == null ? null : +age.toFixed(1);
    if (COOLDOWN_D != null && age == null) F(ALLOW.has(rec.pkg) ? 'warn' : 'high', 'age-unknown', rec.pkg, `the registry gives no publication date for ${version}: the ${COOLDOWN_D}-day cooldown cannot be checked`);
    if (COOLDOWN_D != null && age != null && age < COOLDOWN_D) F(ALLOW.has(rec.pkg) ? 'warn' : 'high', ALLOW.has(rec.pkg) ? 'cooldown-exception' : 'cooldown-violation', rec.pkg, `${rec.ageDays}d < ${COOLDOWN_D}d`);
    // every place that comes from the registry must carry the registry's bytes: its dist.integrity, with its
    // dist.shasum (sha1: all that some old versions have). A lockfile digest no registry one can confirm is not
    // verified: high for an added version, warn for one already there (--all)
    const sha1 = /^[0-9a-f]{40}$/i.test(m.dist?.shasum ?? '') ? 'sha1-' + Buffer.from(m.dist.shasum, 'hex').toString('base64') : null;
    const known = [m.dist?.integrity, sha1 && !sriComparable(m.dist?.integrity, sha1) ? sha1 : null].filter(Boolean).join(' ');
    rec.registryIntegrity = known || undefined; rec.lockIntegrity = p.integrity;
    const unverifiable = addedKeys.has(`${p.name}@${p.version}`) ? 'high' : 'warn';
    for (const integrity of new Set(registryPlaces(p).map(pl => pl.integrity).filter(Boolean))) {
      if (!known) F(unverifiable, 'integrity-unverifiable', rec.pkg, `the registry gives neither dist.integrity nor dist.shasum: lock ${integrity.slice(0, 24)}… cannot be checked`);
      else if (sriConflict(known, integrity) || !sriComparable(known, integrity) && m.dist?.integrity) F('critical', 'integrity-differs-from-registry', rec.pkg, `lock ${integrity.slice(0, 24)}… registry ${known.slice(0, 24)}…`);
      else if (!sriComparable(known, integrity)) F(unverifiable, 'integrity-unverifiable', rec.pkg, `lock ${integrity.slice(0, 24)}… shares no algorithm with the registry's ${known.slice(0, 24)}…: the bytes cannot be checked`);
    }
    rec.installScript = ['preinstall', 'install', 'postinstall'].filter(h => m.scripts?.[h]).concat(m.gypfile ? ['gypfile'] : []);
    // install script whose TEXT changed vs the version(s) previously in the tree: classic compromised-maintainer pattern
    for (const pv of (an.get(p.name) ? [...an.get(p.name).keys()] : [])) {
      if (pv === p.version || pv === version) continue;
      const om = d.versions?.[pv]; if (!om) continue;
      const changedHooks = ['preinstall', 'install', 'postinstall'].filter(h => (om.scripts?.[h] || '') !== (m.scripts?.[h] || '') && m.scripts?.[h]);
      if (changedHooks.length) F('high', 'install-script-changed', rec.pkg, `${changedHooks.join(',')} differs from ${p.name}@${pv}: read it before installing`);
    }
    if (rec.installScript.length && !B.installScriptsTracked) {
      const before = an.get(p.name);
      F(before ? 'warn' : 'high', before ? 'has-install-script' : 'new-package-with-install-script', rec.pkg, rec.installScript.join(','));
    }
    // publisher never seen in the 10 previous releases of a name already in the tree (same rule as pick-versions, which
    // only sees DIRECT dependencies). Measured: a direct dependency held back for new-publisher(X) while sibling packages
    // of the same monorepo, published by X, entered as transitive dependencies — invisible without this check.
    if (an.has(p.name) && d.time) {
      const pub = x => x?._npmUser?.trustedPublisher ? `trusted:${x._npmUser.trustedPublisher.id}` : (x?._npmUser?.name ?? null);
      const byTime = Object.keys(d.versions).filter(v => d.time[v]).sort((a, b) => Date.parse(d.time[a]) - Date.parse(d.time[b]));
      // reference = the most recent version of this name that was in the previous tree, and the 9 releases before it
      // (NOT the 10 releases before the new version: once the new account has published a few releases, they would
      // hide the change — measured).
      const np = pub(m), ref = Math.max(...[...an.get(p.name).keys()].map(v => byTime.indexOf(v)));
      const prevPubs = ref < 0 ? new Set() : new Set(byTime.slice(Math.max(0, ref - 9), ref + 1).map(v => pub(d.versions[v])).filter(Boolean));
      if (np && prevPubs.size && !prevPubs.has(np)) {
        rec.newPublisher = np;
        if (np.startsWith('trusted:') && m.dist?.attestations?.provenance) F('info', 'moved-to-trusted-publishing', rec.pkg, np);
        else F('warn', 'new-publisher', rec.pkg, `${np} (previous releases: ${[...prevPubs].join(', ')})`);
      }
    }
    if (age != null && age < 7) F('warn', 'version-younger-than-7d', rec.pkg, `${rec.ageDays}d`);
    rec.provenance = !!m.dist?.attestations?.provenance;
    if (m.deprecated) F('warn', 'deprecated-version', rec.pkg, m.deprecated);
    verified.push(rec);
  }
}

const order = { critical: 0, high: 1, warn: 2, info: 3 };
findings.sort((a, b) => order[a.level] - order[b.level]);
const report = {
  before: { file: beforePath, kind: A.kind, lockfileVersion: A.lockfileVersion, packages: A.pkgs.size },
  after: { file: afterPath, kind: B.kind, lockfileVersion: B.lockfileVersion, packages: B.pkgs.size },
  summary: { added: added.length, removed: removed.length, changedNames: changed.length, newNames: newNames.length, goneNames: goneNames.length, critical: findings.filter(f => f.level === 'critical').length, high: findings.filter(f => f.level === 'high').length },
  directChanges: Object.keys({ ...A.direct, ...B.direct }).filter(n => A.direct[n]?.version !== B.direct[n]?.version || A.direct[n]?.spec !== B.direct[n]?.spec).map(n => ({ name: n, from: A.direct[n] ?? null, to: B.direct[n] ?? null })),
  changed, newNames, goneNames, added, removed, findings, verified, preexistingResolved: preexisting.resolved,
};
function md(r) {
  const L = [`# lockfile diff`, '', `before: \`${r.before.file}\` (${r.before.kind} v${r.before.lockfileVersion}, ${r.before.packages} pkgs) → after: \`${r.after.file}\` (${r.after.kind} v${r.after.lockfileVersion}, ${r.after.packages} pkgs)`, '',
    `**${r.summary.critical} critical, ${r.summary.high} high** · ${r.summary.added} added · ${r.summary.removed} removed · ${r.summary.changedNames} names changed version · ${r.summary.newNames} NEW names · ${r.summary.goneNames} names gone`, ''];
  if (r.findings.length) { L.push('## Findings', '', '| level | code | package | detail |', '|---|---|---|---|'); for (const f of r.findings) L.push(`| ${f.level} | ${f.code} | ${f.pkg} | ${String(f.detail).replace(/\|/g, '\\|')} |`); L.push(''); }
  if (r.directChanges.length) { L.push('## Direct dependencies', '', '| name | before | after |', '|---|---|---|'); for (const d of r.directChanges) L.push(`| ${d.name} | ${d.from ? `${d.from.spec} → ${d.from.version}` : '—'} | ${d.to ? `${d.to.spec} → ${d.to.version}` : '—'} |`); L.push(''); }
  if (r.newNames.length) L.push('## New package names', '', r.newNames.map(n => `- ${n}`).join('\n'), '');
  if (r.changed.length) { L.push('## Version changes', '', '| name | before | after |', '|---|---|---|'); for (const c of r.changed) L.push(`| ${c.name} | ${c.from.join(', ')} | ${c.to.join(', ')} |`); L.push(''); }
  if (r.goneNames.length) L.push('## Removed package names', '', r.goneNames.join(', '), '');
  return L.join('\n');
}
if (opt('json-out')) writeFileSync(opt('json-out'), JSON.stringify(report, null, 2));
if (opt('md-out')) writeFileSync(opt('md-out'), md(report));
const fmt = opt('format', opt('md-out') || opt('json-out') ? 'none' : 'md');
if (fmt === 'json') console.log(JSON.stringify(report, null, 2)); else if (fmt === 'md') console.log(md(report));
else console.log(JSON.stringify(report.summary));
process.exitCode = report.summary.critical + report.summary.high > 0 ? 3 : 0;
