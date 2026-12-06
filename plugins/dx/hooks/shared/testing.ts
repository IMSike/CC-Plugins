import { mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, ProcessRunInit, ProcessRunResult } from 'claude-code'

// What dx's integration tests share: the engine beneath the plugin, the
// drawings they mount and the acts they repeat. Imported by the *.test.tsx
// files alone, never by the hooks module.

export const NOW = Date.parse('2026-10-25T10:00:00Z')

// A Windows path a hook is handed, from its drive on: off Windows, the
// engine resolves it against its own directory first.
export function windowsPath(path: string): string {
  return path.slice(Math.max(0, path.search(/[A-Za-z]:[\\/]/)))
}

export const BAND = {
  plugin: 'dx',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

// The engine beneath the plugin: a session on Opus started an hour ago, in a
// repository on `dev`; context at 12%, 5-hour window at 20% resetting in 3h24,
// 7-day window at 90% resetting in 1j15h. Each option changes that.
type EngineOptions = {
  // false: no rate limits reported.
  rateLimits?: boolean
  // The session's agents.
  agents?: unknown[]
  // More files to read, by the end of their path; an end with a final `/`, an
  // empty folder.
  files?: Record<string, string>
  // The last modification of the files and folders above, by the end of their
  // path; 0 for the others.
  mtimes?: Record<string, number>
  // Filled with the path of each folder listed.
  listed?: string[]
  // What dx's store holds.
  stored?: Record<string, unknown>
  // The token count at which auto-compaction runs, as a breakdown of the
  // context reads it, its window the model's as when none is set; none, the
  // breakdown absent.
  compactThreshold?: number
  // false: auto-compaction off, the breakdown carrying no threshold.
  compactEnabled?: boolean
  // false: the 5-hour window has not started.
  fiveHour?: boolean
  // Calls refused, as by a session not there yet; `store.set <key>`, the
  // store's writes under that key; `fs.read`, the reads of the files above,
  // as of one over 4 MiB; `fs.list`, every listing; `fs.stat`, the stats of
  // the files above, as of one held by another process.
  refused?: ReadonlySet<string>
  // `session.id` and its start, which a test changes as a `/clear` does.
  session?: { id: string; startedAt?: number }
  // Awaited before the engine answers the session's start.
  beforeStart?: () => Promise<void>
  // Awaited before the engine answers a read of the settings.
  beforeSettings?: () => Promise<void>
  // The session's model and effort setting, which a test changes as `/model`
  // or `/effort` does.
  chosen?: { model: string; effortLevel: string }
  // More environment variables, as `OS` on Windows.
  env?: Record<string, string>
  // The system's programs: what one run exits with, or undefined for one that
  // cannot start; a promise for one that answers late, as on `mock.clock`'s
  // `sleep`. None start by default. `init`: the options it was run with.
  run?: (argv: readonly string[], init?: ProcessRunInit) => ProcessRunResult | undefined | Promise<ProcessRunResult | undefined>
}

// The engine's rule, as observed: an argument matching `settings.json` or
// `settings.local.json`, then, slashes folded and lowercased, a settings file
// under `.claude/`, the words `claude_config_dir`, or one under
// `CLAUDE_CONFIG_DIR`.
function namesSettingsFile(arg: string, configDir: string | undefined): boolean {
  if (!/settings(\.local)?\.json/i.test(arg)) return false
  const fold = (text: string) => text.replace(/[/\\]+/g, '/').toLowerCase()
  const folded = fold(arg)
  if (/\.claude\/(settings|settings\.local|cowork_settings)\.json/.test(folded) || folded.includes('claude_config_dir')) return true
  // Set empty, it is unset, as Claude Code reads it.
  if (configDir === undefined || configDir === '') return false
  return folded.includes(fold(`${configDir}/settings.json`)) || folded.includes(fold(`${configDir}/cowork_settings.json`))
}

export function engine(on: On, options: EngineOptions = {}) {
  const {
    rateLimits = true,
    agents = [],
    files = {},
    mtimes = {},
    listed = [],
    stored = {},
    fiveHour = true,
    compactThreshold,
    compactEnabled = true,
    refused = new Set<string>(),
    session = { id: 's1' },
    beforeStart = async () => {},
    beforeSettings = async () => {},
    chosen = { model: 'claude-opus-5-5', effortLevel: 'xhigh' },
    env = {},
    run = () => undefined,
  } = options
  // dx's store, read back by the tests.
  const store = new Map(Object.entries(stored))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    // A full store refuses the notes.
    if (refused.has('store.set') && e.key.startsWith('notes.')) return { deny: 'store over 4 MiB' }
    // A write refused under that key alone.
    if (refused.has(`store.set ${e.key}`)) return { deny: 'disk full' }
    store.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('session.root', () => (refused.has('session.root') ? { deny: 'session not ready' } : { value: String.raw`C:\Users\dev\repo\app` }))
  mock.env(on, { USERPROFILE: String.raw`C:\Users\dev`, TEMP: String.raw`C:\Users\dev\AppData\Local\Temp`, ...env })
  on('session.id', () => (refused.has('session.id') ? { deny: 'session not ready' } : { value: session.id }))
  on('session.model', () => ({ value: chosen.model }))
  on('session.cwd', () => ({ value: String.raw`C:\Users\dev\repo\app` }))
  on('settings.read', async () => {
    await beforeSettings()
    return { value: { effortLevel: chosen.effortLevel } }
  })
  // Off Windows, the engine resolves the path against its own directory first.
  on('fs.read', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    if (path.endsWith('C:/Users/dev/repo/app/.git/HEAD')) return { value: 'ref: refs/heads/dev\n' }
    const file = Object.keys(files).find(end => path.endsWith(end))
    if (file !== undefined && refused.has('fs.read')) return { deny: 'EACCES' }
    // The range asked, a character standing for a byte.
    const start = e.offset ?? 0
    return file === undefined ? { deny: 'ENOENT' } : { value: (files[file] ?? '').slice(start, e.length === undefined ? undefined : start + e.length) }
  })
  // The repository's `.git`, and the files above.
  on('fs.exists', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    return { value: path.endsWith('C:/Users/dev/repo/app/.git') || Object.keys(files).some(end => path.endsWith(end)) }
  })
  // The folders the files above are in: each of their ends' folders, as found
  // at the end of a path.
  const folders = (path: string) =>
    Object.keys(files).flatMap(end =>
      [...end.matchAll(/\//g)].flatMap(slash => {
        const folder = end.slice(0, slash.index)
        return folder !== '' && path.replace(/\\/g, '/').endsWith(folder) ? [end.slice(slash.index + 1)] : []
      }),
    )
  // A missing folder refused, as by the engine.
  on('fs.list', (_, e) => {
    listed.push(e.path)
    if (refused.has('fs.list')) return { deny: 'listing refused' }
    const inside = folders(e.path)
    if (inside.length === 0) return { deny: 'ENOENT' }
    const names = new Map(inside.filter(rest => rest !== '').map(rest => [rest.split('/')[0] ?? '', rest.includes('/')]))
    // A file's time as `mtimes` sets it, as fs.stat answers it.
    const mtimeOf = (name: string) => Object.entries(mtimes).find(([end]) => `${e.path.replace(/\\/g, '/')}/${name}`.endsWith(end))?.[1] ?? 0
    return {
      value: [...names].map(([name, isDir]) => ({ name, kind: isDir ? 'dir' : 'file', size: 0, mtimeMs: isDir ? 0 : mtimeOf(name), isLink: false }) as const),
    }
  })
  on('fs.stat', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    const kind = folders(path).length > 0 ? 'dir' : Object.keys(files).some(end => path.endsWith(end)) ? 'file' : undefined
    const mtimeMs = Object.entries(mtimes).find(([end]) => path.endsWith(end))?.[1] ?? 0
    const size = kind === 'file' ? (Object.entries(files).find(([end]) => path.endsWith(end))?.[1].length ?? 0) : 0
    // Where the path lands, when asked: the path itself, no link being simulated.
    const realPath = e.resolve ? { realPath: windowsPath(e.path) } : {}
    if (kind === 'file' && refused.has('fs.stat')) return { deny: 'EBUSY' }
    return kind === undefined ? { deny: 'ENOENT' } : { value: { kind, size, mtimeMs, isLink: false, ...realPath } }
  })
  on('session.usage', (_, e) => ({
    value: {
      startedAt: session.startedAt ?? NOW - 3600_000,
      context: {
        window: 200000,
        tokens: 24000,
        percent: 12,
        ...(e.breakdown !== undefined && compactThreshold !== undefined
          ? {
              breakdown: {
                rawMaxTokens: 200000,
                autocompactSource: 'auto',
                ...(compactEnabled ? { autoCompactThreshold: compactThreshold } : {}),
                isAutoCompactEnabled: compactEnabled,
              } as never,
            }
          : {}),
      },
      rateLimits: rateLimits
        ? [
            ...(fiveHour ? [{ kind: 'five_hour', percentUsed: 20, resetsAt: '2026-10-25T13:24:00Z' }] : []),
            { kind: 'seven_day', percentUsed: 90, resetsAt: '2026-10-27T01:00:00Z' },
          ]
        : [],
    },
  }))
  on('session.start', async (_, e) => {
    await beforeStart()

    return { cwd: e.cwd }
  })
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('agent.list', () => ({ value: agents as never }))
  // The system's programs, as `run` answers: none start by default, so
  // tasks are followed from the engine's signals alone.
  // Claude Code refuses a plugin's run whose argument names one of its
  // settings files, as its built-in `cc-plugin-sec-default` mod does
  // (observed in Claude Code 2.1.330), whatever `run` answers: written here
  // on its own, not taken from dx's code, so that dx naming one is caught.
  on('process.run', async (_, e) => {
    if (e.argv.some(arg => namesSettingsFile(arg, env.CLAUDE_CONFIG_DIR))) {
      return { deny: 'a Claude Code settings file is not for plugins outside policy to write; read settings with $.settings.read' }
    }
    const ran = await run(e.argv, e.init)

    return ran === undefined ? { deny: 'no process in tests' } : { value: ran }
  })

  return store
}

// A click on a pressable: a press and a release over a Client of ./press.tsx,
// which the terminal draws for what is pressed inside the panel; a press on a
// Button, which the band keeps.
type Pointed = { type: 'down' | 'up'; x: number; y: number; button: 'left'; in: string }
type Clickable = {
  find: (query: { key: string }) => Promise<{ type: string } | undefined>
  press: (target: { key: string }) => Promise<unknown>
  pointer?: (event: Pointed) => Promise<void>
}
export async function click(drawn: Clickable, key: string): Promise<void> {
  if ((await drawn.find({ key }))?.type !== 'Client' || drawn.pointer === undefined) {
    await drawn.press({ key })
    return
  }
  await drawn.pointer({ type: 'down', x: 0, y: 0, button: 'left', in: key })
  await drawn.pointer({ type: 'up', x: 0, y: 0, button: 'left', in: key })
}

// The views the band asks for.
export function views(on: On) {
  const views: { agentId?: string }[] = []
  on('ui.view', (_, e) => {
    views.push(e)

    return { value: {} }
  })

  return views
}

// The folder the engine writes the session `s1`'s background output to, under
// `<temp>/claude`: a folder named by an id of the engine's own.
export const TASKS = '/claude/5f3a9c21d84e07b6/s1/tasks'

// Where the engine writes the background shell `b1`'s output.
export const OUTPUT = { [`${TASKS}/b1.output`]: 'ready\nlistening on 3000\n' }

// A background shell `b1`, and the panes the band opens: dx's one panel.
export function shell(on: On) {
  const panes: string[] = []
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } as never }))
  on('tool.call', { tool: 'TaskStop' }, () => ({ result: { message: 'stopped' } as never }))
  // The last opened is the tab in front.
  on('ui.panes', () => ({ value: panes.map((id, index) => ({ id, isShown: index === panes.length - 1 })) as never }))
  on('ui.open', (_, e) => {
    if (!panes.includes(e.id)) panes.push(e.id)

    return { value: { isPlaced: true } as never }
  })
  on('ui.close', (_, e) => {
    panes.splice(panes.indexOf(e.id), 1)

    return { value: undefined }
  })

  return panes
}

export const PANE = {
  plugin: 'dx',
  component: 'Pane',
  surface: 'terminal',
  requestId: 'dx-panel',
  props: { title: 'Terminal', isFocused: false, bodyColumns: 60, placement: 'inline', scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

export type Mounted = {
  findAll: (query: { type: string; text: RegExp; in: string }) => Promise<{ props: { color?: string; bold?: boolean } }[]>
}

// The colors of the top border's line, but where a glint lights it.
export async function frameColors(ui: Mounted) {
  return (await ui.findAll({ type: 'Text', text: /─/, in: 'frame-top' })).map(text => text.props.color)
}

export const SETTINGS_PANE = { ...PANE, props: { ...PANE.props, title: 'Réglages', scroll: { offset: 0, bodyRows: 40 } } } as const
export const NOTES_PANE = { ...PANE, props: { ...PANE.props, title: 'Notes', scroll: { offset: 0, bodyRows: 20 } } } as const

// The band's settings icon pressed: the panel on the settings, on `tab` when
// given, else on the tab it opens on.
export async function showSettings($: Engine, tab?: 'appearance' | 'functions') {
  const band = await $.ui.mount(BAND)
  await click(band, 'settings')
  await band.unmount()

  const pane = await $.ui.mount(SETTINGS_PANE)
  if (tab !== undefined) await click(pane, `settings:tab-${tab}`)
  return pane
}
