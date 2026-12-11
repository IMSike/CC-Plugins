#!/usr/bin/env node
// apply.mjs — applies a selection of an inventory's items, checking each one again right before.
//
//   node apply.mjs --plan <inventory.json> (--all-safe | --ids id1,id2 | both) [--remote] [--dry-run]
//
//   --all-safe   every item without loss (verdict safe); remote branches only with --remote
//   --ids        items named explicitly — the only way to apply a lossy item,
//                after a human's confirmation
//   --remote     allows removals on the server (remote branches) — outgoing action
//   --dry-run    runs nothing: shows what would be done, checks included
//
// Creates no file and no ref: no backup. The result (JSON on standard output) gives, for each
// removal of a ref, the sha and the command that undoes it (`refs`: a worktree's own refs removed
// with it) — valid until git next prunes the objects no longer reachable (`git gc`, which git also
// runs by itself after some commands): only objects younger than two weeks are sure to survive one,
// whenever the ref was removed. This script never runs it.
// Kept items (keep) are never applied.
// Exit codes: 0 all applied/skipped; 1 at least one item refused or failed; 2 usage error.

import fs from 'node:fs'
import path from 'node:path'
import { mkGit, slash, norm, mtime, latestDeep, isInside, parseArgs, hashStr, shq, STATUS_ARGS, porcelainPath, ignoredEntries, ignoredState,
  nestedInWorktree, nestedGitDirs, worktreeRefs, adminExtras, refFormat, GITDIR_SCAN_BUDGET, refOf, refKey, PLAN_FORMAT, hiddenEdits, shownEdits, symrefLinks, symrefTarget, sameContent } from './lib.mjs'

let opt
try { opt = parseArgs(process.argv.slice(2), { plan: 'string', ids: 'list', 'all-safe': 'bool', remote: 'bool', 'dry-run': 'bool' }) } catch (e) { usage(e.message) }
if (!opt.plan) usage('--plan requis')
let plan
try { plan = JSON.parse(fs.readFileSync(opt.plan, 'utf8')) } catch (e) { usage(`plan illisible (${e.message})`) }
// A plan of another format lacks facts the rechecks need (an older one, each item's proofs): they
// would be skipped silently. Nothing is applied; a new inventory writes the current format.
if (plan?.meta?.format !== PLAN_FORMAT) usage(`plan au format ${plan?.meta?.format ?? 'ancien'} (attendu : ${PLAN_FORMAT}) : relancer inventory.mjs — rien n'a été appliqué`)
const { meta, items } = plan
const git = mkGit(meta.main)
const byId = new Map(items.map((i) => [i.id, i]))
const DRY = opt['dry-run']

// ------------------------------------------------------------ selection
const sel = new Map()
const refused = []
if (opt['all-safe']) for (const i of items) if (i.verdict === 'safe' && (i.kind !== 'remote-branch' || opt.remote)) sel.set(i.id, i)
for (const id of opt.ids) {
  const i = byId.get(id)
  if (!i) { refused.push({ id, why: 'id inconnu dans l\'inventaire' }); continue }
  sel.set(id, i)
}
for (const [id, i] of [...sel]) {
  if (i.verdict === 'keep') { sel.delete(id); refused.push({ id, why: `conservé : ${i.reasons.join(' ; ')}` }) }
  else if (!i.actions?.length) { sel.delete(id); refused.push({ id, why: 'aucune action automatique pour cet élément' }) }
  else if (i.kind === 'remote-branch' && !opt.remote) { sel.delete(id); refused.push({ id, why: 'branche distante : nécessite --remote (action sortante)' }) }
}
// A branch checked out in a worktree: the worktree goes first, otherwise git refuses.
// Added automatically only when it is without loss; otherwise it must have been confirmed too.
for (const i of [...sel.values()]) {
  if (i.kind !== 'branch' || !i.facts.worktreeId) continue
  const wt = byId.get(i.facts.worktreeId)
  if (wt && !sel.has(wt.id)) {
    if (wt.verdict === 'safe') sel.set(wt.id, wt)
    else { sel.delete(i.id); refused.push({ id: i.id, why: `extraite dans ${i.facts.worktree} : sélectionner aussi \`${wt.id}\`` }) }
  }
}
if (!sel.size && !refused.length) usage('rien de sélectionné (--all-safe ou --ids)')

const ORDER = ['worktree-prunable', 'worktree', 'branch', 'stash', 'tracking-ref', 'tag', 'other-ref', 'remote-branch', 'gitdir-artifact', 'orphan-dir']
const todo = [...sel.values()].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
// The refs this run deletes, whatever their order: none of them proves another item, before or after.
// Keyed case folded (refKey): on Windows or macOS, `Foo` and `foo` name the same loose ref.
const selectedRefs = new Map()
for (const i of todo) { const r = refOf(i); if (r && r !== 'refs/stash') selectedRefs.set(refKey(r), i.id) }

// ------------------------------------------------------------ execution
const journal = []
for (const i of todo) {
  const e = { id: i.id, kind: i.kind, name: i.name, verdict: i.verdict, status: 'pending' }
  journal.push(e)
  try {
    const r = recheck(i)
    if (r?.skip) { e.status = 'skipped'; e.why = r.skip; continue }
    if (r) { e.status = 'refused'; e.why = `état changé depuis l'inventaire : ${r}`; continue }
    if (DRY) { e.status = 'dry-run'; e.would = describe(i); continue }
    // `git branch -D` drops the branch's `branch.<name>.*` settings (upstream, description…): read
    // right before, written back by the undo.
    const settings = i.kind === 'branch' ? branchSettings(i.name) : []
    for (const a of i.actions) {
      if (a.op === 'git') {
        git(a.argv)
      } else if (a.op === 'stash-drop') {
        const s = stashSelector(a.sha)
        if (!s) throw new Error('stash introuvable')
        git(['stash', 'drop', '-q', s])
      } else if (a.op === 'rm') {
        fs.rmSync(a.path, { recursive: true, force: true, maxRetries: 3 })
      } else throw new Error(`action inconnue ${a.op}`)
    }
    if (i.kind === 'worktree' && i.facts?.path && fs.existsSync(i.facts.path)) {
      dropLinks(i.facts.path)
      if (fs.existsSync(i.facts.path)) e.left = i.facts.path
    }
    e.status = 'done'
    if (i.facts?.sha || i.facts?.head) e.sha = i.facts.sha || i.facts.head
    if (i.facts?.wtRefs?.length) e.refs = i.facts.wtRefs
    if (i.facts?.size) e.bytes = i.facts.size.bytes
    e.undo = [...(i.restore || []), ...settings.map(([k, v]) => `git config --add ${shq(k)} ${shq(v)}`)]
  } catch (err) {
    e.status = 'failed'; e.why = String(err.message || err).split('\n').slice(0, 4).join(' ')
    // git may fail once it has forgotten a worktree (measured, Git 2.55 for Windows: a process stands
    // in its folder, or in its trace, or holds a file of either): its own refs are gone though the
    // removal failed, so the entry carries what undoes it.
    const gone = (i.kind === 'worktree' || i.kind === 'worktree-prunable') && i.facts?.path && forgotten(i.facts.path)
    if (gone) {
      if (i.facts.sha || i.facts.head) e.sha = i.facts.sha || i.facts.head
      if (i.facts.wtRefs?.length) e.refs = i.facts.wtRefs
      e.undo = i.restore || []
      e.why += ' — git ne connaît plus ce worktree'
      if (i.kind === 'worktree' && fs.existsSync(i.facts.path)) {
        dropLinks(i.facts.path)
        if (fs.existsSync(i.facts.path)) { e.left = i.facts.path; e.why += ' : son dossier est à supprimer à la main, avant toute annulation (`undo`)' }
      }
    }
    if (!gone && (i.kind === 'worktree' || i.kind === 'orphan-dir') && fs.existsSync(i.facts.path)) e.why += ' — Windows : fichier ouvert par un éditeur/serveur/antivirus ? Fermer et relancer.'
  }
}

// ------------------------------------------------------------ output
for (const r of refused) journal.push({ id: r.id, status: 'refused', why: r.why })
const count = (s) => journal.filter((e) => e.status === s).length
console.log(JSON.stringify({ dryRun: DRY, repo: slash(meta.main), done: count('done'), dryRunCount: count('dry-run'), skipped: count('skipped'),
  refused: count('refused'), failed: count('failed'), freedBytes: journal.reduce((s, e) => s + (e.bytes || 0), 0), journal }, null, 2))
process.exit(count('refused') + count('failed') ? 1 : 0)

// ------------------------------------------------------------ helpers
// Returns null (ok), { skip } (already done: nothing to do) or the reason for a refusal: the item
// itself as the inventory saw it, then what proved it lossless.
function recheck(i) {
  return recheckItem(i) || dependsOnFailed(i) || proofsHold(i) || pointedAt(i)
}
// What an item needs removed first by this run: a branch, the worktree it is checked out in. That
// one failed or was refused (a half-removed worktree may no longer list the branch as checked out):
// the item is refused, whatever git says now.
function dependsOnFailed(i) {
  const dep = i.kind === 'branch' && i.facts?.worktreeId
  if (!dep) return null
  const e = journal.find((x) => x.id === dep)
  if (!e || e.status === 'done' || e.status === 'skipped' || (DRY && e.status === 'dry-run')) return null
  return `extraite dans le worktree \`${dep}\`, dont la suppression n'a pas abouti (${e.status}) : rien de ce qui en dépend n'est supprimé`
}
// A ref a symbolic ref points at stays: the link would dangle, and it may stand for a long-lived name.
// Each link is read one step at a time: an intermediate link of a chain is a destination too.
function pointedAt(i) {
  if (!['branch', 'tracking-ref', 'tag', 'other-ref'].includes(i.kind)) return null
  const ref = refOf(i)
  const by = [...symrefLinks(git)].filter(([, d]) => refKey(d) === refKey(ref)).map(([r]) => r)
  return by.length ? `\`${ref}\` est la destination de la ref symbolique \`${by[0]}\`` : null
}
// The ref storage now: a worktree of a reftable repository (or of one whose storage is unknown) is not removed.
function reftableNow() { return refFormat(git) !== 'files' }
// Each ref whose content proved the item's (a target, the branch a stash came from) still holds it:
// not deleted by this run, at the same commit, or moved to one that still contains it — its commit
// then (fast-forward), or the item's own. Any other move refuses: the proof is not made again.
function proofsHold(i) {
  for (const p of i.facts?.proofs || []) {
    const other = selectedRefs.get(refKey(p.ref))
    if (other) return `\`${p.ref}\`, qui prouvait son contenu, est supprimé par ce même run (\`${other}\`)`
    // A symbolic ref proves nothing: it reads whatever it points at now.
    if (symrefTarget(git, p.ref)) return `\`${p.ref}\`, qui prouvait son contenu, est devenue une ref symbolique`
    const r = git.try(['rev-parse', '-q', '--verify', `${p.ref}^{commit}`])
    if (!r.ok) return `\`${p.ref}\`, qui prouvait son contenu, n'existe plus`
    if (r.out === p.sha || git.isAncestor(p.sha, r.out) || (p.of && git.isAncestor(p.of, r.out))) continue
    return `\`${p.ref}\`, qui prouvait son contenu, a bougé depuis l'inventaire (${p.sha.slice(0, 8)} → ${r.out.slice(0, 8)}) et ne le contient plus`
  }
  return null
}
function recheckItem(i) {
  const f = i.facts || {}
  switch (i.kind) {
    case 'branch': {
      const r = git.try(['rev-parse', '-q', '--verify', `refs/heads/${i.name}`])
      if (!r.ok) return { skip: 'branche déjà supprimée' }
      if (r.out !== f.sha) return `la branche a bougé (${f.sha.slice(0, 8)} → ${r.out.slice(0, 8)})`
      // A symbolic one still names the same ref (its loss was said to be the link alone); a plain one
      // has not become symbolic.
      if (symrefTarget(git, `refs/heads/${i.name}`) !== (f.symref || null)) return 'la ref symbolique a changé'
      const wts = git.out(['worktree', 'list', '--porcelain'])
      const holder = wts.split(/\n\n+/).find((b) => b.split('\n').includes(`branch refs/heads/${i.name}`))
      const holderPath = holder && holder.split('\n')[0].slice('worktree '.length)
      // Worktrees go before branches: if one still holds the branch, it was not removed
      // (but for a dry run, where it never is).
      if (holder) {
        const w = journal.find((e) => e.kind?.startsWith('worktree') && byId.get(e.id).facts.path && norm(byId.get(e.id).facts.path) === norm(holderPath))
        if (!w) return `extraite dans le worktree ${holderPath}, non sélectionné`
        if (!(DRY && w.status === 'dry-run')) return `extraite dans le worktree ${holderPath}, qui n'a pas été supprimé (${w.status})`
      }
      return null
    }
    case 'worktree': {
      if (!fs.existsSync(f.path)) return { skip: 'dossier déjà supprimé' }
      if (reftableNow()) return 'dépôt reftable (ou stockage des refs inconnu) : refs propres au worktree non vérifiables, suppression incomplète sous Windows'
      const wg = mkGit(f.path)
      const head = wg.try(['rev-parse', 'HEAD']).out
      if (head !== f.head) return `HEAD a bougé (${f.head.slice(0, 8)} → ${head.slice(0, 8)})`
      const st = wg.try(STATUS_ARGS)
      if (!st.ok) return 'git status a échoué'
      if (hashStr(st.out) !== f.dirtyHash) return f.dirtyCount ? 'les modifications non commitées ont changé' : 'modifications non commitées apparues'
      const t0 = Date.parse(meta.generatedAt)
      if (!f.gitdir) return 'trace du worktree inconnue : ce qui partirait avec elle n\'est pas vérifiable'
      // Its `.git` file still leads to its own trace (and to the one the inventory judged).
      const gd = slash(wg.try(['rev-parse', '--path-format=absolute', '--git-dir']).out || '')
      if (!gd || norm(gd) !== norm(f.gitdir)) return 'son fichier `.git` ne mène plus à la trace examinée par l\'inventaire'
      for (const lf of ['index.lock', 'HEAD.lock']) if (fs.existsSync(`${f.gitdir}/${lf}`)) return `verrou ${lf} présent`
      // Locked since the inventory (`git worktree lock` writes `locked` in its trace).
      if (fs.existsSync(`${f.gitdir}/locked`)) return 'worktree verrouillé (`git worktree lock`) : quelqu\'un a demandé qu\'on n\'y touche pas'
      // Its submodules' repositories (a deinitialised one leaves no `.git` in its folder) go with its trace.
      if (fs.existsSync(`${f.gitdir}/modules`)) return 'sa trace contient `modules` (dépôts git de ses sous-modules), qui partiraient avec elle'
      const more = traceExtras(f.gitdir, f.residue)
      if (more) return more
      const last = Math.max(mtime(`${f.gitdir}/index`), mtime(`${f.gitdir}/HEAD`), mtime(`${f.gitdir}/logs/HEAD`), ...(f.residue || []).map((e) => mtime(`${f.gitdir}/${e}`)))
      if (last > t0) return 'activité git depuis l\'inventaire (autre session ?)'
      for (const l of st.out.split('\n').filter(Boolean)) {
        if (mtime(path.join(f.path, porcelainPath(l))) > t0) return `fichier modifié depuis l'inventaire : ${porcelainPath(l)}`
      }
      // Tracked files edited without `git status` showing it (see hiddenEdits).
      const hid = hiddenEdits(wg, f.path, shownEdits(st.out.split('\n').filter(Boolean)))
      if (!hid) return 'impossible de comparer les fichiers suivis à l\'index'
      if (JSON.stringify(hid.files) !== JSON.stringify(f.hiddenEdits || [])) return 'fichiers suivis modifiés mais masqués à `git status` (--skip-worktree, --assume-unchanged, ou réécrits à taille et date égales) apparus ou changés depuis l\'inventaire'
      for (const p of hid.files) if (mtime(path.join(f.path, p)) > t0) return `fichier modifié depuis l'inventaire : ${p}`
      // Ignored files are not in `git status`, yet `worktree remove` deletes them: their
      // classification (rebuildable, identical copy, unique) is valid only if nothing changed.
      const ign = ignoredState(f.path, meta.main, ignoredEntries(wg), new Set(f.ignoredCopies || []))
      if (ign.partial) return 'fichiers ignorés trop nombreux pour être vérifiés (plus de 20 000 entrées)'
      if (ign.hash !== f.ignoredHash) return 'fichiers ignorés apparus ou modifiés depuis l\'inventaire'
      if (ign.latest > t0) return 'fichier ignoré modifié depuis l\'inventaire'
      // An identical copy is so only while the main worktree's copy did not change either.
      if (ign.copiesLatest > t0) return 'copie du worktree principal d\'un fichier ignoré modifiée depuis l\'inventaire'
      // The proof itself again: sizes and dates say nothing of a copy rewritten with the same ones.
      for (const p of f.ignoredCopies || []) if (!sameContent(path.join(f.path, p), path.join(meta.main, p))) return `fichier ignoré qui n'est plus la copie de celui du worktree principal : ${p}`
      // A worktree, repository or submodule nested in it would go with it.
      const nested = nestedInWorktree(wg, f.path, registeredWorktrees())
      if (!nested) return 'impossible de vérifier qu\'aucun dépôt n\'y est imbriqué (`git ls-files` en échec)'
      if (nested.length) return `contient un dépôt ou worktree imbriqué : ${nested[0]}`
      const refs = sameRefs(f.gitdir, f.wtRefs)
      if (refs) return refs
      if (isInside(process.cwd(), f.path)) return 'le répertoire courant est dans ce worktree'
      return null
    }
    case 'worktree-prunable': {
      if (!f.admin || !fs.existsSync(f.admin)) return { skip: 'trace déjà supprimée' }
      if (fs.existsSync(f.path)) return 'le dossier du worktree est réapparu'
      // Repaired or moved since (`git worktree repair` rewrites `gitdir`): no longer missing.
      let gd = ''
      try { gd = fs.readFileSync(path.join(f.admin, 'gitdir'), 'utf8').trim() } catch {}
      if (!gd || norm(path.dirname(path.resolve(f.admin, gd))) !== norm(f.path)) return 'métadonnées du worktree modifiées (`git worktree repair` ?)'
      if (reftableNow()) return 'dépôt reftable (ou stockage des refs inconnu) : refs propres au worktree non vérifiables, suppression incomplète sous Windows'
      const more = traceExtras(f.admin, f.residue)
      if (more) return more
      if (f.proof === 'branch' && !git.try(['show-ref', '-q', '--verify', `refs/heads/${f.branch}`]).ok) return `la branche ${f.branch}, qui gardait ses commits, n'existe plus`
      if (f.proof === 'head') {
        let head = ''
        try { head = fs.readFileSync(path.join(f.admin, 'HEAD'), 'utf8').trim() } catch {}
        if (!head.startsWith('ref:') && head !== f.head) return 'HEAD a bougé depuis l\'inventaire'
      }
      const refs = sameRefs(f.admin, f.wtRefs)
      if (refs) return refs
      // Any file of its trace written since the inventory: in use again (moved, repaired, another session).
      const trace = latestDeep(f.admin)
      if (trace.partial || trace.latest > Date.parse(meta.generatedAt)) return 'trace du worktree modifiée depuis l\'inventaire (dossier déplacé, autre session ?)'
      if (isInside(process.cwd(), f.admin)) return 'le répertoire courant est dans ses métadonnées'
      return null
    }
    case 'stash': return stashSelector(f.sha) ? null : { skip: 'stash déjà supprimé' }
    case 'tracking-ref': case 'tag': case 'other-ref': {
      const r = git.try(['rev-parse', '-q', '--verify', f.ref])
      if (!r.ok) return { skip: 'ref déjà supprimée' }
      if (r.out !== f.sha) return 'la ref a bougé'
      // A symbolic ref still points at the same ref; a plain one has not become symbolic.
      if (symrefTarget(git, f.ref) !== (f.symref || null)) return 'la ref symbolique a changé'
      // Safe because another ref holds its commit: that ref still does (an item of this run, or
      // anyone since the inventory, may have removed or moved it).
      if (f.holder) {
        // Removed by this run, even after this ref: the commit would be lost, its loss never confirmed.
        const other = selectedRefs.get(refKey(f.holder))
        if (other) return `\`${f.holder}\`, qui gardait son commit, est supprimé par ce même run (\`${other}\`)`
        // Only a branch, a tag or a tracking ref keeps it lastingly (never refs/prefetch/, refs/bisect/…).
        if (!/^refs\/(?:heads|tags|remotes)\//.test(f.holder)) return `\`${f.holder}\` n'est pas une ref durable (branche, tag, ref de suivi) : elle ne garde pas son commit`
        if (symrefTarget(git, f.holder)) return `\`${f.holder}\`, qui gardait son commit, est devenue une ref symbolique`
        const h = git.try(['rev-parse', '-q', '--verify', `${f.holder}^{commit}`])
        if (!h.ok) return `\`${f.holder}\`, qui gardait son commit, n'existe plus`
        if (!git.isAncestor(f.sha, h.out)) return `\`${f.holder}\`, qui gardait son commit, ne le contient plus`
      }
      return null
    }
    case 'remote-branch': {
      const r = git.try(['ls-remote', '--heads', f.remote, `refs/heads/${f.branch}`], { timeout: 60000 })
      if (!r.ok) return `serveur injoignable (${r.err.split('\n')[0]})`
      const sha = r.out.split('\t')[0]
      if (!sha) return { skip: 'déjà supprimée sur le serveur' }
      if (sha !== f.sha) return `la branche a bougé sur le serveur (${f.sha.slice(0, 8)} → ${sha.slice(0, 8)})`
      return null
    }
    case 'gitdir-artifact': case 'orphan-dir': {
      if (!fs.existsSync(f.path)) return { skip: 'déjà supprimé' }
      if (isInside(process.cwd(), f.path)) return 'le répertoire courant est dans ce dossier'
      const t0 = Date.parse(meta.generatedAt)
      // Both read whole: work may sit deep in them.
      if (i.kind === 'orphan-dir') {
        const d = latestDeep(f.path)
        if (d.partial) return 'dossier trop gros pour vérifier qu\'il n\'a pas changé depuis l\'inventaire'
        if (d.latest > t0) return 'contenu modifié depuis l\'inventaire'
        const deep = nestedGitDirs(f.path)
        if (deep.partial) return 'dossier trop gros pour vérifier qu\'aucun dépôt n\'y est imbriqué'
        const nested = [...registeredWorktrees().filter((w) => isInside(w, f.path)), ...deep.found]
        if (nested.length) return `contient un dépôt ou worktree imbriqué : ${slash(nested[0])}`
      } else {
        const d = latestDeep(f.path, GITDIR_SCAN_BUDGET)
        if (d.partial) return 'dossier trop gros pour vérifier qu\'il n\'a pas changé depuis l\'inventaire'
        if (d.latest > t0) return 'contenu modifié depuis l\'inventaire'
        // A git folder in a tool's artifacts (a bare clone in a cache…) would go with them.
        const deep = nestedGitDirs(f.path, GITDIR_SCAN_BUDGET)
        if (deep.partial) return 'dossier trop gros pour vérifier qu\'aucun dépôt git n\'y est'
        if (deep.found.length) return `contient un dépôt ou dossier git : ${deep.found[0]}`
      }
      return null
    }
    default: return `type ${i.kind} non géré`
  }
}
function describe(i) {
  const d = { git: (a) => `git ${a.argv.map(shq).join(' ')}`, rm: (a) => `rm -rf ${shq(a.path)}`, 'stash-drop': (a) => `git stash drop <${a.sha.slice(0, 8)}>` }
  return i.actions.map((a) => (d[a.op] ? d[a.op](a) : a.op)).join(' && ')
}
// What a worktree's trace `admin` (present or missing) holds beyond git's own files would go with it
// (an operation in progress, its submodules' git folders in `modules/`, a tool's files): the reason
// for a refusal, or null. Finished operations' leftovers pass only as the inventory named them
// (`residue`: their loss was said).
function traceExtras(admin, residue = []) {
  const all = adminExtras(admin)
  if (!all) return 'trace du worktree illisible : impossible de vérifier ce qui partirait avec elle'
  const extras = all.filter((e) => !residue.includes(e))
  if (!extras.length) return null
  return `la trace contient ${extras.slice(0, 4).map((e) => `\`${e}\``).join(', ')}${extras.length > 4 ? '…' : ''}${extras.includes('modules') ? ' (dépôts git de ses sous-modules)' : ''}, qui partiraient avec elle`
}
// A worktree's own refs (refs/worktree/*, refs/bisect/*…), which its removal deletes, as the
// inventory found them (and judged them): null when unchanged, else the reason for a refusal.
function sameRefs(admin, expected) {
  if (!admin) return 'métadonnées du worktree introuvables : ses refs propres ne sont pas vérifiables'
  const now = worktreeRefs(admin)
  if (!now) return 'impossible de lister les refs propres au worktree (`git for-each-ref` en échec)'
  if (JSON.stringify(now) !== JSON.stringify(expected || [])) return 'refs propres au worktree (refs/worktree, refs/bisect…) créées ou déplacées depuis l\'inventaire'
  return null
}
// What `git worktree remove` leaves of a worktree's folder while exiting 0 (measured, Git 2.55 for
// Windows: a junction among its ignored files, and the folders down to it): the links are removed,
// never followed, then the folders left empty. Anything else stays, and the journal names the folder
// (`left`), as it does when git fails after it forgot the worktree (a folder a process stands in).
function dropLinks(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const p = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) { try { fs.unlinkSync(p) } catch { try { fs.rmdirSync(p) } catch {} } }
    else if (entry.isDirectory()) dropLinks(p)
  }
  try { fs.rmdirSync(dir) } catch {}
}
// Whether git no longer lists a worktree at `p` (false when it cannot say).
function forgotten(p) {
  const r = git.try(['worktree', 'list', '--porcelain'])
  return r.ok && !r.out.split('\n').some((l) => l.startsWith('worktree ') && norm(l.slice('worktree '.length)) === norm(p))
}
// The paths of the repository's worktrees, as git lists them now.
function registeredWorktrees() {
  return git.lines(['worktree', 'list', '--porcelain']).filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length))
}
// The branch's settings in the repository's configuration, `branch.<name>.<key>` exactly (a branch
// `a.b`'s are not `a`'s): [[key, value]…], a key without value read as `true`.
function branchSettings(name) {
  const re = `^branch\\.${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[^.]+$`
  const r = git.try(['config', '--local', '-z', '--get-regexp', re])
  if (!r.ok) return []
  return r.out.split('\0').filter(Boolean).map((e) => { const n = e.indexOf('\n'); return n < 0 ? [e, 'true'] : [e.slice(0, n), e.slice(n + 1)] })
}
function stashSelector(sha) {
  for (const l of git.lines(['stash', 'list', '--format=%gd %H'])) { const [s, h] = l.split(' '); if (h === sha) return s }
  return null
}
function usage(msg) { console.error(`apply: ${msg}\nusage : node apply.mjs --plan <inventory.json> (--all-safe | --ids a,b) [--remote] [--dry-run]`); process.exit(2) }
