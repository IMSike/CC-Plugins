#!/usr/bin/env node
// flaky-ab.mjs — compare the failure rate of an unstable test between dependency states, at constant environment.
//
// usage: node flaky-ab.mjs --wt <worktree> --variants base=<git ref>,after=<git ref>[,name=<ref>…] --out <dir>
//                          --cmd "<test command; {n} = repetitions>" [--n 20] [--rounds 3] [--alpha 0.05] [--min-diff 0.10]
//                          [--files package.json,<lockfile>] [--install "<cmd>"] [--cache <dir>] [--rebuild "a b"] [--env K=V,K=V]
//   e.g. --cmd "npx playwright test tests/e2e/nav.spec.ts --project=firefox -g 'responsive' --repeat-each={n} --retries=0 --reporter=line"
//        --cmd "npx jest src/x.test.ts -t 'name'"  (no {n}: the command runs n times, one trial per run, exit code)
//
// Why: a test already unstable at the base (e.g. 37 % failures) cannot be judged by "rerun x10, rate not above the
// base". Measured on a real run: the SAME code gave 30 % to 55 % depending on the series and on the worktree (a fresh
// copy of the base: 48 % vs 30 %), so a lot was blamed, then cleared, then nothing was delivered. Here:
//   - every variant runs in the SAME worktree (only the files of --files change, then a frozen install without
//     scripts), so the environment is shared;
//   - variants are INTERLEAVED in rounds, order reversed every other round (A B / B A …) to cancel drift (machine
//     load, caches warming up);
//   - each variant is compared with the FIRST one (the reference) by a one-sided Fisher exact test: "worse" only if
//     p < alpha AND the rate is higher by >= min-diff. Otherwise "no-evidence": the measurement does not show a
//     degradation (it does not prove there is none: the report gives the counts and the 95 % interval).
// Counting: the LAST "N failed" / "N passed" (and "N flaky", counted as failed) of the output are read (Playwright,
// Jest, Vitest summaries); none found => one trial per run, by exit code. Use --retries=0 (Playwright) so that a
// retried test counts as failed.
// Rule 2: variants must be lockfiles already through lockfile-diff (the base, or commits made by apply-lot).
// Output: <out>/flaky-ab.json (counts per variant and per round, p-values, verdicts), one log per run.
// A variant (or the reference) with no trial counted at all gets "no-data": nothing was measured, it is never green.
// Options: --n and --rounds whole numbers >= 1, --alpha strictly between 0 and 1, --min-diff a number >= 0; an unknown
// option, or one left without its value, is a usage error too.
// Exit: 0 no variant worse · 1 at least one "worse" · 2 usage / install error · 3 no "worse" but at least one "no-data"
// · 130/143 interrupted (SIGINT/SIGTERM).
// The files and the install are put back to HEAD on every exit after the first variant: an install error, Ctrl-C
// (SIGINT) or, on POSIX, SIGTERM. A signal stops the measure after the command running at that moment (a test run or an
// install: the stop may take that long; that command is not counted), then HEAD is restored (which takes an install).
// Windows: SIGTERM cannot be caught (the process dies at once and HEAD is NOT restored); only Ctrl-C restores. By hand:
// git -C <wt> checkout HEAD -- <the --files>, then the frozen install without scripts and the --rebuild.
// Long (variants x rounds x n runs): run it in the background.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { q } from './lib/shell.mjs';

import { parseArgs, usageError } from './lib/args.mjs';

const { opt, num, positionals } = parseArgs(process.argv.slice(2), { values: ['wt', 'variants', 'out', 'cmd', 'n', 'rounds', 'alpha', 'min-diff', 'files', 'install', 'cache', 'rebuild', 'env'] });
const WT = opt('wt') && resolve(opt('wt')), OUT = opt('out') && resolve(opt('out')), CMD = opt('cmd');
const variants = (opt('variants') || '').split(',').filter(Boolean).map(s => { const i = s.indexOf('='); return { name: s.slice(0, i), ref: s.slice(i + 1) }; });
if (positionals.length || !WT || !OUT || !CMD || variants.length < 2 || variants.some(v => !v.name || !v.ref)) {
  console.error('usage: flaky-ab.mjs --wt <wt> --variants base=<ref>,after=<ref> --out <dir> --cmd "<cmd with {n}>" [--n 20] [--rounds 3]'); process.exit(2);
}
// a bad number is a usage error, never NaN: NaN rounds measure nothing, and a NaN alpha / min-diff makes every
// comparison "no-evidence" (green) whatever the counts
const N = num('n', 20, { min: 1, integer: true }), ROUNDS = num('rounds', 3, { min: 1, integer: true });
const ALPHA = num('alpha', 0.05), MIN_DIFF = num('min-diff', 0.10);
if (!(ALPHA > 0 && ALPHA < 1)) usageError(`--alpha ${ALPHA}: expected a number strictly between 0 and 1`);
mkdirSync(OUT, { recursive: true });
const env = { ...process.env, CI: process.env.CI || '1' };
for (const kv of (opt('env') || '').split(',').filter(Boolean)) { const i = kv.indexOf('='); env[kv.slice(0, i)] = kv.slice(i + 1); }
const sh = (cmd, o = {}) => spawnSync('bash', ['-c', cmd], { cwd: WT, env, encoding: 'utf8', maxBuffer: 1 << 28, ...o });

const PM = existsSync(join(WT, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
const files = (opt('files') || ['package.json', PM === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json', ...(existsSync(join(WT, 'pnpm-workspace.yaml')) ? ['pnpm-workspace.yaml'] : [])].join(',')).split(',');
const install = opt('install') || (PM === 'npm'
  ? `npm ci --ignore-scripts --no-audit --no-fund${opt('cache') ? ' --cache ' + q(opt('cache')) : ''}`
  : `pnpm install --frozen-lockfile --ignore-scripts${opt('cache') ? ' --store-dir ' + q(opt('cache')) : ''}`);
const rebuild = opt('rebuild') ? `${PM} rebuild ${opt('rebuild').split(/[\s,]+/).filter(Boolean).map(q).join(' ')}` : null;

if (sh(`git status --porcelain -- ${files.map(q).join(' ')}`).stdout.trim()) { console.error(`uncommitted changes in ${files.join(', ')}: commit or restore them first`); process.exit(2); }
for (const v of variants) if (sh(`git rev-parse --verify ${q(v.ref + '^{commit}')}`).status !== 0) { console.error(`unknown ref ${v.ref}`); process.exit(2); }

// the long commands (checkout, install, rebuild, the measured command) run asynchronously: the event loop stays free,
// so a SIGINT/SIGTERM handler runs while they do (with spawnSync it never would, and the default termination — which
// the handler replaces — would be lost too)
function shAsync(cmd) {
  return new Promise(done => {
    const child = spawn('bash', ['-c', cmd], { cwd: WT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.on('error', e => done({ status: 127, signal: null, stdout, stderr: stderr + e.message }));
    child.on('close', (status, signal) => done({ status, signal, stdout, stderr }));
  });
}
async function use(ref) {
  let r = await shAsync(`git checkout ${q(ref)} -- ${files.filter(f => sh(`git cat-file -e ${q(ref + ':' + f)}`).status === 0).map(q).join(' ')}`);
  if (r.status !== 0) return r;
  r = await shAsync(install); if (r.status !== 0) return r;
  return rebuild ? shAsync(rebuild) : r;
}
const lastNum = (s, word) => { const m = [...s.matchAll(new RegExp(`(\\d+) ${word}\\b`, 'g'))]; return m.length ? Number(m.at(-1)[1]) : null; };

// a stop (install error, Ctrl-C, SIGTERM) leaves the loop by throwing, so that `finally` puts HEAD back;
// process.exit() inside the try would skip it. A signal is noted while a command runs and acted on when it ends: the
// command it interrupted (killed by the same Ctrl-C, or left to finish) is not counted. Windows: Ctrl-C (SIGINT) is
// caught, SIGTERM is not (the process dies at once, HEAD is not restored).
class Stop extends Error { constructor(message, code) { super(message); this.code = code; } }
let signalled = null;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { signalled = signalled || s; });
// after a command: a child killed by SIGINT/SIGTERM (Ctrl-C reaches the whole process group) is an interruption even if
// our own handler has not run yet; a failed command waits a moment for that handler (Windows reports no signal)
async function checkSignal(r) {
  if (!signalled && r && ['SIGINT', 'SIGTERM'].includes(r.signal)) signalled = r.signal;
  if (!signalled && r && r.status !== 0) await new Promise(done => setTimeout(done, 100));
  if (signalled) throw new Stop(`interrupted (${signalled}): HEAD restored`, signalled === 'SIGINT' ? 130 : 143);
}

const res = Object.fromEntries(variants.map(v => [v.name, { ref: v.ref, failed: 0, total: 0, rounds: [] }]));
let k = 0, stop = null;
try {
  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 ? [...variants].reverse() : variants;
    for (const v of order) {
      const r0 = await use(v.ref);
      await checkSignal(r0);
      if (r0.status !== 0) throw new Stop(`install of ${v.name} (${v.ref}) failed:\n${((r0.stdout || '') + (r0.stderr || '')).split('\n').slice(-15).join('\n')}`, 2);
      let failed = 0, total = 0, out = '';
      const runs = CMD.includes('{n}') ? [CMD.replaceAll('{n}', String(N))] : Array(N).fill(CMD);
      for (const c of runs) {
        const r = await shAsync(c); await checkSignal(r); const o = (r.stdout || '') + (r.stderr || ''); out += `\n$ ${c}\n${o}\nexit ${r.status}\n`;
        const f = lastNum(o, 'failed'), p = lastNum(o, 'passed'), fl = lastNum(o, 'flaky');
        if (f == null && p == null) { total++; if (r.status !== 0) failed++; }
        else { failed += (f || 0) + (fl || 0); total += (f || 0) + (fl || 0) + (p || 0); }
      }
      const log = join(OUT, `${String(++k).padStart(2, '0')}-r${round + 1}-${v.name}.log`);
      writeFileSync(log, out);
      res[v.name].failed += failed; res[v.name].total += total; res[v.name].rounds.push({ round: round + 1, failed, total, log });
      console.log(`round ${round + 1} ${v.name.padEnd(12)} ${failed}/${total} failed`);
    }
  }
} catch (e) {
  if (!(e instanceof Stop)) throw e;
  stop = e;
} finally {
  // back to HEAD (files AND node_modules), whatever happened; a second signal does not cut this short
  const r = await use('HEAD'); if (r.status !== 0) console.error('WARNING: could not restore HEAD install — run the install by hand');
}
if (stop) { console.error(stop.message); process.exit(stop.code); }

// one-sided Fisher exact test: P(variant has >= a failures | margins), H1 = variant fails more than the reference
const lf = (() => { const c = [0]; return n => { for (let i = c.length; i <= n; i++) c[i] = c[i - 1] + Math.log(i); return c[n]; }; })();
const lC = (n, k) => lf(n) - lf(k) - lf(n - k);
function fisherGreater(fa, na, fr, nr) { // fa/na variant, fr/nr reference: hypergeometric upper tail
  const K = fa + fr, T = na + nr;
  let p = 0; for (let a = fa; a <= Math.min(na, K); a++) if (K - a <= nr) p += Math.exp(lC(K, a) + lC(T - K, na - a) - lC(T, na));
  return Math.min(1, p);
}
const ref = variants[0].name, R = res[ref];
const rate = x => x.total ? x.failed / x.total : 0;
const report = { cmd: CMD, n: N, rounds: ROUNDS, alpha: ALPHA, minDiff: MIN_DIFF, reference: ref, variants: res, comparisons: [] };
for (const v of variants.slice(1)) {
  const V = res[v.name], d = rate(V) - rate(R);
  const se = Math.sqrt(rate(V) * (1 - rate(V)) / Math.max(1, V.total) + rate(R) * (1 - rate(R)) / Math.max(1, R.total));
  const p = fisherGreater(V.failed, V.total, R.failed, R.total);
  // no trial counted (a command that prints "0 passed", a filter matching nothing): nothing was measured, never green
  const verdict = !V.total || !R.total ? 'no-data' : p < ALPHA && d >= MIN_DIFF ? 'worse' : 'no-evidence';
  report.comparisons.push({ variant: v.name, rate: +rate(V).toFixed(3), referenceRate: +rate(R).toFixed(3), diff: +d.toFixed(3), ci95: [+(d - 1.96 * se).toFixed(3), +(d + 1.96 * se).toFixed(3)], pOneSided: +p.toFixed(4), verdict });
}
writeFileSync(join(OUT, 'flaky-ab.json'), JSON.stringify(report, null, 2));
console.log(`\nreference ${ref}: ${R.failed}/${R.total} (${(100 * rate(R)).toFixed(0)} %)`);
for (const c of report.comparisons) console.log(`${c.variant.padEnd(12)} ${res[c.variant].failed}/${res[c.variant].total} (${(100 * c.rate).toFixed(0)} %)  diff ${(100 * c.diff).toFixed(0)} pts [${(100 * c.ci95[0]).toFixed(0)}, ${(100 * c.ci95[1]).toFixed(0)}]  p=${c.pOneSided}  ${c.verdict.toUpperCase()}`);
process.exitCode = report.comparisons.some(c => c.verdict === 'worse') ? 1 : report.comparisons.some(c => c.verdict === 'no-data') ? 3 : 0;
