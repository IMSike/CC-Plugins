#!/usr/bin/env node
// gate.mjs — run the project's "green" bar (the CI commands) as a reproducible gate, with logs and a JSON verdict.
//
// usage: node gate.mjs --config gate.json --cwd <worktree> --out <dir> [--mode quick|full] [--baseline <dir>/gate.json]
//                      [--no-fail-fast] [--only name,name]
//        node gate.mjs --init --cwd <worktree>     -> prints a DRAFT gate.json from package.json#scripts, with the
//                      `run:` lines of .github/workflows/* in "_ci" to check against (edit it, then save as $ART/gate.json)
//
// gate.json (written once in Phase 0 from .github/workflows/* and package.json#scripts — same commands as the CI):
//   { "env": { "CI": "1" },
//     "steps": [
//       { "name": "prisma",    "cmd": "npx prisma generate", "quick": true },
//       { "name": "typecheck", "cmd": "npm run type-check",  "quick": true },
//       { "name": "lint",      "cmd": "npm run lint", "warnings": "\\d+ warnings?|warning\\s" },
//       { "name": "test",      "cmd": "npm test -- --ci", "quick": true, "repeat": 3 },
//       { "name": "build",     "cmd": "npm run build", "quick": true },
//       { "name": "e2e",       "cmd": "bash $ART/e2e.sh", "timeoutMin": 30 } ] }
//   quick: part of the fast gate (lots A/B/C/E); every step runs in full mode (lot D, Phase 5).
//   repeat: run N times, all must pass (tests x3).  warnings: regex counted in the log (default: none counted).
//   timeoutMin: default 20.  Commands run with bash (Git Bash on Windows), cwd = --cwd, env = process + gate env.
//   warnings presets (no regex escaping in JSON): "eslint" (stylish "12:5  warning"), "next" ("⚠ " lines, but the one of an empty build cache, which the packages do not write), "vite"
//     ("(!)" / "warning:"), "webpack" ("WARNING in"), "stylelint" ("⚠"), "tsc-noemit" (none: tsc has no warnings).
//   partial (top level, optional): ["firefox/webkit not installed locally", …] — what the local gate does NOT cover
//     compared with the CI; copied into the verdict, reported in the limits of the report (it does not change the delivery mode).
//   Commands must not modify the tree: a command with --fix / --write (also --fix=…, prettier -w, biome --apply /
//     --apply-unsafe; not --fix-dry-run) is refused (exit 2) unless the step says
//     "allowWrite": true, and every step is checked: tracked files changed by a step => that step is red ("modified-tree":
//     a "lint" that runs eslint --fix would hide the very errors it should report).
//
// Verdict (<out>/gate.json): per step exit code, duration, log path, warning count, deprecation count
// (DeprecationWarning / "is deprecated" lines). With --baseline: a step whose warning or deprecation count is
// HIGHER than in the baseline verdict fails ("new-warnings"), even if its exit code is 0.
// Exit: 0 green · 1 red (first failing step printed with the tail of its log) · 2 usage (also: --config or --baseline file missing or unreadable,
// an unknown option, or one left without its value).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { parseArgs } from './lib/args.mjs';

// an unknown option (a misspelt --baselin would silently compare with nothing) or one without its value: exit 2
const args = parseArgs(process.argv.slice(2), { values: ['config', 'cwd', 'out', 'mode', 'baseline', 'only'], flags: ['init', 'no-fail-fast'] });
const opt = args.opt;
const cfgPath = opt('config'), cwd = resolve(opt('cwd', '.')), out = resolve(opt('out', 'gate-out'));
if (args.flag('init')) { init(); process.exit(0); }
if (!cfgPath || args.positionals.length) { console.error('usage: gate.mjs --config gate.json --cwd <dir> --out <dir> [--mode quick|full] [--baseline f]'); process.exit(2); }
const mode = opt('mode', 'full');
const failFast = !args.flag('no-fail-fast');
const only = opt('only') ? opt('only').split(',') : null;
// a file that cannot be read, or without its steps, is a usage error: exit 1 would read as a red project
const readJson = (file, what) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { console.error(`${what} ${file}: ${e.message}`); process.exit(2); } };
const cfg = readJson(cfgPath, '--config');
if (!Array.isArray(cfg?.steps)) { console.error(`--config ${cfgPath}: no "steps" array`); process.exit(2); }
// a baseline asked for but absent would silently disable the new-warnings check: refuse instead
if (opt('baseline') && !existsSync(opt('baseline'))) { console.error(`--baseline ${opt('baseline')}: file not found (run the gate on the base first)`); process.exit(2); }
const baseline = opt('baseline') ? readJson(opt('baseline'), '--baseline') : null;
mkdirSync(out, { recursive: true });

const bash = (() => { const r = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' }); return r.status === 0 ? 'bash' : null; })();
const DEPREC = /DeprecationWarning|\bis deprecated\b|\[DEP\d{4}\]/g;
const PRESETS = { eslint: '\\d+:\\d+\\s+warning\\s', next: '^\\s*⚠\\s(?!No build cache found)', vite: '\\(!\\)|^\\s*warning:', webpack: 'WARNING in ', stylelint: '\\s⚠\\s', 'tsc-noemit': null };
for (const s of cfg.steps) {
  if (s.warnings && Object.hasOwn(PRESETS, s.warnings)) s.warnings = PRESETS[s.warnings];
  if (writesFiles(s.cmd) && !s.allowWrite) { console.error(`step ${s.name}: "${s.cmd}" modifies files (--fix/--write): use the read-only form (eslint without --fix, prettier --check) or set "allowWrite": true with a reason`); process.exit(2); }
}
const isGit = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, encoding: 'utf8' }).stdout?.trim() === 'true';
const treeState = () => isGit ? (() => { const r = spawnSync('git', ['diff', 'HEAD', '--binary'], { cwd, encoding: 'buffer', maxBuffer: 1 << 30 }); return createHash('sha256').update(r.stdout || '').digest('hex'); })() : null;
const changedFiles = () => spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(l => l.slice(3)); // no trim: " M f" keeps its column
const steps = cfg.steps.filter(s => (mode === 'full' || s.quick) && (!only || only.includes(s.name)));
const verdict = { mode, cwd, startedAt: new Date().toISOString(), green: true, partial: cfg.partial || [], steps: [] };

for (const s of steps) {
  const n = Math.max(1, s.repeat || 1);
  for (let i = 1; i <= n; i++) {
    const log = join(out, n > 1 ? `${s.name}-${i}.log` : `${s.name}.log`);
    const t0 = Date.now();
    const before = treeState(), filesBefore = isGit ? new Set(changedFiles()) : null;
    const r = bash
      ? spawnSync(bash, ['-c', s.cmd], { cwd, env: { ...process.env, ...(cfg.env || {}), ...(s.env || {}) }, encoding: 'utf8', maxBuffer: 1 << 30, timeout: (s.timeoutMin || 20) * 60000 })
      : spawnSync(s.cmd, { cwd, shell: true, env: { ...process.env, ...(cfg.env || {}), ...(s.env || {}) }, encoding: 'utf8', maxBuffer: 1 << 30, timeout: (s.timeoutMin || 20) * 60000 });
    const text = `$ ${s.cmd}\n${r.stdout || ''}${r.stderr ? '\n--- stderr ---\n' + r.stderr : ''}${r.error ? '\n--- error ---\n' + r.error.message : ''}`;
    writeFileSync(log, text);
    // 'm': the presets anchored with ^ (next, vite) count lines, not only the start of the log
    const warnings = s.warnings ? (text.match(new RegExp(s.warnings, 'gim')) || []).length : null;
    const deprecations = (text.match(DEPREC) || []).length;
    const rec = { name: s.name, run: i, exit: r.status ?? (r.signal ? `signal ${r.signal}` : 'timeout'), ms: Date.now() - t0, log, warnings, deprecations, ok: r.status === 0 };
    if (isGit && !s.allowWrite && treeState() !== before) {
      const touched = changedFiles().filter(f => !filesBefore.has(f));
      rec.ok = false; rec.reason = `modified-tree (the step changed tracked files${touched.length ? ': ' + touched.slice(0, 10).join(', ') : ''}) — a --fix/--write hidden in a script?`;
    }
    const b = baseline?.steps.find(x => x.name === s.name && x.run === i) || baseline?.steps.find(x => x.name === s.name);
    if (rec.ok && b) {
      if (warnings != null && b.warnings != null && warnings > b.warnings) { rec.ok = false; rec.reason = `new-warnings (${b.warnings} -> ${warnings})`; }
      if (deprecations > b.deprecations) { rec.ok = false; rec.reason = `${rec.reason ? rec.reason + '; ' : ''}new-deprecations (${b.deprecations} -> ${deprecations})`; }
    }
    verdict.steps.push(rec);
    console.log(`${rec.ok ? 'ok  ' : 'FAIL'} ${s.name}${n > 1 ? ` #${i}` : ''}  exit=${rec.exit}  ${(rec.ms / 1000).toFixed(1)}s${warnings != null ? `  warnings=${warnings}` : ''}${deprecations ? `  deprecations=${deprecations}` : ''}${rec.reason ? '  ' + rec.reason : ''}`);
    if (!rec.ok) {
      verdict.green = false;
      verdict.firstFailure ??= { step: s.name, run: i, log, reason: rec.reason || `exit ${rec.exit}`, tail: text.split('\n').filter(l => l.trim()).slice(-40).join('\n') };
      if (failFast) break;
    }
  }
  if (!verdict.green && failFast) break;
}
verdict.endedAt = new Date().toISOString();
writeFileSync(join(out, 'gate.json'), JSON.stringify(verdict, null, 2));
if (verdict.partial.length) console.log(`partial gate (not covered locally): ${verdict.partial.join('; ')}`);
if (!verdict.green) console.error(`\nRED at ${verdict.firstFailure.step}: ${verdict.firstFailure.reason}\n${verdict.firstFailure.tail}`);
process.exit(verdict.green ? 0 : 1);

// does a command write files? --fix / --write as whole options (--fix=…, not --fix-dry-run; --fix-type needs --fix),
// prettier's -w, biome's --apply / --apply-unsafe (older biome). Each segment of a compound command is checked.
function writesFiles(cmd) {
  if (/(^|\s)--(fix|write)(?=$|\s|=)/.test(cmd)) return true;
  return String(cmd).split(/&&|\|\||[;|&\n]/).some(seg =>
    /(^|[\s/])prettier(\s|$)/.test(seg) && /\s-w(?=$|\s)/.test(seg) ||
    /(^|[\s/@])biome(js)?(\s|$)/.test(seg) && /\s--apply(-unsafe)?(?=$|\s)/.test(seg));
}

function init() {
  const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const sc = pkg.scripts || {};
  const pmRun = existsSync(join(cwd, 'pnpm-lock.yaml')) ? 'pnpm run' : 'npm run';
  const pickScript = re => Object.keys(sc).filter(k => re.test(k)).sort((a, b) => a.length - b.length);
  const steps = [];
  const add = (name, keys, extra = {}) => { const k = keys[0]; if (!k) return; const w = writesFiles(sc[k]); steps.push({ name, cmd: `${pmRun} ${k}`, ...extra, ...(w ? { _warning: `script "${k}" = "${sc[k]}" writes files: replace with its read-only form` } : {}) }); };
  add('typecheck', pickScript(/^(type-?check|typecheck|tsc|check-types|types)$/), { quick: true });
  add('lint', pickScript(/^lint$/), { quick: true, warnings: 'eslint' });
  add('build', pickScript(/^build$/), { quick: true });
  add('test', [...pickScript(/^test:ci$/), ...pickScript(/^test$/)], { quick: true, repeat: 3 });
  add('e2e', pickScript(/^(test:)?e2e$|^e2e:ci$/), { timeoutMin: 40 });
  const ci = [];
  const wf = join(cwd, '.github', 'workflows');
  if (existsSync(wf)) for (const f of readdirSync(wf).filter(f => /\.ya?ml$/.test(f))) {
    for (const l of readFileSync(join(wf, f), 'utf8').split(/\r?\n/)) { const m = /^\s*-?\s*run:\s*(.+)$/.exec(l); if (m && !/^[|>][-+]?$/.test(m[1].trim())) ci.push(`${f}: ${m[1].trim()}`); }
  }
  console.log(JSON.stringify({ env: { CI: 'true' }, partial: [], steps, _ci: ci, _todo: 'check each step against _ci (same commands as the CI, read-only forms), remove the _ keys' }, null, 2));
}
