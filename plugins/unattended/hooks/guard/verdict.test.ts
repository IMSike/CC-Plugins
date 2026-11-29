import { expect, test } from 'claude-code/testing'

import { appendLine, CANARY_NAME, canaryCalls, causeOf, commandOf, isBypass, joinPath, refusal } from './verdict'

// Reasons as Claude Code 2.1.332 gives them in bypass mode.
const REMOVAL =
  'Dangerous rm operation detected: the target is the output of a command substitution (`$(...)` or backticks) and cannot be checked before the command runs.'
const UNREAD = "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal."

test('the cause of an ask, from its verdict', () => {
  expect(causeOf({ decision: 'ask', reason: REMOVAL })).toBe('dangerousRemoval')
  expect(causeOf({ decision: 'ask', reason: UNREAD })).toBe('unreadCommand')
  expect(causeOf({ decision: 'ask', reason: 'x', rule: 'Bash(git push:*)' })).toBe('askRule')
  expect(causeOf({ decision: 'ask', reason: 'x', setting: 'permissions.blockReadsOutsideWorkingDirectories' })).toBe('setting')
  expect(causeOf({ decision: 'ask', reason: 'x', hook: 'PreToolUse' })).toBe('hook')
  expect(causeOf({ decision: 'ask', reason: 'x', plugin: 'other', rule: 'Bash' })).toBe('plugin')
  expect(causeOf({ decision: 'ask' })).toBe('other')
})

test('the command of a call, none when absent, empty or not text', () => {
  expect(commandOf({ command: 'ls' })).toBe('ls')
  expect(commandOf({ command: '   ' })).toBeUndefined()
  expect(commandOf({ command: 42 })).toBeUndefined()
  expect(commandOf({ ws: { url: 'wss://x' } })).toBeUndefined()
  expect(commandOf(null)).toBeUndefined()
  expect(commandOf('ls')).toBeUndefined()
})

test('the canaries: a command, a write in the home folder, a fetch', () => {
  const calls = canaryCalls(String.raw`C:\Users\dev\\`)
  expect(calls.map(call => call.tool)).toEqual(['Bash', 'Write', 'WebFetch'])
  expect(calls[0]?.input.command).toBe(CANARY_NAME)
  expect(calls[1]?.input.file_path).toBe(String.raw`C:\Users\dev\unattended-canary-7f3a.txt`)
  expect(canaryCalls('/home/dev')[1]?.input.file_path).toBe('/home/dev/unattended-canary-7f3a.txt')
})

test('a file in a folder, joined with the folder’s own separator', () => {
  expect(joinPath(String.raw`C:\data\\`, 'denials.jsonl')).toBe(String.raw`C:\data\denials.jsonl`)
  expect(joinPath('/data/', 'denials.jsonl')).toBe('/data/denials.jsonl')
  expect(joinPath('/data', 'denials.jsonl')).toBe('/data/denials.jsonl')
})

test('bypass mode: every canary allowed, and at least one', () => {
  expect(isBypass([{ decision: 'allow' }, { decision: 'allow' }, { decision: 'allow' }])).toBe(true)
  expect(isBypass([{ decision: 'allow' }, { decision: 'ask' }, { decision: 'allow' }])).toBe(false)
  expect(isBypass([{ decision: 'allow' }, { decision: 'deny' }])).toBe(false)
  expect(isBypass([])).toBe(false)
})

test('a refusal the model can work around: Claude Code’s reason, rewrite, go on', () => {
  const text = refusal('dangerousRemoval', { decision: 'ask', reason: REMOVAL })
  expect(text).toContain('plugin unattended')
  expect(text).toContain(`Raison donnée par Claude Code : ${REMOVAL}`)
  expect(text).toContain('Ne relance pas la commande à l’identique')
  expect(text).toContain('Poursuis ta tâche sans t’arrêter ni attendre de réponse')
  expect(text).toMatch(/que si tu penses que ce plugin s’est déclenché à tort/)
})

test('a refusal of what a person asked to confirm: no way around it, told in the report', () => {
  const text = refusal('askRule', { decision: 'ask', reason: 'x', rule: 'Bash(git push:*)' })
  expect(text).toContain('« Bash(git push:*) »')
  expect(text).toContain('ne la contourne pas')
  expect(text).toContain('indique dans ton compte rendu final')
  expect(text).not.toContain('réécris-la')
})

test('the journal keeps the newest lines up to its limit', () => {
  expect(appendLine('', '{"a":1}')).toBe('{"a":1}\n')
  expect(appendLine('{"a":1}\n\n', '{"a":2}')).toBe('{"a":1}\n{"a":2}\n')
  expect(appendLine('1\n2\n3\n', '4', 3)).toBe('2\n3\n4\n')
})
