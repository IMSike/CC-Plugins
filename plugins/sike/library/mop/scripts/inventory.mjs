#!/usr/bin/env node
// inventory.mjs — STRICTLY READ-ONLY inventory of what clutters a git repository.
//
//   node inventory.mjs [--cwd <repo>] [--out <folder>] [options]
//
// Verdicts:
//   safe   the content exists elsewhere (proof): removing it loses nothing.
//   lossy  removing it would lose something (commits not integrated, uncommitted changes,
//          unique file…). Exists ONLY WITH --older-than, for what has been idle for ≥ N days;
//          applied only after a human's confirmation.
//   keep   kept.
// Fixed guard: nothing that moved less than 24 h ago is ever offered (another session at work?).
//
// Options:
//   --older-than N      makes work not integrated, idle for ≥ N days, removable (after confirmation).
//                       Absent: no expiry date; nothing is removed without a proof that its content
//                       exists elsewhere (and, for a ref, without the command that undoes it printed).
//   --protect a,b       branch patterns never to touch, on top of the long-lived branches and of release/*,
//                       support/*, v[0-9]*… (glob: hotfix/*,client-*)
//   --target a,b        extra integration branches (on top of the default branch + long-lived branches)
//   --sizes             measures the space freed (worktrees, folders) — slower
//   --no-network        no ls-remote (server state unknown ⇒ remote categories skipped)
//   --no-gh             no gh call (no proof by PR)
//   --pr-limit N        number of PRs read (default 2000)
//
// Outputs: <out>/inventory.json (read by apply.mjs) and <out>/inventory.md (report). <out> by default:
// a temporary folder of the system (never in the repository); its path is the last line printed.
// Read-only guaranteed: GIT_OPTIONAL_LOCKS=0 (no index rewrite), and the objects
// `git merge-tree --write-tree` makes go to a temporary object store
// (GIT_OBJECT_DIRECTORY) that sees the repository's as an alternate: nothing is written in .git.
//
// Exit codes: 0 ok; 2 error (not a git repository, git too old…).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run, mkGit, slash, norm, mtime, dirSize, human, parseArgs, globToRe, stamp, hashStr, shq, STATUS_ARGS, porcelainPath,
  prFacts as prProof, isRegenerable, ignoredEntries, ignoredState, latestDeep, nestedInWorktree, nestedGitDirs, isInside, worktreeRefs,
  adminExtras, ADMIN_RESIDUE, refFormat, GITDIR_SCAN_BUDGET, refOf, PLAN_FORMAT, IN_PROGRESS, inProgress, hiddenEdits, shownEdits, symrefLinks, sameContent } from './lib.mjs'

let opt, protectRes
try {
  opt = parseArgs(process.argv.slice(2), {
    cwd: 'string', out: 'string', 'older-than': 'number', protect: 'list', target: 'list',
    sizes: 'bool', 'no-network': 'bool', 'no-gh': 'bool', 'pr-limit': 'number',
  })
  protectRes = ['release/*', 'releases/*', 'support/*', 'maintenance/*', 'stable/*', 'gh-pages', 'v[0-9]*', ...opt.protect].map(globToRe)
} catch (e) {
  console.error(`inventory: ${e.message}\nusage : node inventory.mjs [--cwd <dépôt>] [--out <dossier>] [--older-than N] [--protect motif,…] [--target branche,…] [--sizes] [--no-network] [--no-gh] [--pr-limit N]`)
  process.exit(2)
}
const OLDER = opt['older-than'] // undefined ⇒ no expiry
if (OLDER != null && !(OLDER >= 0)) { console.error('inventory: --older-than attend un nombre de jours ≥ 0'); process.exit(2) }
const RECENT_H = 24
// Taken at start-up and written as `generatedAt`: apply.mjs refuses what changed after it,
// edits made while the inventory runs included.
const NOW = Date.now()
const DAY = 86400000
const days = (ms) => Math.floor((NOW - ms) / DAY)
const isRecent = (ms) => ms && NOW - ms < RECENT_H * 3600000
const expired = (ms) => OLDER != null && !isRecent(ms) && days(ms) >= OLDER
// Verdict for what would lose something: lossy only with --older-than and idle long enough.
const lossyOrKeep = (ms) => (expired(ms) ? 'lossy' : 'keep')
const RANK = { safe: 0, lossy: 1, keep: 2 }
const worst = (...v) => v.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'safe')
const keepHint = (ms) => (OLDER == null ? 'conservé : aucune péremption sans --older-than' : `inactif depuis moins de ${OLDER} j`)

// Rebuildable artifacts: REGEN_DIRS and isRegenerable, in lib.mjs.
// Subfolders of a tool's run folder under .git (`.git/<tool>/<run>/<folder>`) that are mere caches,
// downloaded again by the tool: an explicit list, tool by tool, of what is known to be so. A name
// alone proves nothing (Sapling's `.git/sl/store` holds its commits): any other folder is the tool's
// unique files.
const CACHES = new Map([['sanitize-deps', new Set(['npm-cache', 'pnpm-store', 'browsers'])]])
const isCache = (tool, name) => !!CACHES.get(tool)?.has(name)
// Folders of .git that belong to git or to a tool keeping its own data there (git-annex's content,
// git-svn's metadata, git-crypt's keys, Sapling's store, git-branchless's and GitButler's state…):
// never a tool's leftovers.
const GIT_DIR_STD = new Set(['HEAD', 'config', 'description', 'hooks', 'index', 'info', 'logs', 'objects', 'refs', 'packed-refs', 'FETCH_HEAD',
  'ORIG_HEAD', 'COMMIT_EDITMSG', 'worktrees', 'modules', 'lfs', 'branches', 'AUTO_MERGE', 'rr-cache', 'shallow', 'MERGE_RR',
  'gitk.cache', 'sequencer', 'rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
  'BISECT_LOG', 'BISECT_START', 'BISECT_TERMS', 'BISECT_EXPECTED_REV', 'BISECT_ANCESTORS_OK', 'BISECT_NAMES', 'SQUASH_MSG', 'TAG_EDITMSG',
  'FETCH_HEAD.lock', 'fsmonitor--daemon.ipc', 'fsmonitor--daemon', 'objects-info', 'filter-repo', 'gk', 'index.lock',
  'annex', 'svn', 'hg', 'git-crypt', 'cinnabar', 'subtree-cache', 'p4', 'reftable', 'sl', 'branchless', 'gitbutler'])
// Ref namespaces that are git's own or another tool's data (replacements, jj, a rebase's
// rewritten commits…): never offered for removal.
const STD_REFS = /^refs\/(?:(?:heads|remotes|tags|notes|bisect|prefetch|pull|merge-requests|changes|replace|jj|rewritten|cinnabar|worktree)\/|stash$)/
function die(msg) { console.error(`inventory: ${msg}`); process.exit(2) }

// ---------------------------------------------------------------- repository
const start = opt.cwd ? path.resolve(opt.cwd) : process.cwd()
const g0 = mkGit(start)
const verRaw = g0.try(['--version']).out
const ver = (verRaw.match(/(\d+)\.(\d+)/) || []).slice(1).map(Number)
if (!(ver[0] > 2 || (ver[0] === 2 && ver[1] >= 40))) die(`git ≥ 2.40 requis (merge-tree --write-tree --merge-base), trouvé : ${verRaw}`)
const top = g0.try(['rev-parse', '--path-format=absolute', '--show-toplevel'])
if (!top.ok) die(`${start} n'est pas dans un dépôt git`)
const COMMON = slash(g0.out(['rev-parse', '--path-format=absolute', '--git-common-dir']))
if (g0.out(['rev-parse', '--is-bare-repository']) === 'true') die('dépôt nu : non pris en charge')

// Worktrees (the first one is the main one).
const worktrees = parseWorktrees(g0.out(['worktree', 'list', '--porcelain']))
const MAIN = worktrees[0].path
const git = mkGit(MAIN)
// A reftable repository keeps each worktree's own refs, root refs included (ORIG_HEAD, WIP_HEAD,
// CHERRY_PICK_HEAD…), in its trace's `reftable/`, where only some are listed; and on Windows
// `git worktree remove` fails half-way on such a trace. Its worktrees are kept, unless the format is known not to be reftable.
const REF_FORMAT = refFormat(git)
const REFTABLE_WHY = REF_FORMAT === 'files' ? null
  : `dépôt ${REF_FORMAT === 'reftable' ? 'reftable' : 'au stockage de refs inconnu'} : la trace de chaque worktree y garde ses propres refs (ORIG_HEAD, WIP_HEAD, CHERRY_PICK_HEAD…) que mop ne sait pas toutes juger, et \`git worktree remove\` y échoue à mi-chemin sous Windows — worktree conservé`

// When each ref last moved: the latest entry of its own reflog, read through git (`git log -g`,
// whatever the ref storage: a reftable repository has no logs/ files). A commit's date says nothing of
// when a ref was made on it (`git branch rescue <old commit>`, a lightweight tag): see refMoved.
const reflogTimes = new Map()
const reflogFailed = new Set()
{
  const readReflog = (out) => {
    for (const l of out.split('\n')) {
      const i = l.lastIndexOf('@{')
      const t = i > 0 ? Number(l.slice(i + 2, -1)) * 1000 : 0
      if (t) reflogTimes.set(l.slice(0, i), Math.max(reflogTimes.get(l.slice(0, i)) || 0, t))
    }
  }
  const all = git.lines(['for-each-ref', '--format=%(refname)'])
  const walk = (refs) => git.try(['log', '-g', '--format=%gD', '--date=unix', ...refs], { timeout: 120000 })
  for (let i = 0; i < all.length; i += 100) {
    const chunk = all.slice(i, i + 100)
    const r = walk(chunk)
    if (r.ok) { readReflog(r.out); continue }
    for (const ref of chunk) { const one = walk([ref]); if (one.ok) readReflog(one.out); else reflogFailed.add(ref) }
  }
}

const UNDATED = 'date inconnue : aucun reflog ne dit quand la ref a été créée ou déplacée (la date de son commit ne le dit pas) — jamais proposée pour son âge'

// Temporary object store for merge-tree (the repository is only read).
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'mop-'))
fs.mkdirSync(path.join(SCRATCH, 'objects'), { recursive: true })
process.on('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }) } catch {} })
const SCRATCH_ENV = { GIT_OBJECT_DIRECTORY: slash(path.join(SCRATCH, 'objects')), GIT_ALTERNATE_OBJECT_DIRECTORIES: `${COMMON}/objects` }

const limits = []
const items = []
const add = (it) => { items.push(it); return it }

// ---------------------------------------------------------------- remotes & server
const remotes = git.lines(['remote'])
// A remote-tracking ref belongs to the longest remote name it starts with (`a` and `a/b` may both exist).
const remotesLongestFirst = [...remotes].sort((a, b) => b.length - a.length)
const PRIMARY = remotes.includes('origin') ? 'origin' : remotes[0]
// Symbolic refs (ref -> the ref it points at). A symbolic branch holds no commit of its own: it never
// proves anything (as a target, `dev` -> `feat` would prove `feat`, then removed). What one points at
// is never removed (the link would dangle, and a long-lived name may be the only one it has). Each
// link is read one step at a time: in `s1` -> `s2` -> `feat`, `s2` is a destination too.
const SYMREFS = symrefLinks(git)
const SYM_DEST = new Set(SYMREFS.values())
const symHolder = (ref) => [...SYMREFS].filter(([, d]) => d === ref).map(([r]) => r)
// Each --target names a branch exactly as git stores it: a local branch or `<PRIMARY>/<name>`. A
// revision (`foo~0`, `foo^{}`, `foo@{0}`) or another case (`Foo`, which reads `foo`'s loose ref on
// Windows or macOS) would prove branches through a ref the protection never names, that branch
// among them: refused before anything is read.
{
  const known = new Set(git.lines(['for-each-ref', '--format=%(refname)', 'refs/heads', ...(PRIMARY ? [`refs/remotes/${PRIMARY}`] : [])]))
  for (const t of opt.target) {
    const sym = [`refs/heads/${t}`, ...(PRIMARY ? [`refs/remotes/${PRIMARY}/${t}`] : [])].find((r) => SYMREFS.has(r))
    if (sym) die(`--target ${t} : \`${sym}\` est une ref symbolique (vers \`${SYMREFS.get(sym)}\`) — elle ne prouve rien par elle-même : nommer la branche réelle`)
    const f = git.try(['check-ref-format', '--branch', t])
    if (f.ok && f.out === t && (known.has(`refs/heads/${t}`) || (PRIMARY && known.has(`refs/remotes/${PRIMARY}/${t}`)))) continue
    die(`--target ${t} : aucune branche de ce nom exact (locale${PRIMARY ? ` ou \`${PRIMARY}/${t}\`` : ''}) — donner le nom tel que \`git branch\` l'affiche, même casse, sans expression de révision (~, ^, @{…})`)
  }
}
const remoteHeads = {} // remote -> Map(branch -> sha) | null when unreachable
const remoteTags = {}
if (opt['no-network']) limits.push('`--no-network` : état des branches sur le serveur non vérifié (refs de suivi périmées et branches distantes non évaluées).')
for (const r of remotes) {
  remoteHeads[r] = null
  if (opt['no-network']) continue
  const res = git.try(['ls-remote', '--heads', '--tags', r], { timeout: 60000 })
  if (!res.ok) { limits.push(`Remote \`${r}\` injoignable (${res.err.split('\n')[0] || 'timeout'}) : ses catégories sont sautées.`); continue }
  const heads = new Map(), tags = new Map()
  for (const l of res.out.split('\n').filter(Boolean)) {
    const [sha, ref] = l.split('\t')
    if (ref.startsWith('refs/heads/')) heads.set(ref.slice(11), sha)
    else if (ref.startsWith('refs/tags/')) tags.set(ref.slice(10).replace(/\^\{\}$/, ''), sha)
  }
  remoteHeads[r] = heads; remoteTags[r] = tags
}

// Default branch.
let DEFAULT = null
if (PRIMARY) {
  const s = git.try(['symbolic-ref', '-q', '--short', `refs/remotes/${PRIMARY}/HEAD`])
  if (s.ok && s.out) DEFAULT = s.out.slice(PRIMARY.length + 1)
  if (!DEFAULT && !opt['no-network']) {
    const s2 = git.try(['ls-remote', '--symref', PRIMARY, 'HEAD'], { timeout: 30000 })
    const m = s2.ok && s2.out.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)
    if (m) DEFAULT = m[1]
  }
}
if (!DEFAULT) for (const c of ['main', 'master', 'trunk', 'develop']) if (refExists(`refs/heads/${c}`)) { DEFAULT = c; break }
if (!DEFAULT) limits.push('Branche par défaut introuvable : seules les branches longues connues servent de cibles.')

// Long-lived branches (integration / environments): never removed, used as targets.
const LONG_LIVED = ['main', 'master', 'trunk', 'develop', 'development', 'dev', 'next', 'integration',
  'staging', 'stage', 'preprod', 'pre-prod', 'preproduction', 'recette', 'qualif', 'qa', 'uat', 'test', 'testing',
  'prod', 'production', 'release', 'demo', 'gh-pages']
// Branches another tool keeps its data on (git-annex's log, its synced/* and adjusted/* branches):
// never touched, locally, on the server or as tracking refs, and never proof of integration.
const isToolBranch = (b) => b === 'git-annex' || /^(?:synced|adjusted)\//.test(b)
// A branch named by --target is protected too: one that proves others' integration is never removed
// (it proved itself, and went with the proof of the others).
// Compared case folded: `Foo` and `foo` are the same loose ref on Windows or macOS.
const isProtected = (b) => b === DEFAULT || LONG_LIVED.includes(b.toLowerCase()) || opt.target.some((t) => t.toLowerCase() === b.toLowerCase()) || protectRes.some((re) => re.test(b)) || isToolBranch(b)
// A branch whose merges prove integration: a target or a protected long-lived branch.
const isIntegration = (b) => !!b && ((isProtected(b) && !isToolBranch(b)) || opt.target.includes(b))

// Targets: the remote version (more complete), and the local one when it has commits not pushed.
const targets = []
for (const name of uniq([DEFAULT, ...LONG_LIVED, ...opt.target].filter(Boolean))) {
  // A symbolic one is no target: its destination is kept (SYM_DEST), never proof.
  for (const r of [`refs/heads/${name}`, ...(PRIMARY ? [`refs/remotes/${PRIMARY}/${name}`] : [])]) {
    if (SYMREFS.has(r)) limits.push(`\`${r}\` est une ref symbolique (vers \`${SYMREFS.get(r)}\`) : elle ne sert pas de cible d'intégration, et sa destination est conservée.`)
  }
  let remoteRef = PRIMARY && !SYMREFS.has(`refs/remotes/${PRIMARY}/${name}`) && refSha(`refs/remotes/${PRIMARY}/${name}`)
  // Its branch deleted on the server: the tracking ref is a stale one this run judges, and nothing
  // keeps it once `git fetch --prune` runs: it proves nothing, for itself or for another branch.
  if (remoteRef && remoteHeads[PRIMARY] && !remoteHeads[PRIMARY].has(name)) {
    limits.push(`\`${PRIMARY}/${name}\` : branche cible supprimée sur le serveur, sa ref de suivi (conservée) ne sert plus de preuve d'intégration.`)
    remoteRef = null
  }
  const localRef = !SYMREFS.has(`refs/heads/${name}`) && refSha(`refs/heads/${name}`)
  if (remoteRef) targets.push(mkTarget(`${PRIMARY}/${name}`, remoteRef, `refs/remotes/${PRIMARY}/${name}`))
  if (localRef && (!remoteRef || (localRef !== remoteRef && !git.isAncestor(localRef, remoteRef)))) targets.push(mkTarget(name, localRef, `refs/heads/${name}`))
  const srv = PRIMARY && remoteHeads[PRIMARY]?.get(name)
  if (srv && remoteRef && srv !== remoteRef) limits.push(`\`${PRIMARY}/${name}\` n'est pas à jour localement (serveur : ${srv.slice(0, 8)}, local : ${remoteRef.slice(0, 8)}) : lancer \`git fetch ${PRIMARY}\` puis relancer, sinon des branches fusionnées passeront pour non fusionnées.`)
}
if (!targets.length) die('aucune branche d\'intégration trouvée (ni défaut, ni main/master/dev…) : passer --target')

function mkTarget(name, sha, ref) { return { name, sha, ref, tree: git.out(['rev-parse', `${sha}^{tree}`]), fp: null } }
// What apply.mjs checks again right before a removal: the ref whose content proved the item's commit
// `of`, and that ref's sha then. A proof by pull request (no ref) is the server's, not read again.
function proofOf(ev, of) { return ev?.ref ? [{ ref: ev.ref, sha: ev.sha, of }] : [] }

// ---------------------------------------------------------------- GitHub PRs
const prsByHead = new Map()
let ghRepo = null
if (!opt['no-gh'] && PRIMARY) {
  const url = git.try(['remote', 'get-url', PRIMARY]).out
  const m = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i)
  if (m) {
    ghRepo = `${m[1]}/${m[2]}`
    const r = run('gh', ['pr', 'list', '-R', ghRepo, '--state', 'all', '--limit', String(opt['pr-limit'] ?? 2000),
      '--json', 'number,state,headRefName,headRefOid,baseRefName,mergedAt,closedAt,isCrossRepository,url'], { cwd: MAIN, allowFail: true, timeout: 180000 })
    if (r.ok) {
      for (const pr of JSON.parse(r.out || '[]')) {
        if (pr.isCrossRepository) continue
        if (!prsByHead.has(pr.headRefName)) prsByHead.set(pr.headRefName, [])
        prsByHead.get(pr.headRefName).push(pr)
      }
      for (const a of prsByHead.values()) a.sort((x, y) => y.number - x.number)
    } else limits.push(`gh indisponible pour ${ghRepo} (${r.err.split('\n')[0]}) : pas de preuve par PR (les fusions squash restent détectées par git).`)
  } else limits.push('Remote principal hors GitHub : pas de preuve par PR.')
}

// ---------------------------------------------------------------- proofs of integration
const evCache = new Map()
// Is the content of `sha` already in a target? From the cheapest check to the most general.
function gitEvidence(sha) {
  if (evCache.has(sha)) return evCache.get(sha)
  let ev = null
  for (const t of targets) {
    if (sha === t.sha || git.isAncestor(sha, t.sha)) {
      ev = { target: t.name, ref: t.ref, sha: t.sha, how: onFirstParent(t, sha) ? 'pointer' : 'ancestor' }
      break
    }
  }
  if (!ev) for (const t of targets) {
    const c = git.lines(['cherry', t.sha, sha])
    if (c.length && c.every((l) => l.startsWith('-'))) { ev = { target: t.name, ref: t.ref, sha: t.sha, how: 'patch-equivalent' }; break }
  }
  if (!ev) for (const t of targets) {
    const r = git.try(['merge-tree', '--write-tree', '--no-messages', t.sha, sha], { env: SCRATCH_ENV, timeout: 120000 })
    if (r.ok && r.out.split('\n')[0] === t.tree) { ev = { target: t.name, ref: t.ref, sha: t.sha, how: 'absorbed' }; break }
  }
  evCache.set(sha, ev)
  return ev
}
const HOW = {
  pointer: 'pointe sur un commit de la ligne principale de {t} (branche jamais commitée ou avance rapide)',
  ancestor: 'fusionnée dans {t} (commit de fusion)',
  'patch-equivalent': 'commits déjà présents dans {t} sous forme rebasée / cherry-pick (git cherry)',
  absorbed: 'contenu déjà dans {t} : fusionner n\'y changerait rien (squash ou équivalent, git merge-tree)',
  'pr-merged': 'PR #{n} fusionnée dans {t} avec ce commit de tête ou un commit qui le suit',
}
const evText = (ev) => HOW[ev.how].replace('{t}', `\`${ev.target}\``).replace('{n}', ev.pr ?? '')

function onFirstParent(t, sha) {
  if (!t.fp) t.fp = new Set(git.lines(['rev-list', '--first-parent', t.sha]))
  return t.fp.has(sha)
}
function aheadCount(sha) {
  let best = Infinity
  for (const t of targets) { const n = Number(git.try(['rev-list', '--count', `${t.sha}..${sha}`]).out); if (n < best) best = n }
  return best
}
function prFacts(branch, sha) {
  return prProof(prsByHead.get(branch) || [], sha, { isIntegration, isAncestor: git.isAncestor, objExists })
}

// ---------------------------------------------------------------- worktrees
// Orphan folders (former worktrees git lost track of, or moved ones), found first: a missing
// worktree one of them points at was moved, not deleted.
const orphans = scanOrphans()
const wtByBranch = new Map()
const wtItems = []
for (const w of worktrees.slice(1)) {
  const it = {
    id: `wt:${shortPath(w.path)}`, kind: 'worktree', name: w.path, verdict: 'keep', reasons: [], actions: [],
    facts: { path: w.path, head: w.head, branch: w.branch, detached: w.detached, locked: w.locked, prunable: w.prunable },
  }
  add(it); wtItems.push(it)
  if (w.branch) wtByBranch.set(w.branch, it)
  if (w.prunable != null) {
    // Its folder is gone: removing its trace loses its HEAD (when detached) and its index. Safe only
    // when its commits are elsewhere and no folder still points at the trace (moved, not deleted).
    it.kind = 'worktree-prunable'
    it.reasons.push(`dossier disparu (${w.prunable || 'prunable'}) : seule la trace dans .git reste`)
    const admin = adminDirOf(w.path)
    it.facts.admin = admin
    const moved = admin && orphans.find((o) => norm(o.gd) === norm(admin))
    // What its trace holds beyond git's standard files goes with it: its submodules' git folders
    // (`modules/`, maybe the only copy of their commits not pushed), an operation's state, a lock…
    const extras = admin && !moved ? adminExtras(admin) : []
    // Finished operations' leftovers (a description or tag message being written…) are lost with the
    // trace: lossy, never safe. Anything else unknown keeps it.
    const residue = (extras || []).filter((e) => ADMIN_RESIDUE.has(e))
    const unknown = (extras || []).filter((e) => !ADMIN_RESIDUE.has(e))
    // Its activity: any file of its trace (index, HEAD, reflog, refs…), read whole. A folder moved by
    // hand minutes ago, to a place mop does not scan, looks missing: within the day, it is kept.
    const trace = admin ? latestDeep(admin) : { latest: NOW, partial: true }
    it.facts.lastActivity = trace.latest ? new Date(trace.latest).toISOString() : null
    let proof = null
    if (!admin) it.reasons.push('métadonnées introuvables dans .git/worktrees')
    else if (moved) it.reasons.push(`dossier déplacé : \`${moved.p}\` pointe encore sur ses métadonnées — \`git worktree repair ${shq(moved.p)}\` le raccroche`)
    else if (REFTABLE_WHY) it.reasons.push(REFTABLE_WHY)
    else if (!extras) it.reasons.push(`trace \`${admin}\` illisible : ce qu'elle contient partirait avec elle`)
    else if (extras.includes('modules')) it.reasons.push(`sa trace garde les dépôts git de ses sous-modules (\`${admin}/modules\`), peut-être le seul accès à leurs commits non poussés : \`git worktree remove\` les effacerait`)
    else if (unknown.length) it.reasons.push(`sa trace contient ${unknown.slice(0, 4).map((e) => `\`${e}\``).join(', ')}${unknown.length > 4 ? '…' : ''}, hors des fichiers propres de git (opération en cours, verrou, fichiers d'un outil ?) : ils partiraient avec elle`)
    else if (trace.partial || isRecent(trace.latest)) it.reasons.push(`trace modifiée il y a moins de ${RECENT_H} h (${new Date(trace.latest).toLocaleString('fr-FR')}) : dossier peut-être déplacé à la main par une autre session — \`git worktree repair <nouveau chemin>\` le raccroche`)
    else if (w.branch && refExists(`refs/heads/${w.branch}`)) proof = { kind: 'branch', why: `branche \`${w.branch}\` toujours présente : ses commits restent` }
    else if (w.head && objExists(w.head)) {
      let ev = gitEvidence(w.head)
      const pr = ghRepo && w.branch ? prFacts(w.branch, w.head) : {}
      if (!ev && pr.mergedSame && !pr.open) ev = { target: pr.mergedSame.baseRefName, how: 'pr-merged', pr: pr.mergedSame.number }
      if (ev) proof = { kind: 'head', why: `HEAD ${w.head.slice(0, 8)} : ${evText(ev)}`, proofs: proofOf(ev, w.head) }
    }
    if (proof) {
      it.facts.proof = proof.kind
      it.reasons.push(proof.why)
      // The proof covers its HEAD alone: its own refs (refs/worktree/*, refs/bisect/*) go with the trace.
      const own = ownRefs(admin)
      it.facts.wtRefs = own.refs
      it.facts.proofs = [...(proof.proofs || []), ...own.proofs]
      it.verdict = own.verdict
      if (own.why) it.reasons.push(own.why)
      if (residue.length) {
        // Recorded: apply.mjs refuses when the trace holds anything else by then.
        it.facts.residue = residue
        const v = lossyOrKeep(trace.latest)
        it.verdict = worst(it.verdict, v)
        it.reasons.push(`sa trace contient ${residue.map((e) => `\`${e}\``).join(', ')}, restes d'opérations terminées (description de branche, message de tag ou de fusion en cours d'écriture…), perdus à la suppression ; dernier mouvement il y a ${days(trace.latest)} j${v === 'keep' ? ` — ${keepHint(trace.latest)}` : ''}`)
      }
      // `worktree remove` on a missing folder removes that worktree's trace alone (`prune` would remove every prunable one).
      it.actions.push({ op: 'git', argv: ['worktree', 'remove', w.path] })
      it.restore = rescue([...(proof.kind === 'head' ? [{ sha: w.head, what: 'HEAD' }] : []), ...(own.refs || []).filter((r) => r.sha).map((r) => ({ sha: r.sha, what: r.ref, type: r.type }))])
    } else if (admin && !moved && !REFTABLE_WHY && extras && !unknown.length && !(trace.partial || isRecent(trace.latest))) it.reasons.push(`HEAD ${(w.head || '?').slice(0, 8)} introuvable dans les cibles${w.branch ? ` et branche \`${w.branch}\` supprimée` : ''} : si le dossier a été déplacé, \`git worktree repair <nouveau chemin>\` le raccroche`)
    it._own = it.verdict
    continue
  }
  if (w.locked != null) { it.reasons.push(`verrouillé (\`git worktree lock\`${w.locked ? ` : ${w.locked}` : ''}) : quelqu'un a demandé qu'on n'y touche pas`); continue }
  const wg = mkGit(w.path)
  const gd = slash(wg.try(['rev-parse', '--path-format=absolute', '--git-dir']).out || '')
  it.facts.gitdir = gd
  // Its submodules' repositories live in its trace (`.git/worktrees/<id>/modules`); a deinitialised
  // one leaves no `.git` in the folder, and `worktree remove --force` takes them unnamed.
  const subRepos = !!gd && fs.existsSync(`${gd}/modules`)
  const st = wg.try(STATUS_ARGS)
  const dirty = st.ok ? st.out.split('\n').filter(Boolean) : ['(git status a échoué)']
  it.facts.dirty = dirty.slice(0, 15); it.facts.dirtyCount = dirty.length
  it.facts.dirtyHash = hashStr(st.out || '')
  const ops = inProgress(gd)
  it.facts.inProgress = ops
  // Its trace must be its own (a `.git` file rewritten to point at another worktree's trace would make
  // mop judge, then remove, that one's), and it goes whole with the worktree: what it holds beyond
  // git's own files is judged as for a missing worktree (finished operations' leftovers lossy, anything
  // unknown kept: a tool's keys or data written under `git rev-parse --git-dir`).
  const ownAdmin = adminDirOf(w.path)
  const foreignAdmin = !gd || !ownAdmin || norm(ownAdmin) !== norm(gd)
  const adminAll = foreignAdmin ? null : adminExtras(gd)
  // Named by a reason of their own below (`ops`, `locks`, `subRepos`); any other file of an operation
  // (BISECT_START, MERGE_MODE, REBASE_HEAD…) is unknown, as apply.mjs reads it.
  const opFile = (e) => e === 'modules' || e === 'index.lock' || e === 'HEAD.lock' || e in IN_PROGRESS
  const residue = (adminAll || []).filter((e) => ADMIN_RESIDUE.has(e))
  const adminUnknown = (adminAll || []).filter((e) => !ADMIN_RESIDUE.has(e) && !opFile(e))
  it.facts.residue = residue
  // Tracked files whose edits `git status` does not show (marked --skip-worktree or --assume-unchanged,
  // or rewritten with the size and date the index holds).
  // Hashing every tracked file is the inventory's longest step for a worktree: one already kept for
  // a reason read above is not removed whatever it would find.
  const keptAnyway = !st.ok || ops.length > 0 || subRepos || !!REFTABLE_WHY || foreignAdmin || !adminAll || adminUnknown.length > 0
  const hidden = keptAnyway ? { files: [] } : hiddenEdits(wg, w.path, shownEdits(dirty))
  // null: not compared (in failure, or kept anyway)
  it.facts.hiddenEdits = hidden && !keptAnyway ? hidden.files : null
  // Ignored files: rebuildable (lost without harm), identical copies of the main worktree's,
  // or unique (secret, local configuration, data…): only a proof makes them safe. apply.mjs
  // compares their state again (ignoredHash), and the copies' bytes, right before removing the worktree.
  const ign = ignoredEntries(wg)
  const regen = [], unique = [], copies = []
  for (const p of ign) {
    if (isRegenerable(p)) regen.push(p)
    else if (sameContent(path.join(w.path, p), path.join(MAIN, p))) { copies.push(p); regen.push(`${p} (copie identique du worktree principal)`) }
    else unique.push(p)
  }
  const ignState = ignoredState(w.path, MAIN, ign, new Set(copies))
  it.facts.ignoredHash = ignState.hash
  it.facts.ignoredCopies = copies
  it.facts.ignoredPartial = ignState.partial
  // Activity = git operations (gitdir) AND edits of the changed and ignored files: a session that
  // edits without running git does not touch the gitdir, and `.env.local` is never in `git status`.
  const lastGit = Math.max(mtime(`${gd}/index`), mtime(`${gd}/HEAD`), mtime(`${gd}/logs/HEAD`), mtime(`${gd}/index.lock`))
  let lastEdit = ignState.latest
  for (const l of dirty) lastEdit = Math.max(lastEdit, mtime(path.join(w.path, porcelainPath(l))))
  for (const p of hidden?.files || []) lastEdit = Math.max(lastEdit, mtime(path.join(w.path, p)))
  for (const e of residue) lastEdit = Math.max(lastEdit, mtime(`${gd}/${e}`))
  const last = Math.max(lastGit, lastEdit)
  it.facts.lastActivity = last ? new Date(last).toISOString() : null
  it.facts.locks = ['index.lock', 'HEAD.lock'].filter((f) => fs.existsSync(`${gd}/${f}`))
  it.facts.ignoredRegenerable = regen.slice(0, 30); it.facts.ignoredUnique = unique.slice(0, 30)
  if (opt.sizes) it.facts.size = dirSize(w.path)
  // Another worktree, a repository or a submodule inside it goes with it, unnamed: never removed so.
  const nested = nestedInWorktree(wg, w.path, worktrees.map((x) => x.path))
  it.facts.nested = nested
  // Its own refs (refs/worktree/*…) go with its administrative folder.
  const refs = ownRefs(gd, last)
  it.facts.wtRefs = refs.refs
  it.facts.proofs = refs.proofs

  // The worktree's own status (whatever its branch): keep > lossy > safe.
  const list = (a, n) => `${a.slice(0, n).map((l) => l.trim()).join(', ')}${a.length > n ? '…' : ''}`
  let own = 'safe'
  if (!st.ok || ops.length || it.facts.locks.length || ignState.partial || !nested || nested.length || subRepos || REFTABLE_WHY || foreignAdmin || !adminAll || adminUnknown.length || !hidden) {
    own = 'keep'
    if (REFTABLE_WHY) it.reasons.push(REFTABLE_WHY)
    if (foreignAdmin) it.reasons.push(`son fichier \`.git\` mène à \`${gd || '?'}\`, qui n'est pas sa trace dans ce dépôt${ownAdmin ? ` (\`${ownAdmin}\`)` : ''} : sa suppression toucherait à un autre worktree ou dépôt`)
    else if (!adminAll) it.reasons.push(`trace \`${gd}\` illisible : ce qu'elle contient partirait avec elle`)
    else if (adminUnknown.length) it.reasons.push(`sa trace (\`${gd}\`) contient ${adminUnknown.slice(0, 4).map((e) => `\`${e}\``).join(', ')}${adminUnknown.length > 4 ? '…' : ''}, hors des fichiers propres de git (fichiers d'un outil, clés, verrou ?) : ils partiraient avec elle`)
    if (!hidden) it.reasons.push('impossible de comparer ses fichiers suivis à l\'index (`git ls-files` ou `git hash-object` en échec) : une modification invisible dans `git status` partirait avec lui')
    if (subRepos) it.reasons.push(`sa trace garde les dépôts git de ses sous-modules (\`${gd}/modules\`), peut-être le seul accès à leurs commits non poussés : la suppression du worktree les effacerait`)
    if (!nested) it.reasons.push('impossible de lister ses fichiers non suivis et ignorés (`git ls-files` en échec) : un dépôt ou worktree imbriqué partirait avec lui')
    else if (nested.length) it.reasons.push(`contient ${nested.length} dépôt(s), dossier(s) git, worktree(s) ou sous-module(s) imbriqué(s), même dans un dossier ignoré, qui partiraient avec lui : ${list(nested.map((p) => path.relative(w.path, p).replace(/\\/g, '/')), 4)} — les traiter d'abord`)
    if (ops.length) it.reasons.push(`opération en cours : ${ops.join(', ')}`)
    if (it.facts.locks.length) it.reasons.push(`verrou git présent (${it.facts.locks.join(', ')}) : une commande tourne peut-être ici`)
    if (!st.ok) it.reasons.push('`git status` en échec')
    if (ignState.partial) it.reasons.push('fichiers ignorés trop nombreux pour être vérifiés avant suppression (plus de 20 000 entrées dans un dossier non régénérable)')
  } else if (isRecent(last)) {
    own = 'keep'
    it.reasons.push(`activité il y a moins de ${RECENT_H} h (${new Date(last).toLocaleString('fr-FR')}) : possiblement utilisé par une autre session`)
  }
  if (dirty.length) {
    own = worst(own, lossyOrKeep(last))
    it.reasons.push(`${dirty.length} modification(s) non commitée(s), perdues à la suppression (dernière activité il y a ${days(last)} j) : ${list(dirty, 4)}`)
  }
  if (unique.length) {
    own = worst(own, lossyOrKeep(last))
    it.reasons.push(`fichiers ignorés sans copie ailleurs, perdus à la suppression : ${list(unique, 6)}`)
  }
  if (hidden?.files.length) {
    own = worst(own, lossyOrKeep(last))
    it.reasons.push(`${hidden.files.length} fichier(s) suivi(s) modifié(s) mais invisible(s) dans \`git status\` (marqués --skip-worktree ou --assume-unchanged, ou réécrits à taille et date égales), modifications perdues à la suppression : ${list(hidden.files, 6)}`)
  }
  if (residue.length) {
    own = worst(own, lossyOrKeep(last))
    it.reasons.push(`sa trace contient ${residue.map((e) => `\`${e}\``).join(', ')}, restes d'opérations terminées (description de branche, message de tag ou de fusion en cours d'écriture…), perdus à la suppression`)
  }
  if (refs.why) {
    own = worst(own, refs.verdict)
    it.reasons.push(refs.why)
  }
  it._own = own
  it.facts.lostOnDelete = dirty.length + unique.length + refs.lost + (hidden?.files.length || 0) + residue.length
  const restoreTarget = w.branch ? w.branch : w.head
  it.actions.push({ op: 'git', argv: ['-c', 'core.longpaths=true', 'worktree', 'remove', ...(dirty.length ? ['--force'] : []), w.path] })
  // Its own refs come back in the worktree added again: their commits stay until git prunes them. One command, so
  // that no ref is written when the worktree is not added: in a folder left there without its `.git`, `git -C`
  // would write the refs of the repository around it. Each ref on its own inside the group: one whose object is
  // gone does not keep the others from coming back, and the line still fails for it. The branch is asked for first: `worktree add` would make a
  // missing one from a remote's branch of that name, at another commit.
  const back = (refs.refs || []).filter((r) => r.sha).map((r) => `git -C ${shq(w.path)} update-ref ${shq(r.ref)} ${r.sha}`)
  it.restore = [(w.branch ? `git show-ref --verify ${shq(`refs/heads/${w.branch}`)} >/dev/null && ` : '')
    + `git worktree add ${shq(w.path)} ${shq(restoreTarget)}${back.length ? ` && ( s=0; ${back.map((b) => `${b} || s=1`).join('; ')}; exit $s )` : ''}`
    + (it.facts.lostOnDelete - refs.lost ? '   # modifications non commitées et fichiers ignorés NON récupérables' : '   # fichiers ignorés régénérables (node_modules…) à réinstaller')]
}

// ---------------------------------------------------------------- local branches
const currentMain = worktrees[0].branch
const protectedSeen = []
// lstrip=2, not short: `short` gives `heads/x` when a tag `x` exists too.
for (const l of git.lines(['for-each-ref', 'refs/heads', '--format=%(refname:lstrip=2)%00%(objectname)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:unix)'])) {
  const [name, sha, upstream, track, cdate] = l.split('\0')
  if (isProtected(name)) { protectedSeen.push(name); continue }
  // Pointed at by a symbolic ref (`dev` -> `feat`): kept, as the long-lived name it may stand for.
  if (SYM_DEST.has(`refs/heads/${name}`)) {
    add({ id: `br:${name}`, kind: 'branch', name, verdict: 'keep', actions: [], facts: { sha },
      reasons: [`destination de la ref symbolique ${symHolder(`refs/heads/${name}`).map((r) => `\`${r}\``).join(', ')} : conservée (une ref symbolique ne prouve rien, et sa destination ne part pas)`] })
    continue
  }
  const ref = `refs/heads/${name}`
  // Dated by its own reflog: a branch made just now on an old commit is not old.
  const moved = refMoved(ref)
  // A symbolic branch holds no commit of its own: deleting it (`git branch -D`, measured) removes the
  // link alone, its destination (kept: SYM_DEST) stays.
  if (SYMREFS.has(ref)) {
    const held = name === currentMain || wtByBranch.has(name)
    const v = held || moved == null ? 'keep' : lossyOrKeep(moved)
    add({ id: `br:${name}`, kind: 'branch', name, verdict: v, facts: { sha, symref: SYMREFS.get(ref), lastActivity: moved ? new Date(moved).toISOString() : null },
      reasons: [`ref symbolique vers \`${SYMREFS.get(ref)}\` : perdu à la suppression : rien (lien symbolique), sa destination reste${held ? ' — extraite dans un worktree : conservée' : moved == null ? ` — ${UNDATED}` : `, dernier mouvement il y a ${days(moved)} j${v === 'keep' ? ` — ${keepHint(moved)}` : ''}`}`],
      actions: [{ op: 'git', argv: ['branch', '-D', name] }], restore: [`git symbolic-ref ${shq(ref)} ${shq(SYMREFS.get(ref))}`] })
    continue
  }
  const last = Math.max(Number(cdate) * 1000, moved || 0)
  const it = add({
    id: `br:${name}`, kind: 'branch', name, verdict: 'keep', reasons: [], actions: [],
    facts: { sha, upstream: upstream || null, gone: /gone/.test(track), track: track || null, lastCommit: new Date(Number(cdate) * 1000).toISOString(), lastActivity: new Date(last).toISOString() },
  })
  let ev = gitEvidence(sha)
  const pr = ghRepo ? prFacts(name, sha) : {}
  if (!ev && pr.mergedSame) ev = { target: pr.mergedSame.baseRefName, how: 'pr-merged', pr: pr.mergedSame.number }
  it.facts.evidence = ev
  it.facts.proofs = proofOf(ev, sha)
  if (pr.any) it.facts.pr = { number: pr.any.number, state: pr.any.state, url: pr.any.url }
  const ahead = ev ? 0 : aheadCount(sha)
  it.facts.ahead = ahead

  const wt = wtByBranch.get(name)
  if (wt) { it.facts.worktree = wt.facts.path; it.facts.worktreeId = wt.id }

  if (pr.open) it.reasons.push(`PR ouverte #${pr.open.number}`)
  else if (ev && !isRecent(last)) { it.verdict = 'safe'; it.reasons.push(evText(ev)) }
  else if (ev) it.reasons.push(evText(ev), `activité il y a moins de ${RECENT_H} h : branche peut-être en cours d'utilisation (sera nettoyée au prochain passage)`)
  else {
    let why
    if (pr.mergedThenMore) why = `PR #${pr.mergedThenMore.number} fusionnée, mais ${aheadCountFrom(pr.mergedThenMore.headRefOid, sha)} commit(s) ajouté(s) ensuite, absents des cibles`
    else if (it.facts.gone) why = `branche supprimée sur le serveur, mais ${ahead} commit(s) introuvable(s) dans les cibles`
    else if (pr.closed) why = `PR #${pr.closed.number} fermée sans fusion ; ${ahead} commit(s) non intégré(s)`
    else why = `${ahead} commit(s) non intégré(s)${upstream ? '' : ', jamais poussée'}`
    it.verdict = moved == null ? 'keep' : lossyOrKeep(last)
    it.reasons.push(`${why} — perdus à la suppression ; ${moved == null ? UNDATED : `dernière activité il y a ${days(last)} j${it.verdict === 'keep' ? ` — ${keepHint(last)}` : ''}`}`)
  }

  if (name === currentMain) {
    if (it.verdict !== 'keep') { it.verdict = 'keep'; it.reasons.push(`branche courante du worktree principal : à supprimer après \`git switch ${DEFAULT || targets[0].name.split('/').pop()}\``) }
  } else if (wt) {
    // A checked-out branch goes only with its worktree: both take the worse of the two verdicts.
    const own = wt._own ?? (wt.facts.locked != null ? 'keep' : 'safe')
    const v = worst(it.verdict, own)
    if (v !== it.verdict) it.reasons.push(`extraite dans le worktree \`${wt.id}\` (${own === 'keep' ? 'conservé' : 'suppression avec perte'})`)
    it.verdict = v
    wt._branchItem = it
  }
  it.actions.push({ op: 'git', argv: ['branch', '-D', name] })
  // `git branch -D` drops the branch's `branch.<name>.*` settings too: apply.mjs reads them right
  // before and adds to the undo the commands that write them back.
  it.restore = [`git branch ${shq(name)} ${sha}`]
}

// Final verdict of the worktrees.
for (const it of wtItems) {
  if (it.kind === 'worktree-prunable' || it.facts.locked != null) { delete it._own; delete it._branchItem; continue }
  let base
  if (it.facts.branch && isProtected(it.facts.branch)) base = { verdict: 'safe', why: `branche longue \`${it.facts.branch}\` extraite ici (la branche est conservée, seul le dossier part)` }
  else if (it.facts.branch) {
    const bi = it._branchItem
    base = bi ? { verdict: bi.verdict, why: `branche \`${it.facts.branch}\` : ${bi.reasons[0]}` } : { verdict: 'keep', why: 'branche inconnue' }
  } else {
    const ev = gitEvidence(it.facts.head)
    const last = Date.parse(it.facts.lastActivity) || 0
    it.facts.proofs = [...it.facts.proofs, ...proofOf(ev, it.facts.head)]
    base = ev ? { verdict: 'safe', why: `HEAD détaché, ${evText(ev)}` }
      : { verdict: lossyOrKeep(last), why: `HEAD détaché sur ${it.facts.head.slice(0, 8)}, ${aheadCount(it.facts.head)} commit(s) absents des cibles, perdus à la suppression` }
  }
  it.reasons.unshift(base.why)
  it.verdict = worst(base.verdict, it._own)
  delete it._own; delete it._branchItem
}

// Orphan folders: former worktrees git lost track of (the folder still there).
for (const { p, gd } of orphans) {
  // A folder's own date does not change when a file deeper in it is rewritten: the whole tree is
  // read, and one too big to read whole counts as just modified (kept).
  const { latest: last, partial } = latestDeep(p)
  // A registered worktree, a repository or a submodule inside it would go with it, unnamed.
  const deep = nestedGitDirs(p)
  const nested = [...new Set([...worktrees.map((w) => slash(w.path)).filter((w) => isInside(w, p) && norm(w) !== norm(p)), ...deep.found])]
  const v = nested.length || deep.partial ? 'keep' : lossyOrKeep(last)
  const it = add({ id: `orphan:${shortPath(p)}`, kind: 'orphan-dir', name: p, verdict: v, actions: [], facts: { path: p, gitdir: gd, lastModified: new Date(last).toISOString(), nested },
    reasons: [`ancien worktree de ce dépôt dont la trace git a disparu (${fs.existsSync(gd) ? 'métadonnées encore présentes : dossier déplacé ? `git worktree repair` le raccroche' : 'métadonnées supprimées'}) : son état git n'est plus vérifiable, le contenu peut contenir du travail non commité, perdu à la suppression${partial || deep.partial ? ' — trop de fichiers pour dater le dossier entier : conservé' : nested.length ? ` — contient ${nested.length} dépôt(s), dossier(s) git ou worktree(s) imbriqué(s), qui partiraient avec lui (${nested.slice(0, 4).map((x) => path.relative(p, x).replace(/\\/g, '/')).join(', ')}) : conservé` : v === 'keep' ? ` — ${keepHint(last)}` : ''}`] })
  if (opt.sizes) it.facts.size = dirSize(p)
  it.actions.push({ op: 'rm', path: p })
  it.restore = ['(non récupérable : fichiers hors git)']
}

// ---------------------------------------------------------------- stashes
{
  const lines = git.lines(['stash', 'list', '--format=%gd%x00%H%x00%ct%x00%gs'])
  for (const l of lines) {
    const [sel, sha, ct, subject] = l.split('\0')
    const it = add({ id: `stash:${sha.slice(0, 12)}`, kind: 'stash', name: `${sel} — ${subject}`, verdict: 'keep', reasons: [], actions: [],
      facts: { selector: sel, sha, subject, date: new Date(Number(ct) * 1000).toISOString() } })
    const hasUntracked = git.try(['rev-parse', '-q', '--verify', `${sha}^3`]).ok
    const onBranch = (subject.match(/^(?:WIP on|On) ([^:]+):/) || [])[1]
    const candidates = [...targets]
    // Its branch proves it only while this run cannot remove that branch (kept or protected).
    const brItem = items.find((i) => i.kind === 'branch' && i.name === onBranch)
    if (onBranch && onBranch !== '(no branch)' && !SYMREFS.has(`refs/heads/${onBranch}`) && (!brItem || brItem.verdict === 'keep')) {
      const s = refSha(`refs/heads/${onBranch}`)
      if (s) candidates.push(mkTarget(onBranch, s, `refs/heads/${onBranch}`))
    }
    let red = null
    const work = git.out(['rev-parse', `${sha}^{tree}`]), base = git.out(['rev-parse', `${sha}^1^{tree}`])
    // Its index commit (`stash^2`) holds what was staged: work of its own when it is neither the
    // base's tree nor the working tree's (a change staged, then the file put back, or edited further):
    // it is then proven on its own, as the working tree's commit is.
    const index = git.try(['rev-parse', '-q', '--verify', `${sha}^2^{tree}`]).out
    const staged = index !== base && index !== work
    // Whether merging what `commit` changed from the stash's base into the target changes nothing.
    const absorbed = (t, commit) => {
      const r = git.try(['merge-tree', '--write-tree', '--no-messages', `--merge-base=${sha}^1`, t.sha, commit], { env: SCRATCH_ENV })
      return r.ok && r.out.split('\n')[0] === t.tree
    }
    if (!hasUntracked && !staged && work === base) red = 'stash vide (aucune différence avec son commit de base)'
    else if (!hasUntracked) for (const t of candidates) {
      if (absorbed(t, sha) && (!staged || absorbed(t, `${sha}^2`))) { red = `modifications déjà présentes dans \`${t.name}\` (git merge-tree)`; it.facts.proofs = [{ ref: t.ref, sha: t.sha, of: sha }]; break }
    }
    const lint = /lint-staged automatic backup/i.test(subject)
    if (lint) it.reasons.push('sauvegarde automatique de lint-staged (laissée par un commit interrompu ou un hook en échec)')
    if (red) { it.verdict = 'safe'; it.reasons.unshift(red) }
    else {
      it.reasons.push(`${staged ? 'contient des modifications indexées qui diffèrent de son arbre de travail ; ' : ''}${hasUntracked ? 'contient des fichiers non suivis ; ' : ''}modifications introuvables dans les cibles, vieux de ${days(Number(ct) * 1000)} j`)
      it.verdict = lossyOrKeep(Number(ct) * 1000)
      if (it.verdict === 'keep') it.reasons.push(keepHint(Number(ct) * 1000))
    }
    it.actions.push({ op: 'stash-drop', sha })
    it.restore = [`git stash store -m ${shq(subject)} ${sha}`]
  }
}

// ---------------------------------------------------------------- stale remote-tracking refs
// A tracking ref belongs to the configured remote whose fetch refspec writes it; one no remote's
// refspec names is another tool's (git-svn's refs/remotes/git-svn or what its svn-remote.*
// settings name, git-p4, git-tfs…) or a removed remote's: never offered. A stale one is judged in
// the last pass (its commits may be kept by a ref this inventory removes).
const SVN_DST = git.lines(['config', '--get-regexp', '^svn-remote\\..*\\.(fetch|branches|tags)$'])
  .map((l) => l.slice(l.indexOf(' ') + 1)).map((v) => v.slice(v.lastIndexOf(':') + 1).trim()).filter(Boolean)
  .map((d) => globToRe(d.replace(/\{[^}]*\}/g, '*')))
const FETCH_SPECS = new Map(remotesLongestFirst.map((r) => [r, git.lines(['config', '--get-all', `remote.${r}.fetch`])
  .map((s) => s.trim().replace(/^\+/, '')).filter((s) => !s.startsWith('^') && s.includes(':'))
  .map((s) => ({ src: s.slice(0, s.indexOf(':')), dst: s.slice(s.indexOf(':') + 1) })).filter((s) => s.src.startsWith('refs/heads/'))]))
const staleRefs = []
for (const l of git.lines(['for-each-ref', 'refs/remotes', '--format=%(refname)%00%(objectname)%00%(symref)%00%(committerdate:unix)'])) {
  const [ref, sha, symref, cdate] = l.split('\0')
  const { r, b } = trackingOf(ref) || {}
  // A symbolic ref (`origin/HEAD`) holds no commit of its own; one a symbolic ref points at stays.
  if (r == null || b === 'HEAD' || symref || SYM_DEST.has(ref) || isToolBranch(b) || !remoteHeads[r] || remoteHeads[r].has(b)) continue
  const moved = refMoved(ref)
  staleRefs.push({ ref, sha, last: Math.max(Number(cdate) * 1000, moved || 0), undated: moved == null, branch: b, name: ref.slice('refs/remotes/'.length) })
}
// The configured remote `r` whose fetch refspec writes the tracking ref `ref`, and the branch `b` it
// tracks; null for a ref no remote's refspec names (git-svn's, a removed remote's…).
function trackingOf(ref) {
  if (SVN_DST.some((re) => re.test(ref))) return null
  for (const x of remotesLongestFirst) {
    for (const spec of FETCH_SPECS.get(x)) { const b = trackedBranch(spec, ref); if (b != null) return { r: x, b } }
  }
  return null
}
// The branch of the remote `spec` fetches into `ref`, or null when the refspec does not write it.
function trackedBranch(spec, ref) {
  const star = spec.dst.indexOf('*'), s = spec.src.indexOf('*')
  if (star < 0 || s < 0) return star < 0 && s < 0 && ref === spec.dst ? spec.src.slice('refs/heads/'.length) : null
  const pre = spec.dst.slice(0, star), post = spec.dst.slice(star + 1)
  if (ref.length <= pre.length + post.length || !ref.startsWith(pre) || !ref.endsWith(post)) return null
  return `${spec.src.slice(0, s)}${ref.slice(pre.length, ref.length - post.length)}${spec.src.slice(s + 1)}`.slice('refs/heads/'.length)
}

// ---------------------------------------------------------------- remote branches (outgoing action)
for (const r of remotes) {
  const heads = remoteHeads[r]
  if (!heads) continue
  for (const [b, sha] of heads) {
    if (isProtected(b)) continue
    const it = { id: `rb:${r}/${b}`, kind: 'remote-branch', name: `${r}/${b}`, verdict: 'keep', reasons: [], actions: [], facts: { remote: r, branch: b, sha } }
    const known = objExists(sha)
    const pr = r === PRIMARY && ghRepo ? prFacts(b, sha) : {}
    if (pr.any) it.facts.pr = { number: pr.any.number, state: pr.any.state, url: pr.any.url }
    if (!known) { it.verdict = 'keep'; it.reasons.push('commit absent localement : lancer `git fetch` pour évaluer'); add(it); continue }
    const info = git.out(['log', '-1', '--format=%ct%x00%an', sha]).split('\0')
    const cdate = Number(info[0]) * 1000
    Object.assign(it.facts, { lastCommit: new Date(cdate).toISOString(), author: info[1] })
    let ev = gitEvidence(sha)
    if (pr.mergedSame) ev = { target: pr.mergedSame.baseRefName, how: 'pr-merged', pr: pr.mergedSame.number }
    it.facts.evidence = ev
    it.facts.proofs = proofOf(ev, sha)
    if (pr.open) continue // active work: nothing to report
    // Points at the main line without a merged PR: may be the branch a colleague just created ⇒ never touched.
    if (ev && ev.how === 'pointer' && !pr.mergedSame) continue
    if (ev && isRecent(cdate)) continue
    if (ev) { it.verdict = 'safe'; it.reasons.push(evText(ev)) }
    else if (expired(cdate)) { it.verdict = 'lossy'; it.reasons.push(`${pr.closed ? `PR #${pr.closed.number} fermée sans fusion ; ` : ''}${aheadCount(sha)} commit(s) non intégré(s), perdus pour le serveur`) }
    else continue
    it.reasons.push(`dernier commit : ${info[1]}, il y a ${days(cdate)} j`)
    it.actions.push({ op: 'git', argv: ['push', `--force-with-lease=refs/heads/${b}:${sha}`, r, `:refs/heads/${b}`] })
    it.restore = [`git push ${shq(r)} ${sha}:${shq(`refs/heads/${b}`)}`]
    add(it)
  }
}

// ---------------------------------------------------------------- local tags never pushed
if (PRIMARY && remoteTags[PRIMARY]) {
  for (const l of git.lines(['for-each-ref', 'refs/tags', '--format=%(refname:lstrip=2)%00%(objectname)%00%(creatordate:unix)%00%(symref)%00%(objecttype)'])) {
    const [t, sha, cd, sym, type] = l.split('\0')
    if (remoteTags[PRIMARY].has(t) || SYM_DEST.has(`refs/tags/${t}`)) continue
    const symref = sym ? SYMREFS.get(`refs/tags/${t}`) || sym : ''
    const { at, undated } = refAge(`refs/tags/${t}`, type, cd, symref)
    const v = undated ? 'keep' : lossyOrKeep(at)
    add({ id: `tag:${t}`, kind: 'tag', name: t, verdict: v, facts: { ref: `refs/tags/${t}`, sha, symref: symref || null, date: undated ? null : new Date(at).toISOString() },
      reasons: [`tag local absent de \`${PRIMARY}\` (jamais poussé, ou supprimé du serveur)${symref ? `, ref symbolique vers \`${symref}\` : perdu à la suppression : rien (lien symbolique)` : ''}, ${undated ? UNDATED : `créé ou déplacé il y a ${days(at)} j${v === 'keep' ? ` — ${keepHint(at)}` : ''}`}`],
      ...refRemoval(`refs/tags/${t}`, sha, symref) })
  }
}

// ---------------------------------------------------------------- unusual refs
for (const l of git.lines(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(creatordate:unix)%00%(symref)%00%(objecttype)'])) {
  const [ref, sha, cd, sym, type] = l.split('\0')
  if (STD_REFS.test(ref) || SYM_DEST.has(ref)) continue
  const symref = sym ? SYMREFS.get(ref) || sym : ''
  const kind = ref.startsWith('refs/original/') ? 'sauvegarde de `git filter-branch`' : 'ref hors des espaces standard'
  const { at, undated } = refAge(ref, type, cd, symref)
  const v = undated ? 'keep' : lossyOrKeep(at)
  add({ id: `ref:${ref}`, kind: 'other-ref', name: ref, verdict: v, facts: { ref, sha, symref: symref || null },
    reasons: [`${symref ? `ref symbolique vers \`${symref}\` (seul le lien part, pas sa cible) : perdu à la suppression : rien (lien symbolique)` : `${kind} : retient ses objets indéfiniment, peut être le seul accès à des commits`}${undated ? ` — ${UNDATED}` : v === 'keep' ? ` — ${keepHint(at)}` : ''}`],
    ...refRemoval(ref, sha, symref) })
}

// ---------------------------------------------------------------- stale remote-tracking refs (last pass)
// Branch deleted on the server: the ref may be the last one holding its commits. Safe only when
// they are proven in a target, or held by a ref that stays whatever is applied: no item's ref, safe
// or lossy (a lossy one confirmed for its own loss, a tag "never pushed", would take this one's
// commits too, their loss never said), no other stale tracking ref, not the stash; otherwise lossy,
// as unmerged work is.
{
  const removable = new Set([...staleRefs.map((s) => s.ref), 'refs/stash', ...items.filter((i) => i.verdict !== 'keep').map(refOf).filter(Boolean)])
  for (const s of staleRefs) {
    const it = add({ id: `rt:${s.name}`, kind: 'tracking-ref', name: s.name, verdict: 'keep', reasons: [], facts: { ref: s.ref, sha: s.sha, lastActivity: new Date(s.last).toISOString() },
      ...refRemoval(s.ref, s.sha) })
    // An integration or protected branch's: its history may be nowhere else (the local branch is
    // often deleted too) and it was a target, so nothing proves its commits elsewhere: kept.
    if (isIntegration(s.branch) || isProtected(s.branch)) {
      it.reasons.push(`${isIntegration(s.branch) ? 'branche cible' : 'branche protégée'} supprimée sur le serveur : ref de suivi conservée, peut être le seul accès à son historique (à retirer à la main, \`git fetch --prune\`, si c'est voulu)`)
      continue
    }
    const ev = gitEvidence(s.sha)
    let holder = null
    if (!ev) {
      for (const l of git.lines(['for-each-ref', '--contains', s.sha, '--format=%(refname)%00%(symref)'])) {
        const [ref, symref] = l.split('\0')
        if (!symref && ref !== s.ref && !removable.has(ref) && isLastingHolder(ref)) { holder = ref; break }
      }
    }
    if (ev || holder) {
      it.verdict = 'safe'
      it.facts.proofs = proofOf(ev, s.sha)
      // apply.mjs checks right before the removal that the holder still contains the commit.
      if (holder) it.facts.holder = holder
      it.reasons.push(`branche supprimée sur le serveur : ref de suivi périmée (équivaut à \`git fetch --prune\`) ; ${ev ? evText(ev) : `son commit reste dans \`${holder}\``}`)
    } else {
      it.verdict = s.undated ? 'keep' : lossyOrKeep(s.last)
      it.reasons.push(`branche supprimée sur le serveur, mais ${aheadCount(s.sha)} commit(s) introuvable(s) dans les cibles et dans toute ref conservée — perdus à la suppression ; ${s.undated ? UNDATED : `dernier mouvement il y a ${days(s.last)} j${it.verdict === 'keep' ? ` — ${keepHint(s.last)}` : ''}`}`)
    }
  }
}
// Whether `ref` (not symbolic, not removed by this run) is one whose life mop knows, so that it may
// keep a stale tracking ref's commit: a local branch, a tag, or a configured remote's tracking ref
// whose branch the server still has. Never a temporary or another tool's ref: refs/prefetch/ (pruned
// at the next `git maintenance` prefetch), refs/bisect/ (`git bisect reset`), refs/rewritten/,
// refs/worktree/, refs/stash, a stale tracking ref, a namespace mop does not know.
function isLastingHolder(ref) {
  if (ref.startsWith('refs/heads/') || ref.startsWith('refs/tags/')) return true
  if (!ref.startsWith('refs/remotes/')) return false
  const t = trackingOf(ref)
  return !!t && t.b !== 'HEAD' && !!remoteHeads[t.r]?.has(t.b)
}
// Deleting a ref: a symbolic one alone (`--no-deref`: a plain `update-ref -d` deletes the ref it
// points at), any other one only while still at `sha`.
function refRemoval(ref, sha, symref) {
  return symref
    ? { actions: [{ op: 'git', argv: ['update-ref', '--no-deref', '-d', ref] }], restore: [`git symbolic-ref ${shq(ref)} ${shq(symref)}`] }
    : { actions: [{ op: 'git', argv: ['update-ref', '-d', ref, sha] }], restore: [`git update-ref ${shq(ref)} ${sha}`] }
}

// ---------------------------------------------------------------- .git: operations in progress & tools' folders
{
  const ops = inProgress(slash(git.out(['rev-parse', '--path-format=absolute', '--git-dir'])))
  if (ops.length) add({ id: 'op:main', kind: 'in-progress', name: MAIN, verdict: 'keep', facts: { ops }, actions: [],
    reasons: [`opération inachevée dans le worktree principal : ${ops.join(', ')} (\`git status\` indique comment la terminer ou l'abandonner)`] })
  let ents = []
  try { ents = fs.readdirSync(COMMON, { withFileTypes: true }) } catch {}
  const wtLinks = wtItems.filter((w) => w.kind === 'worktree').map((w) => ({ it: w, tokens: `${w.facts.path} ${w.facts.branch || ''}` }))
  for (const e of ents) {
    if (GIT_DIR_STD.has(e.name) || !e.isDirectory()) continue
    const base = path.join(COMMON, e.name)
    let subs = []
    try { subs = fs.readdirSync(base, { withFileTypes: true }).filter((s) => s.isDirectory()).map((s) => s.name) } catch {}
    const groups = subs.length ? subs.map((s) => path.join(base, s)) : [base]
    for (const p of groups) {
      const leaf = path.basename(p)
      const links = leaf.length >= 6 ? wtLinks.filter((w) => w.tokens.includes(leaf)) : []
      const inUseBy = links.find((w) => w.it.verdict === 'keep')
      const link = inUseBy || links[0]
      const inUse = !!inUseBy
      // Dated by every file in it, at any depth (a folder's date does not change when a deeper file is
      // rewritten); too many entries to read whole: counts as changed now, kept.
      const { latest: m, partial } = latestDeep(p, GITDIR_SCAN_BUDGET)
      const rel = path.relative(COMMON, p).replace(/\\/g, '/')
      const owner = link ? `, lié au worktree \`${link.it.id}\` (${inUse ? 'conservé' : 'non conservé'})` : ''
      if (inUse || isRecent(m)) {
        add({ id: `gitdir:${rel}`, kind: 'gitdir-artifact', name: `.git/${rel}`, verdict: 'keep', facts: { path: slash(p), tool: e.name }, actions: [],
          reasons: [`artefacts de l'outil \`${e.name}\`${owner}${partial ? ` ; plus de ${GITDIR_SCAN_BUDGET} entrées : trop pour dater le dossier entier` : isRecent(m) ? ` ; modifiés il y a moins de ${RECENT_H} h` : ''}`] })
        continue
      }
      // Caches the tool downloads again (an explicit list): no loss. The rest (reports, logs, a
      // tool's data): unique files.
      let kids = []
      try { kids = fs.readdirSync(p, { withFileTypes: true }) } catch {}
      const caches = kids.filter((k) => k.isDirectory() && isCache(e.name, k.name))
      for (const k of caches) {
        const cp = path.join(p, k.name)
        const gd = gitDirsIn(cp)
        const ci = add({ id: `gitdir:${rel}/${k.name}`, kind: 'gitdir-artifact', name: `.git/${rel}/${k.name}`, verdict: gd ? 'keep' : 'safe', facts: { path: slash(cp), tool: e.name },
          reasons: [`cache de l'outil \`${e.name}\` (re-téléchargeable)${owner}${gd ? ` — ${gd}` : ''}`], actions: [{ op: 'rm', path: slash(cp) }], restore: ["(cache : se reconstitue au prochain run de l'outil)"] })
        if (opt.sizes) ci.facts.size = dirSize(cp)
      }
      if (kids.length && kids.length === caches.length) continue
      const gd = gitDirsIn(p)
      const v = gd ? 'keep' : lossyOrKeep(m)
      const it = add({ id: `gitdir:${rel}`, kind: 'gitdir-artifact', name: `.git/${rel}`, verdict: v,
        facts: { path: slash(p), lastModified: new Date(m).toISOString(), tool: e.name, ...(caches.length ? { except: caches.map((k) => k.name) } : {}) },
        reasons: [`rapports/journaux laissés dans .git par l'outil \`${e.name}\`${owner} ; fichiers uniques, perdus à la suppression ; modifiés il y a ${days(m)} j${gd ? ` — ${gd}` : v === 'keep' ? ` — ${keepHint(m)}` : ''}`],
        actions: [{ op: 'rm', path: slash(p) }], restore: ['(non récupérable : fichiers hors git)'] })
      if (opt.sizes) it.facts.size = dirSize(p)
    }
  }
}

// ---------------------------------------------------------------- outputs
// The output folder is made only now: a run that stops on an error leaves nothing behind.
const OUT = opt.out ? path.resolve(opt.out) : fs.mkdtempSync(path.join(os.tmpdir(), `mop-${path.basename(MAIN)}-`))
fs.mkdirSync(OUT, { recursive: true })
const RUN = stamp()
items.sort((a, b) => RANK[a.verdict] - RANK[b.verdict] || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
const meta = { format: PLAN_FORMAT, run: RUN, generatedAt: new Date(NOW).toISOString(), main: MAIN, common: COMMON, default: DEFAULT, primary: PRIMARY, ghRepo,
  targets: targets.map((t) => ({ name: t.name, sha: t.sha })), protected: protectedSeen, olderThan: OLDER ?? null, recentHours: RECENT_H, limits }
fs.writeFileSync(path.join(OUT, 'inventory.json'), JSON.stringify({ meta, items }, null, 2))
fs.writeFileSync(path.join(OUT, 'inventory.md'), report(meta, items))
const c = { safe: 0, lossy: 0, keep: 0 }
for (const i of items) c[i.verdict]++
console.log(`inventaire : ${c.safe} sans perte, ${c.lossy} avec perte (confirmation requise), ${c.keep} conservés`)
console.log(`${slash(OUT)}/inventory.md`)

// ================================================================ helpers
function report(meta, items) {
  const KIND = { worktree: 'Worktree', 'worktree-prunable': 'Worktree disparu', branch: 'Branche locale', stash: 'Stash', 'tracking-ref': 'Ref de suivi',
    'remote-branch': 'Branche distante ⚠ sortant', tag: 'Tag local', 'other-ref': 'Ref', 'gitdir-artifact': 'Artefact dans .git',
    'orphan-dir': 'Dossier orphelin', 'in-progress': 'Opération en cours' }
  const size = (i) => i.facts?.size ? ` (${human(i.facts.size.bytes)}${i.facts.size.partial ? '+' : ''})` : ''
  const row = (i) => `| \`${i.id}\` | ${KIND[i.kind] || i.kind} | ${esc(i.name)}${size(i)} | ${esc(i.reasons.join(' ; '))} |`
  const sect = (title, list) => list.length ? `\n## ${title} (${list.length})\n\n| id | type | élément | pourquoi |\n|---|---|---|---|\n${list.map(row).join('\n')}\n` : `\n## ${title} (0)\n\nRien.\n`
  const saved = items.filter((i) => i.verdict === 'safe' && i.facts?.size).reduce((s, i) => s + i.facts.size.bytes, 0)
  let md = `# Inventaire de nettoyage — ${path.basename(meta.main)}\n\n`
  md += `- Run : \`${meta.run}\` — dépôt : \`${meta.main}\`\n- Branche par défaut : \`${meta.default ?? '?'}\` ; cibles d'intégration : ${meta.targets.map((t) => `\`${t.name}\``).join(', ')}\n`
  md += `- Branches protégées présentes : ${meta.protected.map((b) => `\`${b}\``).join(', ') || 'aucune'}\n`
  md += `- Péremption : ${meta.olderThan == null ? 'aucune — rien n\'est supprimé sans preuve que son contenu existe ailleurs' : `travail inactif depuis ≥ ${meta.olderThan} j, sur confirmation`} ; activité < ${meta.recentHours} h toujours conservée\n`
  if (saved) md += `- Place libérée par les suppressions sans perte : ~${human(saved)}\n`
  if (meta.limits.length) md += `\n### Limites\n\n${meta.limits.map((l) => `- ${l}`).join('\n')}\n`
  md += sect('Sans perte — supprimé sans question', items.filter((i) => i.verdict === 'safe' && i.kind !== 'remote-branch'))
  md += sect('Sans perte, sur le serveur — seulement avec --remote', items.filter((i) => i.verdict === 'safe' && i.kind === 'remote-branch'))
  if (meta.olderThan != null) md += sect('Avec perte — confirmation requise', items.filter((i) => i.verdict === 'lossy'))
  md += sect('Conservé', items.filter((i) => i.verdict === 'keep'))
  return md
}
// Short path for ids and reports: relative to the repository's parent folder when possible.
function shortPath(p) {
  const rel = path.relative(path.dirname(MAIN), p).replace(/\\/g, '/')
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : slash(p)
}
function esc(s) { return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ') }
function uniq(a) { return [...new Set(a)] }
// When `ref` last moved, as far as anything says: its reflog's latest entry and, in a files repository,
// its log file's date, else its loose file's (written at each move; a tag has no reflog by default).
// null when nothing says (no reflog, a packed ref or a reftable one, a reflog git could not read): the
// ref may have been made just now, on however old a commit, and is never old enough to be offered.
function refMoved(ref) {
  if (reflogFailed.has(ref)) return null
  let t = reflogTimes.get(ref) || 0
  if (REF_FORMAT === 'files') {
    t = Math.max(t, mtime(`${COMMON}/logs/${ref}`))
    if (!t) t = mtime(`${COMMON}/${ref}`)
  }
  return t || null
}
// When a tag or another ref was made or last moved: an annotated tag by its own (tagger's) date and its
// reflog; any other (lightweight tag, symbolic ref, a ref on a commit) by its reflog alone, its
// commit's date saying nothing of when the ref was made: without one, `undated` (never offered for its age).
function refAge(ref, type, cd, symref) {
  const moved = refMoved(ref)
  if (type === 'tag' && !symref) return { at: Math.max(Number(cd) * 1000, moved || 0), undated: false }
  return moved == null ? { at: 0, undated: true } : { at: Math.max(Number(cd) * 1000, moved), undated: false }
}
function refSha(ref) { const r = git.try(['rev-parse', '-q', '--verify', `${ref}^{commit}`]); return r.ok ? r.out : null }
function refExists(ref) { return git.try(['show-ref', '-q', '--verify', ref]).ok }
function objExists(sha) { return !!sha && git.try(['cat-file', '-e', `${sha}^{commit}`]).ok }
function aheadCountFrom(a, b) { return Number(git.try(['rev-list', '--count', `${a}..${b}`]).out) }
// Why removing the folder `p` would take a repository with it (a git folder, a `.git` in it, or too
// many folders to tell): the reason it is kept, or null.
function gitDirsIn(p) {
  const d = nestedGitDirs(p, GITDIR_SCAN_BUDGET)
  if (d.partial) return 'trop de dossiers pour vérifier qu\'aucun dépôt git n\'y est : conservé'
  if (d.found.length) return `contient ${d.found.length} dépôt(s) ou dossier(s) git (${d.found.slice(0, 3).map((x) => path.relative(p, x).replace(/\\/g, '/') || '.').join(', ')}), qui partiraient avec lui : conservé`
  return null
}
// Folders beside the repository or in its usual worktree folders whose `.git` file points into
// this repository's .git/worktrees, yet that git does not list.
function scanOrphans() {
  const registered = new Set(worktrees.map((w) => norm(w.path)))
  const scanDirs = uniq([path.dirname(MAIN), path.join(MAIN, '.claude', 'worktrees'), path.join(MAIN, '.worktrees'), path.join(MAIN, 'worktrees')])
  const found = []
  for (const d of scanDirs) {
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (!e.isDirectory()) continue
      const p = path.join(d, e.name)
      if (registered.has(norm(p))) continue
      let txt
      try { txt = fs.readFileSync(path.join(p, '.git'), 'utf8') } catch { continue }
      const m = txt.match(/^gitdir:\s*(.+)$/m)
      if (!m) continue
      const gd = path.resolve(p, m[1].trim())
      if (!norm(gd).startsWith(norm(`${COMMON}/worktrees/`))) continue
      found.push({ p: slash(p), gd: slash(gd) })
    }
  }
  return found
}
// A worktree's own refs (refs/worktree/*, refs/bisect/*, refs/rewritten/*), which removing it
// deletes with its administrative folder `admin`: each one's commit must be in a target; otherwise,
// or when it names something else than a commit (nothing proves a tag object or a blob kept), lost, so
// lossy past --older-than (dated by the latest of the lost refs and `since`) and kept before. A
// symbolic one, or a file there git does not list (no sha: left out of the undo), keeps the worktree:
// no undo of it is printed.
// Kept when git cannot list them. `refs` is compared again by apply.mjs right before the removal.
function ownRefs(admin, since = 0) {
  const refs = admin ? worktreeRefs(admin) : null
  if (!refs) return { refs: null, proofs: [], verdict: 'keep', lost: 0, why: 'refs propres au worktree (refs/worktree, refs/bisect…) illisibles (`git for-each-ref` en échec) : elles partiraient avec lui' }
  const symbolic = refs.filter((r) => r.symref)
  if (symbolic.length) return { refs, proofs: [], verdict: 'keep', lost: 0, why: `ref(s) symbolique(s) ou illisible(s) propre(s) au worktree, qui partiraient avec lui sans annulation possible : ${symbolic.slice(0, 4).map((r) => `\`${r.ref}\` → \`${r.symref}\``).join(', ')}${symbolic.length > 4 ? '…' : ''}` }
  const lost = refs.filter((r) => r.type || !gitEvidence(r.sha))
  const proofs = refs.filter((r) => !r.type).flatMap((r) => proofOf(gitEvidence(r.sha), r.sha))
  if (!lost.length) return { refs, proofs, verdict: 'safe', lost: 0, why: null }
  // A loose ref's file dates its last move; one without a file of its own (reftable) counts as moved now.
  const last = Math.max(since, ...lost.map((r) => mtime(path.join(admin, r.ref)) || NOW))
  const verdict = lossyOrKeep(last)
  const names = `${lost.slice(0, 4).map((r) => `\`${r.ref}\` (${r.type ? `${r.type} ` : ''}${r.sha.slice(0, 8)})`).join(', ')}${lost.length > 4 ? '…' : ''}`
  return { refs, proofs, verdict, lost: lost.length,
    why: `${lost.length} ref(s) propre(s) au worktree dont le commit est introuvable dans les cibles ou qui ne nomment pas un commit, perdue(s) à la suppression : ${names} ; dernier mouvement il y a ${days(last)} j${verdict === 'keep' ? ` — ${keepHint(last)}` : ''}` }
}
// The undo of a missing worktree's removal. No folder is left to add again: each commit its trace
// named (its HEAD when no branch holds it, its own refs) comes back as a branch of the repository,
// one per commit. `git branch` never overwrites a branch and the name carries the commit, so it
// cannot take another commit's place; a ref outside refs/heads would be written over without a word
// (`git update-ref`) and shown by neither `git branch` nor `git log --branches`. What is not a
// commit (`type`: a tag object, a blob) cannot be a branch: it comes back as a tag, which `git tag`
// does not overwrite either.
function rescue(named) {
  const by = new Map()
  const tags = new Set(named.filter((n) => n.type).map((n) => n.sha))
  for (const { sha, what } of named) by.set(sha, [...(by.get(sha) || []), what])
  return [...by].map(([sha, whats]) => `git ${tags.has(sha) ? 'tag' : 'branch'} ${shq(`mop-rescue/${sha.slice(0, 12)}`)} ${sha}   # ${whats.join(', ')} du worktree disparu`)
}
// The folder of .git/worktrees holding the trace of the worktree at `wtPath`: the one whose
// `gitdir` file (absolute, or relative to that folder) names `<wtPath>/.git`.
function adminDirOf(wtPath) {
  const base = path.join(COMMON, 'worktrees')
  let ents = []
  try { ents = fs.readdirSync(base) } catch { return null }
  for (const id of ents) {
    const admin = path.join(base, id)
    let gd
    try { gd = fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim() } catch { continue }
    if (gd && norm(path.dirname(path.resolve(admin, gd))) === norm(wtPath)) return slash(admin)
  }
  return null
}
function parseWorktrees(txt) {
  const out = []
  for (const block of txt.split(/\n\n+/)) {
    const w = {}
    for (const l of block.split('\n')) {
      const [k, ...rest] = l.split(' ')
      const v = rest.join(' ')
      if (k === 'worktree') w.path = slash(v)
      else if (k === 'HEAD') w.head = v
      else if (k === 'branch') w.branch = v.replace(/^refs\/heads\//, '')
      else if (k === 'detached') w.detached = true
      else if (k === 'locked') w.locked = v
      else if (k === 'prunable') w.prunable = v
    }
    if (w.path) out.push(w)
  }
  return out
}
