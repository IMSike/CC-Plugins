import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { PromptSubmitInput, SessionAppendInput } from 'claude-code'

import { TERMINAL } from '../shared/crew'
import { BAND, click, engine, NOTES_PANE, NOW, OUTPUT, PANE, SETTINGS_PANE, shell, TASKS } from '../shared/testing'

// The engine names the folder above the session's as it likes (an id of its
// own, once the project's directory): dx finds it on disk, no agent having
// named it.
test("a background shell's icon opens its command and output, and closes them", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  const panes = shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  expect(panes).toEqual(['dx-panel'])

  const pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Text', text: /^npm run dev$/ }))?.props.bold).toBe(true)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()

  await click(ui, 'crew-b1')
  expect(panes).toEqual([])
  await ui.unmount()
})

// A row Claude Code keeps for a `!` command, the main conversation's or a
// subagent's (`agentId`).
const bashRows = ($: Engine) => {
  const append = ($.session as unknown as { append: (e: SessionAppendInput) => Promise<unknown> }).append
  return (uuid: string, text: string, agentId?: string) =>
    append({ message: { type: 'user', role: 'user', content: [{ type: 'text', text }] }, door: 'command', origin: { kind: 'composer' }, uuid, agentId })
}

// Whether the border shows each task's icon.
const icons = async ($: Engine, ...ids: string[]) => {
  const ui = await $.ui.mount(BAND)
  const found: boolean[] = []
  for (const id of ids) found.push((await ui.find({ key: `crew-${id}` })) !== undefined)
  await ui.unmount()
  return found
}

// A command the person ran with `!` and moved to the background: no
// `tool.call`, the two rows Claude Code keeps tell the task, its command and
// its output file.
test('a `!` command moved to the background gets its icon, which opens its terminal', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  const panes = shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const row = bashRows($)
  const temp = String.raw`C:\Users\dev\AppData\Local\Temp`
  const stdout = (id: string) =>
    `<bash-stdout>Command was manually backgrounded by user with ID: ${id}. Output is being written to: ${temp}${TASKS.replace(/\//g, '\\')}\\${id}.output.</bash-stdout><bash-stderr></bash-stderr>`

  // A subagent's rows, or a command that ended in the foreground: no task.
  await row('u1', '<bash-input>npm run dev</bash-input>', 'a1')
  await row('u2', stdout('b9'), 'a1')
  await row('u3', '<bash-input>ls</bash-input>')
  await row('u4', '<bash-stdout>README.md</bash-stdout><bash-stderr></bash-stderr>')
  await row('u5', '<bash-input>npm run dev</bash-input>')
  await row('u6', stdout('b1'))

  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b9' })).toBeUndefined()
  await click(ui, 'crew-b1')
  expect(panes).toEqual(['dx-panel'])
  await ui.unmount()

  const pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Text', text: /^npm run dev$/ }))?.props.bold).toBe(true)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

// A `!` command running in the foreground: the hint drawn under it carries a
// call id of its own (`…:inner`), its output file is the one shell output of
// the session's tasks folder that fits. Its command is told once it leaves the
// foreground.
const hint = (id: string) =>
  ({
    plugin: 'dx',
    component: 'ToolProgress',
    requestId: `p-${id}`,
    surface: 'terminal',
    props: { tool_use_id: id, kind: 'background_hint', hint: '(ctrl+b to run in background)' },
  }) as const

test('a `!` command in the foreground gets its icon, its command told as it moves to the background', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b6.output`]: 'old\n', [`${TASKS}/b7.output`]: 'compiling\n' }
  // b6: an output older than the command, not its own.
  engine(on, { files, mtimes: { [`${TASKS}/b6.output`]: NOW - 60_000, [`${TASKS}/b7.output`]: NOW - 2000 } })
  const panes = shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const row = bashRows($)

  // A model's call draws the same hint: not a `!` command.
  const model = await $.ui.mount(hint('toolu_01'))
  await model.unmount()
  await clock.advance(3000)
  const none = await $.ui.mount(BAND)
  expect(await none.find({ key: 'crew-b7' })).toBeUndefined()
  await none.unmount()

  const drawn = await $.ui.mount(hint('3f2a:inner'))
  await drawn.unmount()
  await clock.advance(3000)
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b6' })).toBeUndefined()
  expect((await ui.find({ key: 'crew-b7' }))?.type).toBeDefined()
  await click(ui, 'crew-b7')
  expect(panes).toEqual(['dx-panel'])
  await ui.unmount()

  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^\(commande ! au premier plan/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /^compiling$/ })).toBeDefined()
  await pane.unmount()

  // Moved to the background (Ctrl+B): the same task, its command now known.
  await row('u1', '<bash-input>npm run build</bash-input>')
  await row('u2', '<bash-stdout>Command was manually backgrounded by user with ID: b7. Output is being written to: /tmp/claude/p/s/tasks/b7.output.</bash-stdout>')
  await clock.advance(1000)
  const told = await $.ui.mount(PANE)
  expect((await told.find({ type: 'Text', text: /^npm run build$/ }))?.props.bold).toBe(true)
  await told.unmount()

  // In the background, its file no longer means it ended.
  delete files[`${TASKS}/b7.output`]
  await clock.advance(3000)
  const kept = await $.ui.mount(BAND)
  expect(await kept.find({ key: 'crew-b7' })).toBeDefined()
  await kept.unmount()
})

test('a `!` command in the foreground leaves the border as it ends, or as its output file goes', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b7.output`]: '' }
  const mtimes: Record<string, number> = { [`${TASKS}/b7.output`]: NOW }
  engine(on, { files, mtimes })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const row = bashRows($)

  // Ended: its two rows.
  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(3000)
  expect(await icons($, 'b7')).toEqual([true])
  await row('u1', '<bash-input>ls</bash-input>')
  await row('u2', '<bash-stdout>README.md</bash-stdout><bash-stderr></bash-stderr>')
  expect(await icons($, 'b7')).toEqual([false])

  // Interrupted: no row, its output file deleted.
  delete files[`${TASKS}/b7.output`]
  files[`${TASKS}/b8.output`] = ''
  mtimes[`${TASKS}/b8.output`] = NOW + 3000
  await (await $.ui.mount(hint('b:inner'))).unmount()
  await clock.advance(3000)
  expect(await icons($, 'b8')).toEqual([true])
  delete files[`${TASKS}/b8.output`]
  await clock.advance(3000)
  expect(await icons($, 'b8')).toEqual([false])
})

test("an ended `!` command's terminal tells its command and keeps its last lines", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b7.output`]: 'compiling\n' }
  const listed: string[] = []
  engine(on, { files, mtimes: { [`${TASKS}/b7.output`]: NOW }, listed })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const row = bashRows($)

  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(3000)
  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b7')
  await ui.unmount()

  // Ended: its rows, then its file deleted.
  await row('u1', '<bash-input>npm run build</bash-input>')
  await row('u2', '<bash-stdout>done</bash-stdout><bash-stderr></bash-stderr>')
  delete files[`${TASKS}/b7.output`]
  await clock.advance(1000)
  const looks = listed.length
  await clock.advance(30_000)
  const pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Text', text: /^npm run build$/ }))?.props.bold).toBe(true)
  expect(await pane.find({ type: 'Text', text: /^compiling$/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /pas encore trouvé/ })).toBeUndefined()
  await pane.unmount()
  // No more looked for on disk.
  expect(listed.length).toBe(looks)
})

// Interrupted, a command leaves no row: its file gone, its terminal keeps
// what it last showed.
test("a `!` command's terminal keeps its last lines as its output file goes", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b7.output`]: 'compiling\n' }
  engine(on, { files, mtimes: { [`${TASKS}/b7.output`]: NOW } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(3000)
  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b7')
  await ui.unmount()
  await clock.advance(1000)

  delete files[`${TASKS}/b7.output`]
  await clock.advance(3000)
  expect(await icons($, 'b7')).toEqual([false])
  await clock.advance(3000)
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^compiling$/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /pas encore trouvé/ })).toBeUndefined()
  await pane.unmount()
})

// A conversation gone on under another id in the same Claude Code, its
// shells writing on in the first one's tasks folder: a file a row names
// tells that folder, and the next `!` command's is found
// there.
test('a `!` command in the foreground is matched in the tasks folder a row named', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b7.output`]: 'compiling\n' }
  engine(on, { files, mtimes: { [`${TASKS}/b7.output`]: NOW }, session: { id: 's2' } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const row = bashRows($)

  await row('u1', '<bash-input>sleep 60</bash-input>')
  await row('u2', `<bash-stdout>Command was manually backgrounded by user with ID: b5. Output is being written to: ${TASKS}/b5.output.</bash-stdout><bash-stderr></bash-stderr>`)
  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(3000)
  expect(await icons($, 'b7')).toEqual([true])
})

test('a `!` command seen while the session id cannot be read is given up in time', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const refused = new Set(['session.id'])
  engine(on, { files: { [`${TASKS}/b7.output`]: '' }, mtimes: { [`${TASKS}/b7.output`]: NOW }, refused })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(12_000)
  refused.delete('session.id')
  await clock.advance(3000)
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b7' })).toBeUndefined()
  await ui.unmount()
})

test('a `!` command in the foreground stays while its output file cannot be read a moment', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b7.output`]: '' }
  const refused = new Set<string>()
  engine(on, { files, mtimes: { [`${TASKS}/b7.output`]: NOW }, refused })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(3000)
  expect(await icons($, 'b7')).toEqual([true])
  refused.add('fs.stat')
  await clock.advance(3000)
  expect(await icons($, 'b7')).toEqual([true])
  refused.delete('fs.stat')
  delete files[`${TASKS}/b7.output`]
  await clock.advance(3000)
  expect(await icons($, 'b7')).toEqual([false])
})

// A shell call of Claude's or a subagent's writes a file of its own in the
// same folder while it runs: which is the command's is not told then, nor
// while two files fit.
test("a `!` command's file is matched only once no shell call runs and no other file fits", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = { [`${TASKS}/b7.output`]: '' }
  engine(on, { files, mtimes: { [`${TASKS}/b7.output`]: NOW - 2000, [`${TASKS}/b8.output`]: NOW - 1000 } })
  // The call answered here, ahead of shell()'s, once released.
  let release = () => {}
  on('tool.call', { tool: 'Bash' }, () => new Promise(resolve => {
    release = () => resolve({ result: { stdout: '', stderr: '', interrupted: false } as never })
  }))
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // A subagent's call running, its file not written yet: b7 alone fits.
  const running = $.tool.call({ tool: 'Bash', command: 'npm test', agentId: 'a1' } as never)
  await (await $.ui.mount(hint('a:inner'))).unmount()
  await clock.advance(3000)
  expect(await icons($, 'b7', 'b8')).toEqual([false, false])

  // Returned, its file b8 not yet gone: two files fit.
  files[`${TASKS}/b8.output`] = ''
  release()
  await running
  await clock.advance(3000)
  expect(await icons($, 'b7', 'b8')).toEqual([false, false])

  // Its file gone: the command's alone.
  delete files[`${TASKS}/b8.output`]
  await clock.advance(3000)
  expect(await icons($, 'b7', 'b8')).toEqual([true, false])
})

// The PowerShell tool, where Claude Code offers it: its tasks followed as Bash's.
test("a PowerShell tool's background task gets its icon", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  shell(on)
  on('tool.call', { tool: /^PowerShell$/ }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } as never }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'PowerShell', command: 'npm run dev', run_in_background: true } as never)

  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b1' })).toBeDefined()
  await ui.unmount()
})

// The rule under the command tells how long the task has run, counted while
// the pane shows it, and stops counting once the task has ended.
test("a shell's terminal tells how long it has run, then that it ended", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const rule = async (bodyColumns: number = PANE.props.bodyColumns) => {
    const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns } })
    const text = (await pane.find({ type: 'Text', text: /^─+( .* ─+)?$/ }))?.text
    await pane.unmount()
    return text
  }
  expect(await rule()).toMatch(/^─ actif depuis 0m00 ─+$/)
  // Too narrow for it, the rule alone.
  expect(await rule(15)).toBe('─'.repeat(15))

  await clock.advance(5000)
  expect(await rule()).toMatch(/^─ actif depuis 0m05 ─+$/)

  await $.tool.call({ tool: 'TaskStop', task_id: 'b1' })
  await clock.advance(5000)
  expect(await rule()).toMatch(/^─ terminé après 0m05 ─+$/)
})

// dx reloaded follows no task any more: the terminal shown is closed, never
// left to say its task ended.
test('a terminal shown as dx starts again is closed', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  const panes = shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  expect(panes).toEqual(['dx-panel'])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(panes).toEqual([])
})

// What the panel shows unreadable as dx starts again: the terminal is left
// shown, and the activity's start does not fail for it.
test("a panel that cannot be read as dx starts again leaves the activity's start whole", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  const panes = shell(on)
  const logged: string[] = []
  on('ui.log', (_, e) => {
    logged.push(e.text)

    return { value: undefined }
  })
  let isPanelRefused = false
  on('state.get', { plugin: 'dx', key: 'panel' }, (_, e, next) => (isPanelRefused ? { deny: 'refused' } : next(e)))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()

  isPanelRefused = true
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(panes).toEqual(['dx-panel'])
  expect(logged.some(text => /^dx : démarrage échoué, activité /.test(text))).toBe(false)
})

// A `/clear` goes on under a new session id: a task started after it writes
// to that session's folder, not to the one found before.
test("a task started after a /clear shows its output, from the new session's folder", async ($, on) => {
  mock.clock(on, { now: NOW })
  const session = { id: 's1' }
  const files = { ...OUTPUT, '/claude/5f3a9c21d84e07b6/s2/tasks/m1.output': 'tail started\n' }
  engine(on, { files, session })
  shell(on)
  on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1' } as never }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  session.id = 's2'
  await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log' } as never)

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-m1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^tail started$/ })).toBeDefined()
  await pane.unmount()
})

// The folder an Agent result named is the engine's own: after a `/clear`, the
// new session's is beside it, found with no look on disk (every listing
// refused).
test('after a /clear, a tasks folder learned from an agent moves to the new session', async ($, on) => {
  mock.clock(on, { now: NOW })
  const session = { id: 's1' }
  const files = { '/claude/9f3a/s2/tasks/m1.output': 'tail started\n' }
  engine(on, { files, session, refused: new Set(['fs.list']) })
  shell(on)
  on('tool.call', { tool: 'Agent' }, () => ({ result: { outputFile: String.raw`C:\Temp\claude\9f3a\s1\tasks\a1.output` } as never }))
  on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1' } as never }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Agent', prompt: 'look', description: 'look', run_in_background: true } as never)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  session.id = 's2'
  await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log' } as never)

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-m1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^tail started$/ })).toBeDefined()
  await pane.unmount()
})

// A session id that cannot be read for a moment never loses a task: the last
// one known finds its output; none known, the task is followed all the same.
test('a task started while the session id cannot be read is still followed', async ($, on) => {
  mock.clock(on, { now: NOW })
  const refused = new Set<string>()
  const files = { ...OUTPUT, [`${TASKS}/m1.output`]: 'tail started\n' }
  engine(on, { files, refused })
  shell(on)
  on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1' } as never }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  refused.add('session.id')
  await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log' } as never)

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-m1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^tail started$/ })).toBeDefined()
  await pane.unmount()
})

test('a first task started while the session id cannot be read is followed, its output unknown', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { refused: new Set(['session.id']) })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b1' })).toBeDefined()
  await ui.unmount()
})

// The engine creates the tasks folder with the session's first background
// task, maybe after its result: not there then, it is looked for again.
test('a tasks folder created after the task started is found on a later refresh', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = {}
  engine(on, { files })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  Object.assign(files, OUTPUT)
  await clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

test('an ended task whose output file was not found yet is still looked for', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = {}
  engine(on, { files })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  await $.tool.call({ tool: 'TaskStop', task_id: 'b1' })
  await clock.advance(1000)
  await clock.advance(1000)
  Object.assign(files, OUTPUT)
  await clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

// A folder named by an agent's result may not be the one the shells write
// to: the task's file missing from it, it is looked for on disk, and the
// folder holding it is the one known from then on (every listing refused).
test("a known folder without the task's output file is looked past, and replaced", async ($, on) => {
  mock.clock(on, { now: NOW })
  const refused = new Set<string>()
  engine(on, { files: { ...OUTPUT, [`${TASKS}/m1.output`]: 'tail started\n' }, refused })
  shell(on)
  on('tool.call', { tool: 'Agent' }, () => ({ result: { outputFile: String.raw`C:\Temp\claude\9f3a\s1\tasks\a1.output` } as never }))
  on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1' } as never }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Agent', prompt: 'look', description: 'look', run_in_background: true } as never)
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()

  refused.add('fs.list')
  await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log' } as never)
  await click(ui, 'crew-m1')
  await ui.unmount()
  const monitor = await $.ui.mount(PANE)
  expect(await monitor.find({ type: 'Text', text: /^tail started$/ })).toBeDefined()
  await monitor.unmount()
})

// A temporary directory variable that cannot be read leaves the next one.
test('a temporary directory variable refused is passed over', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('env.get', { name: 'CLAUDE_CODE_TMPDIR' }, () => ({ deny: 'variable refused' }))
  engine(on, { files: OUTPUT })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

// The temporary folder as Claude Code takes it: TMPDIR before TEMP off
// Windows; on Windows TEMP before TMP, then `temp` in the system folder.
// Listed as the engine resolves it.
for (const [env, folder] of [
  [{ TMPDIR: '/var/tmp' }, '/var/tmp/claude'],
  [{ OS: 'Windows_NT', TMPDIR: '/var/tmp', TMP: 'C:\\Tmp', TEMP: 'C:\\Temp' }, 'C:/Temp/claude'],
  [{ OS: 'Windows_NT', TEMP: '', SystemRoot: 'C:\\Windows' }, 'C:/Windows/temp/claude'],
] as const) {
  test(`the temporary folder is ${folder} with ${Object.keys(env).join(', ')}`, async ($, on) => {
    mock.clock(on, { now: NOW })
    const listed: string[] = []
    engine(on, { files: OUTPUT, listed, env })
    shell(on)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
    expect(listed[0]?.replace(/\\/g, '/')).toEndWith(folder)
  })
}

// No variable set off Windows: `/tmp`, Node's own temporary folder.
test('without a temporary directory variable, /tmp is looked into off Windows', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('env.get', { name: 'TEMP' }, () => ({ value: undefined }))
  const listed: string[] = []
  engine(on, { files: OUTPUT, listed })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  expect(listed.some(path => path.replace(/\\/g, '/').endsWith('/tmp/claude'))).toBe(true)
  await pane.unmount()
})

// No `<temp>/claude` folder: the pane says so, and dx keeps looking.
test('a temporary folder not found is said, and looked for until found', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files: Record<string, string> = {}
  engine(on, { files })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const missing = await $.ui.mount(PANE)
  expect(await missing.find({ type: 'Text', text: /^Dossier temporaire de Claude Code introuvable ou illisible/ })).toBeDefined()
  expect(await missing.find({ type: 'Text', text: /^Fichier de sortie/ })).toBeUndefined()
  await missing.unmount()

  Object.assign(files, OUTPUT)
  await clock.advance(1000)
  const found = await $.ui.mount(PANE)
  expect(await found.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  expect(await found.find({ type: 'Text', text: /introuvable/ })).toBeUndefined()
  await found.unmount()
})

// Its file known, the task is shown with its output read: never said not
// found, not even before the first read.
test('a task whose output file is known is never shown as not found', async ($, on) => {
  mock.clock(on, { now: NOW })
  const written: unknown[] = []
  on('state.set', { plugin: 'dx', key: 'taskView' }, (_, e, next) => {
    written.push(e.value)
    return next(e)
  })
  engine(on, { files: OUTPUT })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  expect(written.length).toBeGreaterThan(0)
  expect(JSON.stringify(written)).not.toContain('"lines":null')
})

// The shown task's view unreadable for a moment: that refresh fails, the
// pane's clock goes on.
test("a pane refresh that fails leaves the pane's clock running", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  let isRefused = false
  let denied = 0
  on('state.get', { plugin: 'dx', key: 'taskView' }, (_, e, next) => {
    if (!isRefused) return next(e)
    denied += 1
    return { deny: 'state refused' }
  })
  const files = { ...OUTPUT }
  engine(on, { files })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  isRefused = true
  await clock.advance(1000)
  expect(denied).toBe(1)
  isRefused = false
  Object.assign(files, { [`${TASKS}/b1.output`]: 'ready\nlistening on 3001\n' })
  await clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3001$/ })).toBeDefined()
  await pane.unmount()
})

// Not found, the pane says it is still looked for.
test('an output file not found yet is said to be looked for', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: { [`${TASKS}/b0.output`]: 'done\n' } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: 'Fichier de sortie pas encore trouvé, dx le cherche encore.' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /illisible|Pas encore de sortie/ })).toBeUndefined()
  await pane.unmount()
})

// The file there, the shell has written nothing in it yet.
test('an empty output file is no output so far', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: { [`${TASKS}/b1.output`]: '' } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: 'Pas encore de sortie.' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /trouvé|illisible/ })).toBeUndefined()
  await pane.unmount()
})

// A session resumed across the engine's change of folder names has both: the
// project's directory, encoded, holds no file of it, however recent.
test("the folder holding the task's own output file is the one read", async ($, on) => {
  mock.clock(on, { now: NOW })
  const old = '/claude/C--Users-dev-repo-app/s1/tasks'
  engine(on, { files: { [`${old}/`]: '', ...OUTPUT }, mtimes: { [old]: NOW, [TASKS]: NOW - 60_000 } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

test('of several folders holding the output file, the newest is read', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = {
    '/claude/0a1b/s1/tasks/b1.output': 'old run\n',
    [`${TASKS}/b1.output`]: 'listening on 3000\n',
    '/claude/C--Users-dev-repo-app/s1/tasks/b1.output': 'older run\n',
  }
  const mtimes = { '/claude/0a1b/s1/tasks/b1.output': NOW - 60_000, [`${TASKS}/b1.output`]: NOW, '/claude/C--Users-dev-repo-app/s1/tasks/b1.output': NOW - 120_000 }
  engine(on, { files, mtimes })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

// A task started before a `/clear` writes on in its own session's folder.
test('a task shown across a /clear is looked for in its own session', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const session = { id: 's1' }
  const files: Record<string, string> = {}
  engine(on, { files, session })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  session.id = 's2'
  Object.assign(files, OUTPUT)
  await clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^listening on 3000$/ })).toBeDefined()
  await pane.unmount()
})

// Each look lists `<temp>/claude`: every second for 30 s, then every 10 s.
test('an output file not found is looked for less often after 30 s', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const listed: string[] = []
  engine(on, { listed })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const looks = async (ms: number) => {
    const before = listed.length
    for (let elapsed = 0; elapsed < ms; elapsed += 1000) await clock.advance(1000)
    return listed.length - before
  }
  expect(await looks(29_000)).toBe(29)
  expect(await looks(10_000)).toBe(1)
  expect(await looks(10_000)).toBe(1)
})

// An output the engine refuses to read: the reason shown.
test('an output file that cannot be read shows why', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT, refused: new Set(['fs.read']) })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^\(sortie illisible : .*EACCES\)$/ })).toBeDefined()
  await pane.unmount()
})

test('a long output is read from near its end only, its last line shown', async ($, on) => {
  mock.clock(on, { now: NOW })
  const offsets: (number | undefined)[] = []
  on('fs.read', { path: /b1\.output$/ }, (_, e, next) => {
    offsets.push(e.offset)
    return next(e)
  })
  const lines = Array.from({ length: 20_000 }, (_, i) => `ligne ${i + 1}`)
  engine(on, { files: { [`${TASKS}/b1.output`]: `${lines.join('\n')}\n` } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^ligne 20000$/ })).toBeDefined()
  await pane.unmount()
  expect(offsets.length).toBeGreaterThan(0)
  expect(offsets.every(offset => offset !== undefined && offset > 0)).toBe(true)
})

test('a long output of one line, a progress bar redrawn in place, still shows', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: { [`${TASKS}/b1.output`]: 'x'.repeat(70_000) } })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: 'Pas encore de sortie.' })).toBeUndefined()
  expect(await pane.find({ type: 'Text', text: /^x+$/ })).toBeDefined()
  await pane.unmount()
})

test("the panel's tabs lead from the notes to a terminal and the settings", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  const panes = shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'notes')
  await ui.unmount()
  const notes = await $.ui.mount(NOTES_PANE)
  expect((await notes.find({ type: 'Text', text: /  Notes $/, in: 'pane-notes' }))?.props.inverse).toBe(true)
  // One pane whose content changes: it is never closed on the way.
  await click(notes, 'pane-task-b1')
  expect(panes).toEqual(['dx-panel'])
  await notes.unmount()

  const task = await $.ui.mount(PANE)
  expect((await task.find({ type: 'Text', text: /  npm run dev $/, in: 'pane-task-b1' }))?.props.inverse).toBe(true)
  await click(task, 'pane-settings')
  expect(panes).toEqual(['dx-panel'])
  await task.unmount()

  const settings = await $.ui.mount(SETTINGS_PANE)
  expect((await settings.find({ type: 'Text', text: / Réglages $/, in: 'pane-settings' }))?.props.inverse).toBe(true)
  await settings.unmount()
})

// A narrow icon chosen for monitors or notes takes one space after it in its
// tab; a Nerd Font glyph, drawn over two cells, two.
test("the panel's tabs space each icon by its width", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT, stored: { settings: { monitorIcon: '◉', notesIcon: '✎' } } })
  shell(on)
  on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1' } as never }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  await $.tool.call({ tool: 'Monitor', command: 'tail -f app.log' } as never)

  const ui = await $.ui.mount(BAND)
  await click(ui, 'notes')
  await ui.unmount()
  const notes = await $.ui.mount(NOTES_PANE)
  expect(await notes.find({ type: 'Text', text: ' ◉ tail -f app.log ', in: 'pane-task-m1' })).toBeDefined()
  expect(await notes.find({ type: 'Text', text: ` ${TERMINAL}  npm run dev `, in: 'pane-task-b1' })).toBeDefined()
  expect(await notes.find({ type: 'Text', text: ' ✎ Notes ', in: 'pane-notes' })).toBeDefined()
  expect(await notes.find({ type: 'Text', text: /\u{F423} {2}Réglages $/u, in: 'pane-settings' })).toBeDefined()
  await notes.unmount()
})

// A tab's label is cut to the pane by the cells it takes: 20 characters of
// which 15 wide take 35 cells, past a pane of 30.
test("a tab of wide characters is cut to the pane's cells", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: '日本語の開発サーバーを起動する', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 30 } })
  expect((await pane.find({ key: 'pane-task-b1' }))?.props.width).toBe(30)
  expect((await pane.find({ key: 'pane-notes' }))?.props.width).toBeUndefined()
  await pane.unmount()
})

// A pane given no column, as it opens or shrinks away: each tab keeps a cell.
test('a pane without columns cuts its tabs to one cell, not none', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  await click(ui, 'crew-b1')
  await ui.unmount()
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 0 } })
  expect((await pane.find({ key: 'pane-task-b1' }))?.props.width).toBe(1)
  expect((await pane.find({ key: 'pane-notes' }))?.props.width).toBe(1)
  await pane.unmount()
})

test('a stopped shell leaves the border', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b1' })).toBeDefined()
  await $.tool.call({ tool: 'TaskStop', task_id: 'b1' })
  await ui.unmount()

  const after = await $.ui.mount(BAND)
  expect(await after.find({ key: 'crew-b1' })).toBeUndefined()
  await after.unmount()
})

// Claude Code's focus view draws no notification row: the notification, as
// it enters the session, says the task ended all the same.
test("a shell leaves the border when its notification enters, its row drawn or not", async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, { files: OUTPUT })
  shell(on)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  const submit = ($.prompt as unknown as { submit: (e: PromptSubmitInput) => Promise<unknown> }).submit
  const notified = (id: string, status: string) =>
    `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>Background command ${status}</summary>\n</task-notification>`

  // Still running, or typed by the person: the icon stays.
  await submit({ text: notified('b1', 'running'), origin: { kind: 'task-notification' }, wait: false })
  await submit({ text: notified('b1', 'completed'), origin: { kind: 'composer' }, wait: false })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b1' })).toBeDefined()
  await ui.unmount()

  // Ended: gone.
  await submit({ text: notified('b1', 'completed'), origin: { kind: 'task-notification' }, wait: false })
  const after = await $.ui.mount(BAND)
  expect(await after.find({ key: 'crew-b1' })).toBeUndefined()
  await after.unmount()
})

// A notification handed over mid-turn, or a shell gone before its process
// was looked for: the line Claude Code writes last in the task's output says
// it ended, read once the file holds still from one refresh to the next.
test("a shell leaves the border once its output says it ended", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  // Longer than what is read of its end.
  const files: Record<string, string> = { [`${TASKS}/b1.output`]: `${'x'.repeat(5000)}\nready\n` }
  engine(on, { files })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  await clock.advance(3000)
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'crew-b1' })).toBeDefined()
  await ui.unmount()

  // Still growing at the refresh: not read yet.
  files[`${TASKS}/b1.output`] += '\n[exited with code 0]\n'
  await clock.advance(3000)
  const growing = await $.ui.mount(BAND)
  expect(await growing.find({ key: 'crew-b1' })).toBeDefined()
  await growing.unmount()

  await clock.advance(3000)
  const after = await $.ui.mount(BAND)
  expect(await after.find({ key: 'crew-b1' })).toBeUndefined()
  await after.unmount()
})

// The activity refreshes every 3 s, twice as seldom or twice as often as set:
// an ended task's output is read at the second refresh, its size held still.
for (const [refresh, before, after] of [['slow', 6000, 12000], ['fast', 1500, 3000]] as const) {
  test(`a refresh set ${refresh} finds an ended task after ${after} ms`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const files: Record<string, string> = { [`${TASKS}/b1.output`]: 'ready\n\n[exited with code 0]\n' }
    engine(on, { files, stored: { settings: { refresh } } })
    shell(on)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

    await clock.advance(before)
    const ui = await $.ui.mount(BAND)
    expect(await ui.find({ key: 'crew-b1' })).toBeDefined()
    await ui.unmount()

    await clock.advance(after - before)
    const later = await $.ui.mount(BAND)
    expect(await later.find({ key: 'crew-b1' })).toBeUndefined()
    await later.unmount()
  })
}

// A process list slow to come: the refreshes due meanwhile are passed over,
// never run beside the one waiting for it.
test('a refresh never starts while the last one runs', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  let runs = 0
  let answer = () => {}
  const late = new Promise<undefined>(resolve => {
    answer = () => resolve(undefined)
  })
  engine(on, {
    files: OUTPUT,
    run: () => {
      runs += 1
      return late
    },
  })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  await clock.advance(3000)
  const first = runs
  expect(first).toBeGreaterThan(0)
  await clock.advance(9000)
  expect(runs).toBe(first)
  answer()
})

test("on Windows the process list is read by Windows PowerShell, by its full path from the system folder", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const ran: { program?: string; cwd?: string }[] = []
  engine(on, {
    files: OUTPUT,
    env: { OS: 'Windows_NT', SystemRoot: String.raw`C:\Windows` },
    run: (argv, init) => {
      ran.push({ program: argv[0], cwd: init?.cwd })
      return undefined
    },
  })
  shell(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })

  await clock.advance(3000)
  expect(ran[0]).toEqual({ program: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, cwd: String.raw`C:\Windows` })
})
