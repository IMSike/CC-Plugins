import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { excludedOf } from './install'
import { MARKER_FILE } from './skill'
import { WINDOWS_LINK } from './system-ops'

// The installation against a file system in memory: the plugin's library,
// the home folder, the links. Paths are kept with `/`; the library's from
// its `library/` folder on, wherever the plugin's root is.

const HOME = '/home/dev'
const AGENTS = `${HOME}/.agents/skills`
const CLAUDE = `${HOME}/.claude/skills`
const WINDOWS_HOME = 'C:/Users/dev'

const MOP_MD = `---
name: mop
description: Fait le ménage dans un dépôt git.
metadata:
  requires: "node>=18 git>=2.38"
---

# mop
`
const TOOLSMITH_MD = `---
name: toolsmith
description: Donne aux agents un accès en ligne de commande à un outil.
metadata:
  requires: "node>=18"
---

# toolsmith
`

function library(): Record<string, string> {
  return {
    'library/mop/SKILL.md': MOP_MD,
    'library/mop/scripts/inventory.mjs': 'console.log(1)\n',
    'library/toolsmith/SKILL.md': TOOLSMITH_MD,
    'library/toolsmith/references/secrets.md': '# secrets\n',
  }
}

function markerOf(skill: string, files: string[] = ['SKILL.md'], digest = 'old'): string {
  return JSON.stringify({ owner: 'sike', skill, digest, files })
}

type Run = { argv: readonly string[]; env?: Record<string, string>; cwd?: string }

type Disk = {
  files: Map<string, string>
  // Each file's modification time; a file left out was written at 1000.
  mtimes: Map<string, number>
  dirs: Set<string>
  links: Map<string, string>
  runs: Run[]
  toasts: string[]
  logs: string[]
  // The paths a write, copy, rename or removal changed.
  changes: string[]
  // The copies that fail, by their destination.
  failingCopies: Set<string>
  // The copies that fail after writing half of the file, by their source.
  cutCopies: Set<string>
  // The removals that fail, a file held open (EBUSY), by their path.
  failingRemovals: Set<string>
  // The stats refused by a rule, by their path.
  refusedStats: Set<string>
  // A link is made by another session just before the plugin's own.
  isLinkRaced: boolean
  // A folder is made at the link's name just before the plugin's link.
  isFolderRaced: boolean
  // File names match whatever their case, as on Windows and macOS: a file
  // written over keeps its own spelling.
  isCaseInsensitive: boolean
}

type EngineOptions = {
  files?: Record<string, string>
  dirs?: string[]
  links?: Record<string, string>
  // The versions `--version` prints; a command left out cannot start.
  versions?: Record<string, string>
  env?: Record<string, string>
  store?: Record<string, unknown>
  isRegisterRefused?: boolean
  // The clock refuses to tell the time.
  isClockDown?: boolean
}

// A path's key: from the library's folder, or from the home folder, on. The
// engine resolves a path that is not absolute on its own system against the
// working directory, so on Windows `/home/dev/...` reaches the fs hooks below
// it, and on Linux `C:\Users\dev\...` does.
function keyOf(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const library = slashed.lastIndexOf('/library/')
  if (library !== -1) return slashed.slice(library + 1)
  if (slashed.endsWith('/library')) return 'library'
  for (const home of [HOME, WINDOWS_HOME]) {
    const at = slashed.indexOf(home)
    if (at !== -1) return slashed.slice(at)
  }
  return slashed
}

function parentsOf(key: string): string[] {
  const parts = key.split('/')
  return parts.slice(1, -1).map((_, index) => parts.slice(0, index + 2).join('/'))
}

const ran = (exitCode: number, stderr = '') => ({ value: { exitCode, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } })

// The time the fake clock tells.
const NOW_MS = 1_800_000_000_000

function engine(on: On, options: EngineOptions = {}): Disk {
  const disk: Disk = {
    files: new Map(Object.entries({ ...library(), ...options.files })),
    mtimes: new Map(),
    dirs: new Set(options.dirs ?? []),
    links: new Map(Object.entries(options.links ?? {})),
    runs: [],
    toasts: [],
    logs: [],
    changes: [],
    failingCopies: new Set(),
    cutCopies: new Set(),
    failingRemovals: new Set(),
    refusedStats: new Set(),
    isLinkRaced: false,
    isFolderRaced: false,
    isCaseInsensitive: false,
  }
  let clock = 5000
  const versions = options.versions ?? { node: 'v24.11.0', git: 'git version 2.47.1' }
  const addParents = (key: string) => parentsOf(key).forEach(dir => disk.dirs.add(dir))
  for (const key of disk.files.keys()) addParents(key)
  for (const dir of [...disk.dirs]) addParents(`${dir}/x`)
  for (const link of disk.links.keys()) addParents(link)
  // Where a path leads, its links followed.
  const resolve = (key: string): string => {
    for (const [link, target] of disk.links) {
      if (key === link || key.startsWith(`${link}/`)) return resolve(target + key.slice(link.length))
    }
    return key
  }
  // Where a name stands: its folders' links followed, its own not.
  const place = (key: string): string => (disk.links.has(key) ? key : resolve(key))
  // A file's key as it stands, in its own case on a disk that ignores case.
  const fileKey = (key: string): string =>
    (disk.isCaseInsensitive ? [...disk.files.keys()].find(file => file.toLowerCase() === key.toLowerCase()) : undefined) ?? key
  const isDir = (key: string) => disk.dirs.has(key) || [...disk.files.keys()].some(file => file.startsWith(`${key}/`))
  const exists = (key: string) => disk.files.has(fileKey(key)) || isDir(key)
  // Why a file cannot be written there: a folder in its place, or a file in
  // a folder's.
  const unwritable = (key: string): string | undefined =>
    isDir(key) ? 'EISDIR' : parentsOf(key).some(dir => disk.files.has(fileKey(dir))) ? 'ENOTDIR' : undefined
  const mtimeOf = (key: string) => disk.mtimes.get(key) ?? 1000
  // `ln -sn` and `New-Item -ItemType Junction`: fail when the name is taken,
  // but for `ln` by a real folder, which gets the link inside it, named
  // after the target.
  const makeLink = (link: string, target: string, isLn: boolean) => {
    if (disk.isLinkRaced) disk.links.set(link, target)
    if (disk.isFolderRaced) disk.dirs.add(link)
    if (isLn && !disk.links.has(link) && isDir(resolve(link))) {
      const inside = `${resolve(link)}/${target.split('/').pop() ?? ''}`
      if (disk.links.has(inside) || exists(inside)) return ran(1, `ln: failed to create symbolic link '${inside}': File exists`)
      disk.links.set(inside, target)
      return ran(0)
    }
    if (disk.links.has(link) || exists(place(link))) return ran(1, `ln: failed to create symbolic link '${link}': File exists`)
    disk.links.set(link, target)
    return ran(0)
  }

  mock.env(on, { HOME, ...options.env })
  mock.store(on, options.store)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The time, a fixed one: a draft's name carries it.
  on('clock.now', () => (options.isClockDown === true ? { deny: 'no clock' } : { value: NOW_MS }))
  on('command.register', (_, e) => (options.isRegisterRefused === true ? { deny: 'refusé' } : { value: { command: e.name } }))
  on('ui.toast', (_, e) => {
    disk.toasts.push(String((e as { text?: string }).text))
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    disk.logs.push(String((e as { text?: string }).text))
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const key = resolve(keyOf(e.path))
    if (!isDir(key)) return { deny: 'ENOENT' }
    const names = new Map<string, 'file' | 'dir' | 'other'>()
    for (const file of disk.files.keys()) if (file.startsWith(`${key}/`)) names.set(file.slice(key.length + 1).split('/')[0] ?? '', file.slice(key.length + 1).includes('/') ? 'dir' : 'file')
    for (const dir of disk.dirs) if (dir.startsWith(`${key}/`) && !dir.slice(key.length + 1).includes('/')) names.set(dir.slice(key.length + 1), 'dir')
    for (const link of disk.links.keys()) if (link.startsWith(`${key}/`) && !link.slice(key.length + 1).includes('/')) names.set(link.slice(key.length + 1), 'other')
    return {
      value: [...names].map(([name, kind]) => {
        const file = `${key}/${name}`
        const isFile = kind === 'file'
        return { name, kind, size: isFile ? (disk.files.get(file) ?? '').length : 0, mtimeMs: isFile ? mtimeOf(file) : 0, isLink: kind === 'other' }
      }),
    }
  })
  on('fs.exists', (_, e) => ({ value: exists(resolve(keyOf(e.path))) }))
  // As the declaration says: a missing path rejects with ` failed: ENOENT`
  // last; a link leading nowhere is a link of kind `other`, without
  // `realPath`. A path in `refusedStats` is refused, ENOENT inside the reason.
  on('fs.stat', (_, e) => {
    const own = keyOf(e.path)
    if (disk.refusedStats.has(own)) return { deny: 'ENOENT ou pas, une règle refuse' }
    const isLink = disk.links.has(own)
    const key = resolve(own)
    const kind = disk.files.has(fileKey(key)) ? 'file' : isDir(key) ? 'dir' : undefined
    if (kind === undefined) return isLink ? { value: { kind: 'other', size: 0, mtimeMs: 0, isLink: true } } : { deny: `stat '${e.path}' failed: ENOENT` }
    const size = (disk.files.get(fileKey(key)) ?? '').length
    return { value: { kind, size, mtimeMs: kind === 'file' ? mtimeOf(key) : 0, isLink, ...(e.resolve ? { realPath: key } : {}) } }
  })
  on('fs.read', (_, e) => {
    const text = disk.files.get(fileKey(resolve(keyOf(e.path))))
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  // A write follows no link at its own name.
  on('fs.write', (_, e) => {
    const own = keyOf(e.path)
    if (disk.links.has(own)) return { deny: 'ELOOP' }
    const key = fileKey(resolve(own))
    const why = unwritable(key)
    if (why !== undefined) return { deny: why }
    disk.files.set(key, e.text)
    disk.mtimes.set(key, (clock += 1))
    addParents(key)
    disk.changes.push(key)
    return { value: undefined }
  })
  // A copy keeps the file's modification time.
  on('fs.copy', (_, e) => {
    const from = resolve(keyOf(e.from))
    const text = disk.files.get(from)
    if (text === undefined) return { deny: 'ENOENT' }
    const key = fileKey(resolve(keyOf(e.to)))
    if (disk.failingCopies.has(key)) return { deny: 'EIO' }
    if (disk.cutCopies.has(from)) {
      disk.files.set(key, text.slice(0, text.length / 2))
      addParents(key)
      return { deny: 'EIO' }
    }
    const why = unwritable(key)
    if (why !== undefined) return { deny: why }
    disk.files.set(key, text)
    disk.mtimes.set(key, mtimeOf(from))
    addParents(key)
    disk.changes.push(key)
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    const from = fileKey(resolve(keyOf(e.from)))
    const text = disk.files.get(from)
    if (text === undefined) return { deny: 'ENOENT' }
    const key = fileKey(resolve(keyOf(e.to)))
    disk.files.delete(from)
    disk.files.set(key, text)
    disk.mtimes.set(key, mtimeOf(from))
    disk.changes.push(key)
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    const own = fileKey(place(keyOf(e.path)))
    if (disk.failingRemovals.has(own)) return { deny: 'EBUSY' }
    disk.changes.push(own)
    if (disk.links.delete(own)) return { value: undefined }
    if (disk.files.delete(own)) return { value: undefined }
    if ([...disk.files.keys(), ...disk.dirs, ...disk.links.keys()].some(path => path.startsWith(`${own}/`))) return { deny: 'ENOTEMPTY' }
    return disk.dirs.delete(own) ? { value: undefined } : { deny: 'ENOENT' }
  })
  on('process.run', (_, e) => {
    disk.runs.push({ argv: e.argv, env: e.init?.env, cwd: e.init?.cwd })
    const [command, ...args] = e.argv
    if (args[0] === '--version') {
      const version = versions[command ?? '']
      return version === undefined ? { deny: 'ENOENT' } : { value: { exitCode: 0, stdout: version, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (command === 'mkdir') disk.dirs.add(keyOf(args[2] ?? ''))
    if (command === 'ln') return makeLink(keyOf(args[3] ?? ''), keyOf(args[2] ?? ''), true)
    if (String(command).endsWith('powershell.exe')) return makeLink(keyOf(e.init?.env?.SIKE_LINK ?? ''), keyOf(e.init?.env?.SIKE_TARGET ?? ''), false)
    return ran(0)
  })

  return disk
}

async function sike($: Parameters<TestBody>[0], args = ''): Promise<string> {
  const { text } = await $.command.run({ command: 'sike', args } as never)
  return text ?? ''
}

function filesUnder(disk: Disk, folder: string): string[] {
  return [...disk.files.keys()].filter(file => file.startsWith(`${folder}/`))
}

// What PowerShell's `-EncodedCommand` decodes to: base64 of UTF-16LE.
function decodeCommand(encoded: string): string {
  const bytes = atob(encoded)
  let text = ''
  for (let index = 0; index + 1 < bytes.length; index += 2) text += String.fromCharCode(bytes.charCodeAt(index) | (bytes.charCodeAt(index + 1) << 8))
  return text
}

test('a first start copies each skill, marks the copy, and links it for Claude Code', async ($, on) => {
  const disk = engine(on)

  const text = await sike($)
  expect(text).toContain('mop : installé')
  expect(text).toContain('toolsmith : installé')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
  expect(disk.files.get(`${AGENTS}/mop/scripts/inventory.mjs`)).toBe('console.log(1)\n')
  expect(JSON.parse(disk.files.get(`${AGENTS}/mop/${MARKER_FILE}`) ?? '{}')).toMatchObject({
    owner: 'sike',
    skill: 'mop',
    files: ['SKILL.md', 'scripts/inventory.mjs'],
  })
  expect(filesUnder(disk, AGENTS).filter(file => file.includes(`/${MARKER_FILE}.`))).toEqual([])
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
  expect(disk.links.get(`${CLAUDE}/toolsmith`)).toBe(`${AGENTS}/toolsmith`)
})

test('the link is made with ln -sn, and the system’s tools run in the home folder', async ($, on) => {
  const disk = engine(on)

  await sike($)
  expect(disk.runs.find(run => run.argv[0] === 'ln')).toEqual({ argv: ['ln', '-sn', '--', `${AGENTS}/mop`, `${CLAUDE}/mop`], env: undefined, cwd: HOME })
  expect(disk.runs.find(run => run.argv[0] === 'mkdir')?.argv).toEqual(['mkdir', '-p', '--', CLAUDE])
  expect(disk.runs.filter(run => run.argv[1] === '--version').map(run => run.cwd)).toEqual([HOME, HOME])
})

test('a start with nothing changed writes nothing and makes no link', async ($, on) => {
  const disk = engine(on)
  await sike($)
  const runs = disk.runs.length
  const changes = disk.changes.length
  disk.files.set(`${AGENTS}/mop/SKILL.md`, 'edited by hand\n')

  const text = await sike($)
  expect(text).toContain('mop : à jour')
  expect(text).toContain('toolsmith : à jour')
  // The digest is the library's: an edit of the copy stays until an update.
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe('edited by hand\n')
  expect(disk.changes.slice(changes)).toEqual([])
  expect(disk.runs.slice(runs).filter(run => run.argv[1] !== '--version')).toEqual([])
})

test('an update rewrites the copy and removes the files the library no longer holds', async ($, on) => {
  const disk = engine(on)
  await sike($)
  disk.files.delete('library/mop/scripts/inventory.mjs')
  disk.files.set('library/mop/scripts/apply.mjs', 'console.log(2)\n')

  const text = await sike($)
  expect(text).toContain('mop : mis à jour')
  expect(disk.files.has(`${AGENTS}/mop/scripts/inventory.mjs`)).toBe(false)
  expect(disk.files.get(`${AGENTS}/mop/scripts/apply.mjs`)).toBe('console.log(2)\n')
  expect(JSON.parse(disk.files.get(`${AGENTS}/mop/${MARKER_FILE}`) ?? '{}').files).toEqual(['SKILL.md', 'scripts/apply.mjs'])
})

test('a file of the library changed in place, by its time, is copied again', async ($, on) => {
  const disk = engine(on)
  await sike($)
  disk.files.set('library/mop/SKILL.md', `${MOP_MD}\nMore.\n`)
  disk.mtimes.set('library/mop/SKILL.md', 2000)

  const text = await sike($)
  expect(text).toContain('mop : mis à jour')
  expect(text).toContain('toolsmith : à jour')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(`${MOP_MD}\nMore.\n`)
})

test('a first copy cut short stays the plugin’s, and the next run completes it', async ($, on) => {
  const disk = engine(on)
  disk.failingCopies.add(`${AGENTS}/mop/scripts/inventory.mjs`)

  const failed = await sike($)
  expect(failed).toContain('mop : échec')
  // The marker came first: the folder is the plugin's, marked unfinished.
  expect(JSON.parse(disk.files.get(`${AGENTS}/mop/${MARKER_FILE}`) ?? '{}')).toEqual({
    owner: 'sike',
    skill: 'mop',
    digest: '',
    files: ['SKILL.md', 'scripts/inventory.mjs'],
  })
  // SKILL.md goes last: without it, no agent takes the folder for a skill.
  expect(disk.files.has(`${AGENTS}/mop/SKILL.md`)).toBe(false)

  disk.failingCopies.clear()
  const text = await sike($)
  expect(text).toContain('mop : installé')
  expect(disk.files.get(`${AGENTS}/mop/scripts/inventory.mjs`)).toBe('console.log(1)\n')
  expect(JSON.parse(disk.files.get(`${AGENTS}/mop/${MARKER_FILE}`) ?? '{}').digest).not.toBe('')
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
})

test('a SKILL.md whose copy is cut short is not there in part, and leaves no draft', async ($, on) => {
  const disk = engine(on)
  disk.cutCopies.add('library/mop/SKILL.md')

  expect(await sike($)).toContain('mop : échec')
  expect([...disk.files.keys()].filter(key => key.startsWith(`${AGENTS}/mop/`)).sort()).toEqual([`${AGENTS}/mop/${MARKER_FILE}`, `${AGENTS}/mop/scripts/inventory.mjs`])

  disk.cutCopies.clear()
  expect(await sike($)).toContain('mop : installé')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
})

test('a copy left unfinished by an earlier run is written whole, its stale files removed', async ($, on) => {
  const disk = engine(on, {
    files: {
      [`${AGENTS}/mop/SKILL.md`]: 'half',
      [`${AGENTS}/mop/scripts/gone.mjs`]: 'console.log(0)\n',
      [`${AGENTS}/mop/${MARKER_FILE}`]: markerOf('mop', ['SKILL.md', 'scripts/gone.mjs', 'scripts/inventory.mjs'], ''),
    },
  })

  const text = await sike($)
  // The SKILL.md it held says a whole copy stood there: an update.
  expect(text).toContain('mop : mis à jour')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
  expect(disk.files.has(`${AGENTS}/mop/scripts/gone.mjs`)).toBe(false)
})

test('an update cut short keeps the earlier SKILL.md, and the next run tells an update', async ($, on) => {
  const disk = engine(on)
  await sike($)
  disk.files.set('library/mop/SKILL.md', `${MOP_MD}\nMore.\n`)
  disk.mtimes.set('library/mop/SKILL.md', 2000)
  disk.files.set('library/mop/scripts/apply.mjs', 'console.log(2)\n')
  disk.failingCopies.add(`${AGENTS}/mop/scripts/apply.mjs`)

  expect(await sike($)).toContain('mop : échec')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)

  disk.failingCopies.clear()
  expect(await sike($)).toContain('mop : mis à jour')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(`${MOP_MD}\nMore.\n`)
  expect(disk.files.get(`${AGENTS}/mop/scripts/apply.mjs`)).toBe('console.log(2)\n')
})

test('a file renamed in case alone stays in the copy on a disk that ignores case', async ($, on) => {
  const disk = engine(on, { files: { 'library/mop/Readme.md': 'old\n' } })
  disk.isCaseInsensitive = true
  await sike($)
  disk.files.delete('library/mop/Readme.md')
  disk.files.set('library/mop/README.md', 'new\n')

  const text = await sike($)
  expect(text).toContain('mop : mis à jour')
  expect(disk.files.get(`${AGENTS}/mop/README.md`)).toBe('new\n')
  expect(disk.files.has(`${AGENTS}/mop/Readme.md`)).toBe(false)
  expect(JSON.parse(disk.files.get(`${AGENTS}/mop/${MARKER_FILE}`) ?? '{}').files).toEqual(['README.md', 'SKILL.md', 'scripts/inventory.mjs'])
})

test('a file that became a folder, and a folder that became a file, make way in the copy', async ($, on) => {
  const disk = engine(on, { files: { 'library/mop/notes': 'a file\n', 'library/mop/refs/a.md': 'a\n' } })
  await sike($)
  disk.files.delete('library/mop/notes')
  disk.files.delete('library/mop/refs/a.md')
  disk.dirs.delete('library/mop/refs')
  disk.files.set('library/mop/notes/a.md', 'a folder\n')
  disk.files.set('library/mop/refs', 'a file\n')

  const text = await sike($)
  expect(text).toContain('mop : mis à jour')
  expect(disk.files.get(`${AGENTS}/mop/notes/a.md`)).toBe('a folder\n')
  expect(disk.files.get(`${AGENTS}/mop/refs`)).toBe('a file\n')
  expect(disk.files.has(`${AGENTS}/mop/notes`)).toBe(false)
})

test('a folder of the same name the plugin did not write is left alone', async ($, on) => {
  const disk = engine(on, { files: { [`${AGENTS}/mop/SKILL.md`]: 'my own mop\n' } })

  const text = await sike($)
  expect(text).toContain(`mop : non installé, un dossier du même nom existe déjà (${AGENTS}/mop)`)
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe('my own mop\n')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
  expect(text).toContain('toolsmith : installé')
})

test('a marker naming another skill does not make the folder the plugin’s', async ($, on) => {
  const disk = engine(on, { files: { [`${AGENTS}/mop/SKILL.md`]: 'my own mop\n', [`${AGENTS}/mop/${MARKER_FILE}`]: markerOf('toolsmith') } })

  const text = await sike($)
  expect(text).toContain(`mop : non installé, un dossier du même nom existe déjà (${AGENTS}/mop)`)
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe('my own mop\n')
})

test('a link in the copy’s place is never followed, even to a marked copy', { options: { toolsmith: false } }, async ($, on) => {
  const elsewhere = `${HOME}/elsewhere`
  const disk = engine(on, {
    files: { [`${elsewhere}/SKILL.md`]: 'theirs\n', [`${elsewhere}/${MARKER_FILE}`]: markerOf('mop') },
    links: { [`${AGENTS}/mop`]: elsewhere, [`${AGENTS}/toolsmith`]: elsewhere },
  })

  const text = await sike($)
  expect(text).toContain(`mop : non installé, un dossier du même nom existe déjà (${AGENTS}/mop)`)
  expect(text).toContain('toolsmith : écarté (/config)')
  expect(await sike($, 'retirer')).toContain('mop : rien à retirer')
  expect(disk.changes.filter(path => path.startsWith(elsewhere))).toEqual([])
  expect(disk.files.get(`${elsewhere}/SKILL.md`)).toBe('theirs\n')
  expect(disk.links.get(`${AGENTS}/mop`)).toBe(elsewhere)
})

test('a skill whose prerequisite is missing or too old is not installed', async ($, on) => {
  const disk = engine(on, { versions: { node: 'v24.11.0', git: 'git version 2.30.0' } })

  const text = await sike($)
  expect(text).toContain('mop : non installé, prérequis manquant (git ≥ 2.38, 2.30.0 trouvé)')
  expect(disk.files.has(`${AGENTS}/mop/SKILL.md`)).toBe(false)
  expect(text).toContain('toolsmith : installé')
})

test('without Node, neither skill is installed, and Node is asked its version once', async ($, on) => {
  const disk = engine(on, { versions: { git: 'git version 2.47.1' } })

  const text = await sike($)
  expect(text).toContain('mop : non installé, prérequis manquant (node ≥ 18 introuvable)')
  expect(text).toContain('toolsmith : non installé, prérequis manquant (node ≥ 18 introuvable)')
  expect(disk.runs.filter(run => run.argv[0] === 'node')).toHaveLength(1)
})

test('a folder already in Claude Code’s skills keeps the copy from being linked, and is told', async ($, on) => {
  const disk = engine(on, { files: { [`${CLAUDE}/mop/SKILL.md`]: 'another mop\n' } })

  const text = await sike($)
  expect(text).toContain(`mop : installé pour les agents, mais invisible de Claude Code : ${CLAUDE}/mop existe déjà`)
  expect(disk.files.get(`${CLAUDE}/mop/SKILL.md`)).toBe('another mop\n')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
})

test('a link leading nowhere in Claude Code’s skills is someone’s, and left', async ($, on) => {
  const disk = engine(on, { links: { [`${CLAUDE}/mop`]: `${HOME}/gone` } })

  const text = await sike($)
  expect(text).toContain(`mop : installé pour les agents, mais invisible de Claude Code : ${CLAUDE}/mop existe déjà`)
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${HOME}/gone`)
  expect(disk.runs.filter(run => run.argv[0] === 'ln').map(run => run.argv[4])).toEqual([`${CLAUDE}/toolsmith`])
})

test('a name differing in case alone does not take the link’s name', async ($, on) => {
  const disk = engine(on, { files: { [`${CLAUDE}/Mop/SKILL.md`]: 'my Mop\n' } })

  const text = await sike($)
  expect(text).toContain('mop : installé')
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
})

test('a link another session made meanwhile is as good as the plugin’s own', async ($, on) => {
  const disk = engine(on)
  disk.isLinkRaced = true

  const text = await sike($)
  expect(text).toContain('mop : installé')
  expect(text).not.toContain('invisible')
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
})

test('Claude Code’s configuration folder is the one CLAUDE_CONFIG_DIR names', async ($, on) => {
  const disk = engine(on, { env: { CLAUDE_CONFIG_DIR: '/home/dev/cfg' } })

  await sike($)
  expect(disk.links.get('/home/dev/cfg/skills/mop')).toBe(`${AGENTS}/mop`)
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
})

test('a leading ~ in CLAUDE_CONFIG_DIR stands for the home folder', async ($, on) => {
  const disk = engine(on, { env: { CLAUDE_CONFIG_DIR: '~/cfg' } })

  expect(await sike($)).toContain('mop : installé')
  expect(disk.links.get('/home/dev/cfg/skills/mop')).toBe(`${AGENTS}/mop`)
  expect(disk.runs.find(run => run.argv[0] === 'ln')?.argv[4]).toBe('/home/dev/cfg/skills/mop')
})

test('on Windows a leading ~ in CLAUDE_CONFIG_DIR stands for USERPROFILE', async ($, on) => {
  const disk = engine(on, { env: { USERPROFILE: String.raw`C:\Users\dev`, OS: 'Windows_NT', SystemRoot: String.raw`C:\Windows`, CLAUDE_CONFIG_DIR: String.raw`~\cfg` } })

  await sike($)
  const run = disk.runs.find(one => one.env?.SIKE_LINK !== undefined)
  expect(run?.env?.SIKE_LINK).toBe(String.raw`C:\Users\dev\cfg\skills\mop`)
  expect(disk.links.get(`${WINDOWS_HOME}/cfg/skills/mop`)).toBe(`${WINDOWS_HOME}/.agents/skills/mop`)
})

for (const configured of ['cfg', '~dev/cfg', './cfg']) {
  test(`a CLAUDE_CONFIG_DIR that is not an absolute path (${configured}) makes the copies but no link, and is told`, async ($, on) => {
    const disk = engine(on, { env: { CLAUDE_CONFIG_DIR: configured } })

    await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
    const text = await sike($)
    expect(disk.toasts).toEqual(['IMSkills : mop, toolsmith : à voir. Détail : /sike'])
    expect(text).toContain(`mop : installé pour les agents, mais invisible de Claude Code : CLAUDE_CONFIG_DIR n’est pas un chemin absolu (${configured})`)
    expect(text).toContain(`toolsmith : installé pour les agents, mais invisible de Claude Code : CLAUDE_CONFIG_DIR n’est pas un chemin absolu (${configured})`)
    expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
    expect(disk.runs.filter(run => run.argv[0] === 'ln' || run.argv[0] === 'mkdir')).toEqual([])
    expect(disk.links.size).toBe(0)

    const removed = await sike($, 'retirer')
    expect(removed).toContain('mop : copie retirée')
    expect(removed).toContain(`liens de Claude Code non cherchés : CLAUDE_CONFIG_DIR n’est pas un chemin absolu (${configured})`)
    expect(filesUnder(disk, `${AGENTS}/mop`)).toEqual([])
  })
}

test('on Windows a CLAUDE_CONFIG_DIR without a drive is not an absolute path', async ($, on) => {
  const disk = engine(on, { env: { USERPROFILE: String.raw`C:\Users\dev`, OS: 'Windows_NT', SystemRoot: String.raw`C:\Windows`, CLAUDE_CONFIG_DIR: String.raw`\cfg` } })

  const text = await sike($)
  expect(text).toContain(String.raw`mop : installé pour les agents, mais invisible de Claude Code : CLAUDE_CONFIG_DIR n’est pas un chemin absolu (\cfg)`)
  expect(disk.runs.filter(run => run.env?.SIKE_LINK !== undefined)).toEqual([])
})

test('off Windows the home folder is HOME before USERPROFILE', async ($, on) => {
  const disk = engine(on, { env: { USERPROFILE: String.raw`C:\Users\dev` } })

  await sike($)
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
  expect([...disk.files.keys()].filter(file => file.startsWith(WINDOWS_HOME))).toEqual([])
})

test('off Windows without HOME the home folder is USERPROFILE', async ($, on) => {
  // A folder under HOME's value, for the paths' keys alone.
  const disk = engine(on, { env: { HOME: '', USERPROFILE: `${HOME}/profile` } })

  await sike($)
  expect(disk.files.has(`${HOME}/profile/.agents/skills/mop/SKILL.md`)).toBe(true)
  expect(disk.files.has(`${AGENTS}/mop/SKILL.md`)).toBe(false)
})

test('without a home folder nothing is installed, and /sike and the start say why, once', async ($, on) => {
  const disk = engine(on, { env: { HOME: '' } })
  const noHome = 'IMSkills : dossier personnel introuvable (ni HOME ni USERPROFILE n’est un chemin absolu), aucun skill installé.'

  for (let start = 0; start < 2; start += 1) {
    await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
    expect(await sike($)).toBe(noHome)
  }
  expect(disk.toasts).toEqual([noHome])
  expect(disk.changes).toEqual([])
})

test('a home folder that is not an absolute path installs nothing', async ($, on) => {
  const disk = engine(on, { env: { HOME: 'home' } })

  expect(await sike($)).toBe('IMSkills : dossier personnel introuvable (ni HOME ni USERPROFILE n’est un chemin absolu), aucun skill installé.')
  expect(disk.changes).toEqual([])
})

test('a folder made at the link’s name just before ln keeps the link, which ln put inside it, from staying', async ($, on) => {
  const disk = engine(on)
  disk.isFolderRaced = true

  const text = await sike($)
  expect(text).toContain(`mop : installé pour les agents, mais invisible de Claude Code : ${CLAUDE}/mop existe déjà`)
  expect(disk.runs.filter(run => run.argv[0] === 'ln').map(run => run.argv[4])).toContain(`${CLAUDE}/mop`)
  expect(disk.dirs.has(`${CLAUDE}/mop`)).toBe(true)
  expect([...disk.links.keys()].filter(link => link.startsWith(`${CLAUDE}/`))).toEqual([])
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
})

test('a link of someone’s inside a folder made at the link’s name is left', async ($, on) => {
  const disk = engine(on, { files: { [`${HOME}/theirs/SKILL.md`]: 'theirs\n' } })
  disk.isFolderRaced = true
  // ln, finding the inner name free, makes it; one leading elsewhere stays.
  disk.links.set(`${CLAUDE}/toolsmith/toolsmith`, `${HOME}/theirs`)

  const text = await sike($)
  expect(text).toContain(`toolsmith : installé pour les agents, mais invisible de Claude Code : ${CLAUDE}/toolsmith existe déjà`)
  expect(disk.links.get(`${CLAUDE}/toolsmith/toolsmith`)).toBe(`${HOME}/theirs`)
})

test('on Windows the link is a junction, its paths handed to PowerShell in the environment', async ($, on) => {
  const home = String.raw`C:\Users\dev`
  const disk = engine(on, { env: { USERPROFILE: home, OS: 'Windows_NT', SystemRoot: String.raw`C:\Windows` } })

  await sike($)
  const run = disk.runs.find(one => one.argv[0] === String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`)
  expect(run?.env).toEqual({ SIKE_LINK: String.raw`C:\Users\dev\.claude\skills\mop`, SIKE_TARGET: String.raw`C:\Users\dev\.agents\skills\mop` })
  expect(run?.argv.slice(1, 4)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
  expect(decodeCommand(run?.argv[4] ?? '')).toBe(WINDOWS_LINK)
  expect(disk.links.get(`${WINDOWS_HOME}/.claude/skills/mop`)).toBe(`${WINDOWS_HOME}/.agents/skills/mop`)
})

test('on Windows the versions are asked from the system’s folder, not the project', async ($, on) => {
  const disk = engine(on, { env: { USERPROFILE: String.raw`C:\Users\dev`, OS: 'Windows_NT', SystemRoot: String.raw`C:\Windows` } })

  await sike($)
  expect(disk.runs.filter(run => run.argv[1] === '--version').map(run => run.cwd)).toEqual([String.raw`C:\Windows`, String.raw`C:\Windows`])
})

test('« /sike retirer » removes the plugin’s links and copies, and nothing of anyone else’s', async ($, on) => {
  const disk = engine(on, { files: { [`${AGENTS}/toolsmith/SKILL.md`]: 'my own toolsmith\n' } })
  await sike($)

  const text = await sike($, 'retirer')
  expect(text).toContain('mop : lien retiré, copie retirée')
  expect(text).toContain('toolsmith : rien à retirer')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
  expect(filesUnder(disk, `${AGENTS}/mop`)).toEqual([])
  expect(disk.dirs.has(`${AGENTS}/mop`)).toBe(false)
  expect(disk.files.get(`${AGENTS}/toolsmith/SKILL.md`)).toBe('my own toolsmith\n')
})

// A skill the plugin installed, gone from the library since; a folder of the
// user's, linked by the user; a marker naming another skill than its folder.
function orphans(): EngineOptions {
  return {
    files: {
      [`${AGENTS}/old/SKILL.md`]: 'old\n',
      [`${AGENTS}/old/${MARKER_FILE}`]: markerOf('old'),
      [`${AGENTS}/mine/SKILL.md`]: 'mine\n',
      [`${AGENTS}/fake/SKILL.md`]: 'fake\n',
      [`${AGENTS}/fake/${MARKER_FILE}`]: markerOf('other'),
    },
    links: { [`${CLAUDE}/old`]: `${AGENTS}/old`, [`${CLAUDE}/mine`]: `${AGENTS}/mine` },
  }
}

function expectOthersKept(disk: Disk): void {
  expect(disk.files.get(`${AGENTS}/mine/SKILL.md`)).toBe('mine\n')
  expect(disk.links.get(`${CLAUDE}/mine`)).toBe(`${AGENTS}/mine`)
  expect(disk.files.get(`${AGENTS}/fake/SKILL.md`)).toBe('fake\n')
}

test('a skill the library no longer holds is removed with its link, and toasted', async ($, on) => {
  const disk = engine(on, orphans())

  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  const text = await sike($)
  expect(disk.toasts).toEqual(['IMSkills : mop installé ; toolsmith installé ; old retiré. Détail : /sike'])
  expect(text).not.toContain('old')
  expect(filesUnder(disk, `${AGENTS}/old`)).toEqual([])
  expect(disk.links.has(`${CLAUDE}/old`)).toBe(false)
  expectOthersKept(disk)
})

test('« /sike retirer » removes the skills the library no longer holds too', async ($, on) => {
  const disk = engine(on, orphans())

  const text = await sike($, 'retirer')
  expect(text).toContain('old : lien retiré, copie retirée')
  expect(text).not.toContain('mine')
  expect(text).not.toContain('fake')
  expect(filesUnder(disk, `${AGENTS}/old`)).toEqual([])
  expectOthersKept(disk)
})

test('a skill turned off in /config is neither checked nor installed', { options: { mop: false } }, async ($, on) => {
  const disk = engine(on, { versions: { node: 'v24.11.0' } })

  const text = await sike($)
  expect(text).toContain('mop : écarté (/config)')
  expect(text).toContain('toolsmith : installé')
  expect(disk.files.has(`${AGENTS}/mop/SKILL.md`)).toBe(false)
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
  // git, which mop alone needs, is never asked.
  expect(disk.runs.filter(run => run.argv[0] === 'git')).toEqual([])
})

test('turning a skill off removes the plugin’s copy and link, and is toasted', { options: { mop: false } }, async ($, on) => {
  const disk = engine(on, {
    files: { [`${AGENTS}/mop/SKILL.md`]: MOP_MD, [`${AGENTS}/mop/${MARKER_FILE}`]: markerOf('mop') },
    links: { [`${CLAUDE}/mop`]: `${AGENTS}/mop` },
  })

  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  const text = await sike($)
  expect(disk.toasts).toEqual(['IMSkills : mop retiré ; toolsmith installé. Détail : /sike'])
  expect(text).toContain('mop : écarté (/config)')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
  expect(filesUnder(disk, `${AGENTS}/mop`)).toEqual([])
})

test('a skill turned off leaves a folder of that name the plugin did not write, and its link', { options: { mop: false } }, async ($, on) => {
  const disk = engine(on, { files: { [`${AGENTS}/mop/SKILL.md`]: 'my own mop\n' }, links: { [`${CLAUDE}/mop`]: `${AGENTS}/mop` } })

  const text = await sike($)
  expect(text).toContain('mop : écarté (/config)')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe('my own mop\n')
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
})

test('the session’s start installs and toasts once; the same problem is not told again', async ($, on) => {
  const disk = engine(on, { versions: { node: 'v24.11.0' } })

  // The start does not wait for the installation: the command's run, queued
  // after it, does.
  const startAndSettle = async () => {
    await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
    await sike($)
  }

  await startAndSettle()
  expect(disk.toasts).toEqual(['IMSkills : toolsmith installé ; mop : à voir. Détail : /sike'])

  await startAndSettle()
  expect(disk.toasts).toHaveLength(1)
})

test('a command the engine refuses to register is logged, and the installation still runs', async ($, on) => {
  const disk = engine(on, { isRegisterRefused: true })

  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await sike($)
  expect(disk.toasts).toEqual(['IMSkills : mop installé ; toolsmith installé. Détail : /sike'])
  expect(disk.logs.some(line => line.startsWith('sike : commande /sike non enregistrée'))).toBe(true)
  expect(disk.logs.some(line => line.includes('installation échouée'))).toBe(false)
})

test('a removal cut short by a file held open leaves the copy marked, and the next one ends it', async ($, on) => {
  const disk = engine(on)
  await sike($)
  disk.failingRemovals.add(`${AGENTS}/mop/scripts/inventory.mjs`)

  expect(await sike($, 'retirer')).toContain('mop : échec')
  // The marker, listed first, is removed last: the copy is still the plugin's.
  expect(disk.files.has(`${AGENTS}/mop/${MARKER_FILE}`)).toBe(true)

  disk.failingRemovals.clear()
  expect(await sike($, 'retirer')).toContain('mop : copie retirée')
  expect(filesUnder(disk, `${AGENTS}/mop`)).toEqual([])
})

test('each marker and each SKILL.md is written through a draft of its own, another session’s draft left alone', async ($, on) => {
  const disk = engine(on)
  await sike($)
  // Another session's draft under way, under the name a fixed draft would take.
  const rival = `${AGENTS}/mop/${MARKER_FILE}.tmp`
  disk.files.set(rival, 'another session’s draft')
  disk.files.set('library/mop/scripts/apply.mjs', 'console.log(2)\n')

  expect(await sike($)).toContain('mop : mis à jour')
  expect(disk.files.get(rival)).toBe('another session’s draft')
  const drafts = disk.changes.filter(path => path.includes(`/${MARKER_FILE}.`) && path !== rival)
  // Two markers and one SKILL.md for each copy written: mop and toolsmith, then mop again.
  expect(drafts).toHaveLength(9)
  expect(new Set(drafts).size).toBe(drafts.length)
})

test('a draft a killed session left is taken away once old, by its name’s time; a recent one and one without a time stay', async ($, on) => {
  const disk = engine(on)
  await sike($)
  const id = '0f0e0d0c-1111-4222-8333-444455556666'
  // the drafts the run made carried the time, in the form the sweep reads
  const made = disk.changes.filter(path => path.includes(`/${MARKER_FILE}.`))
  expect(made.length).toBeGreaterThan(0)
  for (const path of made) expect(path).toMatch(new RegExp(`/\\.sike\\.json\\.${NOW_MS}\\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.tmp$`))
  const old = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_001}.${id}.tmp`
  const recent = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_000}.${id}.tmp`
  const ahead = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS + 86_400_000}.${id}.tmp`
  const nameless = `${AGENTS}/mop/${MARKER_FILE}.${id}.tmp`
  const odd = `${AGENTS}/mop/${MARKER_FILE}.0.notes.tmp`
  const short = `${AGENTS}/mop/${MARKER_FILE}.0.abc.tmp`
  for (const draft of [old, recent, ahead, nameless, odd, short]) disk.files.set(draft, '---\nname: mop\n')
  // a link under an old draft's name is no draft
  const linked = `${AGENTS}/mop/${MARKER_FILE}.0.${id}.tmp`
  disk.files.set(`${HOME}/elsewhere.txt`, 'someone’s')
  disk.links.set(linked, `${HOME}/elsewhere.txt`)

  // an unchanged copy is swept too
  expect(await sike($)).toContain('mop : à jour')
  expect(disk.files.has(old)).toBe(false)
  for (const kept of [recent, ahead, nameless, odd, short]) expect(disk.files.has(kept)).toBe(true)
  expect(disk.links.has(linked)).toBe(true)
  expect(disk.files.get(`${HOME}/elsewhere.txt`)).toBe('someone’s')
})

test('a clock that does not answer takes no draft away', async ($, on) => {
  const options: Parameters<typeof engine>[1] = {}
  const disk = engine(on, options)
  await sike($)
  const old = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_001}.0f0e0d0c-1111-4222-8333-444455556666.tmp`
  disk.files.set(old, 'x')
  options.isClockDown = true
  expect(await sike($)).toContain('mop : à jour')
  expect(disk.files.has(old)).toBe(true)
})

test('a folder holding nothing but old drafts is a first copy killed before its marker: the skill is installed there', async ($, on) => {
  const id = '0f0e0d0c-1111-4222-8333-444455556666'
  const old = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_001}.${id}.tmp`
  const disk = engine(on, { files: { [old]: '{"owner":' } })
  expect(await sike($)).toContain('mop : installé')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
  // the marker there, the next run takes the draft away
  await sike($)
  expect(disk.files.has(old)).toBe(false)
})

test('a folder holding a recent draft, or anything beside an old one, stays someone else’s', async ($, on) => {
  const id = '0f0e0d0c-1111-4222-8333-444455556666'
  const old = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_001}.${id}.tmp`
  const recent = `${AGENTS}/toolsmith/${MARKER_FILE}.${NOW_MS - 60_000}.${id}.tmp`
  const disk = engine(on, { files: { [old]: 'x', [`${AGENTS}/mop/notes.txt`]: 'mine', [recent]: 'x' } })
  const text = await sike($)
  expect(text).toContain('mop : non installé')
  expect(text).toContain('toolsmith : non installé')
  expect(disk.files.get(`${AGENTS}/mop/notes.txt`)).toBe('mine')
  expect(disk.files.has(old)).toBe(true)
  expect(disk.files.has(recent)).toBe(true)
})

test('an empty folder of the skill’s name is a first copy killed before its first file: the skill is installed there', async ($, on) => {
  const disk = engine(on, { dirs: [`${AGENTS}/mop`] })
  expect(await sike($)).toContain('mop : installé')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
})

test('« /sike retirer » removes what a first copy cut short left, and no folder holding anything else', async ($, on) => {
  const id = '0f0e0d0c-1111-4222-8333-444455556666'
  const old = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_001}.${id}.tmp`
  // a folder of a name the library does not hold is the plugin's by its marker alone
  const elsewhere = `${AGENTS}/other/${MARKER_FILE}.${NOW_MS - 3_600_001}.${id}.tmp`
  const disk = engine(on, { files: { [old]: 'x', [elsewhere]: 'x' }, dirs: [`${AGENTS}/toolsmith`, `${AGENTS}/empty`] })
  const text = await sike($, 'retirer')
  expect(text).toContain('mop : reste d’une copie interrompue retiré')
  expect(text).toContain('toolsmith : reste d’une copie interrompue retiré')
  expect(disk.files.has(old)).toBe(false)
  for (const skill of ['mop', 'toolsmith']) expect(disk.dirs.has(`${AGENTS}/${skill}`)).toBe(false)
  expect(disk.files.has(elsewhere)).toBe(true)
  expect(disk.dirs.has(`${AGENTS}/empty`)).toBe(true)

  // a recent draft, or anything beside an old one, is not such a rest
  const recent = `${AGENTS}/toolsmith/${MARKER_FILE}.${NOW_MS - 60_000}.${id}.tmp`
  for (const [path, content] of [[old, 'x'], [`${AGENTS}/mop/notes.txt`, 'mine'], [recent, 'x']] as const) disk.files.set(path, content)
  const kept = await sike($, 'retirer')
  expect(kept).toContain('mop : rien à retirer')
  expect(kept).toContain('toolsmith : rien à retirer')
  for (const path of [old, `${AGENTS}/mop/notes.txt`, recent]) expect(disk.files.has(path)).toBe(true)
})

test('« /sike retirer » removes the link to a copy emptied by hand with its folder', async ($, on) => {
  const disk = engine(on, { dirs: [`${AGENTS}/mop`], links: { [`${CLAUDE}/mop`]: `${AGENTS}/mop` } })
  expect(await sike($, 'retirer')).toContain('mop : lien retiré, reste d’une copie interrompue retiré')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
  expect(disk.dirs.has(`${AGENTS}/mop`)).toBe(false)
})

test('a rest that cannot be removed is told each time, its link left; one that changed meanwhile is nothing to remove', async ($, on) => {
  const old = `${AGENTS}/mop/${MARKER_FILE}.${NOW_MS - 3_600_001}.0f0e0d0c-1111-4222-8333-444455556666.tmp`
  const disk = engine(on, { files: { [old]: 'x' }, links: { [`${CLAUDE}/mop`]: `${AGENTS}/mop` } })
  disk.failingRemovals.add(old)
  for (const _ of [1, 2]) expect(await sike($, 'retirer')).toContain('mop : échec')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(true)
  // the draft held, and a file come since: the folder is someone's now
  disk.files.set(`${AGENTS}/mop/notes.txt`, 'mine')
  expect(await sike($, 'retirer')).toContain('mop : rien à retirer')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(true)
})

test('Claude Code’s skills folder linked to the agents’ own makes each copy linked already', async ($, on) => {
  const disk = engine(on, { dirs: [AGENTS], links: { [CLAUDE]: AGENTS } })

  const text = await sike($)
  expect(text).toContain('mop : installé')
  expect(text).not.toContain('invisible')
  expect(disk.runs.filter(run => run.argv[0] === 'ln')).toEqual([])
  // Only a link of its own is removed: the folder's link stays.
  expect(await sike($, 'retirer')).toContain('mop : copie retirée')
  expect(disk.links.get(CLAUDE)).toBe(AGENTS)
})

test('« /sike retirer » takes its turn: a /sike sent meanwhile waits for it', async ($, on) => {
  const disk = engine(on)
  await sike($)

  const [removed, installed] = await Promise.all([sike($, 'retirer'), sike($)])
  expect(removed).toContain('mop : lien retiré, copie retirée')
  expect(installed).toContain('mop : installé')
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe(MOP_MD)
  expect(disk.links.get(`${CLAUDE}/mop`)).toBe(`${AGENTS}/mop`)
})

test('a folder inside the copy replaced by a link is never written or removed through', async ($, on) => {
  const elsewhere = `${HOME}/elsewhere`
  const disk = engine(on, {
    files: {
      [`${AGENTS}/mop/SKILL.md`]: MOP_MD,
      [`${AGENTS}/mop/${MARKER_FILE}`]: markerOf('mop', ['SKILL.md', 'scripts/inventory.mjs', 'scripts/gone.mjs']),
      [`${elsewhere}/inventory.mjs`]: 'theirs\n',
      [`${elsewhere}/gone.mjs`]: 'theirs too\n',
    },
    links: { [`${AGENTS}/mop/scripts`]: elsewhere },
  })

  const text = await sike($)
  expect(text).toContain(`mop : non installé, un dossier du même nom existe déjà (${AGENTS}/mop)`)
  expect(disk.changes.filter(path => path.startsWith(elsewhere) || path.startsWith(`${AGENTS}/mop/`))).toEqual([])
  expect(disk.files.get(`${elsewhere}/inventory.mjs`)).toBe('theirs\n')
  expect(disk.files.get(`${elsewhere}/gone.mjs`)).toBe('theirs too\n')
})

test('a stat refused for a reason other than a missing path fails the skill, nothing made', async ($, on) => {
  const disk = engine(on)
  disk.refusedStats.add(`${CLAUDE}/mop`)

  const text = await sike($)
  expect(text).toContain('mop : échec')
  expect(disk.links.has(`${CLAUDE}/mop`)).toBe(false)
  expect(text).toContain('toolsmith : installé')
})

test('a marker that is a link is never followed: the folder is someone else’s', async ($, on) => {
  const elsewhere = `${HOME}/elsewhere`
  const disk = engine(on, {
    files: { [`${AGENTS}/mop/SKILL.md`]: 'my own mop\n', [`${elsewhere}/marker.json`]: markerOf('mop') },
    links: { [`${AGENTS}/mop/${MARKER_FILE}`]: `${elsewhere}/marker.json` },
  })

  const text = await sike($)
  expect(text).toContain(`mop : non installé, un dossier du même nom existe déjà (${AGENTS}/mop)`)
  expect(disk.files.get(`${elsewhere}/marker.json`)).toBe(markerOf('mop'))
  expect(disk.files.get(`${AGENTS}/mop/SKILL.md`)).toBe('my own mop\n')
  expect(disk.changes.filter(path => path.startsWith(elsewhere) || path.startsWith(`${AGENTS}/mop/`))).toEqual([])
})

test('the skills turned off are read from their /config fields, hyphens restored', () => {
  expect([...excludedOf({ sanitize_deps: false, mop: true, toolsmith: false })]).toEqual(['sanitize-deps', 'toolsmith'])
})
