#!/usr/bin/env node
// plan-lots.mjs — turn pick-versions output into lots A (prod minor/patch), B (dev minor/patch), Blint (dev lint/format
// tools minor/patch) and D (majors, grouped). Also: exact pins left alone (pinned), predicted peer conflicts (peerBlocked),
// advisories this plan does not fix (pendingFixes — put them at the top of the report).
//
// usage: node plan-lots.mjs <pick.json> [--no-major] [--pm npm|pnpm] [--registry URL] [--json-out plan.json] [--md-out plan.md]
//
// Grouping (a group is attempted, committed or abandoned as one unit):
//   - monoversioned family: same scope (or "x" with "@x/*") AND same current version (e.g. @prisma/client + @prisma/adapter-pg,
//     @babel/*). Members are ALIGNED on one version that exists for all of them and is <= every member's own safe target
//     (so a signal on one member holds the whole family back). Applies to A/B and D.
//   - lot D only: "x" with "@types/x"; packages linked by peerDependencies of their target versions (react + react-dom).
// Lot D order: groups made only of devDependencies first, then the others; inside each, fewer members first.
// Exit 0; 1 if the registry cannot be read (network / HTTP error: never taken for "no versions"); 2 on usage error.
// Nothing here decides eligibility: pick-versions already applied cooldown, advisories and the signal rule.
import { readFileSync, writeFileSync } from 'node:fs';
import * as sv from './semver-mini.mjs';
import { parseArgs } from './lib/args.mjs';
import { LINT_TOOLS } from './pm-lib.mjs';
import { fetchPackument, registryArg } from './lib/registry.mjs';

const { opt, flag, positionals } = parseArgs(process.argv.slice(2), { values: ['registry', 'pm', 'json-out', 'md-out'], flags: ['no-major'] });
const pickPath = positionals[0];
if (!pickPath) { console.error('usage: plan-lots.mjs <pick.json>'); process.exit(2); }
const REGISTRY = registryArg(opt('registry'));
const pick = JSON.parse(readFileSync(pickPath, 'utf8'));
const res = pick.results.filter(r => !r.skipped && !r.error && r.current);

const scopeOf = n => n.startsWith('@') ? n.split('/')[0].slice(1) : n;
const familyKey = r => `${scopeOf(r.alias || r.name)}@${r.current}`;
const docCache = new Map();
async function docOf(name) {
  if (!docCache.has(name)) {
    // 404 -> no versions; a network or HTTP error stops the run: a lot planned without the registry would be wrong
    let doc;
    try { doc = await fetchPackument(REGISTRY, name, { abbreviated: true }); }
    catch (e) { console.error(`plan-lots: cannot read ${name} from ${REGISTRY}: ${e.message}`); process.exit(1); }
    docCache.set(name, doc || { versions: {} });
  }
  return docCache.get(name);
}
async function versionsOf(name) { return Object.keys((await docOf(name)).versions || {}); }
async function peersOf(name, version) { return (await docOf(name)).versions?.[version]?.peerDependencies || {}; }
const PM = opt('pm') || (/pnpm-lock\.yaml$/.test(pick.lockfile || '') ? 'pnpm' : 'npm');
// highest version present for every member and <= every member's own target
async function align(members, key) {
  const caps = members.map(m => m[key]).filter(Boolean);
  if (caps.length < members.length) return null; // one member has no target on this line -> family stays
  const cap = sv.rsort(caps).at(-1);
  const lists = await Promise.all(members.map(m => versionsOf(m.alias || m.name)));
  const common = lists[0].filter(v => lists.every(l => l.includes(v)) && !sv.isPrerelease(v) && !sv.gt(v, cap) && members.every(m => sv.gt(v, m.current)));
  return sv.rsort(common)[0] ?? null;
}

// ---- families (A/B alignment and D grouping)
const fam = new Map();
for (const r of res) { const k = familyKey(r); fam.set(k, [...(fam.get(k) || []), r]); }
// same scope + same current version is only a hint: keep the family only if the members publish the same versions
// (their 10 highest stable versions are identical), not if they merely coincide today (independently versioned monorepo).
for (const [k, members] of [...fam]) {
  if (members.length < 2) continue;
  const lists = await Promise.all(members.map(m => versionsOf(m.alias || m.name)));
  const top = l => sv.rsort(l.filter(v => sv.valid(v) && !sv.isPrerelease(v))).slice(0, 10).join(',');
  const keep = members.filter((m, i) => top(lists[i]) === top(lists[0]));
  if (keep.length < 2) { fam.delete(k); for (const m of members) fam.set(k + '#' + m.name, [m]); }
  else { fam.set(k, keep); for (const m of members.filter(m => !keep.includes(m))) fam.set(k + '#' + m.name, [m]); }
}
const notes = [];
const minorTarget = new Map(), majorTarget = new Map();
for (const r of res) { if (r.recommended?.minor) minorTarget.set(r.name, r.recommended.minor); if (r.recommended?.major) majorTarget.set(r.name, r.recommended.major); }
for (const [k, members] of fam) {
  if (members.length < 2) continue;
  const m = members.map(r => ({ name: r.name, alias: r.alias, current: r.current, minor: minorTarget.get(r.name) ?? null, major: majorTarget.get(r.name) ?? null }));
  if (m.some(x => x.minor)) {
    const a = await align(m, 'minor');
    for (const x of m) { if (a) minorTarget.set(x.name, a); else minorTarget.delete(x.name); }
    notes.push(`family ${k} (${m.map(x => x.name).join(', ')}): minor aligned on ${a ?? 'nothing (no common eligible version) — family kept as is'}${m.some(x => x.minor !== a) ? ` (own targets: ${m.map(x => `${x.name} ${x.minor ?? '—'}`).join(', ')})` : ''}`);
  }
  if (m.some(x => x.major)) {
    const a = await align(m, 'major');
    for (const x of m) { if (a) majorTarget.set(x.name, a); else majorTarget.delete(x.name); }
    notes.push(`family ${k}: major aligned on ${a ?? 'nothing — family major not attempted'}`);
  }
}

const entry = (r, to) => ({ name: r.name, type: r.type, from: r.current, to, kind: sv.diffKind(r.current, to), spec: r.spec });
// exact pins ("1.2.3") are often intentional (a workaround, a version forced for a vulnerability): they are not moved by
// lots A/B unless the CURRENT version has an advisory; they are listed with the commit that introduced them.
const pinned = [];
const A = [], B = [], Blint = [];
for (const r of res) {
  const t = minorTarget.get(r.name);
  if (!t || !sv.gt(t, r.current)) continue;
  if (r.pinned && !(r.currentVulns || []).length) { pinned.push({ name: r.name, spec: r.pinned.spec, wouldBe: t, introducedBy: r.pinned.introducedBy }); minorTarget.delete(r.name); continue; }
  // lint / format tools apart (lot "Blint"): a new rule or formatting change fails the lint step of the gate without any
  // runtime meaning; isolating them keeps lot B committable and makes the bisection obvious.
  (r.type === 'prod' || r.type === 'optional' ? A : LINT_TOOLS.test(r.name) ? Blint : B).push(entry(r, t));
}
for (const r of res) if (r.pinned && majorTarget.get(r.name) && !minorTarget.get(r.name) && !pinned.some(p => p.name === r.name) && !(r.currentVulns || []).length)
  pinned.push({ name: r.name, spec: r.pinned.spec, wouldBe: majorTarget.get(r.name), introducedBy: r.pinned.introducedBy, major: true });

// ---- peer conflicts predicted from the registry manifests (the npm lockfile does not record peerDependencies).
// After the plan, every direct dependency X has a version v(X) (target or current). A conflict is a peer range of one
// direct dependency (at its version after the plan) that the version after the plan of another direct dependency does
// not satisfy. npm (strict peers) fails with ERESOLVE: the entry is NOT attempted in A/B (listed in peerBlocked with the
// cause); pnpm only warns: the entry stays, flagged. Lot D: the conflicting packages are grouped (see below).
const after = new Map(res.map(r => [r.name, r.current]));
for (const e of [...A, ...B, ...Blint]) after.set(e.name, e.to);
const realName = r => r.alias || r.name;
async function conflictsFor(versionOf) {
  const out = [];
  for (const r of res) {
    const v = versionOf.get(r.name); if (!v) continue;
    const peers = await peersOf(realName(r), v);
    for (const [p, range] of Object.entries(peers)) {
      const pv = versionOf.get(p); if (!pv) continue; // peer not a direct dependency: npm resolves it itself
      const ok = !sv.validRange(range) || sv.satisfies(pv, range, { includePrerelease: true });   // npm:/workspace:/url peers: not checked
      if (!ok) out.push({ from: r.name, fromVersion: v, peer: p, range, peerVersion: pv });
    }
  }
  return out;
}
const peerBlocked = [];
const ckey = c => `${c.from}>${c.peer}`;
const baseConflicts = new Set((await conflictsFor(new Map(res.map(r => [r.name, r.current])))).map(ckey)); // already there before the plan
for (let pass = 0; pass < 5; pass++) {
  const conflicts = (await conflictsFor(after)).filter(c => !baseConflicts.has(ckey(c)));
  if (!conflicts.length) break;
  let changed = false;
  for (const c of conflicts) {
    // the planned side(s) of the conflict: revert it to its current version (npm) or flag it (pnpm)
    for (const name of [c.from, c.peer]) {
      for (const list of [A, B, Blint]) {
        const i = list.findIndex(e => e.name === name); if (i < 0) continue;
        const why = `${c.from}@${c.fromVersion} wants ${c.peer} ${c.range}, would have ${c.peerVersion}`;
        if (PM === 'pnpm') { (list[i].peerWarnings ||= []).includes(why) || list[i].peerWarnings.push(why); continue; }
        peerBlocked.push({ ...list[i], blockedBy: why });
        after.set(name, list[i].from); list.splice(i, 1); minorTarget.delete(name); changed = true;
      }
    }
  }
  if (!changed) break;
}

// ---- lot D groups (union-find)
const D = [];
if (!flag('no-major')) {
  const cand = res.filter(r => majorTarget.get(r.name) && !pinned.some(p => p.name === r.name));
  const parent = new Map(cand.map(r => [r.name, r.name]));
  const find = x => parent.get(x) === x ? x : find(parent.get(x));
  const union = (a, b, why) => { if (!parent.has(a) || !parent.has(b)) return; const ra = find(a), rb = find(b); if (ra !== rb) { parent.set(ra, rb); reasons.push(`${a} + ${b}: ${why}`); } };
  const reasons = [];
  for (const r of cand) {
    if (r.name.startsWith('@types/')) { const base = r.name.slice(7).replace(/^(.+)__(.+)$/, '@$1/$2'); union(r.name, base, 'types'); }
    const peers = r.latestEligibleSafe?.version === majorTarget.get(r.name) ? r.latestEligibleSafe.peerDependencies || [] : [];
    for (const p of peers) union(r.name, p, 'peerDependency');
  }
  for (const members of fam.values()) for (let i = 1; i < members.length; i++) union(members[0].name, members[i].name, 'monoversioned family');
  // a major that breaks a peer range of another major candidate (tool vN+1 vs a plugin wanting ^N) goes with it
  for (const r of cand) {
    const vmap = new Map(after); vmap.set(r.name, majorTarget.get(r.name));
    for (const c of (await conflictsFor(vmap)).filter(c => !baseConflicts.has(ckey(c)))) {
      const other = c.from === r.name ? c.peer : c.from;
      if (other !== r.name) union(r.name, other, `peer conflict (${c.from} wants ${c.peer} ${c.range})`);
    }
  }
  const groups = new Map();
  for (const r of cand) { const k = find(r.name); groups.set(k, [...(groups.get(k) || []), r]); }
  for (const g of groups.values()) {
    const members = g.map(r => entry(r, majorTarget.get(r.name)));
    const vmap = new Map(after); for (const m of members) vmap.set(m.name, m.to);
    const conflicts = (await conflictsFor(vmap)).filter(c => !baseConflicts.has(ckey(c)) && (g.some(r => r.name === c.from) || g.some(r => r.name === c.peer)))
      .map(c => `${c.from}@${c.fromVersion} wants ${c.peer} ${c.range}, would have ${c.peerVersion}`);
    const grp = { id: g.map(r => r.name).sort()[0].replace(/^@/, '').replace(/[^\w.-]+/g, '-'), members, devOnly: g.every(r => r.type === 'dev'),
      why: reasons.filter(x => g.some(r => x.startsWith(r.name + ' +'))) };
    if (conflicts.length && PM === 'npm') peerBlocked.push({ group: grp.id, members, blockedBy: conflicts.join('; ') });
    else D.push(conflicts.length ? { ...grp, peerWarnings: conflicts } : grp);
  }
  D.sort((a, b) => (b.devOnly - a.devOnly) || (a.members.length - b.members.length) || a.id.localeCompare(b.id));
}

// ---- held back (for the report's "à examiner")
const held = res.flatMap(r => (r.recommended?.heldBySignal || []).filter((h, i, a) => a.findIndex(x => x.at === h.at) === i)
  .map(h => ({ name: r.name, ...h, kept: h.line === 'same-major' ? (minorTarget.get(r.name) ?? r.current) : (majorTarget.get(r.name) ?? minorTarget.get(r.name) ?? r.current) })));
const noMajor = flag('no-major') ? res.filter(r => r.recommended?.major).map(r => ({ name: r.name, from: r.current, to: r.recommended.major })) : [];

// advisories of the current versions that this plan does NOT fix (fix under cooldown, or held): top of the report
const pendingFixes = res.flatMap(r => (r.pendingFixes || []).map(p => {
  const planned = minorTarget.get(r.name) || majorTarget.get(r.name);
  const fixedByPlan = !!planned && !!p.range && sv.validRange(p.range) && !sv.satisfies(planned, p.range, { includePrerelease: true });
  return { name: r.name, current: r.current, ...p, fixedByPlan };
}).filter(p => !p.fixedByPlan && !p.coveredByPlan));
const plan = { generatedAt: new Date().toISOString(), cooldownDays: pick.policy?.cooldownDays, pm: PM, A, B, Blint, D, held, pinned, peerBlocked, pendingFixes, notMajorBecauseNoMajorFlag: noMajor, notes };
if (opt('json-out')) writeFileSync(opt('json-out'), JSON.stringify(plan, null, 2));
const L = [`# Plan (${plan.generatedAt}, cooldown ${plan.cooldownDays} j, ${PM})`, ''];
if (pendingFixes.length) L.push('## ⚠ Failles NON corrigées par ce plan', '', ...pendingFixes.map(p => `- ${p.name} ${p.current} : ${p.severity} ${p.id}${p.title ? ` « ${p.title} »` : ''} (${p.source || 'registry'}) — ${p.fixedIn ? `corrigé en ${p.fixedIn} (${p.fixedInAge}), bloqué : ${(p.blockedBy || []).join(', ') || '?'}${p.eligibleOn ? `, éligible le ${p.eligibleOn.slice(0, 16).replace('T', ' ')} UTC` : ''}` : 'aucune version corrigée publiée'}`), '');
const fmt = e => `- ${e.name} ${e.from} → ${e.to} (${e.kind})${e.peerWarnings ? ` ⚠ peers : ${e.peerWarnings.join('; ')}` : ''}`;
for (const [k, list, title] of [['A', A, 'prod, mineures/patchs'], ['B', B, 'dev, mineures/patchs'], ['Blint', Blint, 'outils de lint/format, mineures/patchs (--kind B --group Blint)']]) {
  L.push(`## Lot ${k} — ${title} (${list.length})`, '', ...list.map(fmt), '');
}
L.push(`## Lot D — majeures (${D.length} groupe(s), dans l'ordre d'essai)`, '');
for (const g of D) L.push(`- **${g.id}**${g.devOnly ? ' (dev)' : ''} : ${g.members.map(m => `${m.name} ${m.from} → ${m.to}`).join(', ')}${g.why.length ? ` — liés : ${g.why.join('; ')}` : ''}${g.peerWarnings ? ` ⚠ peers : ${g.peerWarnings.join('; ')}` : ''}`);
if (peerBlocked.length) L.push('', `## Non tentés : conflit de peerDependencies prévisible (${PM} échouerait en ERESOLVE)`, '', ...peerBlocked.map(e => e.group ? `- groupe **${e.group}** (${e.members.map(m => `${m.name} → ${m.to}`).join(', ')}) : ${e.blockedBy}` : `- ${e.name} ${e.from} → ${e.to} : ${e.blockedBy}`));
if (pinned.length) L.push('', '## Épinglages exacts non bougés (intentionnels ? voir le commit)', '', ...pinned.map(p => `- ${p.name} \`${p.spec}\` → ${p.wouldBe} possible${p.major ? ' (majeure)' : ''} — ${p.introducedBy ? `${p.introducedBy.sha} ${p.introducedBy.date} « ${p.introducedBy.subject} »` : 'origine inconnue'}`));
if (noMajor.length) L.push('', `Non tentées (--no-major) : ${noMajor.map(m => `${m.name} ${m.from} → ${m.to}`).join(', ')}`);
if (held.length) L.push('', '## Retenus par un signal (à examiner)', '', ...held.map(h => `- ${h.name} : ${h.wouldBe} possible, ${h.kept} retenu (signal à partir de ${h.at} : ${h.signals.join(', ')})`));
if (notes.length) L.push('', '## Familles', '', ...notes.map(n => `- ${n}`));
const md = L.join('\n') + '\n';
if (opt('md-out')) writeFileSync(opt('md-out'), md); else process.stdout.write(md);
