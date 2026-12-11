#!/usr/bin/env node
// prune-overrides.mjs — decide, by measurement, which dependency overrides are no longer needed.
//
// Usage:
//   node prune-overrides.mjs [--dir <project>] [--pm npm|pnpm] [--dry-run | --apply]
//                            [--keep-lockfile] [--min-release-age-days <N>] [--report <file.json>]
//
// Algorithm (greedy, cumulative, every decision measured):
//   0. original audit = audit of the project's lockfile as-is.
//   1. baseline       = relock (lockfile-only, no node_modules) with ALL overrides, then lockfile graph + audit.
//   2. for each override leaf (declaration order), with already-accepted removals still applied:
//        remove it, relock, then measure
//          (a) every instance of the targeted package (respecting selector `name@range` and parent chain
//              `a>b` / npm nested objects) must still satisfy the override's value range;
//          (b) the audit must not contain any finding (GHSA|package|version) absent from the baseline.
//        removable <=> relock OK && (a) && (b). Otherwise kept, with the measured reason.
//      Overrides whose value is not a semver range (npm:/file:/git/"-"/dist-tag/unresolvable $ref|catalog:)
//      are "unmeasurable" and always kept.
//   3. --apply: write the accepted removals, relock KEEPING the existing lockfile (minimal diff), audit again
//      and roll back if any finding appears that the original audit did not contain.
// By default trials relock from scratch (lockfile deleted in both baseline and trials): with the lockfile kept,
// npm/pnpm keep a previously forced version whenever it still satisfies the parent's range, which hides
// the effect of removing a "compat downgrade" override (measured, see references/findings.md). --keep-lockfile opts out.
// The project files touched by trials are snapshotted and restored (also on Ctrl-C).
import fs from 'node:fs';
import path from 'node:path';
import { detectPM, findInstances, loadGraph, lockName, parseYaml, run, satisfies, validRange, yamlKeyOf } from './pm-lib.mjs';
import { auditProject, findingKey } from './audit-normalize.mjs';
import { formatOf, stringifyPackageJson } from './lib/package-json.mjs';
import { parseArgs, COOLDOWN } from './lib/args.mjs';

// an unknown option (a misspelt --aply, --keep-lockfil) or one left without its value: usage error, exit 2
const args = parseArgs(process.argv.slice(2), { values: ['dir', 'pm', 'min-release-age-days', 'report'], flags: ['apply', 'dry-run', 'keep-lockfile'] });
if (args.positionals.length) { console.error(`unexpected argument(s): ${args.positionals.join(' ')}`); process.exit(2); }
if (args.flag('apply') && args.flag('dry-run')) { console.error('--apply and --dry-run exclude each other'); process.exit(2); }
const opt = (n) => args.opt(n.replace(/^--/, ''), undefined);
const dir = path.resolve(opt('--dir') || '.');
const apply = args.flag('apply');
const fresh = !args.flag('keep-lockfile');
// the cooldown, in whole days like every --cooldown-days (a bad value is a usage error, never "no cooldown")
const ageDays = args.num('min-release-age-days', undefined, COOLDOWN);
const log = (...m) => process.stderr.write(m.join(' ') + '\n');

const det = detectPM(dir);
const pm = opt('--pm') || det.pm;
if (pm !== 'npm' && pm !== 'pnpm') { log(`unsupported package manager: ${pm} (yarn resolutions: not implemented/verified)`); process.exit(2); }
const LOCK = lockName(pm, dir);
const FILES = pm === 'npm' ? ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'] : ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
const P = (f) => path.join(dir, f);

// ------------------------------------------------------------ snapshot / restore
const snap = new Map(FILES.map((f) => [f, fs.existsSync(P(f)) ? fs.readFileSync(P(f)) : null]));
function restore() {
  for (const [f, buf] of snap) { if (buf === null) fs.rmSync(P(f), { force: true }); else fs.writeFileSync(P(f), buf); }
}
let restoreOnExit = true;
process.on('SIGINT', () => { if (restoreOnExit) restore(); process.exit(130); });
process.on('SIGTERM', () => { if (restoreOnExit) restore(); process.exit(143); });
process.on('exit', () => { if (restoreOnExit) { try { restore(); } catch {} } }); // crash / uncaught error

// ------------------------------------------------------------ enumerate overrides
const pkgText = snap.get('package.json').toString('utf8');
const pkg = JSON.parse(pkgText);
const wsText = pm === 'pnpm' && snap.get('pnpm-workspace.yaml') ? snap.get('pnpm-workspace.yaml').toString('utf8') : '';
const ws = wsText ? parseYaml(wsText) || {} : {};
const parseSel = (s) => { s = s.trim(); const at = s.indexOf('@', 1); return at < 0 ? { name: s } : { name: s.slice(0, at), range: s.slice(at + 1) }; };

const leaves = [];
const inert = [];
if (pm === 'npm') {
  (function walk(obj, keyPath) {
    for (const [k, v] of Object.entries(obj || {})) {
      const kp = [...keyPath, k];
      if (v && typeof v === 'object') { walk(v, kp); continue; }
      const sels = kp.map((x) => (x === '.' ? null : parseSel(x)));
      let targetSel, chain;
      if (k === '.') { targetSel = sels[sels.length - 2]; chain = sels.slice(0, -2); }
      else { targetSel = sels[sels.length - 1]; chain = sels.slice(0, -1); }
      leaves.push({ id: 'overrides' + kp.map((x) => `[${JSON.stringify(x)}]`).join(''), keyPath: kp, target: targetSel.name, selector: targetSel.range, chain, anyDepth: true, value: v });
    }
  })(pkg.overrides, []);
  if (pkg.resolutions) inert.push({ location: 'package.json#resolutions', note: 'yarn field; npm ignores it' });
} else {
  for (const [k, v] of Object.entries(ws.overrides || {})) {
    // '>' separates parent>child, but is also a range operator ('lodash@>=4 <5', 'a@>1>b'): only split on a '>'
    // not preceded by '@', ' ' or '|' and not followed by '='.
    const parts = k.split(/(?<![@ |])>(?!=)/).map(parseSel), t = parts.pop();
    leaves.push({ id: `pnpm-workspace.yaml#overrides[${JSON.stringify(k)}]`, rawKey: k, target: t.name, selector: t.range, chain: parts, anyDepth: false, value: String(v) });
  }
  // measured on pnpm 12.18: these locations are NOT read (see references/findings.md)
  if (pkg.pnpm?.overrides) inert.push({ location: 'package.json#pnpm.overrides', note: 'ignored by pnpm >=11 (warning printed); move to pnpm-workspace.yaml' });
  if (pkg.overrides) inert.push({ location: 'package.json#overrides', note: 'npm field; ignored by pnpm 12 (silently)' });
  if (pkg.resolutions) inert.push({ location: 'package.json#resolutions', note: 'ignored by pnpm 12 (silently)' });
}
function resolveSpec(leaf) {
  let v = leaf.value;
  if (v.startsWith('$')) {
    const ref = v.slice(1);
    v = pkg.dependencies?.[ref] ?? pkg.devDependencies?.[ref] ?? pkg.optionalDependencies?.[ref] ?? pkg.peerDependencies?.[ref];
    if (v === undefined) return { spec: null, why: `$${ref} does not match a root dependency` };
  } else if (v.startsWith('catalog:')) {
    const name = v.slice(8) || 'default';
    v = name === 'default' ? (ws.catalog?.[leaf.target] ?? ws.catalogs?.default?.[leaf.target]) : ws.catalogs?.[name]?.[leaf.target];
    if (v === undefined) return { spec: null, why: `catalog entry not found for ${leaf.value}` };
  }
  if (v === '-') return { spec: null, why: 'removal override ("-"): a policy, not measurable by version' };
  if (!validRange(v)) return { spec: null, why: `value "${v}" is not a semver range (alias/file/git/tag)` };
  return { spec: v };
}

// ------------------------------------------------------------ edits
function removeLeaves(list) {
  if (pm === 'npm') {
    const p = JSON.parse(pkgText);
    for (const l of list) {
      const stack = [p.overrides];
      for (const k of l.keyPath.slice(0, -1)) stack.push(stack[stack.length - 1][k]);
      delete stack[stack.length - 1][l.keyPath[l.keyPath.length - 1]];
      for (let i = stack.length - 1; i > 0; i--) if (Object.keys(stack[i]).length === 0) delete stack[i - 1][l.keyPath[i - 1]];
    }
    if (p.overrides && Object.keys(p.overrides).length === 0) delete p.overrides;
    fs.writeFileSync(P('package.json'), stringifyPackageJson(p, formatOf(pkgText)));
  } else {
    const eol = wsText.includes('\r\n') ? '\r\n' : '\n';
    let lines = wsText.split(/\r?\n/);
    const keys = new Set(list.map((l) => l.rawKey));
    const start = lines.findIndex((l) => /^overrides:\s*(#.*)?$/.test(l));
    if (start < 0) throw new Error('pnpm-workspace.yaml: block-style "overrides:" not found (flow style is not supported)');
    let end = start + 1;
    while (end < lines.length && (lines[end].trim() === '' || lines[end].trim().startsWith('#') || /^\s/.test(lines[end]))) end++;
    const body = lines.slice(start + 1, end), kept = [];
    const ind0 = Math.min(...body.filter((l) => l.trim() && !l.trim().startsWith('#')).map((l) => l.search(/\S/)));
    for (let i = 0; i < body.length; i++) {
      const l = body[i];
      if (l.search(/\S/) === ind0 && keys.has(yamlKeyOf(l.trim()))) { while (i + 1 < body.length && body[i + 1].search(/\S/) > ind0) i++; continue; }
      kept.push(l);
    }
    const hasEntries = kept.some((l) => l.trim() && !l.trim().startsWith('#'));
    lines = [...lines.slice(0, start), ...(hasEntries ? [lines[start], ...kept] : kept.filter((l) => l.trim())), ...lines.slice(end)];
    fs.writeFileSync(P('pnpm-workspace.yaml'), lines.join(eol));
  }
}

// ------------------------------------------------------------ measure
function relock(deleteLock) {
  if (deleteLock) fs.rmSync(P(LOCK), { force: true });
  const args = pm === 'npm'
    ? ['install', '--package-lock-only', '--no-audit', '--no-fund', '--ignore-scripts', ...(ageDays ? [`--min-release-age=${ageDays}`] : [])]
    : ['install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts', ...(ageDays ? [`--config.minimumReleaseAge=${Math.round(ageDays * 1440)}`] : [])];
  const r = run(pm, args, { cwd: dir });
  return { ok: r.code === 0, cmd: `${pm} ${args.join(' ')}`, out: (r.stderr + r.stdout).trim().split('\n').slice(-6).join('\n') };
}
const versionsOf = (graph, leaf) => [...new Set(findInstances(graph, leaf).map((n) => n.version))].sort();

const report = { pm, dir, mode: apply ? 'apply' : 'dry-run', fresh, minReleaseAgeDays: ageDays ? +ageDays : null, detection: det, inertLocations: inert, baseline: null, candidates: [], removed: [], apply: null };
let exitCode = 0;
try {
  log(`[prune-overrides] pm=${pm} overrides=${leaves.length} fresh=${fresh}`);
  const originalFindings = snap.get(LOCK) ? auditProject(dir, pm) : null;

  const b = relock(fresh);
  if (!b.ok) throw new Error(`baseline relock failed: ${b.cmd}\n${b.out}`);
  const baseGraph = loadGraph(pm, dir), baseFindings = auditProject(dir, pm);
  const baseKeys = new Set(baseFindings.map(findingKey));
  report.baseline = { relock: b.cmd, findings: baseFindings.length, keys: [...baseKeys] };

  const removed = [];
  for (const leaf of leaves) {
    const { spec, why } = resolveSpec(leaf);
    const c = { id: leaf.id, target: leaf.target, selector: leaf.selector ?? null, chain: leaf.chain.map((s) => s.name + (s.range ? '@' + s.range : '')), value: leaf.value, spec: spec ?? null, versionsWith: versionsOf(baseGraph, leaf) };
    report.candidates.push(c);
    if (!spec) { c.status = 'unmeasurable'; c.reasons = [why]; continue; }
    restore(); removeLeaves([...removed, leaf]);
    const t = relock(fresh);
    if (!t.ok) { c.status = 'keep'; c.reasons = [`relock without it failed: ${t.out}`]; continue; }
    const g = loadGraph(pm, dir);
    const inst = findInstances(g, leaf);
    c.versionsWithout = [...new Set(inst.map((n) => n.version))].sort();
    c.violations = inst.filter((n) => !satisfies(n.version, spec)).map((n) => `${n.name}@${n.version}`);
    const f = auditProject(dir, pm);
    c.newFindings = f.filter((x) => !baseKeys.has(findingKey(x))).map((x) => `${x.ghsa || x.id} ${x.package}@${x.version} (${x.severity})`);
    c.reasons = [];
    if (c.violations.length) c.reasons.push(`without it, targeted versions leave "${spec}": ${[...new Set(c.violations)].join(', ')}`);
    if (c.newFindings.length) c.reasons.push(`without it, audit gains: ${c.newFindings.join('; ')}`);
    if (!c.reasons.length) c.reasons.push(inst.length ? `all ${inst.length} targeted instance(s) still satisfy "${spec}" and audit gains nothing` : 'no resolved instance matches target/selector/parent chain (dead override); audit gains nothing');
    c.status = c.reasons[0].startsWith('without') ? 'keep' : 'removable';
    if (c.status === 'removable') removed.push(leaf);
  }
  report.removed = removed.map((l) => l.id);
  restore();

  if (apply && removed.length) {
    removeLeaves(removed);
    const r = relock(false); // minimal diff: keep the existing lockfile
    const fin = r.ok ? auditProject(dir, pm) : [];
    const origKeys = new Set((originalFindings || baseFindings).map(findingKey));
    const regressions = fin.filter((x) => !origKeys.has(findingKey(x))).map((x) => `${x.ghsa} ${x.package}@${x.version}`);
    const g = r.ok ? loadGraph(pm, dir) : null;
    const viol = r.ok ? removed.flatMap((l) => findInstances(g, l).filter((n) => !satisfies(n.version, resolveSpec(l).spec)).map((n) => `${l.id}: ${n.name}@${n.version}`)) : [];
    // pnpm (non-strict default cooldown) may silently append minimumReleaseAgeExclude entries: a cooldown bypass.
    let cooldownBypass = [];
    if (pm === 'pnpm' && fs.existsSync(P('pnpm-workspace.yaml'))) {
      const before = new Set(ws.minimumReleaseAgeExclude || []);
      cooldownBypass = ((parseYaml(fs.readFileSync(P('pnpm-workspace.yaml'), 'utf8')) || {}).minimumReleaseAgeExclude || []).filter((x) => !before.has(x));
    }
    report.apply = { relock: r.cmd, ok: r.ok && !regressions.length && !viol.length && !cooldownBypass.length, regressions, violations: viol, cooldownBypass, findingsBefore: originalFindings?.length ?? null, findingsAfter: fin.length };
    if (!report.apply.ok) { restore(); exitCode = 1; report.apply.rolledBack = true; }
  }
  restoreOnExit = false;
} catch (e) {
  restore();
  report.error = e.message; exitCode = 2;
}
const json = JSON.stringify(report, null, 2) + '\n';
if (opt('--report')) fs.writeFileSync(path.resolve(opt('--report')), json);
process.stdout.write(json);
process.exit(exitCode);
