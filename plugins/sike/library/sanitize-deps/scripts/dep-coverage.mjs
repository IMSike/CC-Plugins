#!/usr/bin/env node
// dep-coverage.mjs — for each upgraded dependency, which application files use it and are they exercised by the tests?
//
// usage: node dep-coverage.mjs --root <worktree> (--pkgs a,b,c | --prev <lock> --next <lock> [--types prod,dev,optional])
//                              [--coverage <coverage-final.json | lcov.info>] [--min 80] [--json-out f] [--md-out f]
//
// Importers: tracked source files (git ls-files) that import the package or one of its subpaths
//   (import … from 'x' · import 'x' · import('x') · require('x') · export … from 'x'), test files excluded.
//   Test files (test folders, fixtures, mocks, *.test/spec/e2e/cy/stories, test setup files) and config files share their
//   definition with dep-usage (lib/source-files.mjs).
// Tests: test/spec files that import that importer (relative path, extension-less, index-aware) — direct references only.
// Coverage: istanbul JSON (jest/vitest --coverage.reporter=json, c8 --reporter=json) = statements;
//           lcov.info = lines. Generate it on the AFTER worktree with the CI test command + coverage flag.
// Config files (*.config.*, rc files, scripts/ tools/ bin/ folders, config files of known tools) are listed apart ("config") and never decide the verdict:
//   next.config.ts importing "next" says nothing about the application code the tests exercise.
// Verdict per package (application importers only):
//   "covered"   every importer >= --min %          "partial"  some importers exercised (> 0 %), not all >= --min
//   "uncovered" no importer exercised at all (all at 0 % or absent from the coverage report)
//   "unused"    no application importer (config / build / tooling only)        "no-coverage-data"
// Also per package: "apis" = the names imported from it (named / default / namespace / require destructuring), i.e. what
//   to look for in the changelog from -> to; "share" = exercised importers / importers.
// Exit 0 whatever the verdicts (it informs the Phase 5 "Couverture des changements" line; the decision stays in SKILL.md),
// 2 on a usage error.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, relative, dirname, extname } from 'node:path';
import { readLockfile } from './lockfiles.mjs';
import { SRC, TEST, CONFIG, trackedFiles, reader, esc } from './lib/source-files.mjs';
import { parseArgs } from './lib/args.mjs';

const { opt, num } = parseArgs(process.argv.slice(2), { values: ['root', 'pkgs', 'prev', 'next', 'types', 'coverage', 'min', 'json-out', 'md-out'] });
const root = resolve(opt('root', '.'));
const MIN = num('min', 80);
let pkgs = opt('pkgs') ? opt('pkgs').split(',').filter(Boolean) : null;
if (!pkgs && opt('prev') && opt('next')) {
  const P = readLockfile(opt('prev')), N = readLockfile(opt('next'));
  const types = opt('types', 'prod,optional').split(',');
  pkgs = Object.keys(N.direct).filter(n => types.includes(N.direct[n].type) && P.direct[n]?.version !== N.direct[n].version);
}
if (!pkgs) { console.error('usage: dep-coverage.mjs --root <dir> (--pkgs a,b | --prev lock --next lock) [--coverage f]'); process.exit(2); }

const files = trackedFiles(root).filter(f => SRC.test(f));
const srcAll = files.filter(f => !TEST.test(f));
const srcFiles = srcAll.filter(f => !CONFIG.test(f)), configFiles = srcAll.filter(f => CONFIG.test(f)), testFiles = files.filter(f => TEST.test(f));
const read = reader(root);
const importRe = p => new RegExp(`(?:from\\s*|import\\s*\\(?\\s*|require\\s*\\(\\s*)['"\`]${esc(p)}(?:/[^'"\`]*)?['"\`]`);

// coverage
const cov = new Map(); let covKind = null;
const covFile = opt('coverage');
if (covFile && existsSync(covFile)) {
  const text = readFileSync(covFile, 'utf8');
  if (covFile.endsWith('.json')) {
    covKind = 'statements';
    for (const [f, d] of Object.entries(JSON.parse(text))) {
      const s = Object.values(d.s || {}); const rel = relative(root, resolve(d.path || f)).replace(/\\/g, '/');
      cov.set(rel, s.length ? Math.round(1000 * s.filter(n => n > 0).length / s.length) / 10 : 100);
    }
  } else {
    covKind = 'lines';
    let cur = null, lf = 0, lh = 0;
    for (const l of text.split(/\r?\n/)) {
      if (l.startsWith('SF:')) { cur = relative(root, resolve(root, l.slice(3))).replace(/\\/g, '/'); lf = lh = 0; }
      else if (l.startsWith('LF:')) lf = +l.slice(3); else if (l.startsWith('LH:')) lh = +l.slice(3);
      else if (l === 'end_of_record' && cur) cov.set(cur, lf ? Math.round(1000 * lh / lf) / 10 : 100);
    }
  }
}

// tests referencing a source file (relative import resolving to it)
const testRefs = new Map();
for (const t of testFiles) {
  const txt = read(t);
  for (const m of txt.matchAll(/(?:from\s*|import\s*\(?\s*|require\s*\(\s*|jest\.mock\s*\(\s*|vi\.mock\s*\(\s*)['"`](\.{1,2}\/[^'"`]+|@\/[^'"`]+|~\/[^'"`]+)['"`]/g)) {
    let spec = m[1];
    let target = spec.startsWith('.') ? join(dirname(t), spec) : join('src', spec.slice(2)); // "@/x" and "~/x" -> src/x (common alias)
    target = target.replace(/\\/g, '/');
    const stem = target.replace(/\.(m?[jt]sx?|cjs)$/, '');
    for (const cand of [stem, stem + '/index']) (testRefs.get(cand) || testRefs.set(cand, new Set()).get(cand)).add(t);
  }
}
const testsOf = f => [...(testRefs.get(f.replace(/\.(m?[jt]sx?|cjs|cts|mts)$/, '')) || [])];

// names imported from package p (or its subpaths) in a source text
function apisOf(txt, p) {
  const q = esc(p) + `(?:/[^'"\`]*)?`;
  const names = new Set();
  for (const m of txt.matchAll(new RegExp(`import\\s+(type\\s+)?([^'"\`;]+?)\\s+from\\s*['"\`]${q}['"\`]`, 'g'))) {
    if (m[1]) continue; // import type { … }
    const clause = m[2];
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces) for (const n of braces[1].split(',')) { const t = n.trim(); if (!t || t.startsWith('type ')) continue; names.add(t.split(/\s+as\s+/)[0]); }
    const rest = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim();
    if (/^\*\s+as\s+/.test(rest)) names.add('* (namespace)'); else if (rest) names.add('default');
  }
  for (const m of txt.matchAll(new RegExp(`export\\s+\\{([^}]*)\\}\\s+from\\s*['"\`]${q}['"\`]`, 'g'))) for (const n of m[1].split(',')) { const x = n.trim().split(/\s+as\s+/)[0]; if (x) names.add(x); }
  for (const m of txt.matchAll(new RegExp(`(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*require\\(\\s*['"\`]${q}['"\`]\\s*\\)`, 'g'))) for (const n of m[1].split(',')) { const x = n.trim().split(':')[0].trim(); if (x) names.add(x); }
  if (new RegExp(`import\\s*['"\`]${q}['"\`]`).test(txt)) names.add('(side effect)');
  if (new RegExp(`import\\s*\\(\\s*['"\`]${q}['"\`]`).test(txt)) names.add('(dynamic import)');
  return names;
}
const result = [];
for (const p of pkgs) {
  const re = importRe(p);
  const importers = srcFiles.filter(f => re.test(read(f))).map(f => ({ file: f, coverage: cov.size ? (cov.has(f) ? cov.get(f) : null) : undefined, tests: testsOf(f), apis: [...apisOf(read(f), p)] }));
  const config = configFiles.filter(f => re.test(read(f)));
  const apis = [...new Set(importers.flatMap(i => i.apis))].sort();
  const exercised = importers.filter(i => i.coverage > 0).length;
  let verdict;
  if (!importers.length) verdict = 'unused';
  else if (!cov.size) verdict = 'no-coverage-data';
  else if (importers.every(i => i.coverage >= MIN)) verdict = 'covered';
  else if (exercised === 0) verdict = 'uncovered';
  else verdict = 'partial';
  result.push({ package: p, verdict, share: importers.length ? `${exercised}/${importers.length}` : null, apis, importers, config });
}
const out = { root, coverage: covFile ? { file: covFile, kind: covKind, files: cov.size } : null, min: MIN, packages: result };
if (opt('json-out')) writeFileSync(opt('json-out'), JSON.stringify(out, null, 2));
const L = [`| package | verdict | exercised | APIs used | importers (coverage ${covKind ?? 'n/a'}, direct tests) |`, '|---|---|---|---|---|'];
for (const r of result) L.push(`| ${r.package} | ${r.verdict} | ${r.share ?? '—'} | ${r.apis.slice(0, 15).join(', ')}${r.apis.length > 15 ? ' …' : ''} | ${r.importers.slice(0, 12).map(i => `\`${i.file}\` ${i.coverage === undefined ? '' : i.coverage == null ? '(absent from coverage)' : i.coverage + ' %'}${i.tests.length ? ` [${i.tests.length} test(s)]` : ''}`).join('<br>')}${r.importers.length > 12 ? `<br>… +${r.importers.length - 12}` : ''}${r.config.length ? `<br>config (not counted): ${r.config.join(', ')}` : ''} |`);
const md = L.join('\n') + '\n';
if (opt('md-out')) writeFileSync(opt('md-out'), md);
process.stdout.write(md);
