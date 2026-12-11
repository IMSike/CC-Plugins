#!/usr/bin/env node
// commit-msg.mjs — conventional-commit message for one lot, computed from the two lockfiles (never typed by hand).
//
// usage: node commit-msg.mjs --prev <lockfile of HEAD> --next <new lockfile> --lot A|B|C|D|E|U|R [--cooldown-days N]
//                            [--lang en|fr] [--breaking "<what changes for users of THIS project>"]
//                            [--advisories GHSA-x,GHSA-y] [--plan plan.json] [--lockdiff lockdiff.json] [--registry <url>]
//                            [--title "..."] [--out msg.txt]
//
// Titles (en / fr):
//   A  chore(deps): bump production dependencies within their major (cooldown N days)
//   B  chore(deps): bump development dependencies within their major (cooldown N days)
//   C  fix(deps): <GHSA ids>
//   D  chore(deps): <pkg> vX → vY (major | majeure)          <- default, even for a major: the "!" is NOT automatic
//      chore(deps)!: <pkg> vX → vY  + footer "BREAKING CHANGE: …"   only with --breaking, i.e. when the PUBLIC surface
//      of this project changes (library: published files / .d.ts differ; CLI: --help/outputs differ). A major of a
//      dependency that changes nothing for this project's users is not a breaking change of this project.
//   E  chore(deps): remove overrides that no longer change the resolved tree
//   U  chore(deps): declare imported but undeclared dependencies (versions already locked)      (dep-usage --write undeclared)
//   R  chore(deps): remove declared but unused dependencies                                      (dep-usage --write unused)
// Body: one line per direct dependency "name from → to (age)", then the transitive count; for A/B with --plan, the
// versions held back by a supply-chain signal. --lockdiff (lockfile-diff --json-out; apply-lot always passes it): the
// ages it measured, and the new-publisher signals of the packages it verified. A dependency whose locked entry comes
// from off the registry (git, folder, another host: lib/lock-source.mjs) is never looked up by name: its line says
// "age not checked (off the registry)".
// --cooldown-days: required for lots A and B (their title states it; no default), a whole number. Exit 2 on usage
// error (also an unknown option, or one left without its value).
import { readFileSync, writeFileSync } from 'node:fs';
import { readLockfile } from './lockfiles.mjs';
import * as sv from './semver-mini.mjs';
import { heldInTree, samePublisherEntries } from './lib/holds.mjs';
import { fetchPackument, registryArg } from './lib/registry.mjs';
import { isOffRegistry } from './lib/lock-source.mjs';
import { parseArgs, COOLDOWN } from './lib/args.mjs';

const { opt, need, num } = parseArgs(process.argv.slice(2), { values: ['prev', 'next', 'lot', 'cooldown-days', 'lang', 'breaking', 'advisories', 'plan', 'lockdiff', 'registry', 'title', 'out'] });
const prevPath = opt('prev'), nextPath = opt('next'), lot = opt('lot');
if (!prevPath || !nextPath || !lot) { console.error('usage: commit-msg.mjs --prev <lock> --next <lock> --lot A|B|C|D|E|U|R'); process.exit(2); }
const fr = opt('lang', 'en') === 'fr';
const REGISTRY = registryArg(opt('registry'));
// the cooldown the title of lots A/B states: missing or non-numeric is a usage error, never a silent "7 days" nor "NaN"
if (['A', 'B'].includes(lot) && !opt('title')) need('cooldown-days');
const days = String(num('cooldown-days', null, COOLDOWN));
const P = readLockfile(prevPath), N = readLockfile(nextPath);

// direct dependency changes
const direct = [];
for (const name of new Set([...Object.keys(P.direct), ...Object.keys(N.direct)])) {
  const a = P.direct[name]?.version ?? null, b = N.direct[name]?.version ?? null;
  if (a !== b) direct.push({ name, from: a, to: b, type: (N.direct[name] || P.direct[name]).type });
}
// transitive changes (name@version sets, excluding the direct ones)
const keys = l => new Set([...l.pkgs.keys()]);
const kp = keys(P), kn = keys(N);
const dn = new Set(direct.map(d => d.name));
const added = [...kn].filter(k => !kp.has(k) && !dn.has(N.pkgs.get(k).name)).length;
const removed = [...kp].filter(k => !kn.has(k) && !dn.has(P.pkgs.get(k).name)).length;

// ages: those lockfile-diff measured (--lockdiff, verified[].ageDays: the same figures as the cooldown check), else the
// registry; an unreadable registry leaves the age out (the message is not a gate)
let LD = null;
if (opt('lockdiff')) { try { LD = JSON.parse(readFileSync(opt('lockdiff'), 'utf8')); } catch {} }
const measured = new Map((LD?.verified || []).filter(v => typeof v.ageDays === 'number').map(v => [v.pkg, v.ageDays]));
async function age(name, v) {
  if (!v || !sv.valid(v)) return '';
  let d = measured.get(`${name}@${v}`) ?? null;
  // a git / folder / other-host entry is not the registry's package of that name: never asked, said so
  const locked = N.pkgs.get(`${name}@${v}`);
  if (d == null && locked && isOffRegistry(locked, REGISTRY, N.kind)) return fr ? ' (hors registre, âge non vérifié)' : ' (off the registry, age not checked)';
  if (d == null) {
    try { const t = (await fetchPackument(REGISTRY, name))?.time?.[v]; if (t) d = (Date.now() - Date.parse(t)) / 8.64e7; } catch {}
  }
  if (d == null) return '';
  return fr ? ` (${d.toFixed(1).replace('.', ',')} j)` : ` (${d.toFixed(1)} d)`;
}
const lines = [];
for (const d of direct.sort((x, y) => x.name.localeCompare(y.name))) {
  if (!d.from) lines.push(`- ${d.name} ${fr ? 'ajouté' : 'added'} ${d.to}${await age(d.name, d.to)}`);
  else if (!d.to) lines.push(`- ${d.name} ${d.from} ${fr ? 'retiré' : 'removed'}`);
  else lines.push(`- ${d.name} ${d.from} → ${d.to}${await age(d.name, d.to)}`);
}
if (added || removed) lines.push('', fr ? `Dépendances transitives : ${added} version(s) ajoutée(s), ${removed} retirée(s).` : `Transitive dependencies: ${added} version(s) added, ${removed} removed.`);

const major = v => v ? `v${sv.parse(v)?.major ?? v}` : '?';
let title = opt('title');
const breaking = opt('breaking');
if (!title) {
  if (lot === 'A') title = fr ? `chore(deps): montée des dépendances de production dans leur majeure (cooldown ${days} j)` : `chore(deps): bump production dependencies within their major (cooldown ${days} days)`;
  else if (lot === 'B') title = fr ? `chore(deps): montée des dépendances de développement dans leur majeure (cooldown ${days} j)` : `chore(deps): bump development dependencies within their major (cooldown ${days} days)`;
  else if (lot === 'C') title = `fix(deps): ${opt('advisories') ? opt('advisories').split(',').join(', ') : (fr ? 'correctifs de sécurité' : 'security fixes')}`;
  else if (lot === 'U') title = fr ? 'chore(deps): déclaration des dépendances importées mais non déclarées (versions déjà verrouillées)' : 'chore(deps): declare imported but undeclared dependencies (versions already locked)';
  else if (lot === 'R') title = fr ? 'chore(deps): retrait des dépendances déclarées mais inutilisées' : 'chore(deps): remove declared but unused dependencies';
  else if (lot === 'E') title = fr ? 'chore(deps): retrait des overrides qui ne changent plus l\'arbre résolu' : 'chore(deps): remove overrides that no longer change the resolved tree';
  else if (lot === 'D') {
    const ups = direct.filter(d => d.from && d.to && sv.parse(d.from)?.major !== sv.parse(d.to)?.major || (d.from && d.to && sv.diffKind(d.from, d.to).startsWith('major')));
    const main = ups[0] || direct[0];
    if (!main) { console.error('lot D: no direct dependency changed'); process.exit(1); }
    const fromTo = sv.parse(main.from)?.major === 0 ? `${main.from} → ${main.to}` : `${major(main.from)} → ${major(main.to)}`;
    const extra = ups.length > 1 ? (fr ? ` (+ ${ups.length - 1} lié(s))` : ` (+ ${ups.length - 1} linked)`) : '';
    title = breaking ? `chore(deps)!: ${main.name} ${fromTo}${extra}` : `chore(deps): ${main.name} ${fromTo}${extra} (${fr ? 'majeure' : 'major'})`;
  } else { console.error(`unknown lot ${lot}`); process.exit(2); }
} else if (breaking && !/^[a-z]+(\([^)]*\))?!:/.test(title)) title = title.replace(/^([a-z]+(?:\([^)]*\))?):/, '$1!:');

const body = [...lines];
if (opt('plan')) {
  const plan = JSON.parse(readFileSync(opt('plan'), 'utf8'));
  // a held-back DIRECT dependency locked at or above the signalled version: the message would lie ("held") -> refuse
  const broken = (plan.held || []).filter(h => N.direct[h.name] && sv.valid(N.direct[h.name].version) && sv.valid(h.at) && !sv.gt(h.at, N.direct[h.name].version) && P.direct[h.name]?.version !== N.direct[h.name].version);
  if (broken.length) { console.error(`held package(s) locked at/above the signalled version: ${broken.map(h => `${h.name} ${N.direct[h.name].version} (signal from ${h.at}, kept ${h.kept})`).join(', ')} — lock the planned version (apply-lot does it) or drop the hold explicitly`); process.exit(1); }
  if (lot === 'A' || lot === 'B') {
    const held = (plan.held || []).filter(h => h.line === 'same-major' && P.direct[h.name]).filter(h => (lot === 'A') === ['prod', 'optional'].includes(P.direct[h.name]?.type));
    // ineffective hold: the signalled version entered the tree anyway, as a transitive dependency of something else
    const pulled = h => heldInTree([h], N, P).map(x => ({ version: x.version, by: x.pulledBy.slice(0, 3) }));
    if (held.length) body.push('', fr ? 'Retenus sous la dernière version éligible à cause d\'un signal du registre :' : 'Held below the newest eligible version because of a registry signal:',
      ...held.map(h => {
        const t = pulled(h);
        const ineff = t.length ? (fr ? ` — retenue INEFFICACE : ${t.map(x => `${x.version} tiré par ${x.by.join(', ') || '?'}`).join('; ')}` : ` — INEFFECTIVE hold: ${t.map(x => `${x.version} pulled by ${x.by.join(', ') || '?'}`).join('; ')}`) : '';
        return `- ${h.name} ${h.kept} (${h.wouldBe} ${fr ? 'possible ; signal à partir de' : 'possible; signal from'} ${h.at}: ${h.signals.join(', ')})${ineff}`;
      }));
    // same new-publisher signal carried by OTHER packages that entered with this lot (lockfile-diff --json-out)
    if (held.length && LD) {
      const same = samePublisherEntries(held, LD?.verified, N).map(e => ({ pkg: `${e.name}@${e.version}` }));
      if (same.length) body.push(fr ? `  Retenue INEFFICACE : ${same.length} paquet(s) publiés par le même nouveau publieur sont entrés en transitif : ${same.slice(0, 8).map(v => v.pkg).join(', ')}${same.length > 8 ? ', …' : ''}`
        : `  INEFFECTIVE hold: ${same.length} package(s) from the same new publisher entered as transitive dependencies: ${same.slice(0, 8).map(v => v.pkg).join(', ')}${same.length > 8 ? ', …' : ''}`);
    }
  }
}
if (breaking) body.push('', `BREAKING CHANGE: ${breaking}`);
const msg = `${title}\n\n${body.join('\n')}\n`;
if (opt('out')) writeFileSync(opt('out'), msg); else process.stdout.write(msg);
