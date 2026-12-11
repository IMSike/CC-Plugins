#!/usr/bin/env node
// cooldown-config.mjs — find every release-age (cooldown) setting a project already declares, so the skill aligns on it.
// usage: node cooldown-config.mjs <repoDir>            (local checkout)
//        node cooldown-config.mjs -R owner/repo        (remote, via `gh api`, default branch)
// Sources: renovate (all config file names + package.json#renovate, `extends` presets resolved for the
// built-in security:minimumReleaseAgeNpm / config:best-practices and for github>owner/repo presets),
// dependabot (.github/dependabot.yml `cooldown`), npm (.npmrc min-release-age / before),
// pnpm (pnpm-workspace.yaml minimumReleaseAge, in MINUTES), yarn berry (.yarnrc.yml npmMinimalAgeGate).
// Output JSON: { sources: [...], strictestDays, recommendation }. strictestDays is in whole days, rounded up, like every
// --cooldown-days; it counts the settings that apply to every npm dependency (not a rule for some packages, not
// dependabot's other ecosystems). A value that cannot be read is listed with days: null and a note, never counted as 0.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const remote = argv[0] === '-R' ? argv[1] : null;
const dir = remote ? null : (argv[0] || '.');
const read = p => {
  if (!remote) return existsSync(join(dir, p)) ? readFileSync(join(dir, p), 'utf8') : null;
  try { return execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${remote}/contents/${p}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, MSYS_NO_PATHCONV: '1' } }); } catch { return null; }
};
// JSON5-lite: comments + trailing commas first (covers renovate.json5 in practice); unquoted keys / single quotes only as a fallback
const json5 = t => {
  const base = t.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s || '').replace(/,(\s*[}\]])/g, '$1');
  try { return JSON.parse(base); } catch { }
  return JSON.parse(base
    .replace(/("(?:[^"\\]|\\.)*")|'((?:[^'\\]|\\.)*)'/g, (m, d, q) => d || JSON.stringify(q))
    .replace(/("(?:[^"\\]|\\.)*")|([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, (m, d, p, k) => d || `${p}"${k}":`)
    .replace(/,(\s*[}\]])/g, '$1'));
};
// "3 days", "72 hours", "1 week", "2d"  ->  days
function toDays(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?|w|weeks?|mo|months?)?\s*$/i.exec(String(v));
  if (!m) return null;
  const n = Number(m[1]), u = (m[2] || 'd').toLowerCase();
  return u.startsWith('mo') ? n * 30 : u.startsWith('m') ? n / 1440 : u.startsWith('h') ? n / 24 : u.startsWith('w') ? n * 7 : n;
}
const sources = [];
const S = (tool, file, scope, raw, days, note) => sources.push({ tool, file, scope, raw, days: Number.isFinite(days) ? +days.toFixed(3) : null, note: days != null && !Number.isFinite(days) ? 'value not understood — check by hand' : note });

// ---------------- renovate
const BUILTIN = { 'security:minimumReleaseAgeNpm': '3 days', 'config:best-practices': '3 days' }; // verified in renovate lib/config/presets/internal/{security,config}.preset.ts
function renovateWalk(cfg, file, depth = 0) {
  if (!cfg || depth > 4) return;
  if ('minimumReleaseAge' in cfg) S('renovate', file, 'global', cfg.minimumReleaseAge, toDays(cfg.minimumReleaseAge));
  if (cfg.minimumReleaseAgeBehaviour) S('renovate', file, 'minimumReleaseAgeBehaviour', cfg.minimumReleaseAgeBehaviour, null, 'timestamp-required = fail closed when the registry gives no timestamp (default since Renovate 42)');
  for (const r of cfg.packageRules || []) if ('minimumReleaseAge' in r) S('renovate', file, 'packageRule ' + JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith('match')))), r.minimumReleaseAge, toDays(r.minimumReleaseAge));
  if (cfg.vulnerabilityAlerts && 'minimumReleaseAge' in cfg.vulnerabilityAlerts) S('renovate', file, 'vulnerabilityAlerts', cfg.vulnerabilityAlerts.minimumReleaseAge, toDays(cfg.vulnerabilityAlerts.minimumReleaseAge));
  for (const e of cfg.extends || []) {
    if (BUILTIN[e]) { S('renovate', file, `extends ${e}`, BUILTIN[e], toDays(BUILTIN[e]), 'built-in preset'); continue; }
    const m = /^github>([^/]+\/[^:#(]+)(?::([^#(]+))?/.exec(e);
    if (m) {
      const name = (m[2] || 'default') + '.json';
      try {
        const t = execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${m[1]}/contents/${name}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
        renovateWalk(json5(t), `${e} (${m[1]}/${name})`, depth + 1);
      } catch { S('renovate', file, `extends ${e}`, null, null, 'preset not resolvable via gh — check by hand'); }
    }
  }
}
for (const f of ['renovate.json', 'renovate.json5', '.github/renovate.json', '.github/renovate.json5', '.gitlab/renovate.json', '.gitlab/renovate.json5', '.renovaterc', '.renovaterc.json', '.renovaterc.json5']) {
  const t = read(f); if (!t) continue;
  try { renovateWalk(json5(t), f); S('renovate', f, 'config-file-found', null, null, sources.some(s => s.tool === 'renovate' && s.days != null) ? undefined : 'no minimumReleaseAge found (file + resolved presets) => Renovate default is none (0)'); } catch (e) { S('renovate', f, 'parse-error', String(e.message), null); }
}
const pkg = read('package.json');
if (pkg) { try { const p = JSON.parse(pkg); if (p.renovate) renovateWalk(p.renovate, 'package.json#renovate'); } catch { } }

// ---------------- dependabot (cooldown: default-days / semver-major-days / semver-minor-days / semver-patch-days)
const dep = read('.github/dependabot.yml') || read('.github/dependabot.yaml');
if (dep) {
  const blocks = dep.replace(/\r\n/g, '\n').split(/\n\s*-\s+package-ecosystem:/).slice(1);
  // the cooldown block = the lines indented deeper than "cooldown:", whatever the indentation of the list
  const cooldownBlock = b => {
    const lines = b.split('\n');
    const i = lines.findIndex(l => /^[\s-]*cooldown:\s*(#.*)?$/.test(l));
    if (i < 0) return '';
    const ind = lines[i].search(/cooldown:/), body = [];
    for (const l of lines.slice(i + 1)) {
      if (!l.trim() || l.trim().startsWith('#')) continue;
      if (l.search(/\S/) <= ind) break;
      body.push(l);
    }
    return body.join('\n');
  };
  for (const b of blocks) {
    const eco = /^\s*["']?([\w-]+)/.exec(b)?.[1];
    const cd = cooldownBlock(b);
    const kv = Object.fromEntries([...cd.matchAll(/([\w-]+):\s*(\d+)/g)].map(m => [m[1], Number(m[2])]));
    S('dependabot', '.github/dependabot.yml', `ecosystem ${eco}`, Object.keys(kv).length ? kv : null, kv['default-days'] ?? (Object.keys(kv).length ? Math.min(...Object.values(kv)) : 0), Object.keys(kv).length ? undefined : 'no cooldown => 0; NOTE dependabot security updates ignore cooldown');
  }
}
// ---------------- npm
for (const f of ['.npmrc']) {
  const t = read(f); if (!t) continue;
  const age = /^\s*min-release-age\s*=\s*(\S+)/m.exec(t)?.[1]; if (age) S('npm', f, 'min-release-age (days)', age, Number(age.replace(/^(["'])(.*)\1$/, '$2') || NaN));
  const before = /^\s*before\s*=\s*(\S+)/m.exec(t)?.[1]; if (before) S('npm', f, 'before (absolute date)', before, (Date.now() - Date.parse(before)) / 8.64e7, 'absolute date: freezes the tree');
  for (const m of t.matchAll(/^\s*min-release-age-exclude\[\]\s*=\s*(\S+)/gm)) S('npm', f, 'min-release-age-exclude', m[1], null, 'exempt from cooldown');
}
// ---------------- pnpm (minutes)
const ws = read('pnpm-workspace.yaml');
if (ws) {
  const m = /^minimumReleaseAge:\s*(\d+)/m.exec(ws); if (m) S('pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge (minutes)', Number(m[1]), Number(m[1]) / 1440);
  const ex = /^minimumReleaseAgeExclude:\s*\n((?:\s+-.*\n?)+)/m.exec(ws); if (ex) S('pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAgeExclude', ex[1].trim().split('\n').map(s => s.replace(/^\s*-\s*/, '').replace(/^['"]|['"]$/g, '')), null, 'exempt from cooldown');
}
// ---------------- yarn berry
const yrc = read('.yarnrc.yml');
if (yrc) { const m = /^npmMinimalAgeGate:\s*(\S+)/m.exec(yrc); if (m) S('yarn', '.yarnrc.yml', 'npmMinimalAgeGate', m[1], toDays(m[1])); }

const declared = sources.filter(s => s.days != null && !/exclude/.test(s.scope));
// a packageRule whose only matchers are matchDatasources/matchManagers (e.g. {"matchDatasources":["npm"]}) applies to all npm deps
const globalish = declared.filter(s => s.tool === 'dependabot' ? /^ecosystem (npm|bun)$/.test(s.scope) : !s.scope.startsWith('packageRule') || /^packageRule \{("match(Datasources|Managers)":\[[^\]]*\],?)+\}$/.test(s.scope));
const strictest = globalish.length ? Math.ceil(Math.max(...globalish.map(s => s.days))) : null;
console.log(JSON.stringify({
  target: remote || dir, sources, strictestDays: strictest,
  recommendation: `skill cooldown = max(skill default 7d, ${strictest ?? 'none'}) unless the user explicitly overrides; never LOWER the cooldown below the project's own setting; keep packageRule-specific values for those packages if stricter`,
}, null, 2));
