#!/usr/bin/env node
// apply-lot.mjs — one lot = set specs, relock WITHOUT installing (cooldown on), lock EXACTLY the planned versions,
// supply-chain gate, install without scripts, project gate, [visual check], then commit (green) or restore (red).
// Used for every lot; for lot D it is the "try one major" step.
//
// usage: node apply-lot.mjs --wt <worktree> --art <run dir> --lot <id> --kind A|B|C|D|E|U|R
//          (--set name@ver,name@ver | --plan plan.json [--group <id>] | --no-set)
//          --cooldown-days N --gate gate.json [--gate-mode quick|full] [--baseline <gate verdict json>]
//          [--allow name@ver,...] [--registry <url>] [--rebuild "pkgA pkgB"] [--lang en|fr] [--breaking "<text>"]
//          [--advisories GHSA-…] [--update name,name] [--no-commit | --keep] [--bisect]
//          [--visual --visual-routes routes.json --visual-ref <dir of BEFORE shots> --serve "<cmd with {port}>"
//           [--visual-noise noise.json] [--capture-args "<extra capture.mjs args>"]]
//
//   --plan + --group : lot D -> the D group with that id; other kinds -> plan[<group>] (e.g. --kind B --group Blint).
//   --no-set      : package.json (and pnpm-workspace.yaml) were edited before the call, by hand or by a script that
//                   relocked too (lots C/E/U/R): they and the lockfile alone may be dirty; relock + gates + commit only.
//   --kind U      : (after `dep-usage --write undeclared`, with --no-set) declares packages already in the tree: any change
//                   of the name@version set after relock -> abandoned (step U-tree-changed). Always before R.
//   --kind R      : (after `dep-usage --write unused`, with --no-set) removals; full gate by default; verdict.removedFromTree.
//   Planned packages that are no longer declared are skipped (verdict.skippedNotDeclared); nothing left -> nothing-to-do (exit 0).
//   --update a,b  : also refresh those transitives inside their ranges (npm update --package-lock-only …).
//   The lot works on the root package.json of --wt only (--pkg other than it: exit 2).
//   --allow a@v,… : security exception: the names are exempt from the relock's age filter (same --cooldown-days for
//                   everything else) and lockfile-diff accepts exactly a@v under the cooldown (warn cooldown-exception);
//                   any other too-young version the fix pulls in abandons the lot.
//   --rebuild     : packages allowed to run their install scripts (rule 2: same script text as at the base).
//   --no-commit   : green -> files RESTORED to HEAD, status green-not-committed (a dry run; used by --bisect).
//   --keep        : green -> changes LEFT in the worktree, not committed, status green-kept (inspect, then commit by hand
//                   with the msg.txt written in <art>/<lot>/, or `git checkout HEAD -- .`).
//   --bisect      : (A/B/Blint, several packages) if relock/install/gate is red, find the culprit(s) by running this
//                   script on subsets (--set … --no-commit, lots <lot>~b1, ~b2 …), then commit the lot WITHOUT them
//                   (verdict "bisected": culprits, interaction if every half is green alone). Units never split:
//                   x + @types/x, a same-scope family moving to one same version (react + react-dom are kept together
//                   too: same current and target version; "@x/a" joins "x" like in plan-lots families). Lint/format
//                   tools are tested first. A red VISUAL check is bisected too (halves run with --visual); the final
//                   commit of the rest always runs with the --visual options (and --keep) of the lot.
//   --visual      : after a green gate, serve the AFTER build (serve.mjs, free port), capture the routes (capture.mjs)
//                   and compare with --visual-ref (visual-compare.mjs, noise floor optional): a difference -> abandoned
//                   (step "visual"). The build must already be in the worktree (gate step "build").
// The registry is --registry, or else the one the package manager uses in the worktree (`npm|pnpm config get registry`),
// in verdict.registry: lockfile-diff verifies the new lockfile against it and commit-msg reads it. apply.log shows the
// cleaned URL only, never the raw config output (it may carry credentials).
// Everything lands in <art>/<lot>/: prev lockfile, lockdiff.md/json, install.log, gate/, visual/, verdict.json, apply.log,
// msg.txt. The files among them (not gate/ nor visual/) that an earlier run left are removed first.
// Exit: 0 committed / green-kept / green-not-committed / bisected (something committed) · 1 abandoned (worktree restored
//       to HEAD; reason in verdict.json) · 4 STOP (rule 4: critical supply-chain finding — do not continue) · 2 usage
//       (--cooldown-days missing — it has no default — or not a whole number, an unknown option or one left without
//       its value, bad --allow / --registry, --baseline not found, a lockfile not in HEAD, a lot's folder that
//       cannot be cleared, or the gate itself exiting 2: status
//       usage-error, step usage:gate, worktree restored, never bisected; a bisection probe or the final ~rest run
//       exiting 2 makes the whole lot usage-error too, exit 2).
// Never adapts application code, never uses --force / --legacy-peer-deps, never commits on red.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectPM, lockName, LINT_TOOLS } from './pm-lib.mjs';
import { readLockfile } from './lockfiles.mjs';
import { q } from './lib/shell.mjs';
import { parseArgs, COOLDOWN } from './lib/args.mjs';
import { registryArg, registryUrl } from './lib/registry.mjs';
import * as sv from './semver-mini.mjs';
import { heldInTree, samePublisherEntries } from './lib/holds.mjs';

const SK = dirname(fileURLToPath(import.meta.url));
// every option is declared: a misspelt one (--no-comit, --cooldown 3) is a usage error (exit 2), never ignored, and
// --name=value is read like --name value
const VALUES = ['wt', 'art', 'lot', 'kind', 'set', 'plan', 'group', 'cooldown-days', 'gate', 'gate-mode', 'baseline', 'allow', 'registry',
  'rebuild', 'lang', 'breaking', 'advisories', 'update', 'pkg', 'visual-routes', 'visual-ref', 'serve', 'visual-noise', 'capture-args'];
const FLAGS = ['no-set', 'no-commit', 'keep', 'bisect', 'visual'];
const { opt, need, num, flag, positionals, given } = parseArgs(process.argv.slice(2), { values: VALUES, flags: FLAGS });
const WT = resolve(opt('wt', '.')), ART = resolve(opt('art', '.')), LOT = opt('lot'), KIND = opt('kind');
if (!LOT || !KIND || !opt('gate')) { console.error('usage: apply-lot.mjs --wt <dir> --art <dir> --lot <id> --kind A|B|C|D|E|U|R --gate gate.json --cooldown-days N …'); process.exit(2); }
if (!/^[ABCDEUR]$/.test(KIND)) { console.error(`--kind ${KIND}: expected A, B, C, D, E, U or R`); process.exit(2); }
// a gate file that is not there is a usage error, not a red lot to abandon or bisect (gate.mjs refuses a malformed one: exit 2)
if (!existsSync(resolve(opt('gate')))) { console.error(`--gate ${opt('gate')}: file not found`); process.exit(2); }
if (positionals.length) { console.error(`unexpected argument(s): ${positionals.join(' ')} (every value follows its --option)`); process.exit(2); }
// the cooldown has no default: a missing or non-numeric one is a usage error (NaN, or a silent 7, would reach npm/pnpm
// and lockfile-diff instead of the run's cooldown)
need('cooldown-days');
const COOL = num('cooldown-days', null, COOLDOWN);
if (flag('keep') && flag('no-commit')) { console.error('--keep and --no-commit are exclusive'); process.exit(2); }
// --allow takes name@version entries (the exception is for ONE version): "lodash" or "@scope/x" alone would exempt a
// truncated or empty name from the relock's age filter
const badAllow = String(opt('allow') || '').split(',').filter(Boolean).filter(w => !(w.lastIndexOf('@') > 0 && w.lastIndexOf('@') < w.length - 1));
if (badAllow.length) { console.error(`--allow ${badAllow.join(',')}: expected name@version (e.g. lodash@4.17.21, @scope/x@1.2.3)`); process.exit(2); }
// a baseline that is not there makes gate.mjs exit 2 (usage), which is not a red lot to abandon or bisect
if (opt('baseline') && !existsSync(resolve(opt('baseline')))) { console.error(`--baseline ${opt('baseline')}: file not found (run the gate on the base first)`); process.exit(2); }
const DIR = join(ART, LOT); mkdirSync(DIR, { recursive: true });
// only the worktree's root package.json is supported: the lockfile, the package manager and the commit are the root's
const PKG = 'package.json';
if (opt('pkg') && resolve(WT, opt('pkg')) !== join(WT, PKG)) { console.error(`--pkg ${opt('pkg')}: only the root package.json of --wt is supported (workspaces: not automated)`); process.exit(2); }
const verdict = { lot: LOT, kind: KIND, startedAt: new Date().toISOString(), status: null };
const log = [];

const sh = (cmd, { cwd = WT, allowFail = true } = {}) => {
  const r = spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', maxBuffer: 1 << 30, env: process.env });
  log.push(`$ ${cmd}\n${r.stdout || ''}${r.stderr || ''}`);
  if (r.status !== 0 && !allowFail) throw new Error(`${cmd} -> exit ${r.status}\n${(r.stderr || r.stdout || '').slice(-3000)}`);
  return r;
};
const nodePath = script => join(SK, script).replace(/\\/g, '/');
const node = (script, args, o) => sh(`node ${q(nodePath(script))} ${args}`, o);
const tail = (r, n = 6) => (r.stderr || r.stdout || '').trim().split('\n').slice(-n).join(' | ');
// npm ERESOLVE / pnpm peer errors: keep the lines that NAME the conflict, not only the last lines of the output
function explain(r) {
  const text = (r.stderr || '') + '\n' + (r.stdout || '');
  if (!/ERESOLVE|ERR_PNPM_PEER|peer dep|Conflicting peer/i.test(text)) return tail(r);
  const keep = text.split(/\r?\n/).map(l => l.replace(/^npm (error|ERR!)\s*/, '').trim())
    .filter(l => /^(ERESOLVE|While resolving|Found:|Could not resolve dependency|Conflicting peer dependency|peer |peerOptional |node_modules\/|ERR_PNPM_PEER|✕ |└|├)/.test(l)).slice(0, 14);
  return 'peer conflict (ERESOLVE): ' + keep.join(' | ');
}
const saveVerdict = () => writeFileSync(join(DIR, 'verdict.json'), JSON.stringify(verdict, null, 2));
const BISECTABLE = /^(relock|update|pin|install|rebuild|gate|visual$)/;   // "visual" = a difference (not visual:serve/capture/args)
function finish(status, extra = {}) {
  Object.assign(verdict, { status, endedAt: new Date().toISOString() }, extra);
  if (!['committed', 'green-kept'].includes(status)) verdict.restored = sh('git checkout HEAD -- .').status === 0;
  saveVerdict();
  writeFileSync(join(DIR, 'apply.log'), log.join('\n'));
  if (status === 'abandoned' && flag('bisect') && BISECTABLE.test(extra.step || '') && wanted.length > 1) bisect(); // never returns
  console.log(`${LOT}: ${status}${extra.reason ? ' — ' + extra.reason : ''}${extra.sha ? ' ' + extra.sha : ''}`);
  process.exit(['committed', 'green-kept', 'green-not-committed', 'nothing-to-do'].includes(status) ? 0 : status === 'STOP' ? 4 : status === 'usage-error' ? 2 : 1);
}
// ---- 0. preconditions
const PM = detectPM(WT).pm;
if (!['npm', 'pnpm'].includes(PM)) { console.error(`package manager ${PM}: not automated (apply the method by hand)`); process.exit(2); }
const LOCK = lockName(PM, WT);
// --no-set (lots C/E/U/R): package.json / pnpm-workspace.yaml were edited before the call, by hand or by a script that
// relocked too (prune-overrides --apply), so they and the lockfile alone may be dirty. The lockfile is relocked here
// and checked against HEAD's whatever it holds.
const handEdited = new Set([PKG, 'pnpm-workspace.yaml', LOCK]);
const dirty = sh('git status --porcelain --untracked-files=no').stdout.split('\n').map(l => l.slice(3).trim()).filter(Boolean)
  .filter(f => !(flag('no-set') && handEdited.has(f)));
if (dirty.length) { console.error(`worktree is not clean (${dirty.join(', ')}): commit or restore first`); process.exit(2); }
// The files this run writes in the lot's folder are removed first, before anything changes: what an earlier run of
// the lot left under one of these names (a report, a verdict) is never read as this run's. One that cannot be
// removed (a folder of that name, a lock) is refused here, the worktree untouched; so are a visual/ folder that
// cannot be made and a lockfile HEAD does not hold, which the run could only fail on later.
const prevLock = join(DIR, 'prev-' + LOCK);
try { for (const f of ['verdict.json', 'apply.log', 'lockdiff.json', 'lockdiff.md', 'install.log', 'msg.txt']) rmSync(join(DIR, f), { force: true }); rmSync(prevLock, { force: true }); if (flag('visual')) mkdirSync(join(DIR, 'visual'), { recursive: true }); }
catch (e) { console.error(`${DIR}: a file of an earlier run cannot be removed, or visual/ made (${e.message}): free the lot's folder and run the lot again`); process.exit(2); }
const headLock = sh(`git show HEAD:${q(LOCK)}`);
if (headLock.status !== 0) { console.error(`${LOCK} is not in HEAD: commit the lockfile first`); process.exit(2); }
writeFileSync(prevLock, headLock.stdout);
// the registry the package manager resolves from, as the project configures it (its .npmrc, then the user's): the
// lockfile is checked and described against it, so a project on a private registry or a mirror is not abandoned for
// "off-registry" tarballs nor verified against npmjs. Credentials in the URL are dropped (fetch refuses them, and they
// must not reach verdict.json; lib/registry registryUrl); scoped registries (@scope:registry) are not followed. A bad
// --registry (empty included) is a usage error; a configured value that is not an http(s) URL falls back to the npm
// registry. The config command is run outside sh(): its raw output may carry credentials and must not reach apply.log,
// which gets the cleaned URL only.
const REGISTRY = opt('registry') != null ? registryArg(opt('registry')) : (() => {
  const r = spawnSync('bash', ['-c', `${PM} config get registry`], { cwd: WT, encoding: 'utf8', env: process.env });
  let url; try { url = registryUrl((r.stdout || '').trim().split('\n').pop().trim()); } catch { url = registryUrl(''); }
  log.push(`$ ${PM} config get registry\n(registry used: ${url})`);
  return url;
})();
verdict.pm = PM; verdict.lockfile = LOCK; verdict.registry = REGISTRY;

// ---- 1. specs
let wanted = [];
let plan = null;
if (opt('set')) wanted = opt('set').split(',').filter(Boolean);
else if (opt('plan') && !flag('no-set')) {   // --no-set (C, E, U, R): files already edited; --plan only feeds the held checks
  plan = JSON.parse(readFileSync(opt('plan'), 'utf8'));
  const list = KIND === 'D' ? plan.D.find(g => g.id === opt('group'))?.members : plan[opt('group') || KIND];
  if (!list) { console.error(`no ${KIND === 'D' ? `D group ${opt('group')}` : `lot ${opt('group') || KIND}`} in plan`); process.exit(2); }
  wanted = list.map(m => `${m.name}@${m.to}`);
  // a lot the plan left empty: nothing to relock, check or commit
  if (!wanted.length) { verdict.targets = []; finish('nothing-to-do', { reason: 'the plan has nothing in this lot' }); }
} else if (!flag('no-set')) { console.error('--set, --plan or --no-set required'); process.exit(2); }
if (!plan && opt('plan')) plan = JSON.parse(readFileSync(opt('plan'), 'utf8'));
const nameOf = w => w.slice(0, w.lastIndexOf('@')), verOf = w => w.slice(w.lastIndexOf('@') + 1);
// a planned package removed since the plan (lot R: declared but unused) is skipped, not re-added
{ const pj = JSON.parse(readFileSync(join(WT, PKG), 'utf8')), has = n => ['dependencies', 'devDependencies', 'optionalDependencies'].some(k => pj[k]?.[n] != null);
  const gone = wanted.filter(w => !has(nameOf(w)));
  if (gone.length) { verdict.skippedNotDeclared = gone; wanted = wanted.filter(w => has(nameOf(w))); }
  if (gone.length && !wanted.length) { verdict.targets = []; finish('nothing-to-do', { reason: `no longer declared: ${gone.join(', ')}` }); } }
verdict.targets = wanted;
const setSpecs = (exact, list = wanted) => node('set-specs.mjs', `${q(join(WT, PKG))} ${list.map(q).join(' ')}${exact ? ' --exact' : ''}`);
if (wanted.length) {
  const r = setSpecs(false);
  if (r.status !== 0) finish('abandoned', { step: 'set-specs', reason: tail(r, 5) });
}
const styledPkg = readFileSync(join(WT, PKG), 'utf8');

// ---- 2. relock, no install, cooldown on
// Security exception (--allow name@version): ONE cooldown for the whole lot; only the allowed package NAMES are exempt
// from the relock's age filter (npm min-release-age-exclude, pnpm minimumReleaseAgeExclude: names, not versions, and
// not their dependencies). lockfile-diff then accepts the exact allowed name@version only: anything else too young
// that the fix pulls in (a transitive dependency) stays a HIGH cooldown-violation and the lot is abandoned.
const allowNames = [...new Set(String(opt('allow') || '').split(',').filter(Boolean).map(nameOf))];
const ageExclude = allowNames.map(n => PM === 'npm' ? ` --min-release-age-exclude=${q(n)}` : ` --config.minimumReleaseAgeExclude=${q(n)}`).join('');
if (allowNames.length) verdict.cooldownExcluded = allowNames;
const relock = PM === 'npm'
  ? `npm install --package-lock-only --ignore-scripts --no-audit --no-fund --min-release-age=${COOL}${ageExclude}`
  : `pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts --config.minimumReleaseAge=${COOL * 1440}${ageExclude}`;
let r = sh(relock);
if (r.status !== 0) finish('abandoned', { step: 'relock', reason: explain(r) });
if (opt('update')) {
  const names = opt('update').split(',').map(q).join(' ');
  // pnpm update rewrites the ranges of package.json: put back the lot's own package.json (not HEAD's, which would drop
  // the specs this lot just set), then relock so the lockfile's specifiers match it again
  const pkgBefore = readFileSync(join(WT, PKG), 'utf8');
  r = sh(PM === 'npm' ? `npm update ${names} --package-lock-only --ignore-scripts --no-audit --no-fund --min-release-age=${COOL}${ageExclude}` : `pnpm update ${names} --lockfile-only --ignore-scripts --config.minimumReleaseAge=${COOL * 1440}${ageExclude}`);
  if (PM === 'pnpm' && readFileSync(join(WT, PKG), 'utf8') !== pkgBefore) {
    writeFileSync(join(WT, PKG), pkgBefore);
    if (r.status === 0) r = sh(relock);
  }
  if (r.status !== 0) finish('abandoned', { step: 'update', reason: explain(r) });
}

// a lockfile the readers cannot read whole (lockfiles.mjs throws rather than read part of it): the lot is abandoned,
// the worktree restored, never a crash that leaves it changed
// a declaration, not a constant: the bisection reads the lockfile too, and starts from a relock that failed above
function readLock(file) { try { return readLockfile(file); } catch (e) { return finish('abandoned', { step: 'read-lockfile', reason: `${file}: ${e.message}` }); } }

// ---- 2b. lock EXACTLY the planned versions. A range (^X) lets the relock take the highest eligible version, i.e.
// possibly a version that pick-versions held back because of a registry signal (measured: X planned, the signalled
// version locked). Same for npm and pnpm: write the bare versions (set-specs --exact), relock (the lock
// moves to them), write back the ranges of step 1 (the project's style), relock again (the locked version satisfies the range,
// so it stays), verify. Abandon if a direct dependency still differs from the plan.
const mismatched = () => { const L = readLock(join(WT, LOCK)); return wanted.filter(w => L.direct[nameOf(w)] && L.direct[nameOf(w)].version !== verOf(w)).map(w => ({ name: nameOf(w), want: verOf(w), got: L.direct[nameOf(w)].version })); };
let mm = wanted.length ? mismatched() : [];
if (mm.length) {
  verdict.exactLock = mm;
  r = setSpecs(true, mm.map(m => `${m.name}@${m.want}`));
  if (r.status !== 0) finish('abandoned', { step: 'pin/set-specs-exact', reason: tail(r, 5) });
  r = sh(relock);
  if (r.status !== 0) finish('abandoned', { step: 'pin/relock', reason: explain(r) });
  writeFileSync(join(WT, PKG), styledPkg); // the specs as step 1 wrote them (project style)
  r = sh(relock);
  if (r.status !== 0) finish('abandoned', { step: 'pin/relock2', reason: explain(r) });
  mm = mismatched();
}
if (mm.length) finish('abandoned', { step: 'pin', reason: `locked version differs from the plan: ${mm.map(m => `${m.name} ${m.got} (planned ${m.want})`).join(', ')}` });

// lot overflow: a direct dependency that the lot did not ask for changed version
const P = readLock(prevLock), N = readLock(join(WT, LOCK));
const asked = new Set(wanted.map(nameOf));
const overflow = Object.keys(N.direct).filter(n => P.direct[n]?.version !== N.direct[n]?.version && !asked.has(n));
if (overflow.length && wanted.length) finish('abandoned', { step: 'overflow', reason: `direct dependencies outside the lot changed: ${overflow.join(', ')}` });
// lot U (declare undeclared dependencies at their locked version): the resolved tree must not change at all
if (KIND === 'U') {
  const kp = new Set(P.pkgs.keys()), kn = new Set(N.pkgs.keys());
  const diff = [...kn].filter(k => !kp.has(k)).map(k => '+' + k).concat([...kp].filter(k => !kn.has(k)).map(k => '-' + k));
  if (diff.length) finish('abandoned', { step: 'U-tree-changed', reason: `declaring must not change the tree: ${diff.slice(0, 10).join(', ')}${diff.length > 10 ? ', …' : ''}` });
}
// lot R (remove unused dependencies): what leaves the tree, for the report
if (KIND === 'R') verdict.removedFromTree = [...P.pkgs.keys()].filter(k => !N.pkgs.has(k));
// peer conflicts written into the lockfile: npm 12 `install --package-lock-only` can write a tree that violates a
// peerDependencies range WITHOUT failing (measured: a compiler major accepted by the relock, ERESOLVE only at `npm ci`).
// Check every peer range of the new lockfile with node_modules resolution; only violations absent at HEAD count.
if (PM === 'npm') {
  const peerProblems = L => {
    const at = new Map(); for (const p of L.pkgs.values()) for (const path of p.paths || []) at.set(path, p.version);
    const find = (path, n) => { for (let d = path; ; ) { const hit = at.get(`${d ? d + '/' : ''}node_modules/${n}`); if (hit) return hit; if (!d) return null; const i = d.lastIndexOf('/node_modules/'); d = i < 0 ? '' : d.slice(0, i); } };
    const out = new Map();
    for (const p of L.pkgs.values()) for (const [n, rg] of Object.entries(p.peers || {})) {
      let ok = true; try { sv.parseRange(rg); } catch { ok = false; } if (!ok) continue;   // npm:/workspace:/urls: not checked
      for (const path of p.paths || []) {
        const v = find(path, n);
        if (v == null ? !p.peersMeta?.[n]?.optional : sv.valid(v) && !sv.satisfies(v, rg, { includePrerelease: true })) out.set(`${p.name} -> ${n}`, `${p.name}@${p.version} needs ${n}@"${rg}", found ${v ?? 'nothing'}`);
      }
    }
    return out;
  };
  const before = peerProblems(P), now = peerProblems(N);
  const fresh = [...now].filter(([k]) => !before.has(k)).map(([, msg]) => msg);
  if (fresh.length) finish('abandoned', { step: 'relock:peer', reason: `peer conflict (lockfile written by the relock without error): ${fresh.slice(0, 6).join(' | ')}${fresh.length > 6 ? ` | … (${fresh.length})` : ''}` });
}

// ineffective holds: a version held back by a signal (plan.held) entered the tree anyway as a transitive dependency
// (e.g. a monorepo package held as a direct dependency while a sibling package of the same monorepo pulls the signalled
// version). Not a failure — the signal is then a
// fact of the tree, to report (verdict + commit message), and the hold of the DIRECT dependency is pointless.
if (plan?.held?.length) {
  verdict.heldIneffective = heldInTree(plan.held, N, P);
  if (!verdict.heldIneffective.length) delete verdict.heldIneffective;
}

// ---- 3. supply-chain gate BEFORE any install
r = node('lockfile-diff.mjs', `${q(prevLock)} ${q(join(WT, LOCK))} --registry ${q(REGISTRY)} --verify-registry --cooldown-days ${COOL}${opt('allow') ? ' --allow ' + q(opt('allow')) : ''} --json-out ${q(join(DIR, 'lockdiff.json'))} --md-out ${q(join(DIR, 'lockdiff.md'))}`);
if (r.status !== 0) {
  // a gate that failed after it wrote its JSON report (the Markdown one refused) still tells a critical
  let sum = {}; try { sum = JSON.parse(readFileSync(join(DIR, 'lockdiff.json'), 'utf8')).summary || {}; } catch {}
  if (sum.critical > 0) finish('STOP', { step: 'lockfile-diff', reason: `CRITICAL supply-chain finding (rule 4) — see ${join(DIR, existsSync(join(DIR, 'lockdiff.md')) ? 'lockdiff.md' : 'lockdiff.json')}` });
  if (r.status !== 3) finish('abandoned', { step: 'lockfile-diff', reason: `the gate did not run to its end (exit ${r.status}): ${explain(r)}` });
  finish('abandoned', { step: 'lockfile-diff', reason: `high finding(s) — see ${join(DIR, 'lockdiff.md')} (cooldown violation, new install script, removed version…)` });
}
// ineffective holds, second form: the held signal is new-publisher(X) and OTHER packages published by X for the first
// time entered with this lot (typically sibling packages of the held one's monorepo, pulled by a third package). The
// held name never appears in the tree at the signalled version, so the check above cannot see it.
if (plan?.held?.length) {
  let ld = null; try { ld = JSON.parse(readFileSync(join(DIR, 'lockdiff.json'), 'utf8')); } catch {}
  const extra = samePublisherEntries(plan.held, ld?.verified, N).filter(e => !(verdict.heldIneffective || []).some(x => x.name === e.name && x.version === e.version));
  if (extra.length) verdict.heldIneffective = [...(verdict.heldIneffective || []), ...extra];
}

// ---- 4. install without scripts, isolated cache, allowed rebuilds
const install = PM === 'npm'
  ? `npm ci --ignore-scripts --no-audit --no-fund --cache ${q(join(ART, 'npm-cache'))}`
  : `pnpm install --frozen-lockfile --ignore-scripts --store-dir ${q(join(ART, 'pnpm-store'))}${ageExclude}`; // pnpm age-checks a frozen lockfile too
r = sh(install);
writeFileSync(join(DIR, 'install.log'), (r.stdout || '') + (r.stderr || ''));
// a peer conflict refused only here is a resolution failure, not an install one (the relock let it through)
if (r.status !== 0) finish('abandoned', { step: /ERESOLVE|ERR_PNPM_PEER/.test((r.stdout || '') + (r.stderr || '')) ? 'relock:peer' : 'install', reason: explain(r) });
// named packages only: a bare `rebuild` would run every package's install scripts
const rebuilt = String(opt('rebuild') || '').split(/[\s,]+/).filter(Boolean);
if (rebuilt.length) {
  r = sh(`${PM} rebuild ${rebuilt.map(q).join(' ')}`);
  if (r.status !== 0) finish('abandoned', { step: 'rebuild', reason: tail(r) });
}

// ---- 5. project gate
const mode = opt('gate-mode', ['D', 'R'].includes(KIND) ? 'full' : 'quick'); // a removal can break build/e2e only
r = node('gate.mjs', `--config ${q(resolve(opt('gate')))} --cwd ${q(WT)} --out ${q(join(DIR, 'gate'))} --mode ${q(mode)}${opt('baseline') ? ' --baseline ' + q(resolve(opt('baseline'))) : ''}`);
process.stdout.write(r.stdout || '');
// gate exit 2 = usage (bad config, missing baseline…): not a red lot, so neither abandoned for a reason in the code
// nor bisected
if (r.status === 2) finish('usage-error', { step: 'usage:gate', reason: (r.stderr || r.stdout || '').trim().slice(-2000) || 'gate usage error (exit 2)' });
if (r.status !== 0) {
  let g = {}; try { g = JSON.parse(readFileSync(join(DIR, 'gate', 'gate.json'), 'utf8')); } catch {}
  finish('abandoned', { step: `gate:${g.firstFailure?.step ?? '?'}`, reason: g.firstFailure?.reason ?? 'gate red', log: g.firstFailure?.log, tail: g.firstFailure?.tail });
}

// ---- 5b. optional visual check of the AFTER build against the BEFORE shots (UI profile: catch a font/CSS change of a
// lot right away instead of at Phase 5 — measured: a CSS framework minor changed the default font stack, seen only at the end).
if (flag('visual')) {
  for (const k of ['visual-routes', 'visual-ref', 'serve']) if (!opt(k)) finish('abandoned', { step: 'visual:args', reason: `--visual needs --${k}` });
  const VD = join(DIR, 'visual');
  const servers = join(ART, 'servers'), sname = `lot-${LOT.replace(/[^\w.-]+/g, '_')}`;
  r = node('serve.mjs', `start --name ${q(sname)} --dir ${q(servers)} --cwd ${q(WT)} --cmd ${q(opt('serve'))} --port auto`);
  if (r.status !== 0) finish('abandoned', { step: 'visual:serve', reason: tail(r) });
  const base = r.stdout.trim().split('\n').pop().trim();
  const cap = node('capture.mjs', `--base ${q(base)} --routes ${q(resolve(opt('visual-routes')))} --out ${q(join(VD, 'after'))} ${opt('capture-args') || ''}`, { cwd: process.cwd() }); // relative paths in --capture-args: from where apply-lot was called
  node('serve.mjs', `stop --name ${q(sname)} --dir ${q(servers)}`);
  if (cap.status !== 0) finish('abandoned', { step: 'visual:capture', reason: tail(cap) });
  const cmp = node('visual-compare.mjs', `${q(resolve(opt('visual-ref')))} ${q(join(VD, 'after'))} --out ${q(join(VD, 'diff'))} --json ${q(join(VD, 'compare.json'))}${opt('visual-noise') ? ' --noise ' + q(resolve(opt('visual-noise'))) : ''}`);
  // exit 1 is a difference; any other failure compared nothing (no report.json, no image): not a difference, not bisected
  if (cmp.status !== 0 && cmp.status !== 1) finish('abandoned', { step: 'visual:compare', reason: `nothing compared with ${opt('visual-ref')} (${tail(cmp, 3)})` });
  verdict.visual = { status: cmp.status === 0 ? 'identical' : 'different', compare: join(VD, 'compare.json') };
  if (cmp.status !== 0) finish('abandoned', { step: 'visual', reason: `visual difference vs ${opt('visual-ref')} — see ${join(VD, 'diff')} (${tail(cmp, 3)})` });
}

// ---- 6. message, then commit / keep / dry run
const msgArgs = [`--prev ${q(prevLock)}`, `--next ${q(join(WT, LOCK))}`, `--lot ${KIND}`, `--cooldown-days ${COOL}`, `--registry ${q(REGISTRY)}`, `--out ${q(join(DIR, 'msg.txt'))}`,
  opt('lang') ? `--lang ${q(opt('lang'))}` : '', opt('breaking') ? `--breaking ${q(opt('breaking'))}` : '', opt('advisories') ? `--advisories ${q(opt('advisories'))}` : '',
  `--lockdiff ${q(join(DIR, 'lockdiff.json'))}`, opt('plan') ? `--plan ${q(resolve(opt('plan')))}` : ''].filter(Boolean).join(' ');
r = node('commit-msg.mjs', msgArgs);
if (r.status !== 0) finish('abandoned', { step: 'commit-msg', reason: (r.stderr || '').trim() });
if (flag('no-commit')) finish('green-not-committed');
if (flag('keep')) finish('green-kept', { msg: join(DIR, 'msg.txt') });
const files = [PKG, LOCK, ...(existsSync(join(WT, 'pnpm-workspace.yaml')) ? ['pnpm-workspace.yaml'] : [])];
r = sh(`git add -- ${files.map(q).join(' ')} && git commit -q -F ${q(join(DIR, 'msg.txt'))} && git rev-parse --short HEAD`);
if (r.status !== 0) finish('abandoned', { step: 'commit', reason: (r.stderr || r.stdout).trim() });
finish('committed', { sha: r.stdout.trim().split('\n').pop() });

// ---- bisection (called from finish on a red lot with --bisect; the worktree is already restored)
function bisect() {
  const prev = readLock(prevLock).direct;
  // family keys, '@' stripped so that "@x/a" and "x" meet (same rule as plan-lots: @playwright/test + playwright,
  // @tailwindcss/postcss + tailwindcss, @typescript-eslint/* + typescript-eslint); also the name prefix (react/react-dom)
  const famKeys = n => n.startsWith('@') ? [n.split('/')[0].slice(1)] : [n, n.split('-')[0]];
  const typesBase = n => n.startsWith('@types/') ? n.slice(7).replace(/^(.+)__(.+)$/, '@$1/$2') : null;
  const names = new Set(wanted.map(nameOf));
  // units: same family key + same current + same target version (any shared key joins); @types/x joins x
  let units = [];
  const byName = new Map();
  for (const w of wanted.filter(w => !(typesBase(nameOf(w)) && names.has(typesBase(nameOf(w)))))) {
    const n = nameOf(w), keys = famKeys(n).map(k => `${k}@${prev[n]?.version}>${verOf(w)}`);
    const joined = units.filter(u => u.keys.some(k => keys.includes(k)));
    const u = { keys: [...keys, ...joined.flatMap(j => j.keys)], members: [...joined.flatMap(j => j.members), w] };
    units = [...units.filter(x => !joined.includes(x)), u];
  }
  units = units.map(u => u.members);
  for (const u of units) for (const w of u) byName.set(nameOf(w), u);
  for (const w of wanted.filter(w => typesBase(nameOf(w)) && names.has(typesBase(nameOf(w))))) byName.get(typesBase(nameOf(w))).push(w);
  units.sort((a, b) => LINT_TOOLS.test(nameOf(b[0])) - LINT_TOOLS.test(nameOf(a[0])));
  // child arguments: everything but the lot selection and the final-step options
  // (rebuilt from the parsed options, so that --name=value and --name value are passed on alike)
  const VISUAL = new Set(['visual', 'visual-routes', 'visual-ref', 'serve', 'visual-noise', 'capture-args']);
  const DROP = new Set(['set', 'group', 'lot', 'bisect', 'no-commit', 'keep', ...VISUAL]);
  const asArgs = list => list.flatMap(({ name, value }) => value === true ? [`--${name}`] : value === false ? [] : [`--${name}`, value]);
  const args = asArgs(given.filter(g => !DROP.has(g.name)));
  // the visual check: on the final commit always (never commit the rest unchecked), on the halves when it is what failed
  const visArgs = asArgs(given.filter(g => VISUAL.has(g.name)));
  const halfExtra = verdict.step === 'visual' ? visArgs : [];
  const finalExtra = [...visArgs, ...(flag('keep') ? ['--keep'] : [])];
  // (--plan stays: with --set it only provides the holds for the checks and the message)
  let n = 0;
  const runs = [], interactions = [];
  const child = (id, set, extra) => {
    const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args, '--lot', id, '--set', set.join(','), ...extra], { encoding: 'utf8', maxBuffer: 1 << 28 });
    let v = {}; try { v = JSON.parse(readFileSync(join(ART, id, 'verdict.json'), 'utf8')); } catch {}
    return { res, v };
  };
  const test = us => {
    const id = `${LOT}~b${++n}`, set = us.flat();
    const { res, v } = child(id, set, ['--no-commit', ...halfExtra]);
    runs.push({ lot: id, set, status: v.status || `exit ${res.status}`, step: v.step, reason: v.reason });
    console.log(`  bisect ${id}: ${set.join(', ')} -> ${v.status || 'exit ' + res.status}${v.step ? ` (${v.step})` : ''}`);
    if (res.status === 4) { Object.assign(verdict, { status: 'STOP', bisect: { runs } }); saveVerdict(); console.log(`${LOT}: STOP during bisection (${id})`); process.exit(4); }
    // a usage error says nothing about the half: stop rather than take it for a culprit
    if (res.status === 2) { usageStop(id, res, v, runs); }
    return res.status === 0;
  };
  const bad = us => {
    if (us.length === 1) return us;
    const h1 = us.slice(0, Math.ceil(us.length / 2)), h2 = us.slice(h1.length);
    const ok1 = test(h1), ok2 = test(h2);
    if (ok1 && ok2) { interactions.push(us.flat()); return us; } // red only together: keep the whole set out
    return [...(ok1 ? [] : bad(h1)), ...(ok2 ? [] : bad(h2))];
  };
  console.log(`${LOT}: red (${verdict.step}) — bisecting ${units.length} unit(s)`);
  const culprits = units.length > 1 ? bad(units) : units;
  const rest = units.filter(u => !culprits.includes(u));
  verdict.bisect = { units: units.map(u => u.join(' + ')), culprits: culprits.map(u => u.join(' + ')), interactions, runs };
  if (!rest.length) {
    verdict.status = 'abandoned';
    saveVerdict();
    console.log(`${LOT}: abandoned — no unit is green without the others (culprits: ${verdict.bisect.culprits.join('; ')})`); process.exit(1);
  }
  const final = `${LOT}~rest`;
  const { res, v } = child(final, rest.flat(), finalExtra);
  verdict.final = { lot: final, status: v.status || `exit ${res.status}`, sha: v.sha, step: v.step, reason: v.reason };
  // the rest exiting 2 (usage) is not a red rest: usage-error, exit 2, never "abandoned" nor delivered
  if (res.status === 2) usageStop(final, res, v, runs);
  verdict.status = ['committed', 'green-kept'].includes(v.status) ? 'bisected' : res.status === 4 ? 'STOP' : 'abandoned';
  saveVerdict();
  console.log(`${LOT}: ${verdict.status} — culprits: ${verdict.bisect.culprits.join('; ')}${interactions.length ? ' (interaction)' : ''}; rest ${verdict.final.status}${v.sha ? ' ' + v.sha : ''}`);
  process.exit(verdict.status === 'bisected' ? 0 : res.status === 4 ? 4 : 1);
}

// a bisection child that exited 2: the whole lot is a usage error (fix the invocation and rerun), exit 2
function usageStop(id, res, v, runs) {
  Object.assign(verdict, { status: 'usage-error', step: /^usage:/.test(v.step || '') ? v.step : `usage:${v.step || id}`, reason: String(v.reason || res.stderr || 'usage error (exit 2)').trim().slice(-2000) });
  verdict.bisect = { ...(verdict.bisect || {}), runs };
  saveVerdict();
  console.log(`${LOT}: usage error during bisection (${id}): ${verdict.reason.slice(-500)}`);
  process.exit(2);
}
