import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { CANARY_NAME } from './verdict'
import type { Verdict } from './verdict'

const NOW = Date.parse('2026-11-29T10:00:00Z')
const DATA_NAME = 'unattended-cc-plugins'
const DATA = String.raw`C:\Users\dev\.claude\plugins\data\unattended-cc-plugins`
const JOURNAL = `${DATA_NAME}/denials.jsonl`

// A file's key in the test's file system: its path from the data folder's
// name on. The engine resolves a path that is not absolute on its own system
// against the working directory, so on Linux the Windows data folder reaches
// the fs hooks below it.
function fileKey(path: string): string {
  const at = path.indexOf(DATA_NAME)
  return at === -1 ? path : path.slice(at).replace(/\\/g, '/')
}

// Verdicts as Claude Code 2.1.332 gives them in bypass mode.
const REMOVAL: Verdict = {
  decision: 'ask',
  reason: 'Dangerous rm operation detected: the target is the output of a command substitution (`$(...)` or backticks) and cannot be checked before the command runs.',
}
const ASK_RULE: Verdict = { decision: 'ask', reason: 'Claude requested permissions to use Bash.', rule: 'Bash(git push:*)' }

type EngineOptions = {
  // The session's permission mode, as the canaries' verdicts tell it.
  mode?: 'bypassPermissions' | 'default'
  // Core's verdict on a command; an allow for the others.
  verdicts?: Record<string, Verdict>
  // The journal's text before the test.
  journal?: string
  // Each query's tool and input, as the engine heard it.
  checked?: { tool: string; input: unknown }[]
  // false: every write refused, as on a full disk.
  writable?: boolean
}

// The engine beneath the plugin: core's verdicts, the plugin's data folder,
// the files it writes, and a tool that runs whatever is allowed.
function engine(on: On, options: EngineOptions = {}) {
  const { mode = 'bypassPermissions', verdicts = {}, checked = [], writable = true } = options
  const files = new Map<string, string>(options.journal === undefined ? [] : [[JOURNAL, options.journal]])
  mock.clock(on, { now: NOW })
  mock.env(on, { USERPROFILE: String.raw`C:\Users\dev` })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: String.raw`C:\Users\dev\repo\app` }))
  on('fs.exists', (_, e) => ({ value: files.has(fileKey(e.path)) }))
  on('fs.read', (_, e) => {
    const text = files.get(fileKey(e.path))
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('fs.write', (_, e) => {
    if (!writable) return { deny: 'disk full' }
    files.set(fileKey(e.path), e.text)
    return { value: undefined }
  })
  on('tool.check', (_, e) => {
    checked.push({ tool: e.tool, input: e.input })
    const command = (e.input as { command?: string }).command
    const isCanary = command === CANARY_NAME || e.tool === 'Write' || e.tool === 'WebFetch'
    if (isCanary) return mode === 'bypassPermissions' ? { decision: 'allow' } : { decision: 'ask', reason: 'This command requires approval' }
    return verdicts[command ?? ''] ?? { decision: 'allow' }
  })
  on('tool.run', { tool: ['Bash', 'Monitor'] }, () => ({ result: 'ran' as never }))

  return files
}

function journalLines(files: Map<string, string>): Record<string, unknown>[] {
  return (files.get(JOURNAL) ?? '')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

test('bypass mode: a removal Claude Code would ask about is refused, its reason told, the refusal kept', async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  const files = engine(on, { verdicts: { [command]: REMOVAL } })

  const result = await $.tool.call({ tool: 'Bash', command, agentId: 'a1' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('Refus automatique (plugin unattended)')
  expect(result.text).toContain(REMOVAL.reason ?? '')
  expect(result.text).toContain('Ne relance pas la commande à l’identique')

  const [line] = journalLines(files)
  expect(line).toEqual({
    ts: '2026-11-29T10:00:00.000Z',
    session: 's1',
    agentId: 'a1',
    cwd: String.raw`C:\Users\dev\repo\app`,
    tool: 'Bash',
    cause: 'dangerousRemoval',
    command,
  })
})

test('bypass mode: an ask rule is refused too, the model told not to work around it', async ($, on) => {
  const files = engine(on, { verdicts: { 'git push origin main': ASK_RULE } })

  const result = await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('« Bash(git push:*) »')
  expect(result.text).toContain('ne la contourne pas')
  expect(journalLines(files)[0]).toMatchObject({ cause: 'askRule', rule: 'Bash(git push:*)', agentId: null })
})

test('bypass mode: Monitor’s commands are guarded as Bash’s', async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  engine(on, { verdicts: { [command]: REMOVAL } })

  const result = await $.tool.call({ tool: 'Monitor', command, description: 'x' } as never)
  expect(result.isError).toBe(true)
  expect(result.text).toContain('plugin unattended')
})

test('bypass mode: what Claude Code allows runs, without a canary asked', async ($, on) => {
  const checked: EngineOptions['checked'] = []
  engine(on, { checked })

  const result = await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  expect(result.isError).not.toBe(true)
  expect(checked.map(check => check.tool)).toEqual(['Bash'])
})

test('another mode: the guard answers nothing, Claude Code asks as before', async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  const files = engine(on, { mode: 'default', verdicts: { [command]: REMOVAL } })

  const result = await $.tool.call({ tool: 'Bash', command })
  // Nobody answers the ask in a test: refused by the engine, not by the guard.
  expect(result.text ?? '').not.toContain('plugin unattended')
  expect(files.has(JOURNAL)).toBe(false)
})

test('a plugin’s query is left as Claude Code answers it', async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  engine(on, { verdicts: { [command]: REMOVAL } })

  expect(await $.tool.check({ tool: 'Bash', input: { command } })).toMatchObject({ decision: 'ask' })
})

test('journal off: refused all the same, nothing written', { options: { journal: false } }, async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  const files = engine(on, { verdicts: { [command]: REMOVAL } })

  const result = await $.tool.call({ tool: 'Bash', command })
  expect(result.text).toContain('plugin unattended')
  expect(files.has(JOURNAL)).toBe(false)
})

test('the journal adds to what it holds', async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  const files = engine(on, { verdicts: { [command]: REMOVAL }, journal: '{"cause":"older"}\n' })

  await $.tool.call({ tool: 'Bash', command })
  expect(journalLines(files).map(line => line.cause)).toEqual(['older', 'dangerousRemoval'])
})

test('a journal that cannot be written keeps nothing from the refusal', async ($, on) => {
  const command = 'rm -rf "$(echo victim)"'
  engine(on, { verdicts: { [command]: REMOVAL }, writable: false })

  const result = await $.tool.call({ tool: 'Bash', command })
  expect(result.text).toContain('plugin unattended')
})
