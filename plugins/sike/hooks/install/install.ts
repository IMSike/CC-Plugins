import type { EngineInterface, FsStat, On } from 'claude-code'

import { configFolder, errorText, homeFolder, isAbsolutePath, isWindows, systemFolder } from '../shared/system'
import {
  fingerprint,
  isAtLeast,
  isProblem,
  isSamePath,
  joinPath,
  MARKER_FILE,
  markerText,
  OWNER,
  outcomeLine,
  parseFrontmatter,
  parseMarker,
  parseRequires,
  pendingFiles,
  problemKey,
  requirementText,
  SKILL_NAME,
  skillOfOption,
  staleFiles,
  summary,
} from './skill'
import type { FileStamp, Marker, Outcome, Requirement } from './skill'
import { makeLink, probeVersion } from './system-ops'

// The installation: the skills of the plugin's library are copied, at each
// session's start, into `~/.agents/skills/<skill>` (read by Codex, Cursor,
// Copilot and other agents), and linked from Claude Code's own skills folder
// (`~/.claude/skills/<skill>`, or under `CLAUDE_CONFIG_DIR`). The library is
// not the plugin's `skills/` folder: Claude Code would otherwise list each
// skill twice, once under the plugin's name. A copy carries a marker naming
// its skill, written before its files; a folder of the same name without it
// (unless it is empty or holds nothing but old drafts: what a first copy cut
// short leaves), or a link standing in the copy's place, is someone else's
// and never touched. A skill whose prerequisites (`metadata.requires` in its SKILL.md)
// are missing is not installed: the check costs no token, the skill itself
// does not check again (ADR 0013). A skill turned off in /config (its
// boolean field in the manifest's `userConfig`, named after it) is not
// installed, and the copy and link the plugin made for it are removed; so
// are those of a skill the library no longer holds.

const COMMAND = 'sike'
const LIBRARY = 'library'
// The key the store keeps the last problems told under.
const PROBLEMS_KEY = 'problems'
// The drafts of a copy, `.sike.json.<time>.<unique>.tmp` at its top: the
// marker and SKILL.md are each written under one, then renamed in one step.
// Neither is ever found half written, and two sessions writing the same copy
// at once never rename each other's draft.
const DRAFT_PREFIX = `${MARKER_FILE}.`
// A draft's name carries the time it was made, in milliseconds: its file's
// date is no measure, `$.fs.copy` keeping the source's.
const DRAFT_NAME = /^\.sike\.json\.(\d+)\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/
// The age past which a draft is one a session killed mid-write left: a write
// takes far less, and a draft still under way must not be taken away.
const DRAFT_MAX_AGE_MS = 3_600_000

// What a run tells when the home folder cannot be read: nothing is copied.
const NO_HOME = 'IMSkills : dossier personnel introuvable (ni HOME ni USERPROFILE n’est un chemin absolu), aucun skill installé.'

// The folders a run works in; `cwd` the one the system's tools run in, not
// the session's project (the system's folder on Windows, the home folder
// elsewhere). `claude` is Claude Code's skills folder, undefined when it
// cannot be placed, `unlinked` then saying why: the copies are made, no link.
type Places = { library: string; agents: string; claude: string | undefined; unlinked: string; isWindows: boolean; cwd: string }

// A file of a skill, in the library or a copy: its path from the skill's
// folder, `/` between parts, its size and time, and its full path.
type SkillFile = FileStamp & { source: string }

// What stands in a copy's place: nothing, what a first copy cut short leaves
// (a folder empty or holding old drafts alone, named here), the plugin's
// copy with its marker, or anything else (a folder without the marker, a
// link, a file).
type CopyState = { kind: 'absent' } | { kind: 'leftover'; drafts: string[] } | { kind: 'own'; marker: Marker } | { kind: 'foreign' }

// The skills turned off in /config.
type Excluded = ReadonlySet<string>

// The versions of the commands the skills require, each asked once per run.
type Versions = Map<string, Promise<number[] | undefined>>

// The installation's run under way: the command and the session's start
// never run two at once. Its outcomes, undefined when the home folder cannot
// be read.
let running: Promise<Outcome[] | undefined> = Promise.resolve([])

// The skills whose `userConfig` field is false (the field of sanitize-deps
// is sanitize_deps); a skill without a field is installed.
export function excludedOf(options: Readonly<Record<string, unknown>>): Excluded {
  return new Set(Object.keys(options).filter(key => options[key] === false).map(skillOfOption))
}

export function registerInstall(on: On, excluded: Excluded): void {
  on('command.run', { command: COMMAND }, async ($, e) => {
    const isRemoval = /^\s*(retirer|remove)\s*$/i.test(e.args)
    if (isRemoval) return { text: await removeAll($) }
    const outcomes = await install($, excluded)
    if (outcomes === undefined) return { text: NO_HOME }
    const lines = outcomes.length === 0 ? ['Aucun skill dans la bibliothèque.'] : outcomes.map(outcomeLine)
    return { text: ['IMSkills, skills installés pour tous les agents :', ...lines.map(line => `  ${line}`)].join('\n') }
  }).catch(($, e, next) => ({ text: `IMSkills : échec (${errorText(next.error)})` }))
}

// At the session's start: the installation, queued at once, whose news is
// told in a toast when something changed or a new problem came up; the
// command meanwhile. Both are waited for: a command not registered is
// logged, an installation that failed rejects.
export async function startInstall($: EngineInterface, excluded: Excluded): Promise<void> {
  const [ran, registered] = await Promise.allSettled([
    install($, excluded, true),
    $.command.register({
      name: COMMAND,
      description: 'IMSkills : état des skills installés pour tous les agents ; « /sike retirer » les enlève',
      argumentHint: '[retirer]',
    }),
  ])
  if (registered.status === 'rejected') $.ui.log(`sike : commande /${COMMAND} non enregistrée (${errorText(registered.reason)})`, { to: 'debug' })
  if (ran.status === 'rejected') throw ran.reason
}

// The toast: the installs and updates, and the problems the store does not
// already hold, so that the same problem is told once; a home folder that
// cannot be read is such a problem.
async function tell($: EngineInterface, outcomes: readonly Outcome[] | undefined): Promise<void> {
  const problems = outcomes === undefined ? NO_HOME : problemKey(outcomes)
  const told = await $.store.get(PROBLEMS_KEY).catch(() => undefined)
  const hasChanged = outcomes?.some(outcome => ['installed', 'updated', 'removed', 'dropped'].includes(outcome.status)) ?? false
  const hasNewProblems = problems !== '' && problems !== told
  if (problems !== told) await $.store.set(PROBLEMS_KEY, problems).catch(() => undefined)
  const text =
    outcomes === undefined ? NO_HOME : summary(hasNewProblems ? outcomes : outcomes.filter(outcome => !isProblem(outcome)))
  if (text !== undefined && (hasChanged || hasNewProblems)) $.ui.toast(text, { timeoutMs: 8000 })
}

// Installs every skill of the library, one after the other, then tells
// the news when `isTold`; a run starts once the one before has ended.
function install($: EngineInterface, excluded: Excluded, isTold = false): Promise<Outcome[] | undefined> {
  const run = running.then(async () => {
    const outcomes = await installAll($, excluded)
    if (isTold) await tell($, outcomes).catch(() => undefined)
    return outcomes
  })
  running = run.catch(() => [])
  return run
}

async function installAll($: EngineInterface, excluded: Excluded): Promise<Outcome[] | undefined> {
  const places = await placesOf($)
  if (places === undefined) return undefined
  const names = (await $.fs.list(places.library)).filter(entry => entry.kind === 'dir').map(entry => entry.name).sort()
  const versions: Versions = new Map()
  const outcomes: Outcome[] = []
  for (const name of names) {
    const run = excluded.has(name) ? excludeSkill($, places, name) : installSkill($, places, name, versions)
    outcomes.push(await run.catch((error: unknown) => failed(name, error)))
  }
  for (const name of await orphansOf($, places, names)) {
    // A folder that changed since the scan had nothing removed, and is told as nothing.
    const outcome = await removeOwn($, places, name).then(parts => (parts.length > 0 ? ({ skill: name, status: 'dropped' } as const) : undefined), (error: unknown) => failed(name, error))
    if (outcome !== undefined) outcomes.push(outcome)
  }

  return outcomes
}

function failed(skill: string, error: unknown): Outcome {
  return { skill, status: 'failed', reason: errorText(error) }
}

// The folders, from the home folder and the plugin's own; undefined when
// the home folder cannot be read or is not an absolute path (it would be
// read from the session's folder). A `CLAUDE_CONFIG_DIR` that is not an
// absolute path, its `~` replaced, places no link: the system's tools would
// make it under the folder they run in.
async function placesOf($: EngineInterface): Promise<Places | undefined> {
  const home = await homeFolder($)
  const onWindows = await isWindows($)
  if (home === undefined || !isAbsolutePath(home, onWindows)) return undefined
  const config = (await configFolder($, home)) ?? joinPath(home, '.claude')
  const isPlaced = isAbsolutePath(config, onWindows)

  return {
    library: joinPath($.plugin.root, LIBRARY),
    agents: joinPath(home, '.agents', 'skills'),
    claude: isPlaced ? joinPath(config, 'skills') : undefined,
    unlinked: `CLAUDE_CONFIG_DIR n’est pas un chemin absolu (${config})`,
    isWindows: onWindows,
    cwd: (onWindows ? await systemFolder($) : undefined) ?? home,
  }
}

async function installSkill($: EngineInterface, places: Places, name: string, versions: Versions): Promise<Outcome> {
  if (!SKILL_NAME.test(name)) return { skill: name, status: 'invalid', reason: 'nom de dossier invalide' }
  const files = await listFiles($, joinPath(places.library, name))
  const skillMd = files.find(file => file.path === 'SKILL.md')
  const frontmatter = skillMd === undefined ? undefined : parseFrontmatter(await $.fs.read(skillMd.source))
  if (frontmatter === undefined) return { skill: name, status: 'invalid', reason: 'SKILL.md absent ou sans frontmatter' }
  const requirements = parseRequires(frontmatter.metadata.requires)
  if (requirements === undefined) return { skill: name, status: 'invalid', reason: 'metadata.requires illisible' }

  const missing = await missingRequirements($, requirements, versions, places.cwd)
  if (missing.length > 0) return { skill: name, status: 'requirement', missing }

  const copy = joinPath(places.agents, name)
  const status = await writeCopy($, copy, name, files)
  if (status === 'conflict') return { skill: name, status: 'conflict', path: copy }

  if (places.claude === undefined) return { skill: name, status: 'unlinked', reason: places.unlinked }
  const link = joinPath(places.claude, name)
  const isLinked = await linkCopy($, places, link, copy)
  if (!isLinked) return { skill: name, status: 'linkConflict', path: link }

  return { skill: name, status }
}

// A skill turned off: the copy and link the plugin made for it removed, what
// a first copy cut short left too, anything else of that name left.
async function excludeSkill($: EngineInterface, places: Places, name: string): Promise<Outcome> {
  if (!SKILL_NAME.test(name)) return { skill: name, status: 'invalid', reason: 'nom de dossier invalide' }
  const removed = await removeOwn($, places, name)
  return { skill: name, status: removed.length > 0 ? 'removed' : 'excluded' }
}

// A skill's files, every folder walked, as `$.fs.list` gives them: nothing
// read. Links and other kinds left out, and the marker and its drafts at the
// top.
async function listFiles($: EngineInterface, folder: string, prefix = ''): Promise<SkillFile[]> {
  const files: SkillFile[] = []
  for (const entry of await $.fs.list(joinPath(folder, prefix))) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isLink) continue
    if (entry.kind === 'dir') files.push(...(await listFiles($, folder, path)))
    if (entry.kind === 'file' && !isMarkerName(path)) files.push({ path, source: joinPath(folder, path), size: entry.size, mtimeMs: entry.mtimeMs })
  }

  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

// The requirements the system does not meet, as the report spells them;
// each command asked its version once per run.
async function missingRequirements(
  $: EngineInterface,
  requirements: readonly Requirement[],
  versions: Versions,
  cwd: string,
): Promise<string[]> {
  const missing: string[] = []
  for (const requirement of requirements) {
    if (!versions.has(requirement.command)) versions.set(requirement.command, probeVersion($, requirement.command, cwd))
    const version = await versions.get(requirement.command)
    if (version === undefined) missing.push(`${requirementText(requirement)} introuvable`)
    else if (requirement.minimum !== undefined && !isAtLeast(version, requirement.minimum)) missing.push(`${requirementText(requirement)}, ${version.join('.')} trouvé`)
  }

  return missing
}

// Writes the copy when it is missing or differs from the library, and
// removes the files an earlier copy held that the library no longer does.
// The marker comes first, its digest empty: a copy cut short is still the
// plugin's, and the next run writes it whole. SKILL.md comes last: a first
// copy cut short holds none, so that no agent takes it for a skill it can
// use, and an update cut short keeps the earlier one, which names scripts
// mostly still there, where the new one would name some not copied yet. It
// is copied under a draft's name, then renamed: no agent reads half of it.
async function writeCopy($: EngineInterface, copy: string, name: string, files: readonly SkillFile[]): Promise<'installed' | 'updated' | 'unchanged' | 'conflict'> {
  const state = await copyState($, copy, name)
  if (state.kind === 'foreign') return 'conflict'
  const previous = state.kind === 'own' ? state.marker : undefined
  if (state.kind === 'own') await removeOldDrafts($, copy)
  const digest = await digestOf(files)
  const current = files.map(file => file.path)
  if (previous !== undefined && previous.digest === digest && (await allPresent($, copy, current))) return 'unchanged'
  const stale = previous === undefined ? [] : staleFiles(previous.files, current)
  // A copy stood whole before: its marker says so, or, left unfinished, the
  // SKILL.md it still holds.
  const wasWhole = previous !== undefined && (previous.digest !== '' || (await statOf($, joinPath(copy, 'SKILL.md'), false)) !== undefined)
  if (await hasLinkedFolder($, copy, [...current, ...stale])) return 'conflict'

  await writeMarker($, copy, { owner: OWNER, skill: name, digest: '', files: pendingFiles(previous?.files ?? [], current) })
  await removeStale($, copy, stale)
  const ordered = [...files].sort((a, b) => Number(a.path === 'SKILL.md') - Number(b.path === 'SKILL.md'))
  for (const file of ordered) {
    if (file.path === 'SKILL.md') await copyWhole($, file.source, copy, file.path)
    else await $.fs.copy(file.source, joinPath(copy, file.path))
  }
  await writeMarker($, copy, { owner: OWNER, skill: name, digest, files: current })

  return wasWhole ? 'updated' : 'installed'
}

// What stands in the copy's place. A link there, or in the marker's place,
// is never followed: what it leads to is someone else's, whatever it holds.
async function copyState($: EngineInterface, copy: string, name: string): Promise<CopyState> {
  const stat = await statOf($, copy, false)
  if (stat === undefined) return { kind: 'absent' }
  if (stat.isLink || stat.kind !== 'dir') return { kind: 'foreign' }
  const markerPath = joinPath(copy, MARKER_FILE)
  const markerStat = await statOf($, markerPath, false)
  // No marker, and nothing or old drafts alone: a first copy killed before
  // its marker had its name, where nobody else has anything.
  const drafts = markerStat === undefined ? await leftoverDrafts($, copy) : undefined
  if (drafts !== undefined) return { kind: 'leftover', drafts }
  if (markerStat === undefined || markerStat.isLink || markerStat.kind !== 'file') return { kind: 'foreign' }
  const text = await $.fs.read(markerPath).catch(() => undefined)
  const marker = text === undefined ? undefined : parseMarker(text, name)
  return marker === undefined ? { kind: 'foreign' } : { kind: 'own', marker }
}

// The marker, never found half written.
async function writeMarker($: EngineInterface, copy: string, marker: Marker): Promise<void> {
  await throughDraft($, copy, MARKER_FILE, draft => $.fs.write(draft, markerText(marker)))
}

// A file of the copy that is there whole or not at all: `$.fs.copy` leaves
// what it wrote when it fails.
async function copyWhole($: EngineInterface, source: string, copy: string, path: string): Promise<void> {
  await throughDraft($, copy, path, draft => $.fs.copy(source, draft))
}

// Writes a draft at the copy's top, then gives it the name `path`; a draft
// not written whole, or whose rename failed, is taken away.
async function throughDraft($: EngineInterface, copy: string, path: string, write: (draft: string) => Promise<void>): Promise<void> {
  const draft = joinPath(copy, `${DRAFT_PREFIX}${await $.clock.now()}.${crypto.randomUUID()}.tmp`)
  try {
    await write(draft)
    await $.fs.rename(draft, joinPath(copy, path))
  } catch (error) {
    await $.fs.remove(draft).catch(() => undefined)
    throw error
  }
}

// Takes away the drafts a killed session left at a copy's top: those whose
// name says they are old. A name without a time is left alone, and a draft
// that cannot be removed waits for the next run: nothing here fails the
// copy.
async function removeOldDrafts($: EngineInterface, copy: string): Promise<void> {
  const entries = await $.fs.list(copy).catch(() => [])
  for (const name of await oldDrafts($, entries)) await $.fs.remove(joinPath(copy, name)).catch(() => undefined)
}

// The old drafts of a folder that holds nothing else, none for an empty
// one: what a first copy killed before its marker was renamed leaves.
// Undefined for a folder holding anything else, or that cannot be listed.
// An installation leaves the drafts there: the next run, finding its
// marker, takes them away.
async function leftoverDrafts($: EngineInterface, folder: string): Promise<string[] | undefined> {
  const entries = await $.fs.list(folder).catch(() => undefined)
  if (entries === undefined) return undefined
  const drafts = await oldDrafts($, entries)
  return drafts.length === entries.length ? drafts : undefined
}

// The names, among a folder's entries, of the drafts over an hour old: files
// of a draft's exact name. None when the time cannot be read.
async function oldDrafts($: EngineInterface, entries: readonly { name: string; kind: string; isLink: boolean }[]): Promise<string[]> {
  const drafts = entries.filter(entry => entry.kind === 'file' && !entry.isLink && DRAFT_NAME.test(entry.name))
  if (drafts.length === 0) return []
  const now = await $.clock.now().catch(() => undefined)
  if (now === undefined) return []

  return drafts.map(draft => draft.name).filter(name => now - Number(DRAFT_NAME.exec(name)?.[1]) > DRAFT_MAX_AGE_MS)
}

// Whether a name at a copy's top is its marker or one of its drafts.
function isMarkerName(name: string): boolean {
  return name === MARKER_FILE || name.startsWith(DRAFT_PREFIX)
}

// Whether a folder inside the copy that one of `paths` goes through is a
// link: what it leads to is someone else's, and nothing is written or
// removed through it.
async function hasLinkedFolder($: EngineInterface, copy: string, paths: readonly string[]): Promise<boolean> {
  for (const folder of foldersOf(paths).sort()) {
    if ((await statOf($, joinPath(copy, folder), false))?.isLink === true) return true
  }

  return false
}

// The files an earlier copy held that the library no longer does, then the
// folders they leave empty, deepest first (a folder still holding something
// stays). Before the new files are copied: on a disk that ignores case, a
// file renamed in case alone (`Readme.md` to `README.md`) is the same file,
// which a removal after the copy would take away; and a file that became a
// folder (`x` to `x/y`), or a folder that became a file, must make way. A
// removal that fails leaves the copy to fail where it must.
async function removeStale($: EngineInterface, copy: string, stale: readonly string[]): Promise<void> {
  for (const file of stale) await $.fs.remove(joinPath(copy, file)).catch(() => undefined)
  const folders = foldersOf(stale).sort((a, b) => b.length - a.length)
  for (const folder of folders) await $.fs.remove(joinPath(copy, folder)).catch(() => undefined)
}

// The folders `paths` go through, each once: `a`, `a/b` for `a/b/c`.
function foldersOf(paths: readonly string[]): string[] {
  return [...new Set(paths.flatMap(path => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))))]
}

// Whether every file of the copy is still there, the copy listed once: one
// removed by hand is written again.
async function allPresent($: EngineInterface, copy: string, paths: readonly string[]): Promise<boolean> {
  const present = new Set((await listFiles($, copy)).map(file => file.path))
  return paths.every(path => present.has(path))
}

// A digest of the files' paths, sizes and times: a file of the library
// changes with its time, and none is read.
async function digestOf(files: readonly FileStamp[]): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprint(files)))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

// Makes the link to the copy when the name is free. False when something
// else stands there: a folder, a file, or a link leading elsewhere or
// nowhere, left alone. A path already landing on the copy counts as linked,
// a link or not: Claude Code's skills folder may itself be a link to
// `~/.agents/skills`. A link failing because another session made the same
// one meanwhile is as good as made. A link made is checked to be itself a
// link to the copy: a folder put at its name between the look and `ln` gets
// the link inside it instead, named after the copy, which is taken away
// (only when it leads to the copy) and the name told taken.
async function linkCopy($: EngineInterface, places: Places, link: string, copy: string): Promise<boolean> {
  const own = await statOf($, link, true)
  if (own !== undefined) return landsOn(own, await statOf($, copy, true), places.isWindows)
  try {
    await makeLink($, link, copy, places.isWindows, places.cwd)
  } catch (error) {
    const now = await statOf($, link, true)
    if (now === undefined) throw error
    return landsOn(now, await statOf($, copy, true), places.isWindows)
  }
  const target = await statOf($, copy, true)
  const made = await statOf($, link, true)
  if (made !== undefined && leadsTo(made, target, places.isWindows)) return true
  if (!places.isWindows && made !== undefined && made.kind === 'dir' && !made.isLink) {
    const inside = joinPath(link, copy.replace(/^.*[\\/]/, ''))
    const stray = await statOf($, inside, true)
    if (stray !== undefined && leadsTo(stray, target, places.isWindows)) await $.fs.remove(inside)
  }

  return false
}

// Whether a path, as `own` stats it, lands where `target` does.
function landsOn(own: FsStat, target: FsStat | undefined, isWindows: boolean): boolean {
  if (own.realPath === undefined || target?.realPath === undefined) return false
  return isSamePath(own.realPath, target.realPath, isWindows)
}

// Whether a path, as `own` stats it, is itself a link landing where `target`
// does: the only kind of link the plugin removes. A Windows junction is a
// link to the engine, though its declaration names symbolic links only
// (measured, Claude Code 2.1.341: `$.fs.list` gives it as `other` with
// `isLink`, `$.fs.stat` as `dir` with `isLink`, and `realPath` is its
// target's).
function leadsTo(own: FsStat, target: FsStat | undefined, isWindows: boolean): boolean {
  return own.isLink && landsOn(own, target, isWindows)
}

// A path's stat, undefined when nothing is there (the engine's message then
// ends in ` failed: ENOENT`); any other failure rejects. A link leading
// nowhere is there: `$.fs.stat` answers it as a link of kind `other`,
// without `realPath`.
async function statOf($: EngineInterface, path: string, resolve: boolean): Promise<FsStat | undefined> {
  try {
    return await $.fs.stat(path, { resolve })
  } catch (error) {
    if (/ failed: ENOENT$/.test(errorText(error))) return undefined
    throw error
  }
}

// The skills the plugin installed that the library no longer holds (dropped
// or renamed): the folders of `~/.agents/skills` whose marker names them.
async function orphansOf($: EngineInterface, places: Places, library: readonly string[]): Promise<string[]> {
  const known = new Set(library)
  const orphans: string[] = []
  for (const entry of await $.fs.list(places.agents).catch(() => [])) {
    if (entry.kind !== 'dir' || entry.isLink || !SKILL_NAME.test(entry.name) || known.has(entry.name)) continue
    const state = await copyState($, joinPath(places.agents, entry.name), entry.name).catch(() => undefined)
    if (state?.kind === 'own') orphans.push(entry.name)
  }

  return orphans.sort()
}

// `/sike retirer`: removes the links and copies the plugin made, those of
// the skills the library no longer holds too, those it did not left alone.
// They come back at the next start while the plugin is on: to be run before
// turning it off or uninstalling it. Queued as an installation is: a start
// or a command arriving meanwhile waits for it.
function removeAll($: EngineInterface): Promise<string> {
  const run = running.then(() => removeEverything($))
  running = run.then(
    () => [],
    () => [],
  )
  return run
}

async function removeEverything($: EngineInterface): Promise<string> {
  const places = await placesOf($)
  if (places === undefined) return 'IMSkills : dossier personnel introuvable, rien retiré.'
  const library = (await $.fs.list(places.library).catch(() => [])).filter(entry => entry.kind === 'dir').map(entry => entry.name)
  const names = [...library.filter(name => SKILL_NAME.test(name)).sort(), ...(await orphansOf($, places, library))]
  const lines: string[] = []
  for (const name of names) {
    lines.push(await removeSkill($, places, name).catch((error: unknown) => `${name} : échec, ${errorText(error)}`))
  }

  if (places.claude === undefined) lines.push(`liens de Claude Code non cherchés : ${places.unlinked}`)

  return [
    'IMSkills, skills retirés :',
    ...lines.map(line => `  ${line}`),
    'Ils reviennent au prochain démarrage tant que le plugin est activé : désactive-le ou désinstalle-le maintenant.',
  ].join('\n')
}

async function removeSkill($: EngineInterface, places: Places, name: string): Promise<string> {
  const parts = await removeOwn($, places, name)
  return `${name} : ${parts.length === 0 ? 'rien à retirer' : parts.join(', ')}`
}

// Removes the skill's copy when it is the plugin's (a folder, not a link,
// with its marker), and the link to it; says what was removed. What a first
// copy cut short left goes too: the drafts named, then the folder, which
// stays when anything else came into it meanwhile, and the link to it once
// it is gone. A link to any other folder the plugin did not write is left
// with it. So is a link to a copy
// already gone (removed by hand): it leads nowhere, and the API reads no
// link's target to tell it from someone else's.
async function removeOwn($: EngineInterface, places: Places, name: string): Promise<string[]> {
  const copy = joinPath(places.agents, name)
  const state = await copyState($, copy, name)
  if (state.kind !== 'own' && state.kind !== 'leftover') return []
  const link = places.claude === undefined ? undefined : joinPath(places.claude, name)
  const own = link === undefined ? undefined : await statOf($, link, true)
  const isLinked = link !== undefined && own !== undefined && leadsTo(own, await statOf($, copy, true), places.isWindows)
  if (state.kind === 'own') {
    if (isLinked) await $.fs.remove(link)
    await removeTree($, copy)
    return [...(isLinked ? ['lien retiré'] : []), 'copie retirée']
  }
  // The rest first, its link once it is gone. A draft another session took
  // away meanwhile, or a folder something came into since, is no failure:
  // the folder is then no rest any more, and nothing is removed. A rest
  // still there is one that could not be removed, and is told.
  for (const draft of state.drafts) await $.fs.remove(joinPath(copy, draft)).catch(() => undefined)
  try {
    await $.fs.remove(copy)
  } catch (error) {
    if ((await copyState($, copy, name)).kind === 'leftover') throw error
    return []
  }
  if (isLinked) await $.fs.remove(link)

  return [...(isLinked ? ['lien retiré'] : []), 'reste d’une copie interrompue retiré']
}

// Removes a folder with all it holds, one name at a time (`$.fs.remove`
// takes a file, a link itself or an empty folder): a link inside is removed,
// never followed. A copy's marker and drafts go last, just before the
// folder, the marker itself the very last: a removal cut short (a file held
// open) leaves a copy still marked the plugin's, which the next removal or
// run finds.
async function removeTree($: EngineInterface, folder: string, isCopy = true): Promise<void> {
  const markers: string[] = []
  for (const entry of await $.fs.list(folder)) {
    const path = joinPath(folder, entry.name)
    const isFolder = entry.kind === 'dir' && !entry.isLink
    if (isCopy && !isFolder && isMarkerName(entry.name)) markers.push(entry.name)
    else if (isFolder) await removeTree($, path, false)
    else await $.fs.remove(path)
  }
  markers.sort((a, b) => Number(a === MARKER_FILE) - Number(b === MARKER_FILE))
  for (const name of markers) await $.fs.remove(joinPath(folder, name))
  await $.fs.remove(folder)
}
