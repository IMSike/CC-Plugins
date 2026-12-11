#!/usr/bin/env node
// audit-normalize.mjs — run or read `npm audit --json` / `pnpm audit --json` and emit one normalized list:
//   { package, version, id, ghsa, url, title, severity, vulnerableRange, patchedVersions, paths[], fixAvailable }
// Usage:
//   node audit-normalize.mjs [--dir <project>] [--pm npm|pnpm] [--input <raw-report.json>] [--prod]
// Without --input the audit is run in --dir (lockfile only; node_modules not required — verified for npm 11.19 / pnpm 12.18).
// Exit code: 0 = ok (findings may be non-empty), 2 = audit could not be produced.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectPM, loadGraph, pathsTo, run, satisfies, validRange } from './pm-lib.mjs';
import { parseArgs } from './lib/args.mjs';

const SEV = ['info', 'low', 'moderate', 'high', 'critical'];
const ghsaOf = (s) => (/(GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})/i.exec(String(s || '')) || [])[1] || null;

function extractJson(text) {
  const i = text.indexOf('{');
  if (i < 0) throw new Error(`no JSON in audit output: ${text.slice(0, 300)}`);
  return JSON.parse(text.slice(i));
}

function runAudit(pm, dir, { prod = false } = {}) {
  const args = ['audit', '--json'];
  if (prod) args.push(pm === 'npm' ? '--omit=dev' : '--prod');
  const r = run(pm, args, { cwd: dir });
  // npm and pnpm both exit 1 when vulnerabilities are found: the exit code is NOT an error signal.
  let report;
  try { report = extractJson(r.stdout); } catch (e) { throw new Error(`${pm} audit failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 600)}`); }
  if (report.error) throw new Error(`${pm} audit error ${report.error.code}: ${report.error.summary}`);
  return report;
}

function normalizeAudit(report, { pm, graph = null } = {}) {
  pm ||= report.auditReportVersion ? 'npm' : 'pnpm';
  const out = new Map();
  const add = (rec) => {
    const k = `${rec.ghsa || rec.id}|${rec.package}|${rec.version}`;
    const prev = out.get(k);
    if (prev) prev.paths = [...new Set([...prev.paths, ...rec.paths])];
    else out.set(k, rec);
  };
  if (pm === 'npm') {
    if (report.auditReportVersion !== 2) throw new Error(`unsupported npm auditReportVersion ${report.auditReportVersion}`);
    for (const [name, v] of Object.entries(report.vulnerabilities || {})) {
      const fix = v.fixAvailable === true ? { available: true }
        : v.fixAvailable && typeof v.fixAvailable === 'object' ? { available: true, via: v.fixAvailable } : { available: false };
      for (const adv of v.via.filter((x) => typeof x === 'object')) {
        for (const node of v.nodes) {
          const version = graph?.nodes.get(node)?.version ?? null;
          // npm groups advisories per package NAME; keep only advisories whose range matches this node's version.
          // A prerelease counts (1.0.0-rc.1 is inside "<1.0.1"); a range this parser cannot read keeps the finding.
          if (version && validRange(adv.range) && !satisfies(version, adv.range, { includePrerelease: true })) continue;
          add({
            package: name, version, id: adv.source, ghsa: ghsaOf(adv.url), url: adv.url, title: adv.title,
            severity: adv.severity, vulnerableRange: adv.range, patchedVersions: null,
            paths: graph ? pathsTo(graph, node).map((p) => p.join('>')) : [node],
            isDirect: v.isDirect, fixAvailable: fix,
          });
        }
      }
    }
  } else {
    // pnpm always prints "advisories" ({} when there is none): without it this is not an audit report, not a clean one
    if (!report.advisories || typeof report.advisories !== 'object' || Array.isArray(report.advisories)) throw new Error('unsupported pnpm audit report: no "advisories" object');
    for (const adv of Object.values(report.advisories)) {
      const patched = adv.patched_versions;
      const available = !!patched && patched !== '<0.0.0' && !/^none$/i.test(patched);
      for (const f of adv.findings || []) {
        add({
          package: adv.module_name, version: f.version, id: adv.id, ghsa: adv.github_advisory_id || ghsaOf(adv.url), url: adv.url,
          title: adv.title, severity: adv.severity, vulnerableRange: adv.vulnerable_versions, patchedVersions: patched,
          paths: (f.paths || []).map((p) => p.replace(/^\.>/, '')), dev: f.dev,
          fixAvailable: available ? { available: true, patchedVersions: patched } : { available: false },
        });
      }
    }
  }
  return [...out.values()].sort((a, b) => SEV.indexOf(b.severity) - SEV.indexOf(a.severity) || a.package.localeCompare(b.package) || String(a.ghsa).localeCompare(String(b.ghsa)));
}

export function auditProject(dir, pm, opts = {}) {
  const report = runAudit(pm, dir, opts);
  let graph = null;
  try { graph = loadGraph(pm, dir); } catch { /* lockfile unreadable: versions for npm will be null */ }
  return normalizeAudit(report, { pm, graph });
}
export const findingKey = (f) => `${f.ghsa || f.id}|${f.package}|${f.version}`;

// ---------------------------------------------------------------- CLI
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { opt, flag } = parseArgs(process.argv.slice(2), { values: ['dir', 'pm', 'input'], flags: ['prod'] });
  const dir = path.resolve(opt('dir') || '.');
  try {
    const pm = opt('pm') || detectPM(dir).pm;
    if (pm !== 'npm' && pm !== 'pnpm') throw new Error(`unsupported package manager: ${pm}`);
    let findings;
    if (opt('input')) {
      let graph = null; try { graph = loadGraph(pm, dir); } catch {}
      findings = normalizeAudit(JSON.parse(fs.readFileSync(opt('input'), 'utf8')), { pm, graph });
    } else findings = auditProject(dir, pm, { prod: flag('prod') });
    const bySeverity = Object.fromEntries(SEV.map((s) => [s, findings.filter((f) => f.severity === s).length]));
    process.stdout.write(JSON.stringify({ pm, dir, count: findings.length, bySeverity, findings }, null, 2) + '\n');
  } catch (e) {
    process.stderr.write(`audit-normalize: ${e.message}\n`);
    process.exit(2);
  }
}
