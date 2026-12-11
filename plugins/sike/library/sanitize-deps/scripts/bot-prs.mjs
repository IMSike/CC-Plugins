#!/usr/bin/env node
// bot-prs.mjs — list open dependency PRs from renovate / dependabot, extract (package, from, to),
// measure the age of every proposed version against the cooldown, optionally fetch base/head lockfiles.
// usage: node bot-prs.mjs -R owner/repo --cooldown-days N [--limit 50] [--fetch-locks <dir>] [--registry <url>] [--json-out f]
//   (-R and --repo are the same; every option also reads as --name=value; --cooldown-days is required, no default)
//   --registry: where versions are dated (default the npm registry; the project's own registry when .npmrc names one).
// Requires `gh` authenticated. All gh calls are printed (stderr) so they can be replayed by hand.
// PRs found through the "dependencies" label only are kept, but a PR whose author is not a bot (`bot: false`: not an app,
// no "[bot]" login, no renovate/ dependabot/ branch) is "out of scope": a person's PR is never acted upon.
// A packument the registry refuses or the network does not bring is "unreadable", never "not on the registry": the PR's
// verdict is then « registre illisible — à examiner à la main », never eligible. An age the registry does not give
// (version unknown, no or unreadable publication date, not an exact version) is UNKNOWN « âge inconnu — à examiner à la
// main », never eligible either.
// An npm alias (`npm:other@1.2.3`) is dated as the aliased package (other), never as the alias name.
// Exit 0; 1 without -R; 2 on usage error (--cooldown-days missing or not a whole number, bad --limit / --registry, an
// unknown option or one left without its value).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchPackument, registryArg } from './lib/registry.mjs';
import { parseArgs, COOLDOWN } from './lib/args.mjs';

const DEP_FILES = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|\.yarnrc\.yml)$/;
const FIELDS = 'number,title,author,headRefName,headRefOid,baseRefName,labels,files,createdAt,updatedAt,isDraft,mergeStateStatus,url';

// whether a PR comes from a dependency bot: gh's author (is_bot, an app login "app/…", a "[bot]" login) or, for a
// self-hosted renovate running under a plain account, its branch naming
export function isBot(p) {
  const a = p.author || {}, login = String(a.login || '');
  return a.is_bot === true || login.startsWith('app/') || /\[bot\]$/i.test(login) || /^(renovate|dependabot)\b/i.test(login)
    || /^(renovate|dependabot)\//.test(String(p.headRefName || ''));
}

// ---- extraction
function fromTitle(t) {
  // dependabot: "bump X from A to B [in /dir]" ; renovate: "update dependency X to vB" / "update X monorepo to vB" / "update X to vB"
  let m = /bump (\S+) from v?(\S+) to v?(\S+?)(?:\s+in\s+\S+)?$/i.exec(t);
  if (m) return [{ pkg: m[1], from: m[2], to: m[3], src: 'title' }];
  m = /update (?:dependency )?(\S+?)(?: monorepo)? to v?([0-9][^\s)]*)/i.exec(t);
  if (m) return [{ pkg: m[1], from: null, to: m[2], src: 'title' }];
  return [];
}
function fromBody(b) {
  const out = [];
  // dependabot table: | [name](url) | `A` | `B` |   renovate table: | [name](url) | dependencies | minor | `^1.2.3` -> `^1.3.0` |
  for (const line of (b || '').split('\n')) {
    const name = /^\|\s*\[([^\]]+)\]\(/.exec(line)?.[1];
    if (!name) continue;
    const codes = [...line.matchAll(/`([^`]+)`/g)].map(x => x[1]);
    const arrow = /`([^`]+)`\s*(?:->|→)\s*`([^`]+)`/.exec(line);
    if (arrow) out.push({ pkg: name, from: arrow[1], to: arrow[2], src: 'body-table' });
    else if (codes.length >= 2) out.push({ pkg: name, from: codes.at(-2), to: codes.at(-1), src: 'body-table' });
  }
  for (const m of (b || '').matchAll(/Updates `([^`]+)` from (\S+) to (\S+)/g)) if (!out.some(o => o.pkg === m[1])) out.push({ pkg: m[1], from: m[2], to: m[3].replace(/\.$/, ''), src: 'body-text' });
  return out;
}
export function fromDiff(diff) {
  // package.json hunks: -"name": "range" / +"name": "range"  (ground truth: what the PR really changes)
  const minus = new Map(), plus = new Map(), out = [];
  let file = '';
  for (const l of diff.split('\n')) {
    const f = /^\+\+\+ b\/(.*)$/.exec(l); if (f) { file = f[1]; continue; }
    if (!/(^|\/)package\.json$/.test(file)) continue;
    const m = /^([+-])\s*"((?:@[^"/]+\/)?[^"]+)":\s*"([^"]+)",?$/.exec(l);
    if (!m || ['version', 'name'].includes(m[2])) continue;
    if (m[2] !== 'packageManager' && !/^(\^|~|>|<|=|\d|\*|x|npm:|workspace:|catalog:)/.test(m[3])) continue; // scripts etc.
    (m[1] === '-' ? minus : plus).set(file + '#' + m[2], m[3]);
  }
  for (const [k, to] of plus) { const [file, pkg] = k.split('#'); out.push({ pkg, from: minus.get(k) ?? null, to, file, src: 'diff' }); }
  return out;
}

// age of a proposed version on the registry; `packument(pkg)` returns the packument, null (404: not there) or
// { unreadable: reason } (refused, network down: nothing is known), cached by the caller
export async function ageOf(pkg, spec, packument, now = Date.now()) {
  // an alias (npm:other@1.2.3, npm:@scope/other@^1.2.3) installs `other`: that is the package to date
  const alias = /^npm:((?:@[^/@]+\/)?[^@]+)@(.*)$/.exec(String(spec));
  const name = alias ? alias[1] : pkg;
  const v = (alias ? alias[2] : String(spec)).replace(/^[\^~=v]+/, '');
  const of = alias ? { aliasOf: name } : {};
  if (!/^\d+\.\d+\.\d+/.test(v)) return { version: v, ageDays: null, ...of, note: 'not an exact version' };
  const d = await packument(name);
  if (d?.unreadable) return { version: v, ...of, ageDays: null, unreadable: true, note: `registry unreadable: ${d.unreadable}` };
  if (!d) return { version: v, ...of, ageDays: null, note: 'not on the registry (GitHub Action / docker / other ecosystem?)' };
  const t = d.time?.[v];
  if (!t) return { version: v, ...of, ageDays: null, note: d.versions?.[v] ? 'no publication date on the registry' : 'version unknown to registry' };
  const published = Date.parse(t);
  if (!Number.isFinite(published)) return { version: v, ...of, ageDays: null, note: `unreadable publication date: ${String(t).slice(0, 40)}` };
  return { version: v, ...of, ageDays: +((now - published) / 8.64e7).toFixed(1), published: t, removed: !d.versions?.[v], deprecated: d.versions?.[v]?.deprecated ?? null };
}

// verdict of one PR from its updates (ages already merged in). An age the registry does not give (not an exact
// version, version or date unknown, packument absent) is never "old enough": UNKNOWN, to examine by hand.
export function verdictOf(updates, cooldownDays, bot = true) {
  if (!bot) return 'out of scope: not opened by a dependency bot';
  const tooYoung = updates.filter(u => Number.isFinite(u.ageDays) && u.ageDays < cooldownDays);
  const unreadable = updates.filter(u => u.unreadable);
  const unknown = updates.filter(u => !u.unreadable && !Number.isFinite(u.ageDays));
  return updates.some(u => u.removed) ? 'REJECT: proposes a version removed from the registry'
    : unreadable.length ? `UNREADABLE: registre illisible — à examiner à la main (${unreadable.map(u => `${u.pkg}@${u.version}`).join(', ')})`
    : tooYoung.length ? `WAIT: ${tooYoung.map(u => `${u.pkg}@${u.version} (${u.ageDays}d)`).join(', ')} younger than ${cooldownDays}d`
    : unknown.length ? `UNKNOWN: âge inconnu — à examiner à la main (${unknown.map(u => `${u.pkg}@${u.version ?? u.to}${u.note ? `: ${u.note}` : ''}`).join(', ')})`
    : updates.length ? 'eligible for review (run lockfile-diff on base vs head)' : 'could not extract updates — review by hand';
}

async function main() {
  // -R is gh's short form of --repo: the one short option accepted
  const argv = process.argv.slice(2).map(a => a === '-R' ? '--repo' : a);
  const { opt, need, num, positionals } = parseArgs(argv, { values: ['repo', 'cooldown-days', 'limit', 'fetch-locks', 'registry', 'json-out'] });
  if (positionals.length) { console.error(`unexpected argument(s): ${positionals.join(' ')}`); process.exit(2); }
  const REPO = opt('repo');
  if (!REPO) { console.error('usage: bot-prs.mjs -R owner/repo --cooldown-days N'); process.exit(1); }
  const REGISTRY = registryArg(opt('registry'));
  // no default cooldown, and a NaN one would make every version "old enough": missing or bad is a usage error
  need('cooldown-days');
  const COOLDOWN_D = num('cooldown-days', null, COOLDOWN);
  const LIMIT = String(num('limit', 50, { min: 1, integer: true }));
  const LOCKDIR = opt('fetch-locks');
  const gh = args => { console.error('$ gh ' + args.map(a => (/[\s|*()"$]/.test(a) ? `'${a}'` : a)).join(' ')); return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, MSYS_NO_PATHCONV: '1' } }); };

  // 1) one call per bot (GitHub search ANDs repeated author: qualifiers, so "author:a author:b" returns nothing)
  const prs = new Map();
  for (const app of ['renovate', 'dependabot']) {
    for (const p of JSON.parse(gh(['pr', 'list', '-R', REPO, '--state', 'open', '--app', app, '--limit', LIMIT, '--json', FIELDS]))) prs.set(p.number, { ...p, viaApp: true });
  }
  // 2) label-based (self-hosted renovate runs under a user/bot account that is not app/renovate)
  for (const p of JSON.parse(gh(['pr', 'list', '-R', REPO, '--state', 'open', '--label', 'dependencies', '--limit', LIMIT, '--json', FIELDS]))) if (!prs.has(p.number)) prs.set(p.number, p);

  // 3) keep PRs that touch JS dependency files
  const relevant = [...prs.values()].filter(p => p.files?.some(f => DEP_FILES.test(f.path)));

  const regCache = new Map();
  const packument = async pkg => {
    if (!regCache.has(pkg)) {
      // an error is cached as unreadable, never as null: null means "not on the registry" and lets the PR through
      let d;
      try { d = await fetchPackument(REGISTRY, pkg); } catch (e) { console.error(`registry unreadable for ${pkg}: ${e.message}`); d = { unreadable: e.message }; }
      regCache.set(pkg, d);
    }
    return regCache.get(pkg);
  };

  const report = [];
  for (const p of relevant) {
    const bot = !!p.viaApp || isBot(p);
    const body = gh(['pr', 'view', String(p.number), '-R', REPO, '--json', 'body', '--jq', '.body']);
    let diff = '';
    try { diff = gh(['pr', 'diff', String(p.number), '-R', REPO, '--color', 'never']); } catch { diff = ''; }
    const fromD = fromDiff(diff), fromB = fromBody(body);
    const raw = fromD.length ? fromD : (fromB.length ? fromB : fromTitle(p.title));
    const seen = new Set(), updates = raw.filter(u => { const k = `${u.pkg}@${u.to}`; if (seen.has(k)) return false; seen.add(k); return true; });
    // cross-check: body-table packages absent from the package.json diff = transitive-only (lockfile) updates
    const lockOnly = fromB.filter(b => !updates.some(u => u.pkg === b.pkg));
    for (const u of updates) Object.assign(u, await ageOf(u.pkg, u.to, packument));
    const rec = {
      number: p.number, url: p.url, title: p.title, author: p.author?.login, bot, head: p.headRefName, headSha: p.headRefOid, base: p.baseRefName,
      labels: (p.labels || []).map(l => l.name), createdAt: p.createdAt, depFiles: p.files.filter(f => DEP_FILES.test(f.path)).map(f => f.path),
      filesTruncated: p.files.length >= 100, updates, lockOnlyFromBody: lockOnly,
      verdict: verdictOf(updates, COOLDOWN_D, bot),
    };
    const lockFiles = rec.depFiles.filter(f => /lock|shrinkwrap/.test(f));
    if (LOCKDIR && bot && lockFiles.length) {
      // diff against the MERGE BASE, not the moving tip of the base branch: one compare call per PR
      try { rec.mergeBase = JSON.parse(gh(['api', `repos/${REPO}/compare/${p.baseRefName}...${p.headRefOid}`, '--jq', '{mb: .merge_base_commit.sha}'])).mb; }
      catch (e) { rec.lockFetchError = `merge base: ${String(e.message).slice(0, 200)}`; }
      for (const f of rec.mergeBase ? lockFiles : []) {
        for (const [tag, ref] of [['base', rec.mergeBase], ['head', p.headRefOid]]) {
          const dir = join(LOCKDIR, `pr${p.number}`, tag, ...f.split('/').slice(0, -1));
          try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, f.split('/').at(-1)), gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${REPO}/contents/${f}?ref=${ref}`])); } catch (e) { rec.lockFetchError = String(e.message).slice(0, 200); }
        }
      }
    }
    report.push(rec);
  }
  const out = { repo: REPO, registry: REGISTRY, cooldownDays: COOLDOWN_D, scannedPrs: prs.size, relevantPrs: relevant.length, prs: report };
  if (opt('json-out')) writeFileSync(opt('json-out'), JSON.stringify(out, null, 2));
  for (const r of report) {
    console.log(`#${r.number} [${r.author}${r.bot ? '' : ', not a bot'}] ${r.title}\n   files: ${r.depFiles.join(', ')}${r.filesTruncated ? ' (TRUNCATED at 100 files)' : ''}\n   ${r.updates.slice(0, 8).map(u => `${u.pkg} ${u.from ?? '?'} -> ${u.to} [${u.src}] age=${u.ageDays ?? '?'}d${u.note ? ' ' + u.note : ''}`).join('\n   ')}${r.updates.length > 8 ? `\n   … +${r.updates.length - 8}` : ''}\n   => ${r.verdict}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
