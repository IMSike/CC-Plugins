// Helpers shared by inventory.mjs and apply.mjs. No external dependency.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

// GIT_OPTIONAL_LOCKS=0: `git status` does not rewrite the index. Required: otherwise
// the inventory changes the dates of the worktrees it examines and skews the
// "recent activity" test (measured: a mere `git status` touched a repository's 3 worktrees).
const BASE_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', LC_ALL: 'C' }

export function run(cmd, argv, { cwd, env, allowFail = false, timeout, input } = {}) {
  const r = spawnSync(cmd, argv, {
    cwd,
    input,
    env: { ...process.env, ...BASE_ENV, ...env },
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
    timeout,
    windowsHide: true,
  })
  if (r.error) {
    if (allowFail) return { ok: false, code: -1, out: '', err: String(r.error.message || r.error) }
    throw r.error
  }
  const res = { ok: r.status === 0, code: r.status, out: (r.stdout || '').replace(/\s+$/, ''), err: (r.stderr || '').trim() }
  if (!res.ok && !allowFail) throw new Error(`${cmd} ${argv.join(' ')} → exit ${res.code}: ${res.err}`)
  return res
}

export function mkGit(cwd) {
  const git = (argv, o = {}) => run('git', argv, { cwd, ...o })
  git.out = (argv, o) => git(argv, o).out
  git.try = (argv, o) => git(argv, { ...o, allowFail: true })
  git.lines = (argv, o) => { const r = git.try(argv, o); return r.ok && r.out ? r.out.split('\n') : [] }
  git.isAncestor = (a, b) => git.try(['merge-base', '--is-ancestor', a, b]).code === 0
  return git
}

export const slash = (p) => path.resolve(p).replace(/\\/g, '/')
export const norm = (p) => slash(p).toLowerCase().replace(/\/+$/, '')

export function mtime(p) {
  try { return fs.statSync(p).mtimeMs } catch { return 0 }
}

// Latest modification time of `p` and of what it holds directly, one level deep (a folder's date
// does not change when a file in it is rewritten).
function latestMtime(p) {
  let m = mtime(p)
  try { for (const e of fs.readdirSync(p)) m = Math.max(m, mtime(path.join(p, e))) } catch {}
  return m
}

// A folder's size, links not followed (pnpm, Windows junctions).
export function dirSize(p, budgetMs = 20000) {
  const t0 = Date.now()
  let total = 0, partial = false
  const stack = [p]
  while (stack.length) {
    if (Date.now() - t0 > budgetMs) { partial = true; break }
    const cur = stack.pop()
    let st
    try { st = fs.lstatSync(cur) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      let ents = []
      try { ents = fs.readdirSync(cur) } catch { continue }
      for (const e of ents) stack.push(path.join(cur, e))
    } else total += st.size
  }
  return { bytes: total, partial }
}

export function human(bytes) {
  if (bytes == null) return '?'
  const u = ['o', 'Ko', 'Mo', 'Go', 'To']
  let i = 0, v = bytes
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`
}

export function parseArgs(argv, spec) {
  // spec: { name: 'bool' | 'string' | 'number' | 'list' }
  const o = {}
  for (const [k, t] of Object.entries(spec)) o[k] = t === 'bool' ? false : t === 'list' ? [] : undefined
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]
    if (!a.startsWith('--')) { (o._ ||= []).push(a); continue }
    a = a.slice(2)
    let val
    const eq = a.indexOf('=')
    if (eq >= 0) { val = a.slice(eq + 1); a = a.slice(0, eq) }
    const t = spec[a]
    if (!t) throw new Error(`option inconnue --${a}`)
    if (t === 'bool') { o[a] = val == null ? true : !/^(0|false|no)$/i.test(val); continue }
    if (val == null) val = argv[++i]
    if (val == null) throw new Error(`--${a} attend une valeur`)
    if (t === 'number') o[a] = Number(val)
    else if (t === 'list') o[a].push(...val.split(',').map((s) => s.trim()).filter(Boolean))
    else o[a] = val
  }
  return o
}

// Minimal glob: * (not /), ** (anything), ?, [abc] / [a-z] / [!abc] classes (not / either);
// case-insensitive. An invalid class (reversed range `[z-a]`) throws an Error with a readable message.
export function globToRe(g) {
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*') { if (g[i + 1] === '*') { re += '.*'; i++ } else re += '[^/]*' }
    else if (c === '?') re += '[^/]'
    else if (c === '[') {
      // A class runs to the next `]`, one right after `[` or `[!` being literal; unclosed, `[` is literal.
      let j = i + 1
      const negate = g[j] === '!' || g[j] === '^'
      if (negate) j++
      if (g[j] === ']') j++
      while (j < g.length && g[j] !== ']') j++
      if (j >= g.length) { re += '\\['; continue }
      const body = g.slice(i + 1 + (negate ? 1 : 0), j).replace(/[\\\]^]/g, '\\$&')
      try { new RegExp(`[${body}]`) } catch { throw new Error(`motif invalide « ${g} » : classe ${g.slice(i, j + 1)} incorrecte (intervalle à l'envers ?)`) }
      re += negate ? `[^/${body}]` : `(?!/)[${body}]`
      i = j
    } else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// Short fingerprint (FNV-1a) to notice that a state changed between inventory and application.
export function hashStr(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(16)
}

// A word for a POSIX shell, single-quoted: nothing in it is expanded.
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

// Paths printed as they are (`core.quotePath=false`), non-ASCII names included: a path
// git still quotes (control characters, `"`, `\`) is unquoted by unquotePath.
const GIT_PATHS = ['-c', 'core.quotePath=false']

// Shared `git status` arguments: the fingerprint compares only if the command is identical.
export const STATUS_ARGS = [...GIT_PATHS, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']

// A path as git prints it: a C-style quoted string ("a\tb", "r\303\251union") decoded, any other returned as is.
function unquotePath(p) {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p
  const bytes = []
  const s = p.slice(1, -1)
  const ESC = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') { bytes.push(...Buffer.from(s[i], 'utf8')); continue }
    const o = /^[0-7]{3}/.exec(s.slice(i + 1))
    if (o) { bytes.push(parseInt(o[0], 8)); i += 3 }
    else { const c = s[++i]; bytes.push(ESC[c] ?? c.charCodeAt(0)) }
  }
  return Buffer.from(bytes).toString('utf8')
}

// The path of a `git status --porcelain=v1` line (rename "a -> b" ⇒ b; quoting undone).
export function porcelainPath(l) {
  let p = l.slice(3)
  const i = p.indexOf(' -> ')
  if (i >= 0) p = p.slice(i + 4)
  return unquotePath(p)
}

// What a pull request proves about a branch at `sha`. Only a PR merged into an integration
// branch (`isIntegration(baseRefName)`) proves anything: merged into another feature branch,
// its work may still be nowhere else.
//   mergedSame     merged with this very head commit (or a descendant of it)
//   mergedThenMore merged, then commits added to the branch: those are in no target
export function prFacts(prs, sha, { isIntegration, isAncestor, objExists }) {
  const open = prs.find((p) => p.state === 'OPEN')
  const merged = prs.filter((p) => p.state === 'MERGED')
  const closed = prs.find((p) => p.state === 'CLOSED')
  let mergedSame = null, mergedThenMore = null
  for (const p of merged) {
    if (!isIntegration(p.baseRefName)) continue
    if (p.headRefOid === sha || (objExists(p.headRefOid) && isAncestor(sha, p.headRefOid))) { mergedSame = p; break }
    if (objExists(p.headRefOid) && isAncestor(p.headRefOid, sha)) mergedThenMore ||= p
  }
  return { open, mergedSame, mergedThenMore, closed: !merged.length ? closed : null, any: prs[0] }
}

// Rebuildable artifacts (build, dependencies, caches). Anything else ignored counts as unique,
// unless it is a byte-identical copy of the main worktree's.
const REGEN_DIRS = new Set(['node_modules', '.next', '.nuxt', '.output', '.svelte-kit', '.astro', '.vite', '.turbo', '.cache', '.parcel-cache',
  'dist', 'build', 'out', 'coverage', '.nyc_output', 'test-results', 'playwright-report', 'blob-report', 'storybook-static', '.angular',
  'target', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.venv', 'venv', '.gradle', '.dart_tool', '.expo',
  'bin', 'obj', 'reports', 'test-reports', 'allure-results', 'allure-report', 'htmlcov', '.pnpm-store', '.yarn', '.vercel', '.netlify', '.wrangler', '.serverless', '.terraform', '.docusaurus', '.eslintcache', '.stylelintcache', 'tmp', '.tmp', 'logs'])
const REGEN_FILE = /(\.tsbuildinfo|^junit[^/]*\.xml|\.log|\.pyc|^next-env\.d\.ts|^\.DS_Store|^Thumbs\.db|^desktop\.ini|\.eslintcache)$/i

export function isRegenerable(p) {
  const segs = p.replace(/\/$/, '').split('/')
  if (segs.some((s) => REGEN_DIRS.has(s))) return true
  return REGEN_FILE.test(segs[segs.length - 1])
}

// A worktree's ignored entries, a whole ignored folder as one entry (`dir/`).
export function ignoredEntries(wg) {
  return wg.lines([...GIT_PATHS, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory']).map(unquotePath)
}

// Entries, bytes and latest date of a file or folder, links not followed; `partial` past `budget` entries.
function treeStamp(p, budget = 20000) {
  let n = 0, bytes = 0, latest = 0, partial = false
  const stack = [p]
  while (stack.length) {
    if (n >= budget) { partial = true; break }
    const cur = stack.pop()
    let st
    try { st = fs.lstatSync(cur) } catch { continue }
    n++; latest = Math.max(latest, st.mtimeMs)
    if (st.isDirectory()) { try { for (const e of fs.readdirSync(cur)) stack.push(path.join(cur, e)) } catch {} }
    else bytes += st.size
  }
  return { n, bytes, latest, partial }
}

// Whether `a` holds exactly what `b` holds: same bytes for a file, same entries recursively for a
// folder (links compared by target). False past `budget` entries: a folder too big to compare is unique.
export function sameContent(a, b, budget = { n: 5000 }) {
  let sa, sb
  try { sa = fs.lstatSync(a); sb = fs.lstatSync(b) } catch { return false }
  if (--budget.n < 0) return false
  if (sa.isSymbolicLink() || sb.isSymbolicLink()) {
    try { return sa.isSymbolicLink() && sb.isSymbolicLink() && fs.readlinkSync(a) === fs.readlinkSync(b) } catch { return false }
  }
  if (sa.isDirectory() !== sb.isDirectory()) return false
  if (!sa.isDirectory()) {
    if (sa.size !== sb.size) return false
    try { return fs.readFileSync(a).equals(fs.readFileSync(b)) } catch { return false }
  }
  let ea, eb
  try { ea = fs.readdirSync(a).sort(); eb = fs.readdirSync(b).sort() } catch { return false }
  if (ea.length !== eb.length || ea.some((n, i) => n !== eb[i])) return false
  return ea.every((n) => sameContent(path.join(a, n), path.join(b, n), budget))
}

// What the classification of a worktree's ignored entries rests on, so that a change between
// inventory and application is noticed: the entries' paths and, for each one not rebuildable,
// the entries, sizes and latest date of its copy; for an identical copy of the main worktree's
// (`copies`), those of the main worktree's too (identical at inventory, it may differ since).
// `latest`: the latest date of any ignored entry (activity), rebuildable ones read one level deep
// only. `partial`: an entry too big to walk whole (past treeStamp's budget), whose changes may go
// unnoticed.
// `copiesLatest`: the latest date of the main worktree's copies, which apply.mjs compares to the
// inventory's start (an edit of the main copy while the inventory ran is not the worktree's activity,
// yet the copy may no longer be identical).
export function ignoredState(wPath, mainPath, entries, copies = new Set(), budget = 20000) {
  const parts = []
  let latest = 0, copiesLatest = 0, partial = false
  for (const p of [...entries].sort()) {
    if (isRegenerable(p)) { parts.push(p); latest = Math.max(latest, latestMtime(path.join(wPath, p))); continue }
    const a = treeStamp(path.join(wPath, p), budget)
    let part = `${p}\t${a.n}:${a.bytes}:${a.latest}:${a.partial}`
    partial ||= a.partial
    if (copies.has(p)) {
      const b = treeStamp(path.join(mainPath, p), budget)
      part += `\t${b.n}:${b.bytes}:${b.latest}:${b.partial}`
      partial ||= b.partial
      copiesLatest = Math.max(copiesLatest, b.latest)
    }
    parts.push(part)
    latest = Math.max(latest, a.latest)
  }
  return { hash: hashStr(parts.join('\n')), latest, copiesLatest, partial }
}

// What removing the worktree at `wPath` would take with it beyond its own files: the worktrees of
// `registered` (paths) inside it, and every folder in it holding a `.git`, file or folder (a
// worktree of this repository or of another, a repository, a submodule): in an untracked or ignored
// folder as git lists them (`dir/`: git never descends into one), in a folder holding tracked files
// by looking for a `.git` there (git lists the tracked files and says nothing of the repository).
// Absolute paths; null when git cannot list them.
export function nestedInWorktree(wg, wPath, registered) {
  const found = new Map()
  const note = (p) => found.set(norm(p), slash(p))
  for (const p of registered) if (norm(p) !== norm(wPath) && isInside(p, wPath)) note(p)
  for (const args of [['ls-files', '--others', '--exclude-standard'], ['ls-files', '--others', '--ignored', '--exclude-standard']]) {
    const r = wg.try([...GIT_PATHS, ...args])
    if (!r.ok) return null
    for (const l of r.out.split('\n')) {
      if (!l) continue
      const p = unquotePath(l)
      if (p.endsWith('/')) { note(path.join(wPath, p)); continue }
      // A git folder git does not recognise as a repository lists file by file: a bare repository or
      // a `--separate-git-dir` (HEAD, objects/, refs/), a `.git` file or folder git does not follow.
      const d = gitDirOfFile(p)
      if (d != null && (d.sure || isGitDirAt(path.join(wPath, d.dir)))) note(path.join(wPath, d.dir))
    }
  }
  // Submodules checked out (a gitlink, mode 160000, whose folder holds a `.git`), and the folders of
  // tracked files: each one is checked once, the worktree's own `.git` (its root) never.
  const s = wg.try([...GIT_PATHS, 'ls-files', '--stage'])
  if (!s.ok) return null
  const dirs = new Set()
  for (const l of s.out.split('\n')) {
    if (!l) continue
    const rel = unquotePath(l.slice(l.indexOf('\t') + 1))
    if (l.startsWith('160000 ')) dirs.add(rel)
    for (let d = path.posix.dirname(rel); d !== '.' && d !== '/' && !dirs.has(d); d = path.posix.dirname(d)) dirs.add(d)
  }
  for (const d of dirs) {
    const p = path.join(wPath, d)
    if (fs.existsSync(path.join(p, '.git'))) note(p)
  }
  return [...found.values()].sort()
}

// The git folder a listed file `rel` (relative, `/`-separated) may belong to: { dir, sure } — `sure`
// when a `.git` segment or loose or packed objects (`objects/xx/<sha>`, `objects/pack/`) say so, else
// a `HEAD` whose folder isGitDirAt must confirm; null when nothing hints at one.
function gitDirOfFile(rel) {
  const segs = rel.split('/')
  const dot = segs.indexOf('.git')
  if (dot >= 0) return { dir: segs.slice(0, dot).join('/') || '.', sure: true }
  for (let i = 0; i < segs.length - 2; i++) {
    if (segs[i] === 'objects' && (segs[i + 1] === 'pack' || (/^[0-9a-f]{2}$/.test(segs[i + 1]) && /^[0-9a-f]{38,62}$/.test(segs[i + 2])))) return { dir: segs.slice(0, i).join('/') || '.', sure: true }
  }
  // A git folder's reflog `logs/HEAD` names that folder, not `logs/`.
  if (segs[segs.length - 1] === 'HEAD') return { dir: segs.slice(0, segs[segs.length - 2] === 'logs' ? -2 : -1).join('/') || '.', sure: false }
  return null
}

// Whether the folder `dir` is a git folder: a `HEAD` file beside an `objects/` or a `refs/` folder
// (a bare repository, a `--separate-git-dir`, a `.git` folder moved or copied).
function isGitDirAt(dir) {
  let ents
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return false }
  return isGitDirEnts(ents)
}
function isGitDirEnts(ents) {
  return ents.some((e) => e.name === 'HEAD' && !e.isDirectory()) && ents.some((e) => (e.name === 'objects' || e.name === 'refs') && e.isDirectory())
}

// The per-worktree refs (refs/worktree/*, refs/bisect/*, refs/rewritten/*) kept in a worktree's
// administrative folder `admin` (.git/worktrees/<id>), which removing the worktree deletes with it,
// read by git whatever the ref storage: [{ ref, sha }] sorted, with `type` when the ref names
// something else than a commit (a tag object, a tree, a blob) and `symref`, the ref it names, when
// it is symbolic; null when git cannot list them. A file of those folders git does not list (measured:
// a symbolic ref whose destination is gone) is given as symbolic too, without a sha.
export function worktreeRefs(admin) {
  const r = run('git', ['--git-dir', admin, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(objecttype)', 'refs/worktree/', 'refs/bisect/', 'refs/rewritten/'],
    { allowFail: true, cwd: path.dirname(admin) })
  if (!r.ok) return null
  const refs = r.out.split('\n').filter(Boolean).map((l) => l.split('\0'))
    .map(([ref, sha, symref, type]) => ({ ref, sha, ...(symref ? { symref } : type !== 'commit' ? { type } : {}) }))
  const listed = new Set(refs.map((x) => x.ref))
  const loose = (rel) => {
    let entries = []
    try { entries = fs.readdirSync(path.join(admin, rel), { withFileTypes: true }) } catch {}
    return entries.flatMap((e) => (e.isDirectory() ? loose(`${rel}/${e.name}`) : [`${rel}/${e.name}`]))
  }
  for (const ref of ['refs/worktree', 'refs/bisect', 'refs/rewritten'].flatMap(loose)) {
    if (listed.has(ref)) continue
    let text = ''
    try { text = fs.readFileSync(path.join(admin, ref), 'utf8') } catch {}
    refs.push({ ref, sha: '', symref: /^ref: (.+)/.exec(text)?.[1].trim() || '?' })
  }
  return refs.sort((a, b) => a.ref.localeCompare(b.ref))
}

// The paths of `git status --porcelain=v1` lines whose file differs from its index entry (second
// column): the edits `git status` shows. A line staged only (`M  a`, `R  a -> b`) says nothing of the
// file against the index.
export function shownEdits(lines) {
  return new Set(lines.filter((l) => l[1] !== ' ').map(porcelainPath))
}

// What git itself keeps in a worktree's administrative folder (.git/worktrees/<id>) when no operation
// is in progress: its HEAD and index, the links to the worktree and to the repository, its reflog, its
// own refs (judged on their own, see worktreeRefs) and settings. Anything else (`modules/`, the git
// folders of its submodules, the only copy of their commits not pushed; a rebase's or merge's state; a
// lock; a tool's files) goes with the folder when the worktree is removed.
// `reftable/` is where a reftable repository keeps that worktree's own refs, root refs included (its
// worktrees are kept whole: see REFTABLE_WHY in inventory.mjs);
// the fsmonitor daemon's socket and cookie folder and gitk's cache are rebuilt, never work.
const ADMIN_STD = new Set(['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'index', 'gitdir', 'commondir', 'logs', 'refs', 'reftable', 'config.worktree', 'locked',
  'COMMIT_EDITMSG', 'AUTO_MERGE', 'fsmonitor--daemon.ipc', 'fsmonitor--daemon', 'gitk.cache'])
const ADMIN_STD_RE = /^sharedindex\.[0-9a-f]{40,64}$/
// A worktree's `info/` holds its sparse-checkout patterns alone: git reads every other file of
// `info/` from the repository's own (gitrepository-layout), so anything else there is not git's.
const ADMIN_INFO_STD = new Set(['sparse-checkout'])

// What finished operations leave in a worktree's administrative folder when no operation is in
// progress (`git branch --edit-description`, `git tag -a`, `git notes add`, rerere, a merge or squash
// whose message was never used): unique only as text being written, lost with the trace — never
// git's own files, never proof of an operation in progress (MERGE_HEAD, rebase-merge… stay unknown).
export const ADMIN_RESIDUE = new Set(['EDIT_DESCRIPTION', 'TAG_EDITMSG', 'NOTES_EDITMSG', 'MERGE_RR', 'SQUASH_MSG', 'MERGE_MSG'])

// What an operation in progress leaves in a git folder (a worktree's trace or the main `.git`), and
// its name. Measured (git 2.55): `sequencer/` stays while a cherry-pick or revert of several commits
// stops; `MERGE_AUTOSTASH` holds the changes `git merge --autostash` set aside until the merge ends.
// `AUTO_MERGE` stays after a finished cherry-pick or an aborted merge: git's own, not an operation.
export const IN_PROGRESS = { 'rebase-merge': 'rebase', 'rebase-apply': 'rebase/am', MERGE_HEAD: 'merge', CHERRY_PICK_HEAD: 'cherry-pick',
  REVERT_HEAD: 'revert', BISECT_LOG: 'bisect', sequencer: 'cherry-pick/revert en série (sequencer)',
  MERGE_AUTOSTASH: 'merge --autostash (modifications mises de côté, non commitées)' }
export function inProgress(gd) {
  if (!gd) return []
  return Object.entries(IN_PROGRESS).filter(([f]) => fs.existsSync(`${gd}/${f}`)).map(([, v]) => v)
}

// Tracked files edited without `git status` showing it, yet deleted with the worktree: marked
// `--skip-worktree` (tag `S`) or `--assume-unchanged` (lowercase tag) in `git ls-files -v`, or rewritten
// with the size and date the index recorded (git compares those, not the content; measured:
// references/findings.md). Every tracked file present is hashed as git would store it (`hash-object
// --stdin-paths`: the path's filters and end-of-line settings applied) and compared with its index
// entry; one that differs is hashed again as it is (`--no-filters`): a file committed with CRLF under
// `core.autocrlf` is unchanged though its filtered hash differs (measured). An absent file loses
// nothing, its content is in the index; an entry in conflict or an unmarked submodule is `git status`'s
// to show, as is a path of `shown` (shownEdits: the ones `git status` shows as edited): left out. Returns { files: the
// edited ones, sorted }, or null when git cannot list or hash them. An entry that is not comparable (a
// folder or a link where a file is tracked, a marked submodule, a name git cannot read back) counts as
// edited.
export function hiddenEdits(wg, wPath, shown = new Set()) {
  const r = wg.try([...GIT_PATHS, 'ls-files', '-v', '-s', '-z'])
  if (!r.ok) return null
  const edited = [], toHash = []
  for (const e of r.out.split('\0')) {
    const m = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(e)
    if (!m) continue
    const [, tag, mode, sha, stage, rel] = m
    const marked = tag === 'S' || /^[a-z]$/.test(tag)
    if (!marked && (stage !== '0' || mode === '160000' || shown.has(rel))) continue
    let st
    try { st = fs.lstatSync(path.join(wPath, rel)) } catch { continue }
    if (mode === '120000' && st.isSymbolicLink()) {
      let same = false
      // git stores a link's target with `/`; Windows may give it back with `\` (not measured)
      const target = (t) => (process.platform === 'win32' ? t.replace(/\\/g, '/') : t)
      try { same = wg.try(['cat-file', 'blob', sha]).out === target(fs.readlinkSync(path.join(wPath, rel))) } catch {}
      if (!same) edited.push(rel)
    } else if (mode === '160000' || st.isDirectory() || st.isSymbolicLink() || /[\r\n]/.test(rel)) edited.push(rel)
    else toHash.push({ rel, sha })
  }
  if (toHash.length) {
    const differing = (list, how) => {
      const h = wg.try(['hash-object', ...how, '--stdin-paths'], { input: `${list.map((x) => x.rel).join('\n')}\n` })
      const got = h.ok ? h.out.split('\n') : []
      return got.length === list.length ? list.filter((x, i) => got[i] !== x.sha) : null
    }
    const filtered = differing(toHash, [])
    const raw = filtered?.length ? differing(filtered, ['--no-filters']) : filtered
    if (!raw) return null
    edited.push(...raw.map((x) => x.rel))
  }
  return { files: edited.sort() }
}

// The symbolic refs of the repository `git` runs in, each with the ref it names itself (one step:
// `s1` -> `s2` -> `feat` gives s1 -> s2 and s2 -> feat), so that an intermediate link counts as a
// destination too: deleting `s2` leaves `s1` dangling (measured: `for-each-ref` no longer lists it).
// `%(symref)` gives the end of the chain only: each link is read with `symbolic-ref --no-recurse`
// (git 2.39); a link git fails to read throws (see symrefTarget): nothing is removed on a guess.
export function symrefLinks(git) {
  const links = new Map()
  for (const l of git.lines(['for-each-ref', '--format=%(refname)%00%(symref)'])) {
    const [r, d] = l.split('\0')
    if (d) links.set(r, symrefTarget(git, r) || d)
  }
  return links
}
// The ref the symbolic ref `ref` names itself (one step), or null when it is not symbolic (exit 1).
// Any other failure throws: "not symbolic" is what lets a ref be deleted or prove another.
export function symrefTarget(git, ref) {
  const s = git.try(['symbolic-ref', '-q', '--no-recurse', ref])
  if (s.ok) return s.out || null
  if (s.code === 1) return null
  throw new Error(`git symbolic-ref --no-recurse ${ref} → exit ${s.code}: ${s.err}`)
}

// The ref storage of the repository `git` runs in: 'reftable', 'files', or null when unknown. A git
// older than 2.45 echoes `--show-ref-format` back: its `extensions.refStorage` is read instead.
export function refFormat(git) {
  const r = git.try(['rev-parse', '--show-ref-format'])
  if (r.ok && /^[a-z]+$/.test(r.out)) return r.out
  const c = git.try(['config', '--get', 'extensions.refStorage'])
  return c.ok && c.out ? c.out.toLowerCase() : (c.code === 1 ? 'files' : null)
}

// The entries of a worktree's administrative folder `admin` beyond git's standard ones, sorted (one
// in `info/` as `info/<name>`); null when it cannot be read (nothing to say it holds nothing else).
export function adminExtras(admin) {
  let ents
  try { ents = fs.readdirSync(admin) } catch { return null }
  const extras = ents.filter((e) => e !== 'info' && !ADMIN_STD.has(e) && !ADMIN_STD_RE.test(e))
  if (ents.includes('info')) {
    let info
    try { info = fs.readdirSync(path.join(admin, 'info')) } catch { return null }
    extras.push(...info.filter((e) => !ADMIN_INFO_STD.has(e)).map((e) => `info/${e}`))
  }
  return extras.sort()
}

// The version of inventory.json's format: apply.mjs refuses a plan of another one (an older plan
// lacks facts it rechecks, such as each item's proofs, a worktree's hidden edits and trace leftovers).
export const PLAN_FORMAT = 5

// A ref name as compared between items and proofs: case folded, since on a case-insensitive file
// system (Windows, macOS) `refs/heads/Foo` and `refs/heads/foo` are the same loose ref.
export const refKey = (ref) => ref.toLowerCase()

// The ref an inventory item's removal deletes, when it is one (pushing a remote branch's deletion
// removes its tracking ref too).
export function refOf(i) {
  if (i.kind === 'branch') return `refs/heads/${i.name}`
  if (i.kind === 'remote-branch') return `refs/remotes/${i.facts.remote}/${i.facts.branch}`
  if (i.kind === 'stash') return 'refs/stash'
  return i.facts?.ref || null
}

// The folders walked looking for a git folder in a tool's artifacts under .git (caches hold many
// small folders: npm's `_cacache` up to 65 536) before giving up and keeping them.
export const GITDIR_SCAN_BUDGET = 100000

// The folders under `dir` (not `dir` itself) holding a `.git`, file or folder: another repository, a
// worktree, a submodule, whose content removing `dir` would take; and the git folders in it, `dir`
// itself included (a bare repository, a `--separate-git-dir`: HEAD beside objects/ or refs/). Links
// not followed; `partial` past `budget` folders.
export function nestedGitDirs(dir, budget = 20000) {
  const found = []
  let n = 0, partial = false
  const stack = [dir]
  while (stack.length) {
    if (n++ >= budget) { partial = true; break }
    const cur = stack.pop()
    let ents
    try { ents = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }
    if ((cur !== dir && ents.some((e) => e.name === '.git')) || isGitDirEnts(ents)) { found.push(slash(cur)); continue }
    for (const e of ents) if (e.isDirectory() && e.name !== '.git') stack.push(path.join(cur, e.name))
  }
  return { found: found.sort(), partial }
}

// Latest date of anything under `p`, walked whole; a tree too big to walk (past `budget` entries,
// `partial`) counts as changed now: what was not seen may have just moved.
export function latestDeep(p, budget = 20000) {
  const s = treeStamp(p, budget)
  return { latest: s.partial ? Date.now() : s.latest, partial: s.partial }
}

// Whether `p` is `dir` or inside it (`wt1` is not inside `wt10`).
export function isInside(p, dir) {
  const a = norm(p), b = norm(dir)
  return a === b || a.startsWith(`${b}/`)
}
