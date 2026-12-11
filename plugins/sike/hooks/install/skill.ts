// The pure logic of the installation, without `$`: a skill's frontmatter and
// prerequisites, the versions the system's tools give, the marker an
// installed copy carries, what an update writes and removes, and the report.
// The structure tests (../../tests/skills.test.mjs) read the library with
// these same functions, Node stripping the types.

// A skill's name: what its folder is called, in the library and once
// installed; also the only names the installation ever removes under.
export const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

// A skill's field in the manifest's `userConfig`: its name with hyphens as
// underscores, since a field's key may not hold a hyphen. A skill name holds
// no underscore, so a key leads back to one name alone.
export function optionKey(skill: string): string {
  return skill.replaceAll('-', '_')
}

export function skillOfOption(key: string): string {
  return key.replaceAll('_', '-')
}

// The file in each installed copy that says the plugin wrote it, and what.
export const MARKER_FILE = '.sike.json'

// The plugin a marker names: a copy without it is never touched.
export const OWNER = 'sike'

// The fields of the frontmatter the installation reads: the top-level
// scalars, and `metadata`'s, as the Agent Skills format nests them.
type Frontmatter = {
  fields: Record<string, string>
  metadata: Record<string, string>
}

// The frontmatter of a SKILL.md: between its first two `---` lines, the
// `key: value` lines, quotes taken off, and the indented ones under
// `metadata:`. Undefined when the file opens with no frontmatter. Only what
// the skills of this plugin use is read: no list, no multi-line value.
export function parseFrontmatter(text: string): Frontmatter | undefined {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/)
  if (lines[0] !== '---') return undefined
  const end = lines.indexOf('---', 1)
  if (end === -1) return undefined
  const fields: Record<string, string> = {}
  const metadata: Record<string, string> = {}
  let inMetadata = false
  for (const line of lines.slice(1, end)) {
    const nested = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (nested !== null && inMetadata) {
      metadata[nested[1] ?? ''] = unquote(nested[2] ?? '')
      continue
    }
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (top === null) continue
    const key = top[1] ?? ''
    const value = top[2] ?? ''
    inMetadata = key === 'metadata' && value === ''
    if (!inMetadata) fields[key] = unquote(value)
  }

  return { fields, metadata }
}

function unquote(value: string): string {
  const trimmed = value.trim()
  const quoted = /^"(.*)"$/.exec(trimmed) ?? /^'(.*)'$/.exec(trimmed)
  return quoted === null ? trimmed : (quoted[1] ?? '')
}

// A prerequisite: a command found on the `PATH`, at a version at least.
export type Requirement = { command: string; minimum: number[] | undefined }

// `metadata.requires`: commands separated by spaces or commas, each with an
// optional `>=` version (`node>=18 git>=2.38`). Undefined when a word reads
// otherwise, so that a typo is caught by the tests rather than ignored.
export function parseRequires(value: string | undefined): Requirement[] | undefined {
  if (value === undefined || value.trim() === '') return []
  const requirements: Requirement[] = []
  for (const word of value.split(/[\s,]+/).filter(part => part !== '')) {
    const match = /^([a-z0-9][a-z0-9._-]*)(?:>=(\d+(?:\.\d+)*))?$/.exec(word)
    if (match === null) return undefined
    requirements.push({ command: match[1] ?? '', minimum: match[2] === undefined ? undefined : versionParts(match[2]) })
  }

  return requirements
}

function versionParts(text: string): number[] {
  return text.split('.').map(Number)
}

// The version a tool's `--version` printed: its first `x.y` or `x.y.z`
// (`v24.11.0`, `git version 2.47.1.windows.1`). Undefined when none.
export function versionOf(output: string): number[] | undefined {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output)
  if (match === null) return undefined

  return [match[1], match[2], match[3]].filter(part => part !== undefined).map(Number)
}

// Whether `version` is at least `minimum`, part by part, a missing part 0.
export function isAtLeast(version: readonly number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < Math.max(version.length, minimum.length); index += 1) {
    const have = version[index] ?? 0
    const need = minimum[index] ?? 0
    if (have !== need) return have > need
  }

  return true
}

// A requirement as the report spells it: `node ≥ 18`.
export function requirementText(requirement: Requirement): string {
  return requirement.minimum === undefined ? requirement.command : `${requirement.command} ≥ ${requirement.minimum.join('.')}`
}

// What a marker holds: who wrote the copy, the files it wrote (paths from
// the skill's folder, `/` between parts) and a digest of the library's files
// it was written from. An empty digest marks a copy being written, or cut
// short: the next run writes it whole.
export type Marker = { owner: typeof OWNER; skill: string; digest: string; files: string[] }

// The marker of the copy of skill `name`, read back. Undefined when the text
// is not one the plugin wrote for that skill: the copy is then someone else's.
export function parseMarker(text: string, name: string): Marker | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null) return undefined
    const { owner, skill, digest, files } = value as Record<string, unknown>
    const isMarker =
      owner === OWNER &&
      skill === name &&
      typeof digest === 'string' &&
      Array.isArray(files) &&
      files.every(file => typeof file === 'string')
    return isMarker ? { owner, skill: name, digest, files: files as string[] } : undefined
  } catch {
    return undefined
  }
}

export function markerText(marker: Marker): string {
  return `${JSON.stringify(marker, null, 2)}\n`
}

// The files a copy under way may leave, as the marker written before it lists
// them: the previous copy's and the new one's, so that a run cut short leaves
// none the next run does not know of.
export function pendingFiles(previous: readonly string[], current: readonly string[]): string[] {
  return [...new Set([...previous, ...current])].sort()
}

// A file as the digest sees it: its path from the skill's folder, its size
// and modification time, which `$.fs.list` gives without reading the file.
export type FileStamp = { path: string; size: number; mtimeMs: number }

// What the digest is taken of: each file's path, size and time, in the order
// given (by path).
export function fingerprint(files: readonly FileStamp[]): string {
  return files.map(file => `${file.path}\0${file.size}\0${file.mtimeMs}`).join('\n')
}

// The files an update leaves behind and removes: those the previous copy
// wrote that the new one no longer holds. Only relative paths inside the
// skill's folder, never `..`, never the marker itself.
export function staleFiles(previous: readonly string[], current: readonly string[]): string[] {
  const kept = new Set(current)
  return previous.filter(file => !kept.has(file) && isInsidePath(file) && file !== MARKER_FILE)
}

// Whether a relative path stays inside its folder: no absolute path, no
// drive, no `..` part, no empty part.
export function isInsidePath(file: string): boolean {
  if (file === '' || /^[\\/]/.test(file) || /^[A-Za-z]:/.test(file)) return false
  return file.split(/[\\/]/).every(part => part !== '' && part !== '.' && part !== '..')
}

// A path under `base`, with the separator `base` uses: a Windows home makes
// Windows paths, which PowerShell and a junction take as they are.
export function joinPath(base: string, ...parts: string[]): string {
  const separator = base.includes('\\') ? '\\' : '/'
  const tail = parts.flatMap(part => part.split(/[\\/]/)).filter(part => part !== '')
  return [base.replace(/[\\/]+$/, ''), ...tail].join(separator)
}

// The folder holding `path`, with the separator it uses; a trailing one
// ignored.
export function parentOf(path: string): string {
  return path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '')
}

// Whether two real paths are the same, case aside on Windows.
export function isSamePath(a: string, b: string, isWindows: boolean): boolean {
  const clean = (path: string) => path.replace(/[\\/]+/g, '/').replace(/\/$/, '')
  return isWindows ? clean(a).toLowerCase() === clean(b).toLowerCase() : clean(a) === clean(b)
}

// What became of a skill at the session's start.
export type Outcome =
  | { skill: string; status: 'installed' | 'updated' | 'unchanged' }
  // Turned off in /config: nothing of the plugin's is left in place, its copy
  // and link removed at this run (`removed`) or already gone (`excluded`).
  | { skill: string; status: 'excluded' | 'removed' }
  // Gone from the library (dropped or renamed by an update of the plugin):
  // the copy and link the plugin made for it are removed.
  | { skill: string; status: 'dropped' }
  // A prerequisite missing or too old: the skill is not installed.
  | { skill: string; status: 'requirement'; missing: string[] }
  // A folder of the same name the plugin did not write: left alone.
  | { skill: string; status: 'conflict'; path: string }
  // The copy is installed, but `~/.claude/skills` holds another folder or
  // link of that name: Claude Code does not see this copy.
  | { skill: string; status: 'linkConflict'; path: string }
  // The copy is installed, but no link is made: `reason` says why (a
  // `CLAUDE_CONFIG_DIR` that is not an absolute path).
  | { skill: string; status: 'unlinked'; reason: string }
  // The library's SKILL.md cannot be read as a skill.
  | { skill: string; status: 'invalid'; reason: string }
  | { skill: string; status: 'failed'; reason: string }

// One line per skill, for the `/sike` command.
export function outcomeLine(outcome: Outcome): string {
  switch (outcome.status) {
    case 'installed':
      return `${outcome.skill} : installé`
    case 'updated':
      return `${outcome.skill} : mis à jour`
    case 'unchanged':
      return `${outcome.skill} : à jour`
    case 'excluded':
      return `${outcome.skill} : écarté (/config)`
    case 'removed':
      return `${outcome.skill} : écarté (/config), copie et lien retirés`
    case 'dropped':
      return `${outcome.skill} : retiré, absent de la bibliothèque`
    case 'requirement':
      return `${outcome.skill} : non installé, prérequis manquant (${outcome.missing.join(', ')})`
    case 'conflict':
      return `${outcome.skill} : non installé, un dossier du même nom existe déjà (${outcome.path})`
    case 'linkConflict':
      return `${outcome.skill} : installé pour les agents, mais invisible de Claude Code : ${outcome.path} existe déjà`
    case 'unlinked':
      return `${outcome.skill} : installé pour les agents, mais invisible de Claude Code : ${outcome.reason}`
    case 'invalid':
      return `${outcome.skill} : ignoré, ${outcome.reason}`
    case 'failed':
      return `${outcome.skill} : échec, ${outcome.reason}`
  }
}

// The toast at the session's start: what changed and what went wrong, in
// one line; undefined when there is nothing to say.
export function summary(outcomes: readonly Outcome[]): string | undefined {
  const parts: string[] = []
  for (const outcome of outcomes) {
    if (outcome.status === 'installed') parts.push(`${outcome.skill} installé`)
    if (outcome.status === 'updated') parts.push(`${outcome.skill} mis à jour`)
    if (outcome.status === 'removed' || outcome.status === 'dropped') parts.push(`${outcome.skill} retiré`)
  }
  const problems = outcomes.filter(isProblem).map(outcome => outcome.skill)
  if (problems.length > 0) parts.push(`${problems.join(', ')} : à voir`)
  if (parts.length === 0) return undefined

  return `IMSkills : ${parts.join(' ; ')}. Détail : /sike`
}

// The problems of a run, as a key the store keeps: the same problems at the
// next start are not told again.
export function problemKey(outcomes: readonly Outcome[]): string {
  return outcomes.filter(isProblem).map(outcomeLine).sort().join('\n')
}

// Whether an outcome is a problem: anything but a copy in place or a skill
// turned off.
export function isProblem(outcome: Outcome): boolean {
  return !['installed', 'updated', 'unchanged', 'excluded', 'removed', 'dropped'].includes(outcome.status)
}
