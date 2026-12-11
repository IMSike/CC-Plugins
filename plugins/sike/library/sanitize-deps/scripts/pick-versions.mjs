#!/usr/bin/env node
// pick-versions.mjs — choose update targets for the direct dependencies of a package.json,
// from registry metadata only, with a release-age cooldown and supply-chain signals.
// No external dependency (semver-mini.mjs is tested in plugins/sike/tests/sanitize-deps.test.mjs).
//
// usage: node pick-versions.mjs <package.json> [--lockfile <package-lock.json|pnpm-lock.yaml>]
//          [--cooldown-days 7] [--security-floor-hours 72] [--quick-successor-hours 24]
//          [--now 2026-11-09T12:00:00Z] [--registry https://registry.npmjs.org/]
//          [--dormant-days 365] [--types prod,dev,optional] [--no-advisories] [--malware-check] [--repo-advisories] [--node-major N]
//          [--save-meta <dir>]
//          [--format json|md|both] [--md-out <file>] [--json-out <file>]
//            (JSON on stdout, unless --format md or --json-out; markdown in the --md-out file, on stdout with --format md)
//
// Per package, `recommended` is what to apply (no manual filtering needed):
//   minor = highest eligible version compatible with the current one (caret semantics) and BELOW the first version that
//           carries a supply-chain signal  -> lots A (prod) / B (dev)
//   major = same rule across majors, only when it leaves the current major -> lot D
//   heldBySignal = what the signal rule held back (would-be version, kept version, first signalled version, signals)
//   pendingFixes = advisories of the CURRENT version whose fix exists but is still under the cooldown, with the date it
//                  becomes eligible (any severity: the cooldown exception only covers high/critical, the others wait)
//   pinned       = exact spec ("1.2.3"): the commit that introduced the pin (git log -S), to judge if it is intentional
//
// Advisories: npm bulk endpoint (= npm audit) + with --repo-advisories the advisories PUBLISHED IN THE PACKAGE'S GITHUB
//   REPOSITORY (gh api repos/<o>/<r>/security-advisories). The latter appear days before the global database
//   (measured: several advisories of a framework published in its repository, absent from npm audit and OSV).
// new-dependencies is a signal only for a new dependency that is NOT in the package's own npm scope (scope publishing is
//   restricted to the org) and NOT maintained by the same people for > 90 days (a monorepo library adding packages of
//   its own scope at each minor: info, not signal).
// @types/node: versions above the project's Node runtime major are excluded ("above-runtime"): the types would describe
//   APIs the runtime lacks. Runtime = --node-major, else the lowest of .nvmrc / .node-version / .tool-versions /
//   Dockerfile FROM node:N / workflows node-version, else engines.node.
//
// Exit code: 0 ok; 3 = at least one CRITICAL finding (current version removed from registry, or current version
//            matches a malware advisory); 2 = usage error (an unknown option, a bad value); 1 = package.json not found,
//            network error, or --malware-check could not run.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as sv from './semver-mini.mjs';
import { readLockfile } from './lockfiles.mjs';
import { parseArgs, usageError, COOLDOWN } from './lib/args.mjs';
import { getJson, packumentUrl as registryPackumentUrl, registryArg } from './lib/registry.mjs';

// ------------------------------------------------------------------ args
const { opt, num, flag, positionals } = parseArgs(process.argv.slice(2), { values: ['cooldown-days', 'security-floor-hours', 'quick-successor-hours', 'dormant-days', 'now', 'registry', 'types', 'save-meta', 'format', 'lockfile', 'node-major', 'json-out', 'md-out'], flags: ['malware-check', 'no-advisories', 'repo-advisories'] });
const pkgJsonPath = positionals[0] || 'package.json';
// numbers are checked (lib/args num): a NaN cooldown would let every version through
const COOLDOWN_H = num('cooldown-days', 7, COOLDOWN) * 24;
const SEC_FLOOR_H = num('security-floor-hours', 72);
const QUICK_H = num('quick-successor-hours', 24);
const DORMANT_D = num('dormant-days', 365);
const NODE_MAJOR = num('node-major', null, { min: 1, integer: true });
const NOW = Date.parse(opt('now', new Date().toISOString()));
if (!Number.isFinite(NOW)) usageError(`--now ${opt('now')}: not a date`);
const REGISTRY = registryArg(opt('registry'));
const TYPES = opt('types', 'prod,dev,optional').split(',');
const SAVE = opt('save-meta', null);
const FORMAT = opt('format', 'both');
const hours = iso => (NOW - Date.parse(iso)) / 3.6e6;
const fmtAge = h => h == null ? '?' : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`;

// ------------------------------------------------------------------ registry (lib/registry.mjs: retries, 404 -> null)
const packumentUrl = name => registryPackumentUrl(REGISTRY, name);
async function packument(name) {
  // full document (NOT the abbreviated "corgi" one: it has no `time`, see FINDINGS)
  const doc = await getJson(packumentUrl(name), { headers: { accept: 'application/json' } });
  if (doc && SAVE) { mkdirSync(SAVE, { recursive: true }); writeFileSync(join(SAVE, name.replace('/', '__') + '.json'), JSON.stringify(doc)); }
  return doc;
}
async function advisories(name, versions) {
  // npm bulk advisory endpoint (same source as `npm audit`)
  const body = JSON.stringify({ [name]: versions });
  const res = await getJson(REGISTRY + '-/npm/v1/security/advisories/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return res?.[name] || [];
}
function malwareAdvisories(name) {
  // GitHub Advisory DB, type=malware (needs `gh` authenticated; otherwise skipped)
  try {
    const out = execFileSync('gh', ['api', `/advisories?ecosystem=npm&type=malware&affects=${encodeURIComponent(name)}&per_page=100`, '--jq',
      '[.[] | {ghsa: .ghsa_id, published: .published_at, withdrawn: .withdrawn_at, ranges: [.vulnerabilities[] | select(.package.name == "' + name + '") | .vulnerable_version_range]}]'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(out || '[]');
  } catch { return null; }
}
// GHSA ranges use "= 1.2.3, < 2" style (comma = AND) — normalise to npm range syntax ("<= 15.5.27" -> "<=15.5.27")
const ghsaRange = r => r.split(',').map(s => s.trim().replace(/^=\s*/, '').replace(/([<>]=?|=)\s+/g, '$1')).join(' ');
const safeSat = (v, range) => sv.satisfies(v, range, { includePrerelease: true });   // false on an unparsable range
// advisories published in the package's GitHub repository (often days before the global advisory database)
const repoAdvCache = new Map();
function repoAdvisories(doc, name) {
  const url = typeof doc?.repository === 'string' ? doc.repository : doc?.repository?.url;
  const m = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?]|$)/.exec(url || '') || /^(?:github:)?([\w.-]+)\/([\w.-]+)$/.exec(url || '');
  if (!m) return { repo: null, list: [] };
  const repo = `${m[1]}/${m[2].replace(/\.git$/, '')}`;
  if (!repoAdvCache.has(repo)) {
    let list = null;
    try {
      const out = execFileSync('gh', ['api', `repos/${repo}/security-advisories?state=published&per_page=100`, '--jq',
        '[.[] | {ghsa: .ghsa_id, severity: .severity, published: .published_at, summary: .summary, url: .html_url, vulns: [.vulnerabilities[]? | {eco: .package.ecosystem, name: .package.name, range: .vulnerable_version_range, patched: .patched_versions}]}]'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
      list = JSON.parse(out || '[]');
    } catch { list = null; }
    repoAdvCache.set(repo, list);
  }
  const all = repoAdvCache.get(repo);
  if (all === null) return { repo, list: [], error: 'gh api failed (gh missing/unauthenticated, or repository advisories not readable)' };
  const SEVMAP = { medium: 'moderate' };
  return { repo, list: all.flatMap(a => a.vulns.filter(v => v.eco === 'npm' && v.name === name && v.range).map(v => ({
    url: `https://github.com/advisories/${a.ghsa}`, id: a.ghsa, severity: SEVMAP[a.severity] || a.severity, title: a.summary,
    vulnerable_versions: ghsaRange(v.range), patched: v.patched, published: a.published, source: `repo ${repo}` }))) };
}
// the Node.js major the project runs on (for @types/node)
function nodeRuntime(dir) {
  const found = [];
  const rd = f => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return null; } };
  const num = s => { const m = /(\d+)/.exec(String(s)); return m ? Number(m[1]) : null; };
  for (const f of ['.nvmrc', '.node-version']) { const t = rd(f); if (t && num(t)) found.push({ from: f, major: num(t) }); }
  const tv = rd('.tool-versions'); const tvm = tv && /^(?:nodejs|node)\s+(\S+)/m.exec(tv); if (tvm && num(tvm[1])) found.push({ from: '.tool-versions', major: num(tvm[1]) });
  try { for (const f of readdirSync(dir).filter(f => /^Dockerfile/i.test(f))) for (const m of rd(f).matchAll(/^FROM\s+(?:--\S+\s+)*(?:[\w.-]+\/)*node:(\d+)/gim)) found.push({ from: f, major: Number(m[1]) }); } catch {}
  try {
    const wf = join(dir, '.github', 'workflows');
    for (const f of readdirSync(wf).filter(f => /\.ya?ml$/.test(f))) {
      const t = readFileSync(join(wf, f), 'utf8');
      for (const m of t.matchAll(/node-version:\s*\[?\s*['"]?(\d+)/g)) found.push({ from: `.github/workflows/${f}`, major: Number(m[1]) });
    }
  } catch {}
  if (found.length) return { major: Math.min(...found.map(x => x.major)), sources: found };
  const eng = JSON.parse(rd('package.json') || '{}').engines?.node;
  if (eng && num(eng)) return { major: num(eng), sources: [{ from: 'engines.node', value: eng }] };
  return null;
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

// ------------------------------------------------------------------ analysis
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'];
const hasInstallScript = m => !!m && (INSTALL_HOOKS.some(h => m.scripts?.[h]) || m.gypfile === true || m.hasInstallScript === true);
const hasProvenance = m => !!m?.dist?.attestations?.provenance;
const publisher = m => m?._npmUser?.trustedPublisher ? `trusted:${m._npmUser.trustedPublisher.id}` : (m?._npmUser?.name ?? null);

function analyse(name, spec, current, doc, advs, malware, ctx = {}) {
  const out = { name, spec, current, flags: [], notes: [] };
  if (!doc) { out.error = 'package not found on registry (404) — typo? private package? dependency-confusion risk'; out.severity = 'critical'; return out; }
  const time = doc.time || {};
  const tags = doc['dist-tags'] || {};
  const published = Object.keys(doc.versions || {}).filter(sv.valid);
  if (!doc.time || !Object.keys(time).some(k => doc.versions?.[k])) {
    out.error = 'registry returned no per-version `time` — cannot measure release age; refusing to choose (fail closed)'; out.severity = 'high'; return out;
  }
  // versions present in `time` but absent from `versions` = unpublished / removed by npm security
  const removed = Object.keys(time).filter(k => !['created', 'modified', 'unpublished'].includes(k) && !doc.versions[k]);
  if (time.unpublished) out.flags.push({ level: 'critical', code: 'package-unpublished', detail: time.unpublished });
  out.latestTag = tags.latest ?? null;
  out.removedVersions = removed.map(v => ({ version: v, published: time[v] }));
  out.packageDeprecated = published.length > 0 && published.every(v => doc.versions[v].deprecated);

  const malwareRanges = (malware || []).filter(a => !a.withdrawn).flatMap(a => a.ranges.map(r => ({ ghsa: a.ghsa, published: a.published, range: ghsaRange(r) })));
  const isMalware = v => malwareRanges.filter(m => sv.satisfies(v, m.range, { includePrerelease: true }));
  const vulnsOf = v => advs.filter(a => safeSat(v, a.vulnerable_versions));
  const unparsable = advs.filter(a => { try { sv.parseRange(a.vulnerable_versions); return false; } catch { return true; } });
  if (unparsable.length) out.notes.push(`advisory range(s) not parsable, check by hand: ${unparsable.map(a => `${a.id || a.url} "${a.vulnerable_versions}"`).join('; ')}`);
  const SEV = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

  if (current) {
    if (removed.includes(current)) out.flags.push({ level: 'critical', code: 'current-version-removed-from-registry', detail: `${current} published ${time[current]} is no longer in versions{} (unpublished or taken down by npm security)` });
    const mw = isMalware(current);
    if (mw.length) out.flags.push({ level: 'critical', code: 'current-version-malware', detail: mw.map(m => m.ghsa).join(',') });
    const cv = vulnsOf(current);
    out.currentVulns = cv.map(a => ({ id: a.id || a.url?.split('/').pop(), severity: a.severity, range: a.vulnerable_versions, title: a.title, source: a.source || 'npm audit', published: a.published }));
    if (doc.versions[current]?.deprecated) out.flags.push({ level: 'warn', code: 'current-version-deprecated', detail: doc.versions[current].deprecated });
  }

  // per-version facts
  const ordered = sv.rsort(published);                            // semver-descending
  const byTime = [...published].filter(v => time[v]).sort((a, b) => Date.parse(time[a]) - Date.parse(time[b]));
  const facts = new Map();
  for (const v of ordered) {
    const m = doc.versions[v];
    const reasons = [];
    if (!time[v]) reasons.push('no-publish-time');
    if (sv.isPrerelease(v)) reasons.push('prerelease');
    if (m.deprecated) reasons.push('deprecated');
    const age = time[v] ? hours(time[v]) : null;
    if (age != null && age < 0) reasons.push('not-yet-published(--now is in the past)');
    else if (age != null && age < COOLDOWN_H) reasons.push(`cooldown(${fmtAge(age)}<${COOLDOWN_H / 24}d)`);
    if (tags.latest && sv.valid(tags.latest) && sv.gt(v, tags.latest) && !sv.isPrerelease(v)) reasons.push(`above-latest-tag(${tags.latest})`);
    if (isMalware(v).length) reasons.push('malware-advisory');
    if (ctx.capMajor != null && sv.parse(v).major > ctx.capMajor) reasons.push(`above-runtime(node ${ctx.capMajor})`);
    // quick successor: smallest version > v in the same major.minor line (a patch that supersedes v) published after v within QUICK_H
    const P = sv.parse(v);
    if (!P.pre.length && time[v]) {
      const succ = byTime.filter(w => !sv.isPrerelease(w) && sv.parse(w).major === P.major && sv.parse(w).minor === P.minor && sv.gt(w, v) && Date.parse(time[w]) > Date.parse(time[v]));
      const s = sv.rsort(succ).at(-1);
      if (s) { const dh = (Date.parse(time[s]) - Date.parse(time[v])) / 3.6e6; if (dh < QUICK_H) reasons.push(`quick-successor(${s} after ${dh.toFixed(1)}h)`); }
      // removed sibling within ±48h in same major: an incident happened around this release
      const sib = removed.filter(r => sv.valid(r) && sv.parse(r).major === P.major && Math.abs(Date.parse(time[r]) - Date.parse(time[v])) < 48 * 3.6e6);
      if (sib.length) reasons.push(`near-removed-version(${sib.join(',')})`);
    }
    facts.set(v, { version: v, published: time[v] ?? null, ageHours: age, reasons, vulns: vulnsOf(v), installScript: hasInstallScript(m), provenance: hasProvenance(m), publisher: publisher(m) });
  }
  // hard exclusions vs. soft signals
  const HARD = /^(no-publish-time|not-yet-published|prerelease|deprecated|cooldown|above-latest-tag|malware-advisory|quick-successor|above-runtime)/;
  const eligible = v => facts.get(v).reasons.every(r => !HARD.test(r));
  // severity of the worst known advisory affecting v (-1 = none)
  const sevOf = v => Math.max(-1, ...facts.get(v).vulns.map(a => SEV[a.severity] ?? 0));

  const inRangeAll = ordered.filter(v => sv.satisfies(v, spec));
  // never propose a downgrade: candidates are >= current (a "clean" older version is not an update)
  const notBelow = v => !current || !sv.gt(current, v);
  // among eligible versions >= current: lowest worst-severity first, then highest version
  const pickFrom = list => { const c = list.filter(v => notBelow(v) && eligible(v)); if (!c.length) return null; const best = Math.min(...c.map(sevOf)); return c.find(v => sevOf(v) === best); };
  const inRange = pickFrom(inRangeAll);
  const global = pickFrom(ordered);
  const newest = ordered.find(v => !sv.isPrerelease(v));            // highest stable by semver
  const lastPublished = byTime.filter(v => !sv.isPrerelease(v)).at(-1); // most recent stable by date (may be a backport)

  const describe = v => {
    if (!v) return null;
    const f = facts.get(v);
    const d = { version: v, kind: current ? sv.diffKind(current, v) : 'unknown', published: f.published, age: fmtAge(f.ageHours), vulnerable: f.vulns.map(a => a.severity + ':' + (a.id || a.url?.split('/').pop())), signals: f.reasons.filter(r => !HARD.test(r)), info: [], peerDependencies: Object.keys(doc.versions[v]?.peerDependencies || {}), peerRanges: doc.versions[v]?.peerDependencies || {} };
    // signals relative to the current version
    if (current && doc.versions[current]) {
      const cm = doc.versions[current], tm = doc.versions[v];
      if (!hasInstallScript(cm) && hasInstallScript(tm)) d.signals.push('gains-install-script');
      if (hasProvenance(cm) && !hasProvenance(tm)) d.signals.push('provenance-downgrade');
      if (cm._npmUser?.trustedPublisher && !tm._npmUser?.trustedPublisher) d.signals.push('trusted-publisher-downgrade');
      const newDeps = Object.keys({ ...tm.dependencies, ...tm.optionalDependencies }).filter(n => !({ ...cm.dependencies, ...cm.optionalDependencies })[n]);
      // same npm scope (publishing restricted to the org) or same maintainers for > 90 days: info; anything else: signal
      const scope = n => n.startsWith('@') ? n.split('/')[0] : null;
      const maint = new Set((tm.maintainers || doc.maintainers || []).map(x => x?.name).filter(Boolean));
      const trusted = [], unexplained = [];
      for (const n of newDeps) {
        if (scope(name) && scope(n) === scope(name)) { trusted.push(`${n}: same scope`); continue; }
        const di = ctx.depInfo?.get(n);
        if (di && di.maintainers.some(m => maint.has(m)) && di.created && Date.parse(time[v]) - Date.parse(di.created) > 90 * 8.64e7) { trusted.push(`${n}: same maintainers`); continue; }
        unexplained.push(n);
      }
      if (unexplained.length) d.signals.push(`new-dependencies(${unexplained.length}: ${unexplained.slice(0, 5).join(',')}${unexplained.length > 5 ? ',…' : ''})`);
      if (trusted.length) d.info.push(`new-dependencies-trusted(${trusted.join(', ')})`);
    }
    // publisher never seen in the previous 10 releases
    const idx = byTime.indexOf(v);
    const prevPubs = new Set(byTime.slice(Math.max(0, idx - 10), idx).map(w => facts.get(w)?.publisher).filter(Boolean));
    // Moving TO trusted publishing (OIDC from CI, with provenance) raises assurance: it is reported as info, not as a signal.
    // A new human account, or a trusted publisher without provenance, stays a signal.
    if (prevPubs.size && !prevPubs.has(f.publisher)) {
      if (String(f.publisher).startsWith('trusted:') && f.provenance) d.info.push(`moved-to-trusted-publishing(${f.publisher})`);
      else d.signals.push(`new-publisher(${f.publisher})`);
    }
    // dormant package suddenly releasing (account-takeover pattern, e.g. `is`): a signal only together with another
    // change of the same release (publisher, dependencies, install script, provenance); alone, mature libraries trigger
    // it all the time -> info.
    const prev = byTime[idx - 1];
    if (prev && (Date.parse(time[v]) - Date.parse(time[prev])) / 8.64e7 > DORMANT_D) {
      const s = `dormant-revival(${prev} -> ${v}: ${((Date.parse(time[v]) - Date.parse(time[prev])) / 8.64e7).toFixed(0)}d gap)`;
      if (d.signals.length) d.signals.push(s); else d.info.push(s);
    }
    return d;
  };
  out.inRange = describe(inRange);
  out.latestEligible = describe(global);
  // ---- targets honouring the signal rule: a signal is carried by the version where it appears AND every later one,
  // so the target is the highest eligible version BELOW the first signalled version (stable versions > current, upward).
  // compat = what a caret range allows (same major; same minor for 0.x; same patch for 0.0.x) = lots A/B.
  const compat = v => {
    if (!current) return false;
    const a = sv.parse(current), b = sv.parse(v);
    if (a.major !== b.major) return false;
    if (a.major > 0) return true;
    if (a.minor !== b.minor) return false;
    return a.minor > 0 ? true : a.patch === b.patch;
  };
  const above = [...ordered].reverse().filter(v => !sv.isPrerelease(v) && (!current || sv.gt(v, current)));
  // near-removed-version marks ONE release made during an incident (e.g. chalk 5.6.2 right after the malicious 5.6.1):
  // that version is skipped, but it does not hold back every later release like a persistent change does.
  const LOCAL = /^near-removed-version/;
  const firstSignal = list => { for (const v of list) { const sg = describe(v).signals.filter(x => !LOCAL.test(x)); if (sg.length) return { version: v, signals: sg }; } return null; };
  const below = (list, fsig) => list.filter(v => (!fsig || sv.gt(fsig.version, v)) && !describe(v).signals.some(x => LOCAL.test(x)));
  const fsC = current ? firstSignal(above.filter(compat)) : null;
  const fsG = firstSignal(above);
  if (current) {
    const cList = ordered.filter(compat);
    out.sameMajor = describe(pickFrom(cList));
    out.sameMajorSafe = describe(pickFrom(below(cList, fsC)));
    out.firstSignalSameMajor = fsC;
  }
  out.latestEligibleSafe = describe(pickFrom(below(ordered, fsG)));
  out.firstSignal = fsG;
  // ready-to-use targets: minor = lots A/B, major = lot D (null = nothing to do on that line)
  const upTo = d => d && current && sv.gt(d.version, current) ? d.version : null;
  const held = [];
  if (fsC && out.sameMajor && upTo(out.sameMajor) && out.sameMajor.version !== out.sameMajorSafe?.version) held.push({ line: 'same-major', at: fsC.version, signals: fsC.signals, wouldBe: out.sameMajor.version, kept: upTo(out.sameMajorSafe) ?? current });
  if (fsG && out.latestEligible && out.latestEligible.version !== out.latestEligibleSafe?.version && !compat(out.latestEligible.version)) held.push({ line: 'major', at: fsG.version, signals: fsG.signals, wouldBe: out.latestEligible.version, kept: out.latestEligibleSafe?.version ?? current });
  const maj = out.latestEligibleSafe;
  out.recommended = {
    minor: upTo(out.sameMajorSafe),
    major: maj && current && !compat(maj.version) && sv.gt(maj.version, current) ? maj.version : null,
    heldBySignal: held,
  };
  // advisories of the current version: smallest fixing version (same major first) and when it becomes eligible
  out.pendingFixes = [];
  for (const a of (current ? out.currentVulns || [] : [])) {
    const adv = advs.find(x => (x.id || x.url?.split('/').pop()) === a.id);
    const fixing = [...ordered].reverse().filter(v => !sv.isPrerelease(v) && sv.gt(v, current) && !safeSat(v, adv.vulnerable_versions));
    const first = fixing.find(v => sv.parse(v).major === sv.parse(current).major) ?? fixing[0];
    const covered = [out.recommended.minor, out.recommended.major].filter(Boolean).find(t => !safeSat(t, adv.vulnerable_versions)) ?? null;
    if (!first) { out.pendingFixes.push({ ...a, fixedIn: null, coveredByPlan: null }); continue; }
    const f = facts.get(first);
    const cooling = f.reasons.some(r => r.startsWith('cooldown'));
    out.pendingFixes.push({ ...a, fixedIn: first, fixedInAge: fmtAge(f.ageHours), blockedBy: f.reasons.filter(r => HARD.test(r)),
      eligibleOn: cooling && f.published ? new Date(Date.parse(f.published) + COOLDOWN_H * 3.6e6).toISOString() : null, coveredByPlan: covered });
  }
  out.newestPublished = newest ? { version: newest, age: fmtAge(facts.get(newest).ageHours), excludedBecause: facts.get(newest).reasons } : null;
  out.lastPublished = lastPublished ? { version: lastPublished, published: time[lastPublished] } : null;
  // what the cooldown & rules removed above the chosen global target
  out.excludedAbove = ordered.filter(v => !global || sv.gt(v, global)).filter(v => !sv.isPrerelease(v)).slice(0, 8).map(v => ({ version: v, age: fmtAge(facts.get(v).ageHours), reasons: facts.get(v).reasons, vulnerable: facts.get(v).vulns.length > 0 }));

  // ---------------- security exception
  // Only if the current version has a high/critical advisory AND no cooldown-eligible version > current fixes it
  // (i.e. has no high/critical advisory). Then accept the OLDEST version > current that is free of high/critical
  // advisories, >= SEC_FLOOR_H old, and passes every non-time rule; prefer the current major.
  const maxSev = Math.max(-1, ...(out.currentVulns || []).map(a => SEV[a.severity] ?? 0));
  const fixes = v => sevOf(v) < SEV.high;
  const hasEligibleClean = ordered.some(v => eligible(v) && fixes(v) && (!current || sv.gt(v, current)));
  const compromised = current && (removed.includes(current) || out.flags.some(f => f.code === 'current-version-malware'));
  if (compromised) out.notes.push('current version is malicious or was taken down: treat every machine/CI that installed it as compromised (rotate tokens/secrets), then move to the target below');
  if (malwareRanges.length && published.length && published.every(v => isMalware(v).length)) {
    out.securityException = { version: null, rule: 'every published version is flagged as malware: remove/replace the dependency' };
  } else if (current && maxSev >= SEV.high && !hasEligibleClean) {
    const soft = /^(cooldown|quick-successor)/; // only the time-based rules are relaxed
    const cands = byTime.filter(v => sv.gt(v, current) && fixes(v) && facts.get(v).ageHours >= SEC_FLOOR_H && facts.get(v).reasons.every(r => !HARD.test(r) || soft.test(r)));
    const sameMajor = cands.filter(v => sv.parse(v).major === sv.parse(current).major);
    const pick = sameMajor[0] ?? null; // never cross a major through the exception (a major goes through lot D and its own full gate)
    if (!pick && cands.length) out.notes.push(`security fix exists only in another major (${cands[0]}): handle as a major upgrade (lot D), not as a cooldown exception`);
    out.securityException = pick
      ? { ...describe(pick), rule: `current has ${Object.keys(SEV)[maxSev]} advisory; no version free of high/critical advisories is older than ${COOLDOWN_H / 24}d; oldest such version >= ${SEC_FLOOR_H}h chosen`, requiresHumanReview: true }
      : { version: null, rule: `no version free of high/critical advisories is >= ${SEC_FLOOR_H}h old — wait, or mitigate (override to a patched backport, remove the dependency)` };
  }

  // flags at package level
  if (out.packageDeprecated) out.flags.push({ level: 'warn', code: 'package-deprecated', detail: doc.versions[ordered[0]]?.deprecated });
  if (removed.length) out.flags.push({ level: 'info', code: 'has-removed-versions', detail: removed.map(v => `${v}@${time[v]}`).join(' ') });
  if (!inRange && inRangeAll.length) out.notes.push('no eligible version inside the declared range');
  out.severity = out.flags.some(f => f.level === 'critical') ? 'critical' : (out.currentVulns?.some(a => SEV[a.severity] >= SEV.high) ? 'high' : 'ok');
  return out;
}

// ------------------------------------------------------------------ main
if (!existsSync(pkgJsonPath)) {
  console.error(`pick-versions: ${pkgJsonPath} not found\nusage: node pick-versions.mjs <package.json> [--lockfile <file>] [--cooldown-days N] [--now ISO] [--registry URL] [--format json|md|both] [--json-out f] [--md-out f]`);
  process.exit(1);
}
const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
const lockPath = opt('lockfile', null);
const lock = lockPath ? readLockfile(lockPath) : null;
const deps = [];
for (const [type, field] of [['prod', 'dependencies'], ['dev', 'devDependencies'], ['optional', 'optionalDependencies']]) {
  if (!TYPES.includes(type)) continue;
  for (const [name, spec] of Object.entries(pkg[field] || {})) deps.push({ name, spec, type });
}
const pkgDir = dirname(resolve(pkgJsonPath));
const runtime = NODE_MAJOR != null ? { major: NODE_MAJOR, sources: [{ from: '--node-major' }] } : nodeRuntime(pkgDir);
const isGit = (() => { try { execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: pkgDir, stdio: 'ignore' }); return true; } catch { return false; } })();
// metadata of dependencies added by candidate versions (for the new-dependencies refinement), shared across packages
const depInfoCache = new Map();
async function depInfo(n) {
  if (!depInfoCache.has(n)) depInfoCache.set(n, getJson(packumentUrl(n), { headers: { accept: 'application/json' } }).then(d => d ? { created: d.time?.created ?? null, maintainers: (d.maintainers || []).map(m => m.name) } : null).catch(() => null));
  return depInfoCache.get(n);
}
const results = await pool(deps, 8, async ({ name, spec, type }) => {
  let realName = name, realSpec = spec;
  const alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(spec);
  if (alias) { realName = alias[1]; realSpec = alias[2]; }
  try { sv.parseRange(realSpec); } catch (e) { return { name, type, spec, skipped: `non-registry or unsupported spec (${e.message}) — review manually` }; }
  let current = lock?.direct[name]?.version ?? null;
  if (!current) { const p = join(dirname(resolve(pkgJsonPath)), 'node_modules', name, 'package.json'); if (existsSync(p)) current = JSON.parse(readFileSync(p, 'utf8')).version; }
  if (current && !sv.valid(current)) current = null;
  if (!current && sv.valid(realSpec.replace(/^=/, ''))) current = realSpec.replace(/^=/, ''); // exact pin = current
  const doc = await packument(realName);
  // include `current` even if it vanished from versions{} (removed malware must still be matched by advisories)
  const vers = doc ? [...new Set([...Object.keys(doc.versions), ...(current ? [current] : [])])] : [];
  const advs = flag('no-advisories') || !doc ? [] : await advisories(realName, vers);
  let repoAdv = null;
  if (flag('repo-advisories') && doc) {
    repoAdv = repoAdvisories(doc, realName);
    const known = new Set(advs.map(a => a.url?.split('/').pop()));
    for (const a of repoAdv.list) if (!known.has(a.id)) advs.push(a);
    if (repoAdv.error) console.error(`repo advisories not read for ${realName} (${repoAdv.repo}): ${repoAdv.error}`);
  }
  const mal = flag('malware-check') ? malwareAdvisories(realName) : null;
  if (flag('malware-check') && mal === null) { console.error(`malware check FAILED for ${realName} (gh missing/unauthenticated?): refusing to report it as clean`); process.exitCode = 1; }
  // new dependencies introduced by any version above the current one: fetch their owners once
  const depMap = new Map();
  if (doc && current && doc.versions[current]) {
    const cd = { ...doc.versions[current].dependencies, ...doc.versions[current].optionalDependencies };
    const names = new Set();
    for (const [v, m] of Object.entries(doc.versions)) if (sv.valid(v) && sv.gt(v, current)) for (const n of Object.keys({ ...m.dependencies, ...m.optionalDependencies })) if (!cd[n]) names.add(n);
    for (const n of names) { const i = await depInfo(n); if (i) depMap.set(n, i); }
  }
  // never ABOVE the runtime major — but a current major already above it may still get its patches/minors (no silent downgrade)
  const capMajor = realName === '@types/node' && runtime ? Math.max(runtime.major, sv.parse(current || '0.0.0')?.major ?? 0) : null;
  const r = analyse(realName, realSpec, current, doc, advs, mal, { depInfo: depMap, capMajor });
  if (capMajor != null) {
    r.notes.push(`@types/node capped to major ${capMajor} (Node runtime ${runtime.major}: ${[...new Set(runtime.sources.map(s => s.from))].join(', ')})`);
    if (current && sv.parse(current)?.major > runtime.major) {
      r.notes.push(`current @types/node ${current} is ABOVE the runtime (node ${runtime.major}): types describe APIs the runtime lacks — consider @types/node@${runtime.major} (human decision, never a silent downgrade)`);
      r.flags.push({ level: 'warn', code: 'types-above-runtime', detail: `@types/node ${current} vs node ${runtime.major}` });
    }
  }
  // exact pin: who introduced it, and why (commit subject)
  let pinned = null;
  if (sv.valid(spec.replace(/^=/, '')) && isGit) {
    try {
      const log = execFileSync('git', ['log', `-S"${name}": "${spec}"`, '--format=%h|%ad|%an|%s', '--date=short', '-1', '--', basename(pkgJsonPath)], { cwd: pkgDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const [sha, date, author, ...subject] = log.split('|');
      pinned = { spec, introducedBy: log ? { sha, date, author, subject: subject.join('|') } : null };
    } catch { pinned = { spec, introducedBy: null }; }
  } else if (sv.valid(spec.replace(/^=/, ''))) pinned = { spec, introducedBy: null };
  return { ...r, name, alias: alias ? realName : undefined, type, pinned, currentSource: lock?.direct[name] ? 'lockfile' : current ? 'node_modules-or-exact-spec' : 'none', malwareCheck: mal ? 'done' : 'skipped', repoAdvisories: repoAdv ? (repoAdv.error ? 'failed' : repoAdv.repo ? `read (${repoAdv.repo})` : 'no GitHub repository') : 'skipped' };
});

const report = { generatedAt: new Date(NOW).toISOString(), registry: REGISTRY, policy: { cooldownDays: COOLDOWN_H / 24, securityFloorHours: SEC_FLOOR_H, quickSuccessorHours: QUICK_H, dormantDays: DORMANT_D }, lockfile: lockPath, nodeRuntime: runtime, repoAdvisories: flag('repo-advisories'), results };

function md(r) {
  const pend = r.results.flatMap(x => (x.pendingFixes || []).filter(p => !p.coveredByPlan).map(p => ({ name: x.name, current: x.current, ...p })));
  const pins = r.results.filter(x => x.pinned);
  const L = [`# pick-versions — ${r.generatedAt}`, '', `policy: cooldown ${r.policy.cooldownDays}d · security floor ${r.policy.securityFloorHours}h · quick-successor ${r.policy.quickSuccessorHours}h${r.nodeRuntime ? ` · node runtime ${r.nodeRuntime.major} (${[...new Set(r.nodeRuntime.sources.map(s => `${s.from}: ${s.major ?? s.value}`))].join(', ')})` : ''}${r.repoAdvisories ? ' · repository advisories read' : ''}`, '',
    ...(pend.length ? ['## Advisories NOT fixed by this plan (put at the top of the report)', '', '| package | current | advisory | severity | source | fixed in | eligible on |', '|---|---|---|---|---|---|---|',
      ...pend.map(p => `| ${p.name} | ${p.current} | ${p.id} ${p.title ? '— ' + String(p.title).slice(0, 80) : ''} | ${p.severity} | ${p.source} | ${p.fixedIn ? `${p.fixedIn} (${p.fixedInAge})` : 'no fix published'} | ${p.eligibleOn ? p.eligibleOn.slice(0, 16).replace('T', ' ') + ' UTC' : p.fixedIn ? (p.blockedBy?.length ? p.blockedBy.join(' ') : 'eligible') : '—'} |`), ''] : []),
    ...(pins.length ? ['## Exact pins (intentional? — see the commit that introduced them)', '', ...pins.map(x => `- ${x.name} \`${x.pinned.spec}\` — ${x.pinned.introducedBy ? `${x.pinned.introducedBy.sha} ${x.pinned.introducedBy.date} ${x.pinned.introducedBy.author}: "${x.pinned.introducedBy.subject}"` : 'origin unknown (no git history)'}${x.recommended?.minor ? ` · would go to ${x.recommended.minor}` : ''}`), ''] : []),
    '| package | type | spec | current | **minor (lot A/B)** | **major (lot D)** | held by a signal | latest eligible ignoring signals | excluded above target (why) | flags |', '|---|---|---|---|---|---|---|---|---|---|'];
  for (const x of r.results) {
    if (x.skipped || x.error) { L.push(`| ${x.name} | ${x.type} | \`${x.spec}\` | ${x.current ?? ''} | — | — | — | — | — | ${x.skipped || x.error} |`); continue; }
    const t = d => d ? `${d.version} (${d.kind}, ${d.age})${d.vulnerable.length ? ' ⚠vuln' : ''}` : '—';
    const sig = [...(x.flags || []).map(f => `**${f.level}** ${f.code}`), ...(x.currentVulns || []).map(a => `current vuln ${a.severity} ${a.id}`)];
    const held = (x.recommended?.heldBySignal || []).map(h => `${h.line}: ${h.wouldBe} → kept ${h.kept} (signal from ${h.at}: ${h.signals.join(', ')})`).join('<br>');
    if (x.securityException) sig.push(`SECURITY EXCEPTION → ${x.securityException.version ?? 'none'} (${x.securityException.rule})`);
    L.push(`| ${x.name}${x.alias ? ` (npm:${x.alias})` : ''} | ${x.type} | \`${x.spec}\` | ${x.current ?? '?'} | ${x.recommended?.minor ?? '—'} | ${x.recommended?.major ?? '—'} | ${held || '—'} | ${t(x.latestEligible)} | ${(x.excludedAbove || []).filter(e => e.reasons.length).slice(0, 3).map(e => `${e.version} (${e.age}): ${e.reasons.join(' ')}`).join('<br>') || (x.newestPublished ? `${x.newestPublished.version} = target` : '')} | ${sig.join('<br>')} |`);
  }
  return L.join('\n') + '\n';
}
const json = JSON.stringify(report, null, 2);
if (opt('json-out')) writeFileSync(opt('json-out'), json);
if (opt('md-out')) writeFileSync(opt('md-out'), md(report));
if (FORMAT === 'json' || (FORMAT === 'both' && !opt('json-out'))) process.stdout.write(json + '\n');
if (FORMAT === 'md') process.stdout.write(md(report));
// a critical finding wins; otherwise keep the failure set above (a malware check that could not run is not "clean")
if (results.some(x => x.severity === 'critical')) process.exitCode = 3;
else if (process.exitCode !== 1) process.exitCode = 0;
