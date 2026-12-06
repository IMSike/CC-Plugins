import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, RenderElement } from 'claude-code'

import type { Activity, PanelView, Task, TaskView } from '../../types'
import { heldSettings } from '../settings/settings'
import { cellWidth } from '../shared/cell-width'
import { iconGap, ROBOT, TERMINAL } from '../shared/crew'
import { elapsed, errorText } from '../shared/format'
import { closePanel, isShowing, PANEL, panelView, showPanel, TITLES } from '../shared/panes'
import { everyRefresh } from '../shared/pace'
import { pressBoard } from '../shared/presses'
import { envValues, isWindows, powershell, systemFolder, systemPath, windowsPowershell } from '../shared/system'
import { wrappedRows } from './tab-rows'
import {
  backgroundedOf,
  bashInputOf,
  cliAgentUnder,
  ENDED,
  endedTasks,
  hasEndedOutput,
  isBangCall,
  outputOf,
  parsePosixTree,
  parseWindowsTree,
  POSIX_TREE,
  SHELLS,
  shellOf,
  shellOutputId,
  tasksDirFor,
  WINDOWS_TREE,
} from './tasks'
import type { ProcessTree } from './tasks'

// What runs beside the main loop: the session's agents, as the engine lists
// them, the background shells and monitors, and the `!` commands running in
// the foreground. A task is followed from the call that started it, from the
// hint drawn under a `!` command and its output file, or from the rows a `!`
// command moved to the background left; its end comes from the engine (a
// stop, a notification, the last line it writes in the task's output, a
// foreground command's output file deleted or its last row) or, as a safety
// net, from the system's process list, read only when a task is due for a
// check: soon after it starts (to tell an agent CLI in it), then further and
// further apart (ADR 0003).

// The agents and the tasks followed, drawn on the band's bottom border. The
// band (../statusline) declares its own atom, as the engine's scan of state
// writes reads its key in the file itself, with this shape.
export const ACTIVITY_SHAPE = 'activity-5'
const activity = atom({ plugin: 'dx', key: 'activity' } as const, { agents: [], tasks: [] } as Activity, { shape: ACTIVITY_SHAPE })

// The task shown in the terminal pane, its output read and its running time
// counted every PANE_MS.
const taskView = atom({ plugin: 'dx', key: 'taskView' } as const, null as TaskView | null, { shape: 'task-view-4' })
const PANE_MS = 1000
const PANE_LINES = 200
// How much of its output's end is read: room for PANE_LINES lines of a few
// hundred characters, never the whole of a file that keeps growing.
const PANE_BYTES = 64 * 1024
// Its output file not found, it is looked for on disk at every refresh for
// LOOK_FAST_MS after the task is shown, then every LOOK_SLOW_MS.
const LOOK_FAST_MS = 30_000
const LOOK_SLOW_MS = 10_000

// Paced as set (../shared/pace).
const TICK_MS = 3000
const LIVE = new Set(['pending', 'running', 'waiting', 'idle'])
// When a task's process is looked for, from its start: then every last step.
const CHECKS_MS = [2_000, 10_000, 60_000, 300_000, 900_000]
// How much of an output's end is read for the line written as its task
// ends: more than the 200 characters hasEndedOutput looks at.
const END_BYTES = 1024

// Ids of tasks a notification row reported ended: a drawing may not write the
// state, so the next tick does.
const ended = new Set<string>()

// The folder the engine writes background output to, once known: named by an
// Agent result, else found on disk holding a task's output file (findOutput).
// Kept with the session id it was known for: a `/clear` goes on under a new
// id, whose tasks write to a folder of their own: the known one with the new
// id (tasksDirFor).
let tasksDir: { session: string; dir: string } | undefined

// When the shown task's output was first and last looked for on disk; reset
// as a task is shown.
let looked: { since: number; last: number } | undefined

// The command of the last `!` row kept, for the output row that follows it.
let lastBashInput: string | undefined

// `!` commands drawn running in the foreground, not yet matched to their
// output file: when each was first seen, by its call id. A drawing may not
// write the state, so the next tick looks for their files.
const foreground = new Map<string, number>()
// How long a `!` command seen runs before its hint is drawn, at most: its
// output file is no older. Past it, a command not matched to its file is
// given up (ended, or its file never told apart from another).
const FOREGROUND_MS = 10_000
// The output files matched to a `!` command once: never matched again; and
// the calls seen, never looked for again as their hint is drawn anew. The
// latest SEEN_KEPT of each are kept, the session's commands being endless.
const matchedOutputs = new Set<string>()
const bangCalls = new Set<string>()
const SEEN_KEPT = 100

// Adds `id` to `seen`, the oldest dropped past SEEN_KEPT.
function remember(seen: Set<string>, id: string): void {
  seen.add(id)
  for (const old of seen) {
    if (seen.size <= SEEN_KEPT) break
    seen.delete(old)
  }
}

// The shell tool calls running (Bash, PowerShell), the main conversation's
// and its subagents': each writes an output file to the session's tasks
// folder while it runs, as a `!` command does.
let shellCalls = 0
// What a `!` command in the foreground shows in place of its command, which
// Claude Code tells only once the command ends or is moved to the background.
const FOREGROUND_TAB = 'commande !'
const FOREGROUND_COMMAND = '(commande ! au premier plan : son texte apparaît à sa fin ou en arrière-plan)'

// The process list, by the system's own means: on Windows, Windows
// PowerShell under the system's folder, run from it, so that no
// `powershell.exe` of the session's folder or the `PATH` runs instead (its
// folder unknown, the read fails).
async function processTree($: EngineInterface): Promise<ProcessTree> {
  if (await isWindows($)) {
    const folder = await systemFolder($)
    if (folder === undefined) throw new Error('dossier système de Windows inconnu')
    const ran = await $.process.run(powershell(WINDOWS_TREE, windowsPowershell(folder)), { cwd: folder })
    return parseWindowsTree(ran.stdout)
  }
  const ran = await $.process.run(['sh', '-c', POSIX_TREE])
  return parsePosixTree(ran.stdout)
}

async function refreshAgents($: EngineInterface): Promise<void> {
  const listed = await $.agent.list().catch(() => [])
  const agents = listed
    .filter(agent => LIVE.has(agent.status))
    .map(agent => ({ id: agent.id, type: agent.type, status: agent.status }))
  const current = await read($, activity)
  if (JSON.stringify(current.agents) !== JSON.stringify(agents)) {
    await update($, activity, value => ({ ...value, agents }))
  }
}

// The session id, or the last one known when it cannot be read.
async function sessionId($: EngineInterface): Promise<string | undefined> {
  return $.session.id().catch(() => tasksDir?.session)
}

// A task's output file in the folder known, moved to its session's after a
// `/clear`; undefined while none is known.
function knownOutput(id: string, session: string): string | undefined {
  const dir = knownDir(session)
  return dir === undefined ? undefined : `${dir}/${id}.output`
}

// The tasks folder known, moved to the session's after a `/clear`.
function knownDir(session: string): string | undefined {
  if (tasksDir === undefined) return undefined
  return tasksDir.session === session ? tasksDir.dir : tasksDirFor(tasksDir.dir, tasksDir.session, session)
}

// Windows' own temporary folder, `temp` in the system folder, as Node.js
// falls back to it; undefined when neither variable naming it is set.
async function windowsTemp($: EngineInterface): Promise<string | undefined> {
  const folder = await systemFolder($)
  return folder === undefined ? undefined : systemPath(folder, 'temp')
}

// The tasks folders a session may have: `<session>/tasks` under each folder
// of `<temp>/claude`, whatever that one's name (the project's directory
// encoded, for older sessions; an id of the engine's own since). `<temp>` as
// Claude Code takes it: `CLAUDE_CODE_TMPDIR`, else the system's temporary
// folder as Node.js finds it (`TEMP`, `TMP`, then `temp` in the system folder
// on Windows; `TMPDIR`, `TMP`, `TEMP`, then `/tmp` elsewhere), a variable
// that cannot be read passed over. Undefined when `<temp>/claude` cannot be
// listed.
async function sessionTasksDirs($: EngineInterface, session: string): Promise<string[] | undefined> {
  const windows = await isWindows($).catch(() => false)
  const temps = await envValues(
    windows
      ? [$.env.get('CLAUDE_CODE_TMPDIR'), $.env.get('TEMP'), $.env.get('TMP')]
      : [$.env.get('CLAUDE_CODE_TMPDIR'), $.env.get('TMPDIR'), $.env.get('TMP'), $.env.get('TEMP')],
  )
  const root = temps.find(value => value !== undefined) ?? (windows ? await windowsTemp($) : '/tmp')
  if (root === undefined) return undefined
  const claude = `${root.replace(/[\\/]+$/, '')}/claude`
  const entries = await $.fs.list(claude).catch(() => undefined)
  return entries?.filter(entry => entry.kind !== 'file').map(entry => `${claude}/${entry.name}/${session}/tasks`)
}

// A task's output file found on disk: `<id>.output` in whichever of its
// session's tasks folders holds it (sessionTasksDirs). Should two hold it, the
// newest. The file alone tells the folder: a session resumed across a change
// of their names has both, the older never written again. Found, the folder
// is kept as known, in place of one known before. Whether `<temp>/claude`
// could be listed.
async function findOutput($: EngineInterface, id: string, session: string): Promise<{ path?: string; hasFolder: boolean }> {
  const dirs = await sessionTasksDirs($, session)
  if (dirs === undefined) return { hasFolder: false }
  const found = await Promise.all(
    dirs.map(async dir => {
      const stat = await $.fs.stat(`${dir}/${id}.output`).catch(() => undefined)
      return stat?.kind === 'file' ? { dir, mtimeMs: stat.mtimeMs } : undefined
    }),
  )
  let newest: { dir: string; mtimeMs: number } | undefined
  for (const one of found) if (one !== undefined && (newest === undefined || one.mtimeMs > newest.mtimeMs)) newest = one
  if (newest === undefined) return { hasFolder: true }
  tasksDir = { session, dir: newest.dir }
  return { path: `${newest.dir}/${id}.output`, hasFolder: true }
}

// Whether the shown task's output is due to be looked for on disk: at every
// refresh for LOOK_FAST_MS after it is shown, then every LOOK_SLOW_MS.
async function isLookDue($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now()
  looked ??= { since: now, last: now }
  if (now - looked.since >= LOOK_FAST_MS && now - looked.last < LOOK_SLOW_MS) return false
  looked.last = now
  return true
}

// The last lines of the file at `path`, read from PANE_BYTES before its end
// (the line cut there left out, unless it is the only one); null when it is
// not there (yet); any other failure, its reason.
async function outputLines($: EngineInterface, path: string): Promise<string[] | null> {
  const size = (await $.fs.stat(path).catch(() => undefined))?.size ?? 0
  const offset = Math.max(0, size - PANE_BYTES)
  return $.fs.read(path, { offset }).then(
    text => {
      if (text === '') return []
      const lines = text.replace(/\r/g, '').split('\n')
      return (offset > 0 && lines.length > 1 ? lines.slice(1) : lines).slice(-PANE_LINES)
    },
    async (error: unknown) => ((await $.fs.exists(path).catch(() => true)) ? [`(sortie illisible : ${errorText(error)})`] : null),
  )
}

// A task's output file and its last lines: the file named, else in the folder
// known. None there, looked for on disk when due (isLookDue): the engine may
// create its folder after the task started, a folder known may be the wrong
// one, and the task's own session's is looked into, should a `/clear` have
// come since. `lines` null while no file is found; `isFolderMissing` once a
// look could not list `<temp>/claude`, kept until a look can.
async function paneOutput($: EngineInterface, view: TaskView): Promise<Pick<TaskView, 'output' | 'lines' | 'isFolderMissing'>> {
  const session = view.session ?? (await sessionId($))
  const known = view.output ?? (session === undefined ? undefined : knownOutput(view.id, session))
  const lines = known === undefined ? null : await outputLines($, known)
  if (lines !== null) return { output: known, lines, isFolderMissing: false }
  if (session === undefined || !(await isLookDue($))) return { output: known, lines, isFolderMissing: view.isFolderMissing }
  const found = await findOutput($, view.id, session)
  const isFolderMissing = !found.hasFolder
  if (found.path === undefined || found.path === known) return { output: known, lines, isFolderMissing }
  return { output: found.path, lines: await outputLines($, found.path), isFolderMissing }
}

// The output of a task whose file is known for sure, read where it is: a `!`
// command's in the foreground, or an ended task's. Gone (a `!` command's is
// deleted as it ends), its last lines are kept, and no file looked for.
async function keptOutput(
  $: EngineInterface,
  output: string,
  view: TaskView,
): Promise<Pick<TaskView, 'output' | 'lines' | 'isFolderMissing'>> {
  return { output, lines: (await outputLines($, output)) ?? view.lines, isFolderMissing: view.isFolderMissing }
}

// How long the shown task has run, as its terminal writes it.
function runningTime(view: Pick<TaskView, 'startedAt' | 'countedAt' | 'hasEnded'>): string {
  const time = elapsed(view.countedAt - view.startedAt)
  return view.hasEnded === true ? `terminé après ${time}` : `actif depuis ${time}`
}

// Reads the shown task's output, and counts its running time, while the
// panel shows it: the view written again only when what it draws changes,
// each second under an hour, each minute past it. Once the task is no
// longer followed, the count stops where it was. Its command follows the
// task's: a `!` command's is told once it leaves the foreground.
async function refreshPane($: EngineInterface): Promise<void> {
  const view = await read($, taskView)
  if (view === null) return
  if (!(await isShowing($, 'task'))) {
    await update($, taskView, () => null)
    return
  }
  const task = (await read($, activity)).tasks.find(one => one.id === view.id)
  // Its end told and its file read once more: nothing it draws changes any
  // more. A file never found is still looked for.
  if (view.hasEnded === true && task === undefined && view.output !== undefined) return
  const hasEnded = task === undefined
  // The task's command, once known; else the view's (bangEnded writes it).
  const told = (command: string) => (task !== undefined && task.command !== '' ? task.command : command)
  const counted = { countedAt: hasEnded ? view.countedAt : await $.clock.now(), hasEnded, command: told(view.command) }
  const isKnown = hasEnded || task.isForeground === true
  const output = isKnown && view.output !== undefined ? await keptOutput($, view.output, view) : await paneOutput($, view)
  const shown = { ...output, ...counted }
  if (
    shown.command !== view.command ||
    shown.output !== view.output ||
    shown.isFolderMissing !== view.isFolderMissing ||
    runningTime({ ...view, ...shown }) !== runningTime(view) ||
    JSON.stringify(shown.lines) !== JSON.stringify(view.lines)
  ) {
    // The command as written meanwhile (bangEnded), when no task tells it.
    await update($, taskView, value => (value?.id !== view.id ? value : { ...value, ...shown, command: told(value.command) }))
  }
}

// A task the session started: followed from now on, its output file named by
// its result, else in the folder known, else found on disk; none found yet,
// the pane looks for it while it shows the task.
async function followTask(
  $: EngineInterface,
  id: string,
  kind: Task['kind'],
  command: string,
  result: unknown,
  isForeground = false,
): Promise<void> {
  const session = await sessionId($)
  const named = outputOf(result, id)
  // The folder the engine names is the one its shells write to, whatever the
  // session's id: a conversation gone on under another id in the same Claude
  // Code was seen with its shells writing on in the first one's folder.
  if (named !== undefined && session !== undefined) tasksDir = { session, dir: named.replace(/[\\/][^\\/]+$/, '') }
  const output = named ?? (session === undefined ? undefined : (knownOutput(id, session) ?? (await findOutput($, id, session)).path))
  const now = await $.clock.now()
  const due = now + (CHECKS_MS[0] ?? 2000)
  const task: Task = { id, kind, command, startedAt: now, output, session, step: 0, dueAt: due, ...(isForeground ? { isForeground: true } : {}) }
  await update($, activity, value => (value.tasks.some(one => one.id === id) ? value : { ...value, tasks: [...value.tasks, task] }))
}

// A shell tool's call (Bash, PowerShell), counted while it runs (shellCalls):
// until it settles, or its dispatch goes on without it (`signal` aborted: the
// person interrupted, a hook above settled first), whichever comes first.
async function runningShell<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  shellCalls++
  let isCounted = true
  const done = () => {
    if (!isCounted) return
    isCounted = false
    shellCalls--
  }
  signal.addEventListener('abort', done, { once: true })
  if (signal.aborted) done()
  try {
    return await run()
  } finally {
    signal.removeEventListener('abort', done)
    done()
  }
}

// A shell tool's call returned (Bash, PowerShell): the background task it
// started, if any, followed from now on.
async function followShellCall(
  $: EngineInterface,
  ran: { deny?: unknown; isError?: boolean; result?: unknown },
  command: unknown,
): Promise<void> {
  const result = ran.result as { backgroundTaskId?: unknown } | undefined
  const id = ran.deny === undefined && ran.isError !== true ? result?.backgroundTaskId : undefined
  if (typeof id === 'string') await followTask($, id, 'shell', typeof command === 'string' ? command : '', ran.result).catch(() => undefined)
}

// Matches each `!` command seen running in the foreground to its output
// file: the one shell output of the session's tasks folder that no task
// follows, none matched before, no older than the command. A shell tool call
// running (Claude's or a subagent's) writes such a file too, as does a task
// no longer followed (dx started again): while one runs, or more than one
// file fits, the command's is not told, and none is matched. Followed as a
// shell, its command unknown until a row tells it. A command whose file is
// not matched within FOREGROUND_MS is given up.
async function matchForeground($: EngineInterface): Promise<void> {
  if (foreground.size === 0) return
  const now = await $.clock.now()
  // Given up, whether a file can be looked for or not.
  for (const [call, seenAt] of foreground) if (now - seenAt >= FOREGROUND_MS) foreground.delete(call)
  if (foreground.size === 0 || shellCalls > 0) return
  const session = await sessionId($)
  if (session === undefined) return
  const known = knownDir(session)
  const dirs = known !== undefined ? [known] : ((await sessionTasksDirs($, session)) ?? [])
  const { tasks } = await read($, activity)
  const followed = new Set(tasks.map(task => task.id))
  const oldest = Math.min(...foreground.values()) - FOREGROUND_MS
  const candidates = (
    await Promise.all(
      dirs.map(async dir =>
        ((await $.fs.list(dir).catch(() => undefined)) ?? []).flatMap(entry => {
          const id = entry.kind === 'file' ? shellOutputId(entry.name) : undefined
          return id === undefined || followed.has(id) || matchedOutputs.has(id) || entry.mtimeMs < oldest
            ? []
            : [{ id, dir, mtimeMs: entry.mtimeMs }]
        }),
      ),
    )
  ).flat()
  for (const [call, seenAt] of foreground) {
    const fits = candidates.filter(one => one.mtimeMs >= seenAt - FOREGROUND_MS && !matchedOutputs.has(one.id))
    const found = fits.length === 1 ? fits[0] : undefined
    if (found === undefined) continue
    foreground.delete(call)
    remember(matchedOutputs, found.id)
    tasksDir = { session, dir: found.dir }
    await followTask($, found.id, 'shell', '', `${found.dir}/${found.id}.output`, true)
  }
}

// A `!` command's output row: moved to the background (`id`), its task, whether
// followed from the foreground or not, now has its command; ended, the tasks
// still in the foreground are no longer followed.
async function bangEnded($: EngineInterface, id: string | undefined, command: string, text: string): Promise<void> {
  foreground.clear()
  const { tasks } = await read($, activity)
  const dropped = new Set(tasks.flatMap(task => (task.isForeground === true && task.id !== id ? [task.id] : [])))
  // Its terminal, still shown, tells the command now known.
  if (dropped.size > 0 && command !== '') {
    await update($, taskView, value => (value !== null && value.command === '' && dropped.has(value.id) ? { ...value, command } : value))
  }
  if (tasks.some(task => task.isForeground === true)) {
    await update($, activity, value => ({
      ...value,
      tasks: value.tasks.flatMap(task => {
        if (task.isForeground !== true) return [task]
        if (task.id !== id) return []
        const { isForeground: _, ...rest } = task
        return [{ ...rest, command: task.command === '' ? command : task.command }]
      }),
    }))
  }
  // Not followed from the foreground: followed from now on.
  if (id !== undefined) await followTask($, id, 'shell', command, text)
}

async function removeTasks($: EngineInterface, ids: ReadonlySet<string>): Promise<void> {
  if (ids.size === 0) return
  await update($, activity, value =>
    value.tasks.some(task => ids.has(task.id)) ? { ...value, tasks: value.tasks.filter(task => !ids.has(task.id)) } : value,
  )
}

// Looks for the processes of the tasks due for a check, once for all of them.
async function checkTasks($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const { tasks } = await read($, activity)
  if (!tasks.some(task => task.dueAt <= now)) return

  const tree = await processTree($).catch(() => undefined)
  // No process list: the engine's signals alone, the checks pushed back.
  if (tree === undefined) {
    await update($, activity, value => ({
      ...value,
      tasks: value.tasks.map(task => (task.dueAt <= now ? { ...task, dueAt: now + (CHECKS_MS.at(-1) ?? 900_000) } : task)),
    }))
    return
  }

  const shells = tree.procs.filter(proc => proc.ppid === tree.self && SHELLS.has(proc.name))
  await update($, activity, value => {
    const claimed = new Set(value.tasks.flatMap(task => (task.pid === undefined ? [] : [task.pid])))
    const next: Task[] = []
    for (const task of value.tasks) {
      if (task.dueAt > now) {
        next.push(task)
        continue
      }
      let pid = task.pid !== undefined && shells.some(shell => shell.pid === task.pid) ? task.pid : undefined
      if (pid === undefined && task.pid === undefined) {
        pid = shellOf(task.command, shells.filter(shell => !claimed.has(shell.pid)))?.pid
        if (pid !== undefined) claimed.add(pid)
      }
      // Its process gone once found: the task has ended. Never found, it stays
      // until the engine reports its end.
      if (task.pid !== undefined && pid === undefined) continue
      const step = Math.min(task.step + 1, CHECKS_MS.length - 1)
      const agent = pid === undefined ? task.agent : cliAgentUnder(tree.procs, pid)
      next.push({ ...task, pid, agent, step, dueAt: now + (CHECKS_MS[step] ?? 900_000) })
    }
    return { ...value, tasks: next }
  })
}

// Each followed task's output size at the last refresh, by its id.
const outputSizes = new Map<string, number>()

// The tasks whose output ends with the line Claude Code writes as one ends:
// their end known though no notification said it (one handed over mid-turn,
// a row not drawn) and their process was never found (gone before the first
// check, its command not matched). A file is read once its size held still
// from one refresh to the next, and not again until it changes: a task
// writing all the time is not read, an ended one writes no more. A `!`
// command still in the foreground has ended once its file is gone: Claude
// Code deletes it as the command ends (interrupted, it leaves no row saying so).
async function checkOutputs($: EngineInterface): Promise<void> {
  const { tasks } = await read($, activity)
  const seen = new Map<string, number>()
  const sizes = new Map<string, number>()
  const done = new Set<string>()
  await Promise.all(
    tasks.map(async task => {
      const path = task.output ?? (task.session === undefined ? undefined : knownOutput(task.id, task.session))
      if (path === undefined) return
      const stat = await $.fs.stat(path).catch(() => undefined)
      // A stat that fails (a file held a moment) is no end: the file gone is.
      if (stat === undefined && task.isForeground === true && !(await $.fs.exists(path).catch(() => true))) done.add(task.id)
      if (stat?.kind !== 'file') return
      seen.set(task.id, stat.size)
      if (stat.size !== outputSizes.get(task.id) || stat.size === task.size) return
      sizes.set(task.id, stat.size)
      const text = await $.fs.read(path, { offset: Math.max(0, stat.size - END_BYTES) }).catch(() => undefined)
      if (text !== undefined && hasEndedOutput(text)) done.add(task.id)
    }),
  )
  outputSizes.clear()
  for (const [id, size] of seen) outputSizes.set(id, size)
  if (sizes.size === 0 && done.size === 0) return
  await update($, activity, value => ({
    ...value,
    tasks: value.tasks.flatMap(task => (done.has(task.id) ? [] : [{ ...task, size: sizes.get(task.id) ?? task.size }])),
  }))
}

async function tick($: EngineInterface): Promise<void> {
  await refreshAgents($)
  if (ended.size > 0) {
    const ids = new Set(ended)
    ended.clear()
    await removeTasks($, ids)
  }
  await matchForeground($)
  await checkOutputs($)
  await checkTasks($)
}

// Called by ../register once the session has started: nothing followed yet,
// then its clocks. A tick that fails (the state refused a moment) is left to
// the next one, never thrown at the clock. A terminal still shown (dx
// reloaded) is closed once the clocks run: its task, no longer followed,
// would read as ended. The pane's refresh then forgets it; a failure to tell
// or to close leaves it shown, never fails the start.
export async function startActivity($: EngineInterface): Promise<void> {
  ended.clear()
  outputSizes.clear()
  foreground.clear()
  matchedOutputs.clear()
  bangCalls.clear()
  await update($, activity, () => ({ agents: [], tasks: [] }))
  await refreshAgents($)
  await everyRefresh($, TICK_MS, async () => (await heldSettings($)).refresh, () => tick($))
  $.clock.every(PANE_MS, () => {
    refreshPane($).catch(() => undefined)
  })
  if (await isShowing($, 'task').catch(() => false)) await closePanel($)
}

// Shows a task's terminal in the panel, its output read first: the pane never
// says its file is not found while it is. A click on the task's icon
// (`toggle`) closes the panel instead when it already shows that task.
export async function showTask($: EngineInterface, id: string, toggle = true): Promise<void> {
  const shown = await read($, taskView)
  if (toggle && shown?.id === id && (await isShowing($, 'task'))) {
    await closePanel($)
    await update($, taskView, () => null)
    return
  }
  const task = (await read($, activity)).tasks.find(one => one.id === id)
  if (task === undefined) return
  looked = undefined
  const view: TaskView = {
    id,
    command: task.command,
    startedAt: task.startedAt,
    countedAt: await $.clock.now(),
    session: task.session,
    output: task.output,
    lines: null,
  }
  const withOutput = { ...view, ...(await paneOutput($, view)) }
  await update($, taskView, () => withOutput)
  await showPanel($, 'task')
}

// What `$.ui.resolve` takes: a pane's render event.
type PaneRender = Parameters<EngineInterface['ui']['resolve']>[0]
// Characters of a command its tab shows.
const TAB_COMMAND = 24

// What each tab atop the panel shows when pressed: a content, or a background
// task's terminal.
type TabPress = { view: 'find' | 'notes' | 'settings' } | { task: string }
// The task each terminal's tab shows, by its key; none for the tab in front.
// Rebuilt as the tabs are drawn, it holds the drawn ones alone. Every key
// starts with `pane-task-`, which the press hook matches; the search's, the
// notes' and the settings' tabs are answered by their own features.
let taskTabs = new Map<string, string>()

// Takes up the terminals' tabs a render drew (paneTabs' `actions`), called by
// that render once nothing is awaited any more (../shared/presses), with its
// own presses.
export function keepTaskTabs(actions: Map<string, string>): void {
  taskTabs = actions
}

// A tab pressed where no Client draws (a Button's press): the notes and the
// settings draw only where one does, so their own loading is not needed
// here, and the search starts as the panel shows it (../shared/panes).
async function tabPressed($: EngineInterface, action: TabPress): Promise<void> {
  if ('task' in action) return showTask($, action.task, false)
  await showPanel($, action.view)
}

// The panel's tabs, atop each of its contents: the search, the notes, the
// settings, and a terminal per background task, the one in front marked;
// `rows`, what they take with their margin. Each is drawn by
// ../shared/press.tsx: the terminal selects nothing however the clicks come.
// `actions`, the task each terminal's tab shows, for the render to hand to
// keepTaskTabs.
export async function paneTabs(
  $: EngineInterface,
  e: PaneRender,
  current: PanelView,
  bodyColumns: number,
): Promise<{ tabs: RenderElement; rows: number; actions: Map<string, string> }> {
  // A pane with no column still draws each tab a cell wide, not none.
  const columns = Math.max(1, bodyColumns)
  const elements = $.ui.resolve(e)
  const { Box, Button, Text } = elements
  const { tasks } = await read($, activity)
  const view = await read($, taskView)
  const { findIcon, notesIcon, settingsIcon, monitorIcon } = await heldSettings($)
  const labels: string[] = []
  // A surface with no Client draws a Button, the one way to press there.
  const board = 'Client' in elements ? pressBoard<string>(elements.Client, 'pane-') : undefined
  const tab = (key: string, label: string, isCurrent: boolean, action: TabPress) => {
    labels.push(label)
    if (board === undefined) {
      return (
        <Button key={`pane-${key}`} plain hover={{ bold: true }} onPress={() => (isCurrent ? undefined : tabPressed($, action))}>
          <Text color={isCurrent ? 'claude' : 'subtle'} inverse={isCurrent} bold={isCurrent} wrap="truncate-end">{label}</Text>
        </Button>
      )
    }
    // As wide as drawn, cut to the pane only when longer, in terminal cells as
    // wrappedRows counts them: the region's `width` is in columns.
    const width = cellWidth(label) > columns ? columns : undefined
    const parts = [{ text: label, color: isCurrent ? 'claude' : 'subtle', inverse: isCurrent, bold: isCurrent }]
    return board.press(key, isCurrent || !('task' in action) ? undefined : action.task, parts, { bold: true }, width)
  }
  // A wide glyph is followed by its own cell, then the space; a narrow one by
  // the space alone.
  const icon = (glyph: string) => `${glyph}${iconGap(glyph)}`
  const findTab = tab('find', ` ${icon(findIcon)}${TITLES.find} `, current === 'find', { view: 'find' })
  const notesTab = tab('notes', ` ${icon(notesIcon)}${TITLES.notes} `, current === 'notes', { view: 'notes' })
  const settingsTab = tab('settings', ` ${icon(settingsIcon)}${TITLES.settings} `, current === 'settings', { view: 'settings' })
  const terminals = tasks.map(task => {
    const glyph = task.agent !== undefined ? ROBOT : task.kind === 'monitor' ? monitorIcon : TERMINAL
    const command = task.isForeground === true && task.command === '' ? FOREGROUND_TAB : (task.command.split('\n')[0] ?? '')
    const label = command.length > TAB_COMMAND ? `${command.slice(0, TAB_COMMAND - 1)}…` : command
    return tab(`task-${task.id}`, ` ${icon(glyph)}${label} `, current === 'task' && view?.id === task.id, { task: task.id })
  })

  const tabs = (
    <Box key="pane-tabs" flexShrink={0} flexWrap="wrap" columnGap={1} marginBottom={1}>
      {findTab}
      {notesTab}
      {settingsTab}
      {terminals}
    </Box>
  )
  return { tabs, rows: wrappedRows(labels, columns) + 1, actions: board?.actions ?? new Map() }
}

// Puts a subagent's transcript in view (a click on its icon), or the main
// conversation back when that subagent's is the one in view.
export async function openAgent($: EngineInterface, id: string, viewed: string | undefined): Promise<void> {
  const shown = await $.ui.view(viewed === id ? {} : { agentId: id })
  if (shown.deny !== undefined) $.ui.toast(`dx : ${shown.deny}`)
}

// The tool hooks hand back the call's result whatever becomes of following it.
export function registerActivity(on: On): void {
  // Each terminal's tab pressed atop the panel.
  on('ui.message', { module: /press\.tsx$/, requestId: PANEL, element: /^pane-task-/ }, async ($, e) => {
    const task = taskTabs.get(e.element)
    if (task !== undefined) await showTask($, task, false)

    return {}
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    await refreshAgents($).catch(() => undefined)

    return spawned
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await runningShell(next.signal, () => next(e))
    await followShellCall($, ran, e.command)

    return ran
  })

  // The PowerShell tool, where Claude Code offers it in place of Bash: its
  // tasks are followed as Bash's. The declarations do not list the tool (a
  // hook's description alone names it), so its name fails the filter's type:
  // it is matched by a pattern, and its `command` and `backgroundTaskId` are
  // read where Bash's are, checked first.
  on('tool.call', { tool: /^PowerShell$/ }, async ($, e, next) => {
    const ran = await runningShell(next.signal, () => next(e))
    await followShellCall($, ran, (e as { command?: unknown }).command)

    return ran
  })

  // A `!` command running in the foreground: the run-in-background hint drawn
  // under it, a couple of seconds in, carries its call id. The next tick
  // matches it to its output file (matchForeground).
  on('ui.render', { component: 'ToolProgress' }, async ($, e, next) => {
    const call = e.props.tool_use_id
    if (isBangCall(call) && !bangCalls.has(call)) {
      remember(bangCalls, call)
      foreground.set(call, await $.clock.now())
    }

    return next(e)
  })

  // A `!` command: Claude Code runs it through its shell tool itself, with no
  // `tool.call`, then, once it ends or is moved to the background, keeps two
  // rows, the command and its output. Moved to the background, its output
  // names the task: followed as the model's are, or on from the foreground.
  // Ended, the one followed in the foreground is no longer.
  on('session.append', { door: 'command' }, async ($, e, next) => {
    const kept = await next(e)
    if (e.agentId !== undefined || e.message.type !== 'user') return kept
    const text = e.message.content.flatMap(block => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).at(-1) ?? ''
    const command = bashInputOf(text)
    if (command !== undefined) {
      lastBashInput = command
      return kept
    }
    if (text.startsWith('<bash-stdout>')) await bangEnded($, backgroundedOf(text), lastBashInput ?? '', text).catch(() => undefined)
    lastBashInput = undefined

    return kept
  })

  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => {
    const ran = await next(e)
    const id = ran.deny === undefined && !ran.isError ? ran.result?.taskId : undefined
    const command = e.command ?? ''
    if (id !== undefined) await followTask($, id, 'monitor', command, ran.result).catch(() => undefined)

    return ran
  })

  // An async agent's result names its output file: the folder every task's is in.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const ran = await next(e)
    // Cast: of the kinds of Agent result, only some name a file.
    const file = (ran.result as { outputFile?: string } | undefined)?.outputFile
    const session = ran.deny === undefined && file !== undefined ? await $.session.id().catch(() => undefined) : undefined
    if (session !== undefined && file !== undefined) tasksDir = { session, dir: file.replace(/[\\/][^\\/]+$/, '') }

    return ran
  })

  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const ran = await next(e)
    const id = e.task_id ?? e.shell_id
    if (ran.deny === undefined && id !== undefined) await removeTasks($, new Set([id])).catch(() => undefined)

    return ran
  })

  // A task notification row names the task it reports on, and how it ended.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const task = e.props.task
    if (task?.id !== undefined && task.status !== undefined && ENDED.test(task.status)) ended.add(task.id)

    return next(e)
  })

  // A task notification as it enters the session: its end is known even when
  // no row draws it, as in Claude Code's focus view. The prompt goes on as
  // received, whatever the removal does.
  on('prompt.submit', { origin: { kind: 'task-notification' } }, async ($, e, next) => {
    const ids = endedTasks(e.text)
    if (ids.length > 0) await removeTasks($, new Set(ids)).catch(() => undefined)

    return next(e)
  })

  // The terminal pane: the command whole, wrapped, then as much of the
  // output's end as fits under it. A command taller than the pane scrolls it.
  on('ui.render', { component: 'Pane', requestId: PANEL }, async ($, e, next) => {
    const view = await read($, taskView)
    if (view === null || (await panelView($)) !== 'task') return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const { tabs, rows, actions } = await paneTabs($, e, 'task', e.props.bodyColumns)
    const columns = Math.max(10, e.props.bodyColumns)
    const command = view.command === '' ? FOREGROUND_COMMAND : view.command
    const commandRows = `$ ${command}`
      .split('\n')
      .reduce((rows, line) => rows + Math.max(1, Math.ceil(Array.from(line).length / columns)), 0)
    // Under the tabs, their margin and the rule.
    const room = Math.max(1, e.props.scroll.bodyRows - commandRows - rows - 1)
    const lines = (view.lines ?? []).slice(-room)
    // The rule carries the running time, when the pane is wide enough for it
    // and a cell of the rule on each side.
    const time = ` ${runningTime(view)} `
    const timeWidth = cellWidth(time)
    const rule = timeWidth + 2 <= columns ? `─${time}${'─'.repeat(columns - 1 - timeWidth)}` : '─'.repeat(columns)

    // Nothing is awaited from here on: the tabs drawn replace the last ones.
    keepTaskTabs(actions)
    return (
      <Box flexDirection="column">
        {tabs}
        <Text wrap="wrap"><Text color="claude" bold>$ </Text><Text bold={view.command !== ''} dimColor={view.command === ''}>{command}</Text></Text>
        <Text dimColor>{rule}</Text>
        {view.lines === null && (
          <Text dimColor>
            {view.isFolderMissing === true
              ? 'Dossier temporaire de Claude Code introuvable ou illisible, dx le cherche encore.'
              : 'Fichier de sortie pas encore trouvé, dx le cherche encore.'}
          </Text>
        )}
        {view.lines?.length === 0 && <Text dimColor>Pas encore de sortie.</Text>}
        {lines.map(line => <Text wrap="truncate-end">{line === '' ? ' ' : line}</Text>)}
      </Box>
    )
  })
}
