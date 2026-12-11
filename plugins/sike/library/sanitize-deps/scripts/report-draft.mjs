#!/usr/bin/env node
// report-draft.mjs — DRAFT of $ART/REPORT.md built from the run's artifacts, so that every number in the report comes
// from a file (Phase 6/7). The agent then completes the parts marked « À COMPLÉTER » (changelogs read, decisions, why).
//
// usage: node report-draft.mjs --art <run dir> [--wt <worktree>] [--base <branch>] [--out REPORT.draft.md]
//
// Reads (each optional): <art>/plan.json, <art>/pick.json, <art>/audit-before.json, <art>/audit-after.json,
//   <art>/lockdiff.json (base -> final), <art>/prune-apply.json (or prune-dry.json), <art>/build-diff.json,
//   <art>/visual.json, <art>/dep-coverage.json, <art>/after/gate.json, <art>/cooldown.json, <art>/flaky-ab/flaky-ab.json,
//   <art>/after/dep-usage.json (else <art>/dep-usage.json), the capture reports <art>/shots/*/report.json and
//   <art>/<lot>/visual/after/report.json (routeIssues),
//   and every lot directory <art>/<lot>/verdict.json (+ msg.txt): committed / bisected / abandoned / STOP / usage-error.
// Never invents: a missing artifact gives a « (artefact absent : X) » line, which is itself a finding.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';
import { findingKey as key } from './audit-normalize.mjs';

const { opt } = parseArgs(process.argv.slice(2), { values: ['art', 'wt', 'base', 'out'] });
const ART = opt('art') && resolve(opt('art'));
if (!ART) { console.error('usage: report-draft.mjs --art <run dir> [--wt <worktree>] [--base <branch>] [--out f]'); process.exit(2); }
const J = f => { try { return JSON.parse(readFileSync(join(ART, f), 'utf8')); } catch { return null; } };
const T = f => { try { return readFileSync(join(ART, f), 'utf8'); } catch { return null; } };
const WT = opt('wt') && resolve(opt('wt'));
const git = args => WT ? (spawnSync('git', args, { cwd: WT, encoding: 'utf8' }).stdout || '').trim() : '';
const absent = f => `(artefact absent : \`${f}\`)`;
const plan = J('plan.json'), pick = J('pick.json');
const auditB = J('audit-before.json'), auditA = J('audit-after.json'), lockdiff = J('lockdiff.json');
const prune = J('prune-apply.json') || J('prune-dry.json'), build = J('build-diff.json'), visual = J('visual.json');
const cov = J('dep-coverage.json'), gateAfter = J('after/gate.json'), cool = J('cooldown.json');

// ---- lots (chronological)
const lots = readdirSync(ART).filter(d => { try { return statSync(join(ART, d)).isDirectory() && existsSync(join(ART, d, 'verdict.json')); } catch { return false; } })
  .map(d => ({ dir: d, v: JSON.parse(readFileSync(join(ART, d, 'verdict.json'), 'utf8')), msg: T(join(d, 'msg.txt')) }))
  .filter(l => !/~b\d+$/.test(l.dir)) // bisection probes: summarised by their parent
  .sort((a, b) => (a.v.startedAt || '').localeCompare(b.v.startedAt || ''));
// a commit no longer on the branch (lot redone after a fix, history rewritten) is not a delivered lot
const onBranch = sha => !WT || !sha || spawnSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: WT }).status === 0;
const dropped = lots.filter(l => l.v.status === 'committed' && !onBranch(l.v.sha));
const committed = lots.filter(l => l.v.status === 'committed' && onBranch(l.v.sha) && !lots.some(p => p.v.final?.lot === l.dir));
const bisected = lots.filter(l => l.v.status === 'bisected');
// usage-error (apply-lot exit 2: the invocation was wrong, the lot proves nothing) is listed with the failures: never delivered
const failed = lots.filter(l => ['abandoned', 'STOP', 'usage-error'].includes(l.v.status) && !l.dir.endsWith('~rest'));
const kept = lots.filter(l => l.v.status === 'green-kept');

const L = [];
const base = opt('base') || '« À COMPLÉTER : branche »';
const baseSha = WT && opt('base') ? git(['merge-base', 'HEAD', opt('base')]).slice(0, 7) : '';
// cooldown-config.mjs: { strictestDays, sources: [{ tool, file, scope, days }] }
const coolSources = (cool?.sources || []).filter(s => s.days != null).map(s => `${s.tool} \`${s.file}\` ${+Number(s.days).toFixed(2)} j`);
L.push(`# chore(deps): assainissement des dépendances (sanitize-deps ${ART.split(/[\\/]/).pop()})`, '',
  `Base : \`${base}\`${baseSha ? ` @ \`${baseSha}\`` : ''} · cooldown ${plan?.cooldownDays ?? cool?.strictestDays ?? '?'} jours${coolSources.length ? ` (config. du projet : ${coolSources.join(', ')})` : ''} · ${plan?.pm ?? '?'} · ${committed.length + bisected.length} lot(s) commité(s)`, '',
  '> **Fusion : utiliser « Rebase and merge »** pour garder un commit par lot (chaque commit est une unité retirable).', '');

// ---- à examiner
const ex = [];
for (const p of plan?.pendingFixes || []) ex.push(`**${p.name} ${p.current} : ${p.severity} ${p.id}**${p.title ? ` « ${p.title} »` : ''} (${p.source || 'registre'}) non corrigée par ce run — ${p.fixedIn ? `correctif ${p.fixedIn} (${p.fixedInAge}), bloqué par ${(p.blockedBy || []).join(', ')}${p.eligibleOn ? `, éligible le ${p.eligibleOn.slice(0, 16).replace('T', ' ')} UTC` : ''}` : 'aucune version corrigée'}. « À COMPLÉTER : le projet est-il concerné ? recommandation »`);
for (const l of failed) ex.push(`**Lot ${l.dir} ${l.v.status === 'STOP' ? 'STOP (règle 4)' : l.v.status === 'usage-error' ? 'en erreur d\'usage (exit 2 : appel à corriger puis relancer, jamais livré)' : 'abandonné'}** à l'étape \`${l.v.step}\` : ${String(l.v.reason || '').slice(0, 400)}${l.v.targets?.length ? ` — cibles : ${l.v.targets.join(', ')}` : ''}. « À COMPLÉTER : cause, condition de reprise »`);
for (const l of bisected) ex.push(`**Lot ${l.dir} bissecté** : fautif(s) ${l.v.bisect.culprits.join(' ; ')}${l.v.bisect.interactions.length ? ' (échec seulement ensemble)' : ''}, étape \`${l.v.step}\` : ${String(l.v.reason || '').slice(0, 200)}. Reste commité dans \`${l.v.final?.sha}\`.`);
for (const l of dropped) ex.push(`Lot ${l.dir} : commit \`${l.v.sha}\` absent de la branche (refait ou retiré) « À COMPLÉTER : pourquoi »`);
for (const l of kept) ex.push(`**Lot ${l.dir} vert mais laissé non commité (--keep)** : à commiter ou à annuler.`);
for (const p of plan?.peerBlocked || []) ex.push(`Non tenté (conflit de peers prévisible) : ${p.group ? `groupe ${p.group}` : `${p.name} ${p.from} → ${p.to}`} — ${p.blockedBy}`);
const held = (plan?.held || []);
if (held.length) ex.push(`**Retenus par un signal du registre** : ${held.map(h => `\`${h.name}\` ${h.kept} (${h.wouldBe} possible ; ${h.signals.join(', ')})`).join(' ; ')}`);
const ineff = lots.flatMap(l => (l.v.heldIneffective || []).map(h => ({ ...h, lot: l.dir })));
const uniq = ineff.filter((h, i, a) => a.findIndex(x => x.name === h.name && x.version === h.version) === i);
for (const h of uniq.filter(h => h.signalFrom)) ex.push(`Retenue inefficace : \`${h.name}\` ${h.version} (≥ ${h.signalFrom}, signalée) est dans l'arbre via ${h.pulledBy.join(', ') || '?'}.`);
const bySig = new Map(); for (const h of uniq.filter(h => h.signal)) bySig.set(h.signal, [...(bySig.get(h.signal) || []), h]);
for (const [sig, hs] of bySig) ex.push(`Retenue inefficace : \`${hs[0].sameSignalAs.join('`, `')}\` retenu(s) pour \`${sig}\`, mais ${hs.length} paquet(s) du même publieur sont entrés en transitif : ${hs.slice(0, 10).map(h => `\`${h.name}@${h.version}\``).join(', ')}${hs.length > 10 ? ', …' : ''} (via ${[...new Set(hs.flatMap(h => h.pulledBy))].slice(0, 5).join(', ') || '?'}). Lever le signal (et monter le paquet retenu) ou épingler ces paquets par override.`);
for (const p of plan?.pinned || []) ex.push(`Épinglage exact laissé : \`${p.name}\` \`${p.spec}\` (${p.wouldBe} possible) — ${p.introducedBy ? `${p.introducedBy.sha} « ${p.introducedBy.subject} »` : 'origine inconnue'}.`);
if (pick?.nodeRuntime) for (const r of pick.results || []) if ((r.flags || []).includes('types-above-runtime')) ex.push(`\`${r.name}\` : versions au-dessus du runtime Node ${pick.nodeRuntime.major ?? pick.nodeRuntime} exclues.`);
// one line per entry (an entry may carry several codes): the "…" counts entries, not codes
const offReg = [...new Map((lockdiff?.preexistingResolved || []).map(r => [r.pkg, r])).values()];
if (offReg.length) ex.push(`**Entrées du lockfile hors registre, déjà présentes à la base** (inchangées, non vérifiées par la porte) : ${offReg.slice(0, 10).map(r => `\`${r.pkg}\` ← \`${r.resolved}\``).join(', ')}${offReg.length > 10 ? ', …' : ''} « À COMPLÉTER : légitimes ? »`);
if (gateAfter?.partial?.length) ex.push(`**Porte locale partielle** : ${gateAfter.partial.join(' ; ')} (à lister dans les limites).`);
// Phase 5's run (after every lot) when present, else Phase 3's
const du = J('after/dep-usage.json') || J('dep-usage.json');
if (du) {
  for (const u of du.unresolved || []) ex.push(`Import de \`${u.name}\` introuvable dans le lockfile (${u.files.slice(0, 3).join(', ')}) : alias non reconnu ou dépendance manquante « À COMPLÉTER ».`);
  for (const u of (du.unused || []).filter(u => u.keep)) ex.push(`\`${u.name}\` déclaré sans usage dans le code, mais cité dans la documentation (${u.doc.join(', ')}) : gardé, à retirer ou non (décision humaine).`);
  const done = new Set(lots.filter(l => ['U', 'R'].includes(l.v.kind) && l.v.status === 'committed').map(l => l.v.kind));
  if ((du.undeclared || []).length && !done.has('U')) ex.push(`**Dépendances utilisées mais non déclarées, non corrigées** : ${du.undeclared.map(u => `\`${u.name}\``).join(', ')} « À COMPLÉTER : pourquoi (lot U absent ou abandonné) ».`);
  for (const l of lots.filter(l => l.v.kind === 'R' && ['abandoned', 'STOP'].includes(l.v.status))) ex.push(`Retrait abandonné (lot ${l.dir}, étape ${l.v.step}) : ${l.v.reason} — dépendance(s) gardée(s).`);
}
// capture.mjs's route issues (auth-failed, redirect, unexpected status, duplicate page…): Phase 5 shots and per-lot checks
const captureReports = [
  ...(existsSync(join(ART, 'shots')) ? readdirSync(join(ART, 'shots')).map(s => join('shots', s, 'report.json')) : []),
  ...lots.map(l => join(l.dir, 'visual', 'after', 'report.json')),
].filter(f => existsSync(join(ART, f)));
for (const f of captureReports) {
  const issues = J(f)?.routeIssues || [];
  if (issues.length) ex.push(`**Captures \`${f.replace(/\\/g, '/')}\` : ${issues.length} problème(s) de route** : ${issues.slice(0, 8).map(i => `${i.code} ${[i.viewport, i.route ?? i.profile].filter(Boolean).join(' ')}${i.detail ? ` (${String(i.detail).slice(0, 120)})` : ''}`).join(' ; ')}${issues.length > 8 ? ' ; …' : ''} « À COMPLÉTER : corrigé ? pages non comparées »`);
}
const fab = J('flaky-ab/flaky-ab.json');
if (J('flaky.json') && !fab) ex.push('(artefact absent : flaky-ab/flaky-ab.json — les tests de flaky.json n\'ont pas été comparés)');
if (fab) {
  // flaky-ab's three verdicts; "no-data" measured nothing, it is never green
  const FLAKY = { worse: 'dégradation mesurée', 'no-evidence': 'pas de dégradation mise en évidence', 'no-data': 'rien mesuré — commande à corriger, critère non vert' };
  const pc = x => `${(100 * x).toFixed(0)} %`;
  const R = fab.variants[fab.reference];
  for (const c of fab.comparisons) ex.push(`**Test instable** (\`${fab.cmd}\`) : ${fab.reference} ${R.failed}/${R.total} (${pc(c.referenceRate)}) contre ${c.variant} ${fab.variants[c.variant].failed}/${fab.variants[c.variant].total} (${pc(c.rate)}), écart ${(100 * c.diff).toFixed(0)} points [IC 95 % ${(100 * c.ci95[0]).toFixed(0)} ; ${(100 * c.ci95[1]).toFixed(0)}], p = ${c.pOneSided} ⇒ **${FLAKY[c.verdict] ?? `verdict inconnu « ${c.verdict} », critère non vert`}**. Test à corriger (décision humaine).`);
}
L.push('## ⚠️ À examiner', '', ...(ex.length ? ex.map((x, i) => `${i + 1}. ${x}`) : ['Rien.']), '');

// ---- verdict
const sev = a => a ? `${a.count} (${Object.entries(a.bySeverity || {}).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') || '—'})` : '?';
// a step is green only if the gate says so (exit 0 with new warnings or a modified tree is red: s.reason)
const steps = gateAfter?.steps ? gateAfter.steps.map(s => `${s.name}${s.run > 1 ? ` #${s.run}` : ''} ${s.ok ? '✅' : '❌'}${s.warnings ? ` (${s.warnings} warn.)` : ''}${!s.ok && s.reason ? ` : ${s.reason}` : ''}`).join(', ') : absent('after/gate.json');
const covLine = cov ? cov.packages.map(p => `${p.package} ${p.verdict}${p.share ? ` ${p.share}` : ''}`).join(', ') : absent('dep-coverage.json');
const bRows = build?.rows || [];
const bLine = build ? `${bRows.filter(r => r.status !== 'IDENTICAL').length} écart(s) sur ${bRows.length} fichier(s)${build.preset ? ` (preset ${build.preset})` : ''} « À COMPLÉTER : attribution par lot »` : absent('build-diff.json');
const vAll = visual ? [...(visual.images || []), ...(visual.dom || []), ...(visual.runtime || [])] : [];
// same rule as visual-compare: FLAKY and WITHIN_NOISE are not clean (an unstable zone hides real changes)
const vBad = vAll.filter(x => x.status !== 'IDENTICAL');
// no image compared proves nothing: never green
const vLine = visual ? (vBad.length ? `❌ ${vBad.length} écart(s) : ${vBad.slice(0, 6).map(x => `${x.file || x.capture} ${x.status}`).join(', ')} « À COMPLÉTER »` : !(visual.images || []).length ? '❌ aucune image comparée « À COMPLÉTER »' : `✅ 0 écart sur ${vAll.length} comparaison(s) (pixels, DOM, runtime)`) : absent('visual.json');
L.push('## 1. Verdict (Phase 5)', '', '| Critère | Résultat | Preuve |', '|---|---|---|',
  `| Audit | ${auditB ? sev(auditB) : absent('audit-before.json')} → ${auditA ? sev(auditA) : absent('audit-after.json')} | \`audit-before.json\`, \`audit-after.json\` |`,
  `| Supply chain | ${lockdiff?.summary ? `${lockdiff.summary.critical} critical, ${lockdiff.summary.high} high ; ${lockdiff.summary.newNames} nouveau(x) nom(s), +${lockdiff.summary.added} / −${lockdiff.summary.removed} versions` : absent('lockdiff.json')} | \`lockdiff.md\` |`,
  `| CI (porte complète) | ${steps} | \`after/gate.json\` |`,
  `| Couverture des changements | ${covLine} | \`dep-coverage.md\` |`,
  `| Build | ${bLine} | \`build-diff.json\` |`,
  `| Visuel + DOM | ${vLine} | \`visual.json\` |`,
  '| Surface publique / CLI | « À COMPLÉTER » | — |', '');
if (lockdiff?.newNames?.length) L.push(`Nouveaux noms dans le lockfile : ${lockdiff.newNames.map(n => `\`${typeof n === 'string' ? n : n.name}\``).join(', ')} « À COMPLÉTER : qui les tire, pourquoi c'est légitime »`, '');

// ---- montées
L.push('## 2. Montées', '', '| Lot / commit | Paquet | Avant → après | Âge |', '|---|---|---|---|');
for (const l of [...committed, ...bisected.map(b => ({ ...b, sha: b.v.final?.sha, msg: T(join(b.v.final?.lot || '', 'msg.txt')) }))]) {
  const sha = l.sha || l.v.sha || '?';
  const rows = (l.msg || '').split(/\r?\n/).filter(x => /^- \S+ /.test(x) && /→| (ajouté|added|retiré|removed)\b/.test(x));
  rows.forEach((x, i) => {
    const head = i ? '' : `${l.v.kind} \`${sha}\` (${l.dir})`;
    let m = /^- (\S+) (\S+) → (\S+)(?: \(([^)]*)\))?/.exec(x);
    if (m) return L.push(`| ${head} | ${m[1]} | ${m[2]} → ${m[3]} | ${m[4] || ''} |`);
    if ((m = /^- (\S+) (?:ajouté|added) (\S+)/.exec(x))) return L.push(`| ${head} | ${m[1]} | déclaré (${m[2]}, déjà dans l'arbre) | |`);
    if ((m = /^- (\S+) (\S+) (?:retiré|removed)/.exec(x))) return L.push(`| ${head} | ${m[1]} | ${m[2]} → retiré | |`);
  });
  if (!rows.length) L.push(`| ${l.v.kind} \`${sha}\` (${l.dir}) | voir le commit | | |`);
}
L.push('', '« À COMPLÉTER : changelogs relus pour les dépendances prod non entièrement couvertes (APIs utilisées : dep-coverage.md) »', '');

// ---- vulnérabilités
L.push('## 3. Vulnérabilités', '');
// correctif: npm findings carry no patchedVersions (the fix is in fixAvailable); pnpm's may name a range no version satisfies
if (auditB && auditA) {
  const before = new Set(auditB.findings.map(key));
  const fixed = auditB.findings.filter(f => !auditA.findings.some(g => key(g) === key(f)));
  L.push(`Avant : ${auditB.count}. Après : ${auditA.count}.`, '');
  for (const f of fixed) L.push(`- corrigée : **${f.ghsa || f.id}** ${f.package} ${f.version} (${f.severity})`);
  for (const f of auditA.findings) L.push(`- restante : **${f.ghsa || f.id}** ${f.package} ${f.version} (${f.severity}${before.has(key(f)) ? '' : ', NOUVELLE'}) via ${(f.paths || []).slice(0, 2).map(p => `\`${p}\``).join(', ')} — correctif : ${f.fixAvailable?.available === false ? 'aucun' : f.patchedVersions || (f.fixAvailable ? 'disponible' : 'aucun')} « À COMPLÉTER : pourquoi non corrigée, condition de retrait »`);
} else L.push(absent(auditB ? 'audit-after.json' : 'audit-before.json'));
L.push('');

// ---- overrides
L.push('## 4. Overrides', '');
if (prune) {
  const rows = prune.candidates || [];
  if (rows.length) for (const o of rows) L.push(`- \`${o.id}\` = \`${o.value}\` : **${o.status === 'removable' ? (prune.mode === 'apply' ? 'retiré' : 'retirable') : 'gardé'}** — ${(o.reasons || []).join(' ; ')}`);
  else L.push('« À COMPLÉTER : voir `prune-apply.json` »');
} else L.push(absent('prune-apply.json'));
L.push('', '## 5. Écarts au skill / scripts improvisés', '', existsSync(join(ART, 'improvised')) ? readdirSync(join(ART, 'improvised')).map(f => `- \`improvised/${f}\` « À COMPLÉTER : pourquoi »`).join('\n') || 'Aucun.' : 'Aucun.', '');

const out = opt('out') || join(ART, 'REPORT.draft.md');
writeFileSync(out, L.join('\n') + '\n');
console.log(out);
