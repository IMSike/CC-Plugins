// mop's scripts on git repositories made for each test: what the inventory
// finds safe to remove, what it keeps, what --older-than makes lossy, that
// it reads without writing, and that apply.mjs removes no more than it is
// allowed. No network, no gh, the person's git configuration not read.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'library', 'mop', 'scripts')
const lib = await import(pathToFileURL(path.join(SCRIPTS, 'lib.mjs')).href)
const LONG_AGO = '2026-01-01T10:00:00Z'
const roots = []

after(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })))

// A git with no configuration but the test's: no hook, no signing, no
// global or system file.
function gitEnv(root, date) {
  const global = path.join(root, 'gitconfig')
  if (!fs.existsSync(global)) fs.writeFileSync(global, '[user]\n\tname = test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n')
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: global,
    GIT_CONFIG_NOSYSTEM: '1',
    ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
  }
}

function git(root, repo, args, date = LONG_AGO) {
  const ran = spawnSync('git', ['-C', repo, ...args], { env: gitEnv(root, date), encoding: 'utf8' })
  assert.equal(ran.status, 0, `git ${args.join(' ')}: ${ran.stderr}`)
  return ran.stdout.trim()
}

function commitFile(root, repo, file, text, message, date) {
  fs.writeFileSync(path.join(repo, file), text)
  git(root, repo, ['add', file], date)
  git(root, repo, ['commit', '-q', '-m', message], date)
}

// A repository on `main` with: `merged`, fast-forwarded into main; `squashed`,
// whose two commits main took as one; `wip`, never merged. All of it long
// ago, the reflogs' dates set back too, so that no 24-hour guard applies.
function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sike-mop-'))
  roots.push(root)
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(root, repo, ['init', '-q', '-b', 'main'])
  commitFile(root, repo, 'a', 'a\n', 'a')
  git(root, repo, ['switch', '-q', '-c', 'merged'])
  commitFile(root, repo, 'b', 'b\n', 'b')
  git(root, repo, ['switch', '-q', 'main'])
  git(root, repo, ['merge', '-q', '--ff-only', 'merged'])
  git(root, repo, ['switch', '-q', '-c', 'squashed'])
  commitFile(root, repo, 'c', 'c\n', 'c1')
  commitFile(root, repo, 'c', 'c\nc2\n', 'c2')
  git(root, repo, ['switch', '-q', 'main'])
  git(root, repo, ['merge', '-q', '--squash', 'squashed'])
  git(root, repo, ['commit', '-q', '-m', 'squash c'])
  git(root, repo, ['switch', '-q', '-c', 'wip'])
  commitFile(root, repo, 'd', 'd\n', 'd')
  git(root, repo, ['switch', '-q', 'main'])
  ageReflogs(repo)

  return { root, repo }
}

// Every file and folder under a folder dated long ago, so that no 24-hour guard applies.
function age(folder) {
  const old = new Date(LONG_AGO)
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      fs.utimesSync(full, old, old)
    }
  }
  walk(folder)
  fs.utimesSync(folder, old, old)
}

function ageReflogs(repo) {
  age(path.join(repo, '.git', 'logs'))
}

// A worktree of `branch` beside the repository, its git files dated long ago.
function worktree(root, repo, name, branch) {
  const folder = path.join(root, name)
  git(root, repo, ['worktree', 'add', '-q', folder, branch])
  age(path.join(repo, '.git', 'worktrees', name))
  ageReflogs(repo)
  return folder
}

// `network`: the remotes are read (`git ls-remote`), for a test whose remote is a local folder.
function inventory(root, repo, args = [], { network = false } = {}) {
  const out = path.join(root, `inventory-${crypto.randomUUID()}`)
  const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'inventory.mjs'), '--cwd', repo, '--out', out, ...(network ? [] : ['--no-network']), '--no-gh', ...args], { env: gitEnv(root), encoding: 'utf8' })
  assert.equal(ran.status, 0, ran.stderr)
  const plan = path.join(out, 'inventory.json')
  const { items } = JSON.parse(fs.readFileSync(plan, 'utf8'))
  return { plan, items, verdicts: Object.fromEntries(items.map(item => [item.id, item.verdict])) }
}

// Runs an undo command the way a person would paste it, in a POSIX shell; false when there is none.
const HAS_SH = spawnSync('sh', ['-c', 'true']).status === 0
// Shown in the report where no POSIX shell is found: the undo commands are then checked as text only.
test('the undo commands are replayed in a POSIX shell', { skip: HAS_SH ? false : 'no sh on this machine' }, () => {})

function shell(root, repo, command) {
  if (!HAS_SH) return false
  const ran = spawnSync('sh', ['-c', command], { cwd: repo, env: gitEnv(root), encoding: 'utf8' })
  assert.equal(ran.status, 0, `${command}: ${ran.stderr}`)
  return true
}

function apply(root, plan, args, cwd) {
  const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'apply.mjs'), '--plan', plan, ...args], { env: gitEnv(root), encoding: 'utf8', cwd })
  return { status: ran.status, result: ran.stdout.trim() === '' ? undefined : JSON.parse(ran.stdout) }
}

function branches(root, repo) {
  return git(root, repo, ['branch', '--format=%(refname:short)']).split('\n').sort()
}

// Every file under .git, with its size, content's digest and time; but for
// an object's time, which git refreshes when it computes an object it
// already has (the one effect the skill owns to).
function snapshot(repo) {
  const files = []
  const walk = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name)
      if (entry.isDirectory()) walk(full)
      else {
        const relative = path.relative(repo, full)
        const stat = fs.statSync(full)
        const time = relative.startsWith(path.join('.git', 'objects')) ? '' : stat.mtimeMs
        files.push(`${relative} ${stat.size} ${time} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`)
      }
    }
  }
  walk(path.join(repo, '.git'))
  return files.sort()
}

test('merged and squashed branches are safe to remove; work never merged is kept', () => {
  const { root, repo } = repository()
  const { verdicts } = inventory(root, repo)
  assert.deepEqual(verdicts, { 'br:merged': 'safe', 'br:squashed': 'safe', 'br:wip': 'keep' })
})

test('the inventory writes nothing in the repository', () => {
  const { root, repo } = repository()
  const before = snapshot(repo)
  inventory(root, repo, ['--sizes'])
  assert.deepEqual(snapshot(repo), before)
})

test('applying the safe items removes them alone, each with the command that undoes it', () => {
  const { root, repo } = repository()
  const { plan } = inventory(root, repo)
  const { status, result } = apply(root, plan, ['--all-safe'])
  assert.equal(status, 0)
  assert.equal(result.done, 2)
  assert.deepEqual(branches(root, repo), ['main', 'wip'])
  const undo = result.journal.find(entry => entry.id === 'br:merged').undo[0]
  assert.match(undo, /^git branch 'merged' [0-9a-f]{40}$/)
})

test('an item kept is refused even when named', () => {
  const { root, repo } = repository()
  const { plan } = inventory(root, repo)
  const { status } = apply(root, plan, ['--ids', 'br:wip'])
  assert.equal(status, 1)
  assert.deepEqual(branches(root, repo), ['main', 'merged', 'squashed', 'wip'])
})

test('with --older-than, old work never merged becomes lossy: never in --all-safe, removed only when named', () => {
  const { root, repo } = repository()
  const { plan, verdicts } = inventory(root, repo, ['--older-than', '7'])
  assert.equal(verdicts['br:wip'], 'lossy')
  apply(root, plan, ['--all-safe'])
  assert.deepEqual(branches(root, repo), ['main', 'wip'])
  const { status } = apply(root, plan, ['--ids', 'br:wip'])
  assert.equal(status, 0)
  assert.deepEqual(branches(root, repo), ['main'])
})

test('a merged branch touched within the day is kept: another session may be using it', () => {
  const { root, repo } = repository()
  git(root, repo, ['switch', '-q', '-c', 'fresh'], new Date().toISOString())
  git(root, repo, ['switch', '-q', 'main'])
  const { verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['br:fresh'], 'keep')
})

test('a branch changed after the inventory is not removed', () => {
  const { root, repo } = repository()
  const { plan } = inventory(root, repo)
  git(root, repo, ['switch', '-q', 'merged'])
  commitFile(root, repo, 'e', 'e\n', 'e')
  git(root, repo, ['switch', '-q', 'main'])
  const { result } = apply(root, plan, ['--all-safe'])
  assert.ok(branches(root, repo).includes('merged'))
  assert.notEqual(result.journal.find(entry => entry.id === 'br:merged').status, 'done')
})

test('a worktree is safe only when its ignored files are rebuildable or identical copies of the main worktree’s', () => {
  const { root, repo } = repository()
  commitFile(root, repo, '.gitignore', 'data/\n*.js\nnode_modules/\n.env\n', 'ignore')
  git(root, repo, ['branch', 'done'])
  fs.mkdirSync(path.join(repo, 'data'))
  fs.writeFileSync(path.join(repo, 'data', 'rows.csv'), 'main\n')
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=1\n')
  const folder = worktree(root, repo, 'wt', 'done')
  fs.mkdirSync(path.join(folder, 'data'))
  fs.writeFileSync(path.join(folder, 'data', 'rows.csv'), 'main\n')
  fs.writeFileSync(path.join(folder, '.env'), 'KEY=1\n')
  fs.mkdirSync(path.join(folder, 'node_modules'))
  fs.writeFileSync(path.join(folder, 'node_modules', 'a.js'), 'x\n')
  age(folder)
  const first = inventory(root, repo, ['--older-than', '7'])
  assert.equal(first.verdicts['wt:wt'], 'safe', JSON.stringify(first.items.find(item => item.id === 'wt:wt')))

  // the same names, other content: that data exists nowhere else
  fs.writeFileSync(path.join(folder, 'data', 'rows.csv'), 'mine\n')
  age(folder)
  assert.equal(inventory(root, repo, ['--older-than', '7']).verdicts['wt:wt'], 'lossy')
  fs.writeFileSync(path.join(folder, 'data', 'rows.csv'), 'main\n')
  // an ignored script written by hand is not a build output
  fs.writeFileSync(path.join(folder, 'tool.js'), 'console.log(1)\n')
  age(folder)
  const { items, verdicts } = inventory(root, repo, ['--older-than', '7'])
  assert.equal(verdicts['wt:wt'], 'lossy')
  assert.deepEqual(items.find(item => item.id === 'wt:wt').facts.ignoredUnique, ['tool.js'])
})

test('a non-ASCII file just edited in a worktree counts as activity', () => {
  const { root, repo } = repository()
  const folder = worktree(root, repo, 'wt', 'merged')
  fs.writeFileSync(path.join(folder, 'réunion.md'), 'notes\n')
  const { items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['wt:wt'], 'keep')
  assert.match(items.find(item => item.id === 'wt:wt').reasons.join(' '), /moins de 24 h/)
})

test('a branch named like a tag keeps its name', () => {
  const { root, repo } = repository()
  git(root, repo, ['tag', 'merged', 'main'])
  const { verdicts } = inventory(root, repo)
  assert.equal(verdicts['br:merged'], 'safe')
  assert.ok(!('br:heads/merged' in verdicts))
})

test('undo commands quote names and messages for the shell', () => {
  const { root, repo } = repository()
  const name = "odd'$(id)"
  git(root, repo, ['branch', name, 'main~1'])
  fs.writeFileSync(path.join(repo, 'a'), 'changed\n')
  git(root, repo, ['stash', 'push', '-q', '-m', "it's $(echo x)"])
  ageReflogs(repo)
  const { plan, items } = inventory(root, repo, ['--older-than', '7'])
  const stash = items.find(item => item.kind === 'stash')
  assert.equal(stash.verdict, 'lossy')
  const { result } = apply(root, plan, ['--ids', `br:${name},${stash.id}`])
  const undo = Object.fromEntries(result.journal.map(entry => [entry.id, entry.undo[0]]))
  assert.match(undo[`br:${name}`], /^git branch 'odd'\\''\$\(id\)' [0-9a-f]{40}$/)
  assert.match(undo[stash.id], /^git stash store -m 'On main: it'\\''s \$\(echo x\)' [0-9a-f]{40}$/)
  assert.ok(!branches(root, repo).includes(name))
  if (shell(root, repo, undo[`br:${name}`])) {
    shell(root, repo, undo[stash.id])
    assert.ok(branches(root, repo).includes(name))
    assert.equal(git(root, repo, ['stash', 'list', '--format=%gs']), "On main: it's $(echo x)")
  }
})

test('git’s and other tools’ own data is never offered for removal', () => {
  const { root, repo } = repository()
  for (const ref of ['refs/jj/keep/one', 'refs/rewritten/onto', 'refs/replace/0000000000000000000000000000000000000001']) git(root, repo, ['update-ref', ref, 'main'])
  for (const folder of [['annex', 'objects', 'ab'], ['svn', 'refs', 'remotes']]) {
    fs.mkdirSync(path.join(repo, '.git', ...folder), { recursive: true })
    fs.writeFileSync(path.join(repo, '.git', ...folder, 'file'), 'data\n')
  }
  age(path.join(repo, '.git', 'annex'))
  age(path.join(repo, '.git', 'svn'))
  const { verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.deepEqual(Object.keys(verdicts).filter(id => id.startsWith('ref:') || id.startsWith('gitdir:')), [])
})

test('an inventory that stops on an error leaves no folder behind', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sike-mop-'))
  roots.push(root)
  const repo = path.join(root, 'repo')
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(repo)
  fs.mkdirSync(tmp)
  git(root, repo, ['init', '-q', '-b', 'feature'])
  commitFile(root, repo, 'a', 'a\n', 'a')
  const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'inventory.mjs'), '--cwd', repo, '--no-network', '--no-gh'],
    { env: { ...gitEnv(root), TMPDIR: tmp, TMP: tmp, TEMP: tmp }, encoding: 'utf8' })
  assert.equal(ran.status, 2)
  assert.equal(ran.stdout, '')
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test('the protection patterns read character classes', () => {
  const re = lib.globToRe('v[0-9]*')
  assert.ok(re.test('v2'))
  assert.ok(re.test('v10-lts'))
  assert.ok(!re.test('vnext'))
  assert.ok(lib.globToRe('hotfix-[!a-c]').test('hotfix-d'))
  assert.ok(!lib.globToRe('hotfix-[!a-c]').test('hotfix-b'))
  assert.ok(lib.globToRe('a[b').test('a[b'), 'an unclosed bracket is literal')
  assert.ok(!lib.globToRe('release/*').test('release/x/y'))
})

test('a pull request proves a branch merged only when merged into an integration branch', () => {
  const sha = 'a'.repeat(40)
  const helpers = { isIntegration: name => ['main', 'dev'].includes(name), isAncestor: () => false, objExists: () => true }
  const pr = (number, baseRefName) => ({ number, state: 'MERGED', headRefOid: sha, baseRefName })
  assert.equal(lib.prFacts([pr(2, 'other-feature')], sha, helpers).mergedSame, null)
  assert.equal(lib.prFacts([pr(3, 'other-feature'), pr(2, 'dev')], sha, helpers).mergedSame.number, 2)
})

test('paths git quotes are read back, words for the shell quoted', () => {
  assert.equal(lib.porcelainPath('?? "r\\303\\251union.md"'), 'réunion.md')
  assert.equal(lib.porcelainPath('R  old -> "a\\"b\\tc"'), 'a"b\tc')
  assert.equal(lib.porcelainPath(' M réunion.md'), 'réunion.md')
  assert.equal(lib.shq("it's"), "'it'\\''s'")
})

// A worktree of a merged branch whose ignored files are all identical copies of the main
// worktree's or rebuildable, everything dated long ago: safe to remove.
function safeWorktree() {
  const { root, repo } = repository()
  commitFile(root, repo, '.gitignore', 'data/\nnode_modules/\n.env*\n', 'ignore')
  git(root, repo, ['branch', 'done'])
  fs.mkdirSync(path.join(repo, 'data'))
  fs.writeFileSync(path.join(repo, 'data', 'rows.csv'), 'main\n')
  ageReflogs(repo)
  const folder = worktree(root, repo, 'wt', 'done')
  fs.mkdirSync(path.join(folder, 'data'))
  fs.writeFileSync(path.join(folder, 'data', 'rows.csv'), 'main\n')
  fs.mkdirSync(path.join(folder, 'node_modules'))
  fs.writeFileSync(path.join(folder, 'node_modules', 'a.js'), 'x\n')
  age(folder)
  return { root, repo, folder }
}

test('a worktree whose ignored files did not change since the inventory is removed', () => {
  const { root, repo, folder } = safeWorktree()
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  const { status, result } = apply(root, plan, ['--ids', 'wt:wt'])
  assert.equal(status, 0, JSON.stringify(result))
  assert.ok(!fs.existsSync(folder))
})

test('an ignored file created or changed after the inventory keeps the worktree', () => {
  for (const change of [
    folder => fs.writeFileSync(path.join(folder, '.env.local'), 'SECRET=1\n'),
    // a copy identical at inventory, now unique; dated back so that only its size tells
    folder => { fs.writeFileSync(path.join(folder, 'data', 'rows.csv'), 'mine, longer\n'); age(folder) },
  ]) {
    const { root, repo, folder } = safeWorktree()
    const { plan, verdicts } = inventory(root, repo)
    assert.equal(verdicts['wt:wt'], 'safe')
    change(folder)
    const { status, result } = apply(root, plan, ['--all-safe'])
    assert.equal(status, 1)
    const entry = result.journal.find(e => e.id === 'wt:wt')
    assert.equal(entry.status, 'refused')
    assert.match(entry.why, /ignoré/)
    assert.ok(fs.existsSync(path.join(folder, 'data', 'rows.csv')))
  }
})

test('an ignored file just written in a worktree counts as activity', () => {
  const { root, repo, folder } = safeWorktree()
  fs.writeFileSync(path.join(folder, '.env.local'), 'SECRET=1\n')
  const { items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['wt:wt'], 'keep')
  assert.match(items.find(item => item.id === 'wt:wt').reasons.join(' '), /moins de 24 h/)
})

test('an orphan folder is dated by its latest file, not by its own date', () => {
  const { root, repo } = repository()
  const folder = worktree(root, repo, 'gone', 'merged')
  fs.rmSync(path.join(repo, '.git', 'worktrees', 'gone'), { recursive: true, force: true })
  age(folder)
  const id = 'orphan:gone'
  assert.equal(inventory(root, repo, ['--older-than', '0']).verdicts[id], 'lossy')
  fs.writeFileSync(path.join(folder, 'notes.md'), 'today\n')
  const old = new Date(LONG_AGO)
  fs.utimesSync(folder, old, old)
  assert.equal(inventory(root, repo, ['--older-than', '0']).verdicts[id], 'keep')
})

test('an invalid protection pattern is a usage error, and a class never matches a slash', () => {
  assert.throws(() => lib.globToRe('v[z-a]*'), /motif invalide/)
  assert.ok(!lib.globToRe('a[+-0]b').test('a/b'))
  assert.ok(lib.globToRe('a[+-0]b').test('a.b'))
  assert.ok(!lib.globToRe('a[!x]b').test('a/b'))
  const { root, repo } = repository()
  const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'inventory.mjs'), '--cwd', repo, '--no-network', '--no-gh', '--protect', 'v[z-a]*'], { env: gitEnv(root), encoding: 'utf8' })
  assert.equal(ran.status, 2)
  assert.match(ran.stderr, /motif invalide.*\n.*usage/)
  assert.doesNotMatch(ran.stderr, /\n\s+at /)
})

test('a dry run prints its commands quoted for the shell', () => {
  const { root, repo } = repository()
  const name = "odd'$(id)"
  git(root, repo, ['branch', name, 'main~1'])
  ageReflogs(repo)
  const { plan } = inventory(root, repo)
  const { result } = apply(root, plan, ['--ids', `br:${name}`, '--dry-run'])
  assert.equal(result.journal.find(e => e.id === `br:${name}`).would, `git 'branch' '-D' 'odd'\\''$(id)'`)
  assert.ok(branches(root, repo).includes(name))
})

test('an edit made while the inventory runs, after its worktree was examined, stops the removal', () => {
  const { root, repo } = repository()
  git(root, repo, ['config', 'extensions.worktreeConfig', 'true'])
  const folders = [worktree(root, repo, 'wt1', 'merged'), worktree(root, repo, 'wt2', 'squashed')]
  // Each worktree's `git status` runs an fsmonitor hook that dates the other one's index now: the
  // worktree examined first is then changed after its examination, before the inventory ends.
  folders.forEach((folder, n) => {
    const other = path.join(repo, '.git', 'worktrees', n ? 'wt1' : 'wt2', 'index')
    const hook = path.join(root, `hook${n}.mjs`)
    fs.writeFileSync(hook, `import fs from 'node:fs'\nconst now = new Date()\nfs.utimesSync(${JSON.stringify(other)}, now, now)\nprocess.exit(1)\n`)
    git(root, folder, ['config', '--worktree', 'core.fsmonitor', `'${process.execPath.replace(/\\/g, '/')}' '${hook.replace(/\\/g, '/')}'`])
  })
  folders.forEach(age)
  const { plan, verdicts } = inventory(root, repo)
  const examinedFirst = ['wt:wt1', 'wt:wt2'].filter(id => verdicts[id] === 'safe')
  assert.equal(examinedFirst.length, 1, JSON.stringify(verdicts))
  const { result } = apply(root, plan, ['--ids', examinedFirst[0]])
  const entry = result.journal.find(e => e.id === examinedFirst[0])
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /depuis l'inventaire/)
})

test('an orphan folder is dated by a file deep in it', () => {
  const { root, repo } = repository()
  const folder = worktree(root, repo, 'gone', 'merged')
  fs.rmSync(path.join(repo, '.git', 'worktrees', 'gone'), { recursive: true, force: true })
  fs.mkdirSync(path.join(folder, 'x', 'y'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'x', 'y', 'c.md'), 'old\n')
  age(folder)
  const id = 'orphan:gone'
  const { plan, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts[id], 'lossy')
  // rewritten in place: no folder's date changes
  fs.writeFileSync(path.join(folder, 'x', 'y', 'c.md'), 'today\n')
  const { result } = apply(root, plan, ['--ids', id])
  assert.equal(result.journal.find(e => e.id === id).status, 'refused')
  assert.ok(fs.existsSync(folder))
  assert.equal(inventory(root, repo, ['--older-than', '0']).verdicts[id], 'keep')
})

test('a missing worktree goes only with a proof, alone, and never when moved', () => {
  const { root, repo } = repository()
  git(root, repo, ['branch', 'kept-branch', 'main'])
  git(root, repo, ['branch', 'moved-branch', 'main'])
  const onBranch = worktree(root, repo, 'on-branch', 'kept-branch')
  const wip = git(root, repo, ['rev-parse', 'wip'])
  const main = git(root, repo, ['rev-parse', 'main'])
  git(root, repo, ['worktree', 'add', '-q', '--detach', path.join(root, 'lost'), wip])
  git(root, repo, ['worktree', 'add', '-q', '--detach', path.join(root, 'detached'), main])
  const moved = worktree(root, repo, 'moved', 'moved-branch')
  for (const name of ['on-branch', 'lost', 'detached', 'moved']) age(path.join(repo, '.git', 'worktrees', name))
  fs.rmSync(onBranch, { recursive: true, force: true })
  fs.rmSync(path.join(root, 'lost'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'detached'), { recursive: true, force: true })
  fs.renameSync(moved, path.join(root, 'moved-elsewhere'))
  age(path.join(root, 'moved-elsewhere'))
  const { plan, items, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:on-branch'], 'safe')
  assert.equal(verdicts['wt:detached'], 'safe')
  assert.equal(verdicts['wt:lost'], 'keep')
  assert.equal(verdicts['wt:moved'], 'keep')
  assert.equal(verdicts['br:moved-branch'], 'keep')
  for (const id of ['wt:lost', 'wt:moved']) assert.match(items.find(i => i.id === id).reasons.join(' '), /git worktree repair/)
  const { result } = apply(root, plan, ['--all-safe'])
  assert.equal(result.failed, 0, JSON.stringify(result))
  // its detached HEAD, which the trace alone named, comes back as a branch
  assert.ok(result.journal.find(e => e.id === 'wt:detached').undo[0].startsWith(`git branch 'mop-rescue/${main.slice(0, 12)}' ${main} `))
  assert.deepEqual(fs.readdirSync(path.join(repo, '.git', 'worktrees')).sort(), ['lost', 'moved'])
  assert.ok(!branches(root, repo).includes('kept-branch'))
  assert.ok(branches(root, repo).includes('moved-branch'))
})

test('the current directory blocks only the folder it is in', () => {
  const { root, repo, folder } = safeWorktree()
  const beside = `${folder}0`
  fs.mkdirSync(beside)
  const { plan } = inventory(root, repo)
  const { result } = apply(root, plan, ['--ids', 'wt:wt'], beside)
  assert.equal(result.journal.find(e => e.id === 'wt:wt').status, 'done', JSON.stringify(result))

  const other = repository()
  const orphan = worktree(other.root, other.repo, 'gone', 'merged')
  fs.rmSync(path.join(other.repo, '.git', 'worktrees', 'gone'), { recursive: true, force: true })
  fs.mkdirSync(path.join(orphan, 'sub'))
  age(orphan)
  const second = inventory(other.root, other.repo, ['--older-than', '0'])
  const { result: inOrphan } = apply(other.root, second.plan, ['--ids', 'orphan:gone'], path.join(orphan, 'sub'))
  const entry = inOrphan.journal.find(e => e.id === 'orphan:gone')
  assert.equal(entry.status, 'refused')
  assert.match(entry.why, /répertoire courant/)
  assert.ok(fs.existsSync(orphan))
})

test('the ignored files’ fingerprint reads the main worktree for identical copies alone, and tells a tree too big to read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sike-mop-'))
  roots.push(root)
  const [wt, main] = ['wt', 'main'].map(name => path.join(root, name))
  for (const base of [wt, main]) {
    fs.mkdirSync(path.join(base, 'data'), { recursive: true })
    fs.writeFileSync(path.join(base, 'data', 'rows.csv'), 'rows\n')
  }
  const unique = lib.ignoredState(wt, main, ['data/'])
  const copy = lib.ignoredState(wt, main, ['data/'], new Set(['data/']))
  fs.writeFileSync(path.join(main, 'data', 'more.csv'), 'more\n')
  assert.equal(lib.ignoredState(wt, main, ['data/']).hash, unique.hash)
  assert.notEqual(lib.ignoredState(wt, main, ['data/'], new Set(['data/'])).hash, copy.hash)
  assert.equal(copy.partial, false)
  // the main copy's date, which apply.mjs compares to the inventory's start, read for a copy alone
  assert.equal(unique.copiesLatest, 0)
  assert.ok(copy.copiesLatest > 0)
  assert.equal(lib.ignoredState(wt, main, ['data/'], new Set(), 1).partial, true)
  assert.ok(lib.isInside(path.join(root, 'wt1', 'x'), path.join(root, 'wt1')))
  assert.ok(!lib.isInside(path.join(root, 'wt10'), path.join(root, 'wt1')))
})

test('a worktree or orphan folder holding another worktree or repository is kept', () => {
  const { root, repo } = repository()
  commitFile(root, repo, '.gitignore', '.claude/\nnode_modules/\n', 'ignore')
  ageReflogs(repo)
  // A on a merged branch, B a worktree of the same repository inside A, with work not committed.
  const a = path.join(repo, '.claude', 'worktrees', 'A')
  git(root, repo, ['worktree', 'add', '-q', a, 'merged'])
  const b = path.join(a, '.claude', 'worktrees', 'B')
  git(root, a, ['worktree', 'add', '-q', '-b', 'nested', b, 'main'])
  fs.writeFileSync(path.join(b, 'a'), 'precious, never committed\n')
  age(path.join(repo, '.git'))
  age(path.join(repo, '.claude'))
  const { plan, items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  const idA = 'wt:repo/.claude/worktrees/A'
  assert.equal(verdicts[idA], 'keep', JSON.stringify(items.find(i => i.id === idA)))
  assert.match(items.find(i => i.id === idA).reasons.join(' '), /imbriqué.*\.claude\/worktrees\/B/)
  const { result } = apply(root, plan, ['--ids', idA])
  assert.equal(result.journal.find(e => e.id === idA).status, 'refused')
  assert.equal(fs.readFileSync(path.join(b, 'a'), 'utf8'), 'precious, never committed\n')

  // an orphan folder holding a repository of its own
  const gone = worktree(root, repo, 'gone', 'squashed')
  fs.rmSync(path.join(repo, '.git', 'worktrees', 'gone'), { recursive: true, force: true })
  git(root, gone, ['init', '-q', path.join(gone, 'deep', 'other')])
  age(gone)
  const orphan = inventory(root, repo, ['--older-than', '0'])
  assert.equal(orphan.verdicts['orphan:gone'], 'keep')
  assert.match(orphan.items.find(i => i.id === 'orphan:gone').reasons.join(' '), /imbriqué.*deep\/other/)
})

test('a repository nested after the inventory stops the removal', () => {
  const { root, repo, folder } = safeWorktree()
  const orphanFolder = worktree(root, repo, 'gone', 'squashed')
  fs.rmSync(path.join(repo, '.git', 'worktrees', 'gone'), { recursive: true, force: true })
  age(orphanFolder)
  const { plan, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['wt:wt'], 'safe')
  assert.equal(verdicts['orphan:gone'], 'lossy')
  // in a rebuildable ignored folder, dated back: only the nesting tells
  git(root, folder, ['init', '-q', path.join(folder, 'node_modules', 'dep')])
  git(root, orphanFolder, ['init', '-q', path.join(orphanFolder, 'sub')])
  age(folder)
  age(orphanFolder)
  const { result } = apply(root, plan, ['--ids', 'wt:wt,orphan:gone'])
  for (const id of ['wt:wt', 'orphan:gone']) {
    const entry = result.journal.find(e => e.id === id)
    assert.equal(entry.status, 'refused', JSON.stringify(entry))
    assert.match(entry.why, /imbriqué/)
  }
  assert.ok(fs.existsSync(path.join(folder, 'node_modules', 'dep', '.git')))
  assert.ok(fs.existsSync(path.join(orphanFolder, 'sub', '.git')))
})

test('every changed file counts, past the 500th: for the activity and before removal', () => {
  const { root, repo } = repository()
  const folder = worktree(root, repo, 'wt', 'merged')
  for (let n = 0; n < 600; n++) fs.writeFileSync(path.join(folder, `f${String(n).padStart(3, '0')}.txt`), `${n}\n`)
  age(folder)
  const { plan, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['wt:wt'], 'lossy')
  // the last one in git's order rewritten, same content: only its date tells
  fs.writeFileSync(path.join(folder, 'f599.txt'), '599\n')
  const { result } = apply(root, plan, ['--ids', 'wt:wt'])
  const entry = result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /f599/)
  assert.ok(fs.existsSync(folder))
  assert.equal(inventory(root, repo, ['--older-than', '0']).verdicts['wt:wt'], 'keep')
})

// The repository with a remote in a local folder, `merged`, `wip` and `gone` pushed then deleted
// on the server; `gone`, a commit of its own, deleted locally too: its commit is then nowhere but
// in its tracking ref, while `wip`'s stays in the local branch.
function withRemote() {
  const { root, repo } = repository()
  const server = path.join(root, 'server.git')
  git(root, root, ['init', '-q', '--bare', server])
  git(root, repo, ['remote', 'add', 'origin', server])
  git(root, repo, ['switch', '-q', '-c', 'gone'])
  commitFile(root, repo, 'g', 'g\n', 'g')
  git(root, repo, ['switch', '-q', 'main'])
  git(root, repo, ['push', '-q', 'origin', 'main', 'merged', 'wip', 'gone'])
  git(root, server, ['branch', '-D', 'merged', 'wip', 'gone'])
  git(root, repo, ['branch', '-D', 'gone'])
  ageReflogs(repo)
  return { root, repo }
}

const trackingRef = (root, repo, name) => git(root, repo, ['for-each-ref', '--format=%(refname)', `refs/remotes/${name}`])

test('a tracking ref of a branch deleted on the server goes without question only when its commit is elsewhere', () => {
  const { root, repo } = withRemote()
  const first = inventory(root, repo, [], { network: true })
  assert.equal(first.verdicts['rt:origin/merged'], 'safe')
  assert.equal(first.verdicts['rt:origin/wip'], 'safe', 'its commit stays in the local branch')
  assert.equal(first.verdicts['rt:origin/gone'], 'keep', JSON.stringify(first.items.find(i => i.id === 'rt:origin/gone')))
  apply(root, first.plan, ['--all-safe'])
  assert.equal(trackingRef(root, repo, 'origin/gone'), 'refs/remotes/origin/gone')
  assert.equal(trackingRef(root, repo, 'origin/merged'), '')

  const { plan, verdicts } = inventory(root, repo, ['--older-than', '0'], { network: true })
  assert.equal(verdicts['rt:origin/gone'], 'lossy')
  const { status } = apply(root, plan, ['--ids', 'rt:origin/gone'])
  assert.equal(status, 0)
  assert.equal(trackingRef(root, repo, 'origin/gone'), '')
})

test('refs of no configured remote and tools’ branches are never offered', () => {
  const { root, repo } = withRemote()
  // git-svn's refs: one of its own namespace, one its settings write under a remote's name
  git(root, repo, ['update-ref', 'refs/remotes/git-svn', 'merged'])
  git(root, repo, ['config', 'svn-remote.svn.fetch', 'trunk:refs/remotes/origin/trunk'])
  git(root, repo, ['update-ref', 'refs/remotes/origin/trunk', 'merged'])
  // git-annex's branches, locally and as tracking refs of branches the server does not have
  for (const branch of ['git-annex', 'synced/main']) {
    git(root, repo, ['branch', branch, 'merged'])
    git(root, repo, ['update-ref', `refs/remotes/origin/${branch}`, 'merged'])
  }
  ageReflogs(repo)
  const { verdicts } = inventory(root, repo, ['--older-than', '0'], { network: true })
  for (const id of ['rt:git-svn', 'rt:origin/trunk', 'br:git-annex', 'br:synced/main', 'rt:origin/git-annex', 'rt:origin/synced/main']) assert.ok(!(id in verdicts), id)
  assert.equal(verdicts['rt:origin/merged'], 'safe')
})

test('removing a symbolic ref removes the link alone, never the ref it points at', () => {
  const { root, repo } = repository()
  git(root, repo, ['symbolic-ref', 'refs/mine/alias', 'refs/heads/wip'])
  const { plan, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['ref:refs/mine/alias'], 'lossy')
  const { status, result } = apply(root, plan, ['--ids', 'ref:refs/mine/alias'])
  assert.equal(status, 0, JSON.stringify(result))
  assert.ok(branches(root, repo).includes('wip'))
  assert.equal(spawnSync('git', ['-C', repo, 'show-ref', '--verify', '-q', 'refs/mine/alias'], { env: gitEnv(root) }).status, 1)
  const undo = result.journal.find(e => e.id === 'ref:refs/mine/alias').undo[0]
  assert.equal(undo, "git symbolic-ref 'refs/mine/alias' 'refs/heads/wip'")
})

test('a branch’s settings removed with it come back with the undo', () => {
  const { root, repo } = repository()
  git(root, repo, ['branch', 'merged.x', 'main~1'])
  const settings = [['branch.merged.remote', 'origin'], ['branch.merged.merge', 'refs/heads/merged'], ['branch.merged.description', "it's $(x)\nsecond line"], ['branch.merged.x.remote', 'other']]
  for (const [key, value] of settings) git(root, repo, ['config', key, value])
  ageReflogs(repo)
  const { plan } = inventory(root, repo)
  const { result } = apply(root, plan, ['--ids', 'br:merged'])
  const undo = result.journal.find(e => e.id === 'br:merged').undo
  assert.equal(undo.length, 4, JSON.stringify(undo))
  assert.ok(!undo.some(line => line.includes('merged.x')))
  assert.equal(spawnSync('git', ['-C', repo, 'config', '--get-regexp', '^branch\\.merged\\.[^.]+$'], { env: gitEnv(root) }).status, 1)
  assert.equal(git(root, repo, ['config', 'branch.merged.x.remote']), 'other')
  if (shell(root, repo, undo.join(' && '))) {
    assert.equal(git(root, repo, ['config', 'branch.merged.remote']), 'origin')
    assert.equal(git(root, repo, ['config', 'branch.merged.description']), "it's $(x)\nsecond line")
    assert.ok(branches(root, repo).includes('merged'))
  }
})

test('a target branch deleted on the server proves nothing: its tracking ref is kept, and so are the branches merged into it alone', () => {
  const { root, repo } = repository()
  const server = path.join(root, 'server.git')
  git(root, root, ['init', '-q', '--bare', server])
  git(root, repo, ['remote', 'add', 'origin', server])
  git(root, repo, ['push', '-q', 'origin', 'main'])
  git(root, repo, ['switch', '-q', '-c', 'develop'])
  commitFile(root, repo, 'dev', 'dev\n', 'dev only')
  git(root, repo, ['switch', '-q', '-c', 'feat'])
  commitFile(root, repo, 'feat', 'feat\n', 'feat')
  git(root, repo, ['switch', '-q', 'develop'])
  git(root, repo, ['merge', '-q', '--no-ff', '-m', 'merge feat', 'feat'])
  git(root, repo, ['push', '-q', 'origin', 'develop'])
  git(root, repo, ['switch', '-q', 'main'])
  git(root, repo, ['branch', '-D', 'develop'])
  git(root, server, ['branch', '-D', 'develop'])
  ageReflogs(repo)
  const { plan, items, verdicts } = inventory(root, repo, [], { network: true })
  assert.equal(verdicts['rt:origin/develop'], 'keep')
  assert.match(items.find(i => i.id === 'rt:origin/develop').reasons.join(' '), /branche cible supprimée sur le serveur/)
  assert.equal(verdicts['br:feat'], 'keep', JSON.stringify(items.find(i => i.id === 'br:feat')))
  apply(root, plan, ['--all-safe'])
  assert.equal(trackingRef(root, repo, 'origin/develop'), 'refs/remotes/origin/develop')
  assert.ok(branches(root, repo).includes('feat'))
  // past --older-than too, the target's tracking ref is never offered
  assert.equal(inventory(root, repo, ['--older-than', '0'], { network: true }).verdicts['rt:origin/develop'], 'keep')
})

test('a repository nested in a folder holding tracked files keeps the worktree, at inventory and before removal', () => {
  const { root, repo } = repository()
  fs.mkdirSync(path.join(repo, 'sub'))
  commitFile(root, repo, 'sub/f', 'f\n', 'sub')
  git(root, repo, ['branch', 'done'])
  ageReflogs(repo)
  const folder = worktree(root, repo, 'wt', 'done')
  age(folder)
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  // git lists `sub/f` as tracked and says nothing of the repository made there
  git(root, path.join(folder, 'sub'), ['init', '-q'])
  git(root, path.join(folder, 'sub'), ['add', 'f'])
  git(root, path.join(folder, 'sub'), ['commit', '-q', '-m', 'nested history'])
  age(folder)
  const { result } = apply(root, plan, ['--ids', 'wt:wt'])
  const entry = result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /imbriqué/)
  assert.ok(fs.existsSync(path.join(folder, 'sub', '.git')))
  const again = inventory(root, repo, ['--older-than', '0'])
  assert.equal(again.verdicts['wt:wt'], 'keep')
  assert.match(again.items.find(i => i.id === 'wt:wt').reasons.join(' '), /imbriqué.*sub/)
})

test('a worktree’s own refs holding commits found nowhere else keep it, missing or not, and one made after the inventory stops the removal', () => {
  const { root, repo } = repository()
  for (const branch of ['fa', 'fb', 'fc']) git(root, repo, ['branch', branch, 'main'])
  const wip = git(root, repo, ['rev-parse', 'wip'])
  const main = git(root, repo, ['rev-parse', 'main'])
  const [wa, wb, wc] = [['wa', 'fa'], ['wb', 'fb'], ['wc', 'fc']].map(([name, branch]) => worktree(root, repo, name, branch))
  // wa: a ref of its own on a commit no target has; wb: one on main's, proven
  git(root, wa, ['update-ref', 'refs/worktree/keep', wip])
  git(root, wb, ['update-ref', 'refs/bisect/bad', main])
  fs.rmSync(wa, { recursive: true, force: true })
  fs.rmSync(wb, { recursive: true, force: true })
  for (const name of ['wa', 'wb', 'wc']) age(path.join(repo, '.git', 'worktrees', name))
  age(wc)
  const { plan, items, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wa'], 'keep', JSON.stringify(items.find(i => i.id === 'wt:wa')))
  assert.match(items.find(i => i.id === 'wt:wa').reasons.join(' '), /refs\/worktree\/keep/)
  assert.equal(verdicts['wt:wb'], 'safe')
  assert.equal(verdicts['wt:wc'], 'safe')
  assert.equal(inventory(root, repo, ['--older-than', '0']).verdicts['wt:wa'], 'lossy')
  // refs made after the inventory, in the missing worktree's trace and in the live one
  git(root, repo, ['--git-dir', path.join(repo, '.git', 'worktrees', 'wb'), 'update-ref', 'refs/worktree/late', wip])
  git(root, wc, ['update-ref', 'refs/worktree/late', wip])
  const { result } = apply(root, plan, ['--ids', 'wt:wb,wt:wc'])
  for (const id of ['wt:wb', 'wt:wc']) {
    const entry = result.journal.find(e => e.id === id)
    assert.equal(entry.status, 'refused', JSON.stringify(entry))
    assert.match(entry.why, /refs propres au worktree/)
  }
  assert.ok(fs.existsSync(wc))
  assert.deepEqual(fs.readdirSync(path.join(repo, '.git', 'worktrees')).sort(), ['wa', 'wb', 'wc'])
  // a live worktree's own ref, unproven, keeps it too
  age(path.join(repo, '.git', 'worktrees', 'wc'))
  assert.equal(inventory(root, repo).verdicts['wt:wc'], 'keep')
})

test('a tracking ref safe because another ref holds its commit goes only while that ref still does', () => {
  for (const change of [
    // the holder removed since the inventory
    (root, repo) => { git(root, repo, ['branch', '-D', 'wip']); return ['rt:origin/wip', /n'existe plus/] },
    // the holder moved since the inventory
    (root, repo) => { git(root, repo, ['branch', '-f', 'wip', 'main']); return ['rt:origin/wip', /ne le contient plus/] },
  ]) {
    const { root, repo } = withRemote()
    const { plan, items, verdicts } = inventory(root, repo, [], { network: true })
    assert.equal(verdicts['br:wip'], 'keep')
    assert.equal(verdicts['rt:origin/wip'], 'safe')
    const [ids, why] = change(root, repo)
    const { result } = apply(root, plan, ['--ids', ids])
    const entry = result.journal.find(e => e.id === 'rt:origin/wip')
    assert.equal(entry.status, 'refused', JSON.stringify(entry))
    assert.match(entry.why, why)
    assert.equal(trackingRef(root, repo, 'origin/wip'), 'refs/remotes/origin/wip')
    assert.equal(items.find(i => i.id === 'rt:origin/wip').facts.holder, 'refs/heads/wip')
  }
})

test('a tracking ref is never safe because of a ref this run may remove, even after it', () => {
  const { root, repo } = withRemote()
  // `wip`'s commit held by a tag alone, a tag the server does not have
  git(root, repo, ['tag', 't', 'wip'])
  git(root, repo, ['branch', '-D', 'wip'])
  ageReflogs(repo)
  // a tag has no reflog: its own file dates it
  age(path.join(repo, '.git', 'refs', 'tags'))
  // the tag lossy (confirmed for "never pushed" alone): the tracking ref is lossy too, never safe
  const old = inventory(root, repo, ['--older-than', '0'], { network: true })
  assert.equal(old.verdicts['tag:t'], 'lossy')
  assert.equal(old.verdicts['rt:origin/wip'], 'lossy')
  // an inventory where the tag holds it, then the tag selected in the same run: refused, though
  // tags go after tracking refs
  const { plan, verdicts } = inventory(root, repo, [], { network: true })
  assert.equal(verdicts['rt:origin/wip'], 'safe')
  const json = JSON.parse(fs.readFileSync(plan, 'utf8'))
  json.items.find(i => i.id === 'tag:t').verdict = 'lossy'
  fs.writeFileSync(plan, JSON.stringify(json))
  const { result } = apply(root, plan, ['--ids', 'tag:t,rt:origin/wip'])
  const entry = result.journal.find(e => e.id === 'rt:origin/wip')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /refs\/tags\/t.*ce même run/)
  assert.equal(trackingRef(root, repo, 'origin/wip'), 'refs/remotes/origin/wip')
})

test('a missing worktree whose trace holds more than git’s own files is kept, and so when it appears after the inventory', () => {
  const { root, repo } = repository()
  for (const branch of ['fa', 'fb']) git(root, repo, ['branch', branch, 'main'])
  const folders = [['wa', 'fa'], ['wb', 'fb']].map(([name, branch]) => worktree(root, repo, name, branch))
  // wa: its submodules' git folders, as `git submodule update` makes them in a worktree
  const admin = name => path.join(repo, '.git', 'worktrees', name)
  fs.mkdirSync(path.join(admin('wa'), 'modules', 'lib'), { recursive: true })
  fs.writeFileSync(path.join(admin('wa'), 'modules', 'lib', 'HEAD'), 'ref: refs/heads/main\n')
  folders.forEach(folder => fs.rmSync(folder, { recursive: true, force: true }))
  for (const name of ['wa', 'wb']) age(admin(name))
  const { plan, items, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wa'], 'keep')
  assert.match(items.find(i => i.id === 'wt:wa').reasons.join(' '), /sous-modules/)
  assert.equal(verdicts['wt:wb'], 'safe')
  // an entry git does not make, appeared after the inventory
  fs.mkdirSync(path.join(admin('wb'), 'rebase-merge'))
  const { result } = apply(root, plan, ['--all-safe'])
  const entry = result.journal.find(e => e.id === 'wt:wb')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /rebase-merge/)
  assert.deepEqual(fs.readdirSync(path.join(repo, '.git', 'worktrees')).sort(), ['wa', 'wb'])
})

test('a branch proven by a target goes only while the target still holds it', () => {
  for (const [move, done] of [
    // main moved back since the inventory: `merged` is no longer in it
    [(root, repo) => git(root, repo, ['branch', '-f', 'main', 'main~2']), false],
    // main moved on: what it held, it still holds
    [(root, repo) => commitFile(root, repo, 'e', 'e\n', 'e'), true],
  ]) {
    const { root, repo } = repository()
    git(root, repo, ['switch', '-q', '--detach'])
    const { plan, verdicts } = inventory(root, repo)
    assert.equal(verdicts['br:merged'], 'safe')
    if (!done) move(root, repo)
    else { git(root, repo, ['switch', '-q', 'main']); move(root, repo); git(root, repo, ['switch', '-q', '--detach']) }
    const { result } = apply(root, plan, ['--ids', 'br:merged'])
    const entry = result.journal.find(e => e.id === 'br:merged')
    if (done) assert.equal(entry.status, 'done', JSON.stringify(entry))
    else {
      assert.equal(entry.status, 'refused', JSON.stringify(entry))
      assert.match(entry.why, /refs\/heads\/main.*a bougé/)
      assert.ok(branches(root, repo).includes('merged'))
    }
  }
})

test('a stash proven by the branch it came from is dropped only while that branch still holds its changes', () => {
  const { root, repo } = repository()
  git(root, repo, ['switch', '-q', '-c', 'feat'])
  fs.writeFileSync(path.join(repo, 'w'), 'work\n')
  git(root, repo, ['add', 'w'])
  git(root, repo, ['stash', '-q'])
  git(root, repo, ['stash', 'apply', '-q'])
  git(root, repo, ['commit', '-q', '-m', 'the stashed work'])
  git(root, repo, ['switch', '-q', 'main'])
  ageReflogs(repo)
  const { plan, items } = inventory(root, repo)
  const stash = items.find(i => i.kind === 'stash')
  assert.equal(stash.verdict, 'safe', JSON.stringify(stash))
  assert.match(stash.reasons.join(' '), /`feat`/)
  // the committed work dropped after the inventory: the stash is its only copy
  git(root, repo, ['branch', '-f', 'feat', 'main'])
  const { result } = apply(root, plan, ['--all-safe'])
  const entry = result.journal.find(e => e.id === stash.id)
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /refs\/heads\/feat/)
  assert.equal(git(root, repo, ['stash', 'list', '--format=%H']), stash.facts.sha)
})

test('a branch named by --target is never offered: it would prove itself', () => {
  const { root, repo } = repository()
  const { verdicts } = inventory(root, repo, ['--target', 'wip'])
  assert.ok(!('br:wip' in verdicts), JSON.stringify(verdicts))
})

test('a --target not spelled exactly as a branch is stored is a usage error, before anything is read', () => {
  const { root, repo } = repository()
  // `Merged` reads `merged`'s loose ref on Windows or macOS; the others are revisions of it
  for (const target of ['Merged', 'merged~0', 'merged^{}', 'merged@{0}', '@{-1}', 'nowhere']) {
    const out = path.join(root, `inventory-${crypto.randomUUID()}`)
    const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'inventory.mjs'), '--cwd', repo, '--out', out, '--no-network', '--no-gh', '--target', target], { env: gitEnv(root), encoding: 'utf8' })
    assert.equal(ran.status, 2, `${target}: ${ran.stdout}`)
    assert.match(ran.stderr, /--target .*nom exact/)
    assert.ok(!fs.existsSync(out), target)
  }
  assert.ok(!('br:merged' in inventory(root, repo, ['--target', 'merged']).verdicts))
})

test('a proof by a ref this run removes refuses the item, whatever the case of its name', () => {
  const { root, repo } = repository()
  const { plan } = inventory(root, repo)
  // `squashed` as if proven by `refs/heads/Merged`: on Windows or macOS, the ref `br:merged` removes
  const json = JSON.parse(fs.readFileSync(plan, 'utf8'))
  const squashed = json.items.find(i => i.id === 'br:squashed')
  squashed.facts.proofs = [{ ref: 'refs/heads/Merged', sha: git(root, repo, ['rev-parse', 'merged']), of: squashed.facts.sha }]
  fs.writeFileSync(plan, JSON.stringify(json))
  const { result } = apply(root, plan, ['--ids', 'br:merged,br:squashed'])
  const entry = result.journal.find(e => e.id === 'br:squashed')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /refs\/heads\/Merged.*ce même run \(`br:merged`\)/)
  assert.ok(branches(root, repo).includes('squashed'))
})

test('a worktree whose trace holds its submodules’ repositories is kept, and so when they appear after the inventory', () => {
  const { root, repo } = repository()
  for (const branch of ['fa', 'fb']) git(root, repo, ['branch', branch, 'main'])
  ageReflogs(repo)
  const admin = name => path.join(repo, '.git', 'worktrees', name)
  const [wa, wb] = [['wa', 'fa'], ['wb', 'fb']].map(([name, branch]) => worktree(root, repo, name, branch))
  // wa: a submodule deinitialised, its repository (unpushed commits maybe) left in the trace alone;
  // a change not committed too, which --older-than makes lossy, removed with --force
  fs.mkdirSync(path.join(admin('wa'), 'modules', 'lib'), { recursive: true })
  fs.writeFileSync(path.join(admin('wa'), 'modules', 'lib', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(wa, 'a'), 'scratch\n')
  for (const folder of [wa, wb, admin('wa'), admin('wb')]) age(folder)
  const { plan, items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['wt:wa'], 'keep', JSON.stringify(items.find(i => i.id === 'wt:wa')))
  assert.match(items.find(i => i.id === 'wt:wa').reasons.join(' '), /sous-modules/)
  assert.equal(verdicts['wt:wb'], 'safe')
  // made after the inventory: refused, not left to fail in git
  fs.mkdirSync(path.join(admin('wb'), 'modules', 'lib'), { recursive: true })
  const { result } = apply(root, plan, ['--ids', 'wt:wb'])
  const entry = result.journal.find(e => e.id === 'wt:wb')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /modules/)
  assert.ok(fs.existsSync(path.join(admin('wa'), 'modules', 'lib', 'HEAD')))
  assert.ok(fs.existsSync(wb))
})

test('a missing worktree whose trace holds its sparse-checkout patterns is offered; another file in its info/ keeps it, as a reftable repository keeps its worktrees', () => {
  const { root, repo } = repository()
  for (const branch of ['fa', 'fb']) git(root, repo, ['branch', branch, 'main'])
  ageReflogs(repo)
  const admin = name => path.join(repo, '.git', 'worktrees', name)
  const [wa, wb] = [['wa', 'fa'], ['wb', 'fb']].map(([name, branch]) => worktree(root, repo, name, branch))
  for (const folder of [wa, wb]) git(root, folder, ['sparse-checkout', 'set', 'x'])
  fs.writeFileSync(path.join(admin('wb'), 'info', 'notes'), 'a tool’s file\n')
  // a repository whose refs are a reftable: each worktree's own in its trace's `reftable/`
  const tableRoot = path.join(root, 'rt')
  git(root, root, ['init', '-q', '-b', 'main', '--ref-format=reftable', tableRoot])
  commitFile(root, tableRoot, 'a', 'a\n', 'a')
  git(root, tableRoot, ['branch', 'fc'])
  const wc = path.join(root, 'wc')
  git(root, tableRoot, ['worktree', 'add', '-q', wc, 'fc'])
  assert.ok(fs.existsSync(path.join(tableRoot, '.git', 'worktrees', 'wc', 'reftable')))
  for (const folder of [wa, wb, wc]) fs.rmSync(folder, { recursive: true, force: true })
  for (const folder of [admin('wa'), admin('wb'), path.join(tableRoot, '.git')]) age(folder)
  const { items, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wa'], 'safe', JSON.stringify(items.find(i => i.id === 'wt:wa')))
  assert.equal(verdicts['wt:wb'], 'keep')
  assert.match(items.find(i => i.id === 'wt:wb').reasons.join(' '), /info\/notes/)
  // its trace's reftable holds root refs (ORIG_HEAD, WIP_HEAD…) mop does not judge, and removal fails
  // half-way on Windows: kept, and so its branch
  const table = inventory(root, tableRoot)
  assert.equal(table.verdicts['wt:wc'], 'keep', JSON.stringify(table.items.find(i => i.id === 'wt:wc')))
  assert.match(table.items.find(i => i.id === 'wt:wc').reasons.join(' '), /reftable/)
  assert.equal(table.verdicts['br:fc'], 'keep')
})

test('a plan without the current format is refused whole: its rechecks would be skipped', () => {
  const { root, repo } = repository()
  const { plan } = inventory(root, repo)
  const json = JSON.parse(fs.readFileSync(plan, 'utf8'))
  assert.equal(json.meta.format, lib.PLAN_FORMAT)
  // a plan written before each item's proofs were recorded
  delete json.meta.format
  for (const item of json.items) delete item.facts.proofs
  fs.writeFileSync(plan, JSON.stringify(json))
  const before = branches(root, repo)
  const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'apply.mjs'), '--plan', plan, '--all-safe'], { env: gitEnv(root), encoding: 'utf8' })
  assert.equal(ran.status, 2, ran.stdout)
  assert.match(ran.stderr, /format/)
  assert.equal(ran.stdout, '')
  assert.deepEqual(branches(root, repo), before)
})

test('a symbolic branch proves nothing: what it points at is kept, a --target that is one refused, one appearing after the inventory stops the removal', () => {
  const { root, repo } = repository()
  // `dev`, a long-lived name, a link to `wip`, work never merged: as a target, it proved `wip`
  git(root, repo, ['symbolic-ref', 'refs/heads/dev', 'refs/heads/wip'])
  const { plan, items, verdicts } = inventory(root, repo)
  assert.equal(verdicts['br:wip'], 'keep', JSON.stringify(items.find(i => i.id === 'br:wip')))
  assert.match(items.find(i => i.id === 'br:wip').reasons.join(' '), /refs\/heads\/dev/)
  assert.ok(!JSON.parse(fs.readFileSync(plan, 'utf8')).meta.targets.some(t => t.name === 'dev'))
  // named by --target: refused before anything is read
  git(root, repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/wip'])
  const out = path.join(root, `inventory-${crypto.randomUUID()}`)
  const ran = spawnSync(process.execPath, [path.join(SCRIPTS, 'inventory.mjs'), '--cwd', repo, '--out', out, '--no-network', '--no-gh', '--target', 'alias'], { env: gitEnv(root), encoding: 'utf8' })
  assert.equal(ran.status, 2, ran.stdout)
  assert.match(ran.stderr, /--target alias .*ref symbolique/)
  assert.ok(!fs.existsSync(out))
  assert.ok(branches(root, repo).includes('wip'))

  // after the inventory: a link made to a branch offered, a proof made a link
  const fresh = repository()
  const after = inventory(fresh.root, fresh.repo)
  assert.equal(after.verdicts['br:merged'], 'safe')
  assert.equal(after.verdicts['br:squashed'], 'safe')
  git(fresh.root, fresh.repo, ['symbolic-ref', 'refs/heads/link', 'refs/heads/merged'])
  let entry = apply(fresh.root, after.plan, ['--ids', 'br:merged']).result.journal.find(e => e.id === 'br:merged')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /destination de la ref symbolique `refs\/heads\/link`/)
  // `main`, which proved `squashed`, now reads `wip` (which contains main's commit then)
  git(fresh.root, fresh.repo, ['symbolic-ref', 'refs/heads/main', 'refs/heads/wip'])
  entry = apply(fresh.root, after.plan, ['--ids', 'br:squashed']).result.journal.find(e => e.id === 'br:squashed')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /refs\/heads\/main.*ref symbolique/)
  assert.ok(branches(fresh.root, fresh.repo).includes('merged'))
  assert.ok(branches(fresh.root, fresh.repo).includes('squashed'))
})

test('a git folder in a worktree’s rebuildable folder, in an orphan folder or in a tool’s cache keeps it, and one made after the inventory stops the removal', () => {
  // a bare repository, and another repository's `--separate-git-dir`, in node_modules/ (rebuildable)
  for (const make of [
    (root, folder) => git(root, root, ['init', '-q', '--bare', path.join(folder, 'node_modules', 'mirror.git')]),
    (root, folder) => git(root, root, ['init', '-q', '--separate-git-dir', path.join(folder, 'node_modules', 'proj.git'), path.join(root, 'proj')]),
  ]) {
    const { root, repo, folder } = safeWorktree()
    make(root, folder)
    age(folder)
    const { items, verdicts } = inventory(root, repo)
    assert.equal(verdicts['wt:wt'], 'keep', JSON.stringify(items.find(i => i.id === 'wt:wt')))
    assert.match(items.find(i => i.id === 'wt:wt').reasons.join(' '), /node_modules\/(mirror|proj)\.git/)
  }
  // made after the inventory, its dates set back: the recheck finds it
  {
    const { root, repo, folder } = safeWorktree()
    const { plan, verdicts } = inventory(root, repo)
    assert.equal(verdicts['wt:wt'], 'safe')
    git(root, root, ['init', '-q', '--bare', path.join(folder, 'node_modules', 'mirror.git')])
    age(folder)
    const entry = apply(root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
    assert.equal(entry.status, 'refused', JSON.stringify(entry))
    assert.match(entry.why, /imbriqué.*mirror\.git/)
    assert.ok(fs.existsSync(path.join(folder, 'node_modules', 'mirror.git', 'HEAD')))
  }
  // an orphan folder, and a tool's cache under .git, holding a bare repository
  {
    const { root, repo } = repository()
    const folder = worktree(root, repo, 'gone', 'merged')
    fs.rmSync(path.join(repo, '.git', 'worktrees', 'gone'), { recursive: true, force: true })
    git(root, root, ['init', '-q', '--bare', path.join(folder, 'cache', 'x.git')])
    age(folder)
    const cache = path.join(repo, '.git', 'sanitize-deps', 'run-0001', 'npm-cache')
    git(root, root, ['init', '-q', '--bare', path.join(cache, 'clone.git')])
    age(path.join(repo, '.git', 'sanitize-deps'))
    const { items, verdicts } = inventory(root, repo, ['--older-than', '0'])
    assert.equal(verdicts['orphan:gone'], 'keep', JSON.stringify(items.find(i => i.id === 'orphan:gone')))
    assert.match(items.find(i => i.id === 'orphan:gone').reasons.join(' '), /cache\/x\.git/)
    assert.equal(verdicts['gitdir:sanitize-deps/run-0001/npm-cache'], 'keep', JSON.stringify(items.filter(i => i.kind === 'gitdir-artifact')))
    assert.ok(!('gitdir:sanitize-deps/run-0001' in verdicts))
  }
  // a tool's reports beside a bare repository: kept even when idle long enough to be offered
  {
    const { root, repo } = repository()
    const run = path.join(repo, '.git', 'some-tool', 'run-0002')
    fs.mkdirSync(run, { recursive: true })
    fs.writeFileSync(path.join(run, 'report.txt'), 'report\n')
    age(path.join(repo, '.git', 'some-tool'))
    assert.equal(inventory(root, repo, ['--older-than', '0']).verdicts['gitdir:some-tool/run-0002'], 'lossy')
    git(root, root, ['init', '-q', '--bare', path.join(run, 'mirror.git')])
    age(path.join(repo, '.git', 'some-tool'))
    const { items, verdicts } = inventory(root, repo, ['--older-than', '0'])
    assert.equal(verdicts['gitdir:some-tool/run-0002'], 'keep', JSON.stringify(items.filter(i => i.kind === 'gitdir-artifact')))
    assert.match(items.find(i => i.id === 'gitdir:some-tool/run-0002').reasons.join(' '), /mirror\.git/)
  }
})

test('a missing worktree whose trace moved within the day is kept, and one whose trace moves after the inventory stays', () => {
  const { root, repo } = repository()
  git(root, repo, ['branch', 'fa', 'main'])
  ageReflogs(repo)
  const folder = path.join(root, 'wa')
  git(root, repo, ['worktree', 'add', '-q', folder, 'fa'])
  // moved by hand minutes ago to a folder mop does not scan
  fs.mkdirSync(path.join(root, 'far', 'away'), { recursive: true })
  fs.renameSync(folder, path.join(root, 'far', 'away', 'wa'))
  const admin = path.join(repo, '.git', 'worktrees', 'wa')
  const first = inventory(root, repo)
  assert.equal(first.verdicts['wt:wa'], 'keep', JSON.stringify(first.items.find(i => i.id === 'wt:wa')))
  assert.match(first.items.find(i => i.id === 'wt:wa').reasons.join(' '), /moins de 24 h/)
  age(admin)
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wa'], 'safe')
  // used again after the inventory: its index written
  fs.writeFileSync(path.join(admin, 'index'), fs.readFileSync(path.join(admin, 'index')))
  const entry = apply(root, plan, ['--ids', 'wt:wa']).result.journal.find(e => e.id === 'wt:wa')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /trace du worktree modifiée/)
  assert.ok(fs.existsSync(admin))
})

test('a stale tracking ref is held only by a branch, a tag or a live tracking ref, never by a temporary ref', () => {
  const { root, repo } = withRemote()
  const gone = git(root, repo, ['rev-parse', 'origin/gone'])
  // kept by git maintenance's prefetch (pruned at the next one), a bisect (gone at `git bisect reset`), a rebase
  git(root, repo, ['update-ref', 'refs/prefetch/remotes/origin/gone', gone])
  git(root, repo, ['update-ref', 'refs/bisect/bad', gone])
  git(root, repo, ['update-ref', 'refs/rewritten/x', gone])
  ageReflogs(repo)
  const { plan, items, verdicts } = inventory(root, repo, [], { network: true })
  assert.equal(verdicts['rt:origin/gone'], 'keep', JSON.stringify(items.find(i => i.id === 'rt:origin/gone')))
  // a holder written in the plan that is no lasting ref is refused at the last moment too
  const json = JSON.parse(fs.readFileSync(plan, 'utf8'))
  const wipRef = json.items.find(i => i.id === 'rt:origin/wip')
  assert.equal(wipRef.facts.holder, 'refs/heads/wip')
  git(root, repo, ['update-ref', 'refs/prefetch/remotes/origin/wip', 'wip'])
  wipRef.facts.holder = 'refs/prefetch/remotes/origin/wip'
  fs.writeFileSync(plan, JSON.stringify(json))
  const entry = apply(root, plan, ['--ids', 'rt:origin/wip']).result.journal.find(e => e.id === 'rt:origin/wip')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /pas une ref durable/)
  // a tag kept by the inventory holds it
  git(root, repo, ['tag', 'keep-gone', gone])
  assert.equal(inventory(root, repo, [], { network: true }).verdicts['rt:origin/gone'], 'safe')
})

test('a branch whose worktree’s removal did not complete is never removed in the same run', () => {
  const { root, repo, folder } = safeWorktree()
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  assert.equal(verdicts['br:done'], 'safe')
  // a removal that fails half-way (folder and registration gone, then git in error), as
  // `git worktree remove` on a reftable trace under Windows
  const json = JSON.parse(fs.readFileSync(plan, 'utf8'))
  json.items.find(i => i.id === 'wt:wt').actions.push({ op: 'git', argv: ['rev-parse', '--verify', '-q', 'refs/heads/no-such-branch'] })
  fs.writeFileSync(plan, JSON.stringify(json))
  const { result } = apply(root, plan, ['--all-safe'])
  assert.equal(result.journal.find(e => e.id === 'wt:wt').status, 'failed')
  assert.ok(!fs.existsSync(folder))
  const entry = result.journal.find(e => e.id === 'br:done')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /n'a pas abouti \(failed\)/)
  assert.ok(branches(root, repo).includes('done'))
})

test('a missing worktree whose trace holds a finished operation’s leftovers is lossy, naming them; anything else there keeps it', () => {
  const { root, repo } = repository()
  for (const branch of ['fa', 'fb']) git(root, repo, ['branch', branch, 'main'])
  ageReflogs(repo)
  const admin = name => path.join(repo, '.git', 'worktrees', name)
  const [wa, wb] = [['wa', 'fa'], ['wb', 'fb']].map(([name, branch]) => worktree(root, repo, name, branch))
  // left by `git branch --edit-description` and rerere; wb holds a file of unknown origin too
  for (const name of ['wa', 'wb']) for (const file of ['EDIT_DESCRIPTION', 'MERGE_RR']) fs.writeFileSync(path.join(admin(name), file), 'text\n')
  fs.writeFileSync(path.join(admin('wb'), 'NOTES'), 'a tool’s file\n')
  for (const folder of [wa, wb]) fs.rmSync(folder, { recursive: true, force: true })
  for (const name of ['wa', 'wb']) age(admin(name))
  const kept = inventory(root, repo)
  assert.equal(kept.verdicts['wt:wa'], 'keep', JSON.stringify(kept.items.find(i => i.id === 'wt:wa')))
  const { plan, items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['wt:wa'], 'lossy', JSON.stringify(items.find(i => i.id === 'wt:wa')))
  assert.match(items.find(i => i.id === 'wt:wa').reasons.join(' '), /`EDIT_DESCRIPTION`, `MERGE_RR`.*perdus à la suppression/)
  assert.equal(verdicts['wt:wb'], 'keep')
  assert.match(items.find(i => i.id === 'wt:wb').reasons.join(' '), /`NOTES`/)
  // never with --all-safe; confirmed, it goes, unless its trace holds more than the confirmation named
  assert.equal(apply(root, plan, ['--all-safe']).result.journal.find(e => e.id === 'wt:wa'), undefined)
  fs.writeFileSync(path.join(admin('wa'), 'TAG_EDITMSG'), 'text\n')
  age(admin('wa'))
  let entry = apply(root, plan, ['--ids', 'wt:wa']).result.journal.find(e => e.id === 'wt:wa')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /TAG_EDITMSG/)
  fs.rmSync(path.join(admin('wa'), 'TAG_EDITMSG'))
  age(admin('wa'))
  entry = apply(root, plan, ['--ids', 'wt:wa']).result.journal.find(e => e.id === 'wt:wa')
  assert.equal(entry.status, 'done', JSON.stringify(entry))
  assert.ok(!fs.existsSync(admin('wa')))
})

test('tracked files edited but hidden from git status (--skip-worktree, --assume-unchanged) keep the worktree, and ones hidden after the inventory stop the removal', () => {
  const { root, repo, folder } = safeWorktree()
  const admin = path.join(repo, '.git', 'worktrees', 'wt')
  fs.writeFileSync(path.join(folder, 'a'), 'local edit\n')
  git(root, folder, ['update-index', '--skip-worktree', 'a'])
  fs.writeFileSync(path.join(folder, 'b'), 'local edit\n')
  git(root, folder, ['update-index', '--assume-unchanged', 'b'])
  // marked but unchanged: nothing to lose
  git(root, folder, ['update-index', '--assume-unchanged', 'c'])
  assert.equal(git(root, folder, ['status', '--porcelain']), '')
  // after `git status`, which rewrites the index
  age(folder)
  age(admin)
  const kept = inventory(root, repo)
  const wt = kept.items.find(i => i.id === 'wt:wt')
  assert.equal(wt.verdict, 'keep', JSON.stringify(wt))
  assert.deepEqual(wt.facts.hiddenEdits, ['a', 'b'])
  assert.match(wt.reasons.join(' '), /--skip-worktree ou --assume-unchanged.*perdues à la suppression : a, b/)
  const lossy = inventory(root, repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.equal(lossy.verdict, 'lossy', JSON.stringify(lossy))
  // hidden after the inventory, its file dated back: the recheck finds it
  const clean = safeWorktree()
  const { plan, verdicts } = inventory(clean.root, clean.repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  fs.writeFileSync(path.join(clean.folder, 'a'), 'local edit\n')
  git(clean.root, clean.folder, ['update-index', '--skip-worktree', 'a'])
  age(clean.folder)
  age(path.join(clean.repo, '.git', 'worktrees', 'wt'))
  const entry = apply(clean.root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /masqués à `git status`/)
  assert.equal(fs.readFileSync(path.join(clean.folder, 'a'), 'utf8'), 'local edit\n')
})

test('a tracked file rewritten with the size and date the index holds, which git status does not show, keeps the worktree and stops the removal; one committed with CRLF under core.autocrlf does not', () => {
  // Same size, same date: git compares those with its index, not the content. The change time, which
  // a rewrite moves on some systems, is left out as many setups do. The file is dated before the
  // index: git reads again one that is as recent as its index.
  const rewrite = ({ root, repo, folder }) => {
    const file = path.join(folder, 'a')
    const before = new Date(Date.parse(LONG_AGO) - 86_400_000)
    git(root, repo, ['config', 'core.trustctime', 'false'])
    fs.utimesSync(file, before, before)
    // records the file's date in the index
    assert.equal(git(root, folder, ['status', '--porcelain']), '')
    fs.writeFileSync(file, 'z\n')
    fs.utimesSync(file, before, before)
    assert.equal(git(root, folder, ['status', '--porcelain']), '')
    age(path.join(repo, '.git', 'worktrees', 'wt'))
  }
  const edited = safeWorktree()
  rewrite(edited)
  const wt = inventory(edited.root, edited.repo).items.find(i => i.id === 'wt:wt')
  assert.equal(wt.verdict, 'keep', JSON.stringify(wt))
  assert.deepEqual(wt.facts.hiddenEdits, ['a'])
  assert.match(wt.reasons.join(' '), /réécrits à taille et date égales.*perdues à la suppression : a/)
  const lossy = inventory(edited.root, edited.repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.equal(lossy.verdict, 'lossy', JSON.stringify(lossy))
  // rewritten after the inventory: the recheck finds it
  const clean = safeWorktree()
  const { plan, verdicts } = inventory(clean.root, clean.repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  rewrite(clean)
  const entry = apply(clean.root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /masqués à `git status`/)
  assert.equal(fs.readFileSync(path.join(clean.folder, 'a'), 'utf8'), 'z\n')
  // CRLF in the index, end-of-line conversion on: hashed with its filters the file differs from its
  // entry, yet it is the file git checked out
  const crlf = repository()
  commitFile(crlf.root, crlf.repo, 'crlf.txt', 'one\r\ntwo\r\n', 'crlf')
  git(crlf.root, crlf.repo, ['config', 'core.autocrlf', 'true'])
  git(crlf.root, crlf.repo, ['branch', 'done'])
  ageReflogs(crlf.repo)
  const folder = worktree(crlf.root, crlf.repo, 'wt', 'done')
  assert.equal(fs.readFileSync(path.join(folder, 'crlf.txt'), 'utf8'), 'one\r\ntwo\r\n')
  age(folder)
  const kept = inventory(crlf.root, crlf.repo).items.find(i => i.id === 'wt:wt')
  assert.equal(kept.verdict, 'safe', JSON.stringify(kept))
})

test('an ignored copy rewritten after the inventory with the size and dates it had is no longer a copy: the removal stops', () => {
  const { root, repo, folder } = safeWorktree()
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  fs.writeFileSync(path.join(folder, 'data', 'rows.csv'), 'mine\n')
  age(folder)
  const entry = apply(root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /n'est plus la copie de celui du worktree principal : data\//)
  assert.equal(fs.readFileSync(path.join(folder, 'data', 'rows.csv'), 'utf8'), 'mine\n')
})

test('a present worktree’s trace is judged as a missing one’s: a tool’s files, an operation in progress or a foreign trace keep it, finished operations’ leftovers make it lossy, one appearing after the inventory stops the removal', () => {
  const admin = repo => path.join(repo, '.git', 'worktrees', 'wt')
  const reasons = (items, id) => items.find(i => i.id === id).reasons.join(' ')
  // a tool's keys written under `git rev-parse --git-dir`
  const tool = safeWorktree()
  fs.mkdirSync(path.join(admin(tool.repo), 'git-crypt', 'keys'), { recursive: true })
  fs.writeFileSync(path.join(admin(tool.repo), 'git-crypt', 'keys', 'default'), 'key\n')
  age(admin(tool.repo))
  // the main worktree's merge with --autostash, stopped: named as in progress
  fs.writeFileSync(path.join(tool.repo, '.git', 'MERGE_AUTOSTASH'), `${'0'.repeat(40)}\n`)
  let inv = inventory(tool.root, tool.repo, ['--older-than', '0'])
  assert.equal(inv.verdicts['wt:wt'], 'keep', reasons(inv.items, 'wt:wt'))
  assert.match(reasons(inv.items, 'wt:wt'), /`git-crypt`/)
  assert.match(reasons(inv.items, 'op:main'), /autostash/)
  // a series of cherry-picks stopped, a merge's autostash: in progress
  for (const marker of ['sequencer', 'MERGE_AUTOSTASH']) {
    const w = safeWorktree()
    const p = path.join(admin(w.repo), marker)
    if (marker === 'sequencer') { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'todo'), 'pick 0000000 x\n') } else fs.writeFileSync(p, `${'0'.repeat(40)}\n`)
    age(admin(w.repo))
    inv = inventory(w.root, w.repo, ['--older-than', '0'])
    assert.equal(inv.verdicts['wt:wt'], 'keep', marker)
    assert.match(reasons(inv.items, 'wt:wt'), /opération en cours/)
  }
  // its `.git` file rewritten to lead to another worktree's trace
  const foreign = safeWorktree()
  const other = worktree(foreign.root, foreign.repo, 'other', 'merged')
  fs.copyFileSync(path.join(other, '.git'), path.join(foreign.folder, '.git'))
  age(foreign.folder)
  inv = inventory(foreign.root, foreign.repo, ['--older-than', '0'])
  assert.equal(inv.verdicts['wt:wt'], 'keep')
  assert.match(reasons(inv.items, 'wt:wt'), /n'est pas sa trace/)
  // a finished operation's leftover: lossy, named
  const left = safeWorktree()
  fs.writeFileSync(path.join(admin(left.repo), 'EDIT_DESCRIPTION'), 'text\n')
  age(admin(left.repo))
  assert.equal(inventory(left.root, left.repo).verdicts['wt:wt'], 'keep')
  inv = inventory(left.root, left.repo, ['--older-than', '0'])
  assert.equal(inv.verdicts['wt:wt'], 'lossy', reasons(inv.items, 'wt:wt'))
  assert.match(reasons(inv.items, 'wt:wt'), /`EDIT_DESCRIPTION`.*perdus à la suppression/)
  // a file appearing in the trace after the inventory
  const late = safeWorktree()
  const { plan, verdicts } = inventory(late.root, late.repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  fs.writeFileSync(path.join(admin(late.repo), 'notes'), 'a tool’s file\n')
  age(admin(late.repo))
  const entry = apply(late.root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /`notes`/)
  assert.ok(fs.existsSync(path.join(admin(late.repo), 'notes')))
})

test('a tool’s folder under .git is dated by its deepest file, before removal too, and only known caches go without question', () => {
  const { root, repo } = repository()
  const tool = path.join(repo, '.git', 'some-tool')
  const run = path.join(tool, 'run-0001')
  const deep = path.join(run, 'a', 'b', 'c')
  fs.mkdirSync(deep, { recursive: true })
  fs.writeFileSync(path.join(run, 'report.txt'), 'report\n')
  age(tool)
  // written just now, four levels down: the folders above it dated back
  const old = new Date(LONG_AGO)
  const dateBack = () => { for (let d = deep; d !== tool; d = path.dirname(d)) fs.utimesSync(d, old, old) }
  fs.writeFileSync(path.join(deep, 'deep.txt'), 'new\n')
  dateBack()
  let inv = inventory(root, repo, ['--older-than', '0'])
  assert.equal(inv.verdicts['gitdir:some-tool/run-0001'], 'keep', JSON.stringify(inv.items.filter(i => i.kind === 'gitdir-artifact')))
  assert.match(inv.items.find(i => i.id === 'gitdir:some-tool/run-0001').reasons.join(' '), /moins de 24 h/)
  age(tool)
  const { plan, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['gitdir:some-tool/run-0001'], 'lossy')
  fs.writeFileSync(path.join(deep, 'late.txt'), 'late\n')
  dateBack()
  const entry = apply(root, plan, ['--ids', 'gitdir:some-tool/run-0001']).result.journal.find(e => e.id === 'gitdir:some-tool/run-0001')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /modifié depuis l'inventaire/)
  assert.ok(fs.existsSync(path.join(deep, 'late.txt')))
  // caches: only a known tool's known folders; Sapling's store is its data
  const caches = repository()
  const put = (...segs) => { fs.mkdirSync(path.join(caches.repo, '.git', ...segs), { recursive: true }); fs.writeFileSync(path.join(caches.repo, '.git', ...segs, 'x'), 'x\n') }
  put('sanitize-deps', 'run-0001', 'npm-cache')
  put('sanitize-deps', 'run-0001', 'browsers')
  put('some-tool', 'run-0002', 'store')
  put('some-tool', 'run-0002', 'tmp')
  put('sl', 'store')
  age(path.join(caches.repo, '.git'))
  inv = inventory(caches.root, caches.repo, ['--older-than', '0'])
  const artifacts = Object.fromEntries(inv.items.filter(i => i.kind === 'gitdir-artifact').map(i => [i.id, i.verdict]))
  assert.deepEqual(artifacts, {
    'gitdir:sanitize-deps/run-0001/npm-cache': 'safe',
    'gitdir:sanitize-deps/run-0001/browsers': 'safe',
    'gitdir:some-tool/run-0002': 'lossy',
  })
})

test('a ref is dated by its own reflog, never by its commit: a branch made now on old work is recent, a lightweight tag with no reflog is never offered for its age', () => {
  // reftable: no logs/ file to read, the reflog read through git
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sike-mop-'))
  roots.push(root)
  const repo = path.join(root, 'rt')
  git(root, root, ['init', '-q', '-b', 'main', '--ref-format=reftable', repo])
  commitFile(root, repo, 'a', 'a\n', 'a')
  git(root, repo, ['switch', '-q', '-c', 'tmp'])
  commitFile(root, repo, 'w', 'w\n', 'old work')
  const work = git(root, repo, ['rev-parse', 'HEAD'])
  git(root, repo, ['switch', '-q', 'main'])
  git(root, repo, ['branch', '-D', 'tmp'])
  git(root, repo, ['branch', 'rescue', work], new Date().toISOString())
  age(path.join(repo, '.git'))
  const table = inventory(root, repo, ['--older-than', '30'])
  assert.equal(table.verdicts['br:rescue'], 'keep', JSON.stringify(table.items.find(i => i.id === 'br:rescue')))
  assert.match(table.items.find(i => i.id === 'br:rescue').reasons.join(' '), /moins de 30 j/)
  // tags: no reflog by default; a packed one has no file of its own either
  const { root: r, repo: withTags } = withRemote()
  git(r, withTags, ['tag', 'light', 'wip'])
  git(r, withTags, ['tag', '-a', '-m', 'annotated', 'annot', 'wip'])
  git(r, withTags, ['pack-refs', '--all'])
  ageReflogs(withTags)
  const { items, verdicts } = inventory(r, withTags, ['--older-than', '0'], { network: true })
  assert.equal(verdicts['tag:light'], 'keep', JSON.stringify(items.find(i => i.id === 'tag:light')))
  assert.match(items.find(i => i.id === 'tag:light').reasons.join(' '), /date inconnue/)
  assert.equal(verdicts['tag:annot'], 'lossy', 'an annotated tag carries its own date')
})

test('a chain of symbolic refs keeps each link it goes through, and removing its first link loses nothing but the link', () => {
  const { root, repo } = repository()
  git(root, repo, ['symbolic-ref', 'refs/heads/s2', 'refs/heads/wip'])
  git(root, repo, ['symbolic-ref', 'refs/heads/s1', 'refs/heads/s2'])
  ageReflogs(repo)
  const { plan, items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  assert.equal(verdicts['br:s2'], 'keep', JSON.stringify(items.find(i => i.id === 'br:s2')))
  assert.match(items.find(i => i.id === 'br:s2').reasons.join(' '), /refs\/heads\/s1/)
  assert.equal(verdicts['br:wip'], 'keep')
  const s1 = items.find(i => i.id === 'br:s1')
  assert.equal(s1.verdict, 'lossy', JSON.stringify(s1))
  assert.match(s1.reasons.join(' '), /rien \(lien symbolique\)/)
  assert.doesNotMatch(s1.reasons.join(' '), /commit/)
  const { result } = apply(root, plan, ['--ids', 'br:s1,br:s2'])
  const status = Object.fromEntries(result.journal.map(e => [e.id, e.status]))
  assert.deepEqual(status, { 'br:s1': 'done', 'br:s2': 'refused' })
  assert.equal(result.journal.find(e => e.id === 'br:s1').undo[0], "git symbolic-ref 'refs/heads/s1' 'refs/heads/s2'")
  assert.equal(git(root, repo, ['symbolic-ref', 'refs/heads/s2']), 'refs/heads/wip')
  assert.ok(branches(root, repo).includes('wip'))
})

test('a worktree’s own refs removed with it come back with the undo, the worktree present or missing', () => {
  const { root, repo } = repository()
  for (const branch of ['fa', 'fb']) git(root, repo, ['branch', branch, 'main'])
  // two commits no branch holds any more
  const [first, second] = ['x', 'y'].map(name => {
    git(root, repo, ['switch', '-q', '-c', `tmp-${name}`])
    commitFile(root, repo, name, `${name}\n`, name)
    const sha = git(root, repo, ['rev-parse', 'HEAD'])
    git(root, repo, ['switch', '-q', 'main'])
    git(root, repo, ['branch', '-q', '-D', `tmp-${name}`])
    return sha
  })
  const [wa, wb] = [['wa', 'fa'], ['wb', 'fb']].map(([name, branch]) => worktree(root, repo, name, branch))
  git(root, wa, ['update-ref', 'refs/worktree/keep', first])
  git(root, wb, ['update-ref', 'refs/bisect/bad', second])
  fs.rmSync(wb, { recursive: true, force: true })
  for (const name of ['wa', 'wb']) age(path.join(repo, '.git', 'worktrees', name))
  age(wa)
  ageReflogs(repo)
  const { plan, items, verdicts } = inventory(root, repo, ['--older-than', '0'])
  for (const id of ['wt:wa', 'wt:wb']) assert.equal(verdicts[id], 'lossy', JSON.stringify(items.find(i => i.id === id)))
  const { result } = apply(root, plan, ['--ids', 'wt:wa,wt:wb'])
  const [present, missing] = ['wt:wa', 'wt:wb'].map(id => result.journal.find(e => e.id === id))
  for (const entry of [present, missing]) assert.equal(entry.status, 'done', JSON.stringify(entry))
  const holders = sha => git(root, repo, ['for-each-ref', '--contains', sha, '--format=%(refname)'])
  assert.equal(holders(first), '')
  assert.equal(holders(second), '')
  assert.deepEqual(present.refs, [{ ref: 'refs/worktree/keep', sha: first }])
  assert.deepEqual(missing.refs, [{ ref: 'refs/bisect/bad', sha: second }])
  assert.ok(present.undo.some(command => command.includes('worktree add') && command.includes(`update-ref 'refs/worktree/keep' ${first}`)), JSON.stringify(present))
  assert.ok(missing.undo.some(command => command.includes(second)), JSON.stringify(missing))
  assert.doesNotMatch(present.undo.join('\n'), /refs propres/)
  // a ref whose object is gone fails the line, and keeps no other ref from coming back
  const [line] = present.undo.filter(command => command.includes('worktree add'))
  assert.ok(line.includes('( s=0; '), line)
  if (HAS_SH) {
    const lame = line.replace('( s=0; ', `( s=0; git -C ${lib.shq(wa)} update-ref refs/worktree/gone ${'0123456789'.repeat(4)} || s=1; `)
    assert.equal(spawnSync('sh', ['-c', lame], { cwd: repo, env: gitEnv(root), encoding: 'utf8' }).status, 1)
    assert.equal(git(root, wa, ['rev-parse', 'refs/worktree/keep']), first)
    for (const command of missing.undo) shell(root, repo, command)
    assert.match(holders(second), /^refs\/heads\/mop-rescue\//)
  }
})

test('a stash whose index holds staged work its working tree does not is neither empty nor redundant', () => {
  const { root, repo } = repository()
  fs.writeFileSync(path.join(repo, 'a'), 'staged\n')
  git(root, repo, ['add', 'a'])
  fs.writeFileSync(path.join(repo, 'a'), 'a\n')
  git(root, repo, ['stash', '-q'])
  ageReflogs(repo)
  const kept = inventory(root, repo).items.find(i => i.kind === 'stash')
  assert.equal(kept.verdict, 'keep', JSON.stringify(kept))
  assert.match(kept.reasons.join(' '), /indexées/)
  assert.equal(inventory(root, repo, ['--older-than', '7']).items.find(i => i.kind === 'stash').verdict, 'lossy')
})

test('a link among a worktree’s ignored files goes with it, its target left alone', () => {
  const { root, repo, folder } = safeWorktree()
  const store = path.join(root, 'store')
  fs.mkdirSync(store)
  fs.writeFileSync(path.join(store, 'kept.js'), 'x\n')
  // a junction on Windows, where git leaves it and its folders behind while exiting 0
  fs.symlinkSync(store, path.join(folder, 'node_modules', 'linked'), 'junction')
  age(folder)
  age(store)
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  const entry = apply(root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'done', JSON.stringify(entry))
  assert.equal(entry.left, undefined)
  assert.ok(!fs.existsSync(folder))
  assert.equal(fs.readFileSync(path.join(store, 'kept.js'), 'utf8'), 'x\n')
})

test('a stash staged in part is redundant when the target holds what its index and its working tree changed', () => {
  const { root, repo } = repository()
  fs.writeFileSync(path.join(repo, 'a'), 'staged\n')
  git(root, repo, ['add', 'a'])
  fs.writeFileSync(path.join(repo, 'b'), 'not staged\n')
  git(root, repo, ['stash', '-q'])
  commitFile(root, repo, 'a', 'staged\n', 'a')
  ageReflogs(repo)
  // the working tree's change is not in main yet: the index being there is not enough
  assert.equal(inventory(root, repo).items.find(i => i.kind === 'stash').verdict, 'keep')
  commitFile(root, repo, 'b', 'not staged\n', 'b')
  ageReflogs(repo)
  const stash = inventory(root, repo).items.find(i => i.kind === 'stash')
  assert.equal(stash.verdict, 'safe', JSON.stringify(stash))
})

test('an edit git status shows is not counted again as hidden from it', () => {
  const { root, repo, folder } = safeWorktree()
  fs.writeFileSync(path.join(folder, 'a'), 'plain edit\n')
  age(folder)
  const wt = inventory(root, repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.equal(wt.facts.dirtyCount, 1, JSON.stringify(wt))
  assert.deepEqual(wt.facts.hiddenEdits, [])
  assert.equal(wt.facts.lostOnDelete, 1)
  assert.doesNotMatch(wt.reasons.join(' '), /invisible/)
})

test('a worktree’s own ref that names no commit is lost with it and comes back as a tag; a symbolic one keeps the worktree', () => {
  const { root, repo, folder } = safeWorktree()
  const admin = path.join(repo, '.git', 'worktrees', 'wt')
  git(root, folder, ['tag', '-a', '-m', 'note', 'tmp', 'HEAD'])
  const object = git(root, repo, ['rev-parse', 'refs/tags/tmp'])
  git(root, folder, ['update-ref', 'refs/worktree/note', object])
  git(root, repo, ['tag', '-d', 'tmp'])
  age(admin)
  ageReflogs(repo)
  const kept = inventory(root, repo).items.find(i => i.id === 'wt:wt')
  assert.equal(kept.verdict, 'keep', JSON.stringify(kept))
  assert.deepEqual(kept.facts.wtRefs, [{ ref: 'refs/worktree/note', sha: object, type: 'tag' }])
  assert.match(kept.reasons.join(' '), /ne nomment pas un commit.*refs\/worktree\/note` \(tag /)
  // its folder gone: the undo is a tag on the object itself, not a branch on the commit it names
  fs.rmSync(folder, { recursive: true, force: true })
  const gone = inventory(root, repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.equal(gone.verdict, 'lossy', JSON.stringify(gone))
  const undo = gone.restore.find(command => command.includes(object))
  assert.match(undo, /^git tag 'mop-rescue\//)
  if (shell(root, repo, undo)) assert.equal(git(root, repo, ['cat-file', '-t', `refs/tags/mop-rescue/${object.slice(0, 12)}`]), 'tag')
  const symbolic = safeWorktree()
  git(symbolic.root, symbolic.folder, ['symbolic-ref', 'refs/worktree/current', 'refs/heads/main'])
  age(path.join(symbolic.repo, '.git', 'worktrees', 'wt'))
  const sym = inventory(symbolic.root, symbolic.repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.equal(sym.verdict, 'keep', JSON.stringify(sym))
  assert.match(sym.reasons.join(' '), /symbolique.*refs\/worktree\/current/)
  // one whose destination is gone, which `git for-each-ref` does not list
  const dangling = safeWorktree()
  git(dangling.root, dangling.folder, ['symbolic-ref', 'refs/worktree/dangling', 'refs/heads/nowhere'])
  age(path.join(dangling.repo, '.git', 'worktrees', 'wt'))
  const dang = inventory(dangling.root, dangling.repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.equal(dang.verdict, 'keep', JSON.stringify(dang))
  assert.deepEqual(dang.facts.wtRefs, [{ ref: 'refs/worktree/dangling', sha: '', symref: 'refs/heads/nowhere' }])
  // a ref without an object has no command that brings it back
  assert.doesNotMatch(dang.restore.join('\n'), /update-ref/)
})

test('a staged file rewritten since with the size and date the index holds is named as a hidden edit', () => {
  const { root, repo, folder } = safeWorktree()
  const file = path.join(folder, 'a')
  const before = new Date(Date.parse(LONG_AGO) - 86_400_000)
  git(root, repo, ['config', 'core.trustctime', 'false'])
  fs.writeFileSync(file, 'q\n')
  fs.utimesSync(file, before, before)
  git(root, folder, ['add', 'a'])
  assert.equal(git(root, folder, ['status', '--porcelain']), 'M  a')
  fs.writeFileSync(file, 'z\n')
  fs.utimesSync(file, before, before)
  assert.equal(git(root, folder, ['status', '--porcelain']), 'M  a')
  age(path.join(repo, '.git', 'worktrees', 'wt'))
  const wt = inventory(root, repo, ['--older-than', '0']).items.find(i => i.id === 'wt:wt')
  assert.deepEqual(wt.facts.hiddenEdits, ['a'], JSON.stringify(wt))
  assert.match(wt.reasons.join(' '), /invisible/)
})

test('a worktree git forgets while failing to empty its folder is journaled with its undo and its folder', { skip: process.platform !== 'win32' && 'a folder a process stands in is removed on this system' }, async () => {
  const { root, repo, folder } = safeWorktree()
  const sha = git(root, folder, ['rev-parse', 'HEAD'])
  git(root, folder, ['update-ref', 'refs/worktree/mark', sha])
  const held = path.join(folder, 'node_modules', 'held')
  fs.mkdirSync(held)
  age(folder)
  age(path.join(repo, '.git', 'worktrees', 'wt'))
  ageReflogs(repo)
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { cwd: held, stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    await new Promise(resolve => child.stdout.once('data', resolve))
    const entry = apply(root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
    fs.writeFileSync(path.join(root, 'journal.json'), JSON.stringify(entry))
    assert.equal(entry.status, 'failed', JSON.stringify(entry))
    assert.equal(lib.norm(entry.left), lib.norm(folder))
    assert.deepEqual(entry.refs, [{ ref: 'refs/worktree/mark', sha }])
    assert.ok(entry.undo.some(command => command.includes('refs/worktree/mark')), JSON.stringify(entry))
    assert.match(entry.why, /à supprimer à la main, avant toute annulation/)
    assert.doesNotMatch(entry.why, /relancer/)
  } finally {
    child.kill()
    await new Promise(resolve => child.once('exit', resolve))
  }
  const entry = JSON.parse(fs.readFileSync(path.join(root, 'journal.json'), 'utf8'))
  // one command: run with the folder still there, it adds no worktree and so writes no ref
  assert.equal(entry.undo.length, 1, JSON.stringify(entry))
  assert.match(entry.undo[0], /^git show-ref --verify 'refs\/heads\/done' >\/dev\/null && git worktree add \S+ 'done' && \( s=0; git -C \S+ update-ref 'refs\/worktree\/mark' [0-9a-f]{40} \|\| s=1; exit \$s \)/)
  if (HAS_SH) assert.notEqual(spawnSync('sh', ['-c', entry.undo[0]], { cwd: repo, env: gitEnv(root), encoding: 'utf8' }).status, 0)
  // the folder removed by hand, the undo brings the worktree and its ref back
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  if (HAS_SH) {
    for (const command of entry.undo) assert.ok(shell(root, repo, command), command)
    assert.equal(git(root, folder, ['rev-parse', 'refs/worktree/mark']), sha)
  }
})

test('a worktree git forgets while failing to delete its trace is journaled with its undo, its folder there or gone', { skip: process.platform !== 'win32' && 'a trace a process stands in is removed on this system' }, async () => {
  for (const missing of [false, true]) {
    const { root, repo, folder } = safeWorktree()
    const admin = path.join(repo, '.git', 'worktrees', 'wt')
    const sha = git(root, folder, ['rev-parse', 'HEAD'])
    git(root, folder, ['update-ref', 'refs/worktree/mark', sha])
    if (missing) fs.rmSync(folder, { recursive: true, force: true })
    age(admin)
    ageReflogs(repo)
    const { plan, verdicts } = inventory(root, repo)
    assert.equal(verdicts['wt:wt'], 'safe', String(missing))
    const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { cwd: admin, stdio: ['ignore', 'pipe', 'ignore'] })
    try {
      await new Promise(resolve => child.stdout.once('data', resolve))
      const entry = apply(root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
      assert.equal(entry.status, 'failed', JSON.stringify(entry))
      assert.equal(entry.left, undefined)
      assert.deepEqual(entry.refs, [{ ref: 'refs/worktree/mark', sha }])
      assert.ok(entry.undo.length > 0 && entry.undo.some(command => command.includes(missing ? 'mop-rescue' : 'refs/worktree/mark')), JSON.stringify(entry))
      assert.match(entry.why, /git ne connaît plus ce worktree/)
    } finally {
      child.kill()
      await new Promise(resolve => child.once('exit', resolve))
    }
  }
})

test('a present worktree whose trace holds a file of an operation not read as in progress is kept: its removal would be refused', () => {
  const { root, repo } = safeWorktree()
  const admin = path.join(repo, '.git', 'worktrees', 'wt')
  assert.equal(inventory(root, repo).verdicts['wt:wt'], 'safe')
  for (const name of ['BISECT_START', 'BISECT_TERMS', 'BISECT_EXPECTED_REV', 'BISECT_ANCESTORS_OK', 'BISECT_NAMES', 'MERGE_MODE', 'REBASE_HEAD']) {
    fs.writeFileSync(path.join(admin, name), 'main\n')
    age(admin)
    const { items } = inventory(root, repo, ['--older-than', '0'])
    const wt = items.find(i => i.id === 'wt:wt')
    assert.equal(wt.verdict, 'keep', name)
    assert.match(wt.reasons.join(' '), new RegExp(`\`${name}\``))
    // kept before its tracked files were compared: not measured, which is not "none"
    assert.equal(wt.facts.hiddenEdits, null, name)
    fs.rmSync(path.join(admin, name))
  }
})

test('a worktree locked after the inventory is refused for its lock', () => {
  const { root, repo, folder } = safeWorktree()
  const { plan, verdicts } = inventory(root, repo)
  assert.equal(verdicts['wt:wt'], 'safe')
  git(root, repo, ['worktree', 'lock', folder])
  const entry = apply(root, plan, ['--ids', 'wt:wt']).result.journal.find(e => e.id === 'wt:wt')
  assert.equal(entry.status, 'refused', JSON.stringify(entry))
  assert.match(entry.why, /verrouillé/)
  assert.doesNotMatch(entry.why, /Windows/)
  assert.ok(fs.existsSync(folder))
})
