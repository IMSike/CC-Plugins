import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PaneOpenArgs, SessionMessage } from 'claude-code'

import { click } from '../shared/testing'

// A conversation of two turns: a prompt, a reply written before a tool call,
// the tool's result, then the reply's last text.
const ROWS: SessionMessage[] = [
  { role: 'user', text: 'Where is the foo?', toolUses: [], uuid: 'u1' },
  { role: 'assistant', text: 'Looking for foo.', toolUses: [], uuid: 'a1' },
  { role: 'user', text: '', toolUses: [], toolResults: [{}] as unknown as SessionMessage['toolResults'], uuid: 'u2' },
  { role: 'assistant', text: 'The foo is here, and another foo.', toolUses: [], uuid: 'a2' },
]

// The engine beneath the plugin: the conversation above, in the focus view
// when `isFocus`, or a read of it refused. Returns the panes opened, as
// asked, and the ids of those closed.
function engine(on: On, isFocus = false, rows: SessionMessage[] | { deny: string } = ROWS): { opened: PaneOpenArgs[]; closed: string[] } {
  let isOpen = false
  const opened: PaneOpenArgs[] = []
  const closed: string[] = []
  on('ui.open', (_, e) => ((isOpen = true), opened.push(e), { value: { isPlaced: true } }))
  on('ui.close', (_, e) => ((isOpen = false), closed.push(e.id), { value: undefined }))
  on('ui.panes', () => ({
    value: isOpen ? [{ id: 'dx-panel', title: 'dx', isShown: true, isFocused: true, isPlaced: true }] : [],
  }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('settings.read', () => ({ value: isFocus ? { viewMode: 'focus' } : {} }))
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', () => ('deny' in rows ? rows : { value: rows }))
  return { opened, closed }
}

// Stands for the engine's own rows: the text each is handed, as one Text.
function engineRows(on: On): void {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{'text' in e.props ? String(e.props.text) : ''}</Text>
  })
}

// `/find` typed at the prompt, `args` after it.
function find($: Engine, args: string) {
  return $.command.run({ command: 'find', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
}

const PANE = {
  plugin: 'dx',
  component: 'Pane',
  requestId: 'dx-panel',
  surface: 'terminal',
  props: {
    title: 'dx',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

// A reply's row, drawn in the terminal.
const reply = (text: string, more: { requestId?: string; isSummary?: boolean; viewport?: { columns: number; rows: number } } = {}) =>
  ({
    plugin: 'dx',
    component: 'AssistantMessage',
    requestId: more.requestId ?? 'a1',
    surface: 'terminal',
    props: { text, isFirstOfReply: true, ...(more.isSummary ? { isSummary: true as const } : {}) },
    ...(more.viewport ? { viewport: more.viewport } : {}),
  }) as const

test('/find with a pattern lists its occurrences and selects the newest', async ($, on) => {
  engine(on)

  await find($, 'foo')
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /\/ 3/ }))?.text).toBe("3 / 3 · réponses de l'agent")
  await ui.unmount()
})

test('past 500 occurrences the newest are kept, the newest selected', async ($, on) => {
  const rows: SessionMessage[] = Array.from({ length: 300 }, (_, i) => ({
    role: 'assistant' as const,
    text: `foo foo ${i}`,
    toolUses: [],
    uuid: `a${i}`,
  }))
  engine(on, false, rows)

  await find($, 'foo')
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /\/ 500/ }))?.text).toBe("500 / 500+ · réponses de l'agent")
  expect(await ui.find({ type: 'Text', text: /foo 299/ })).toBeDefined()
  await ui.unmount()
})

test('a count under 500 has no +, and the arrows wrap around', async ($, on) => {
  engine(on)

  await find($, 'foo')
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'newer' })
  expect((await ui.find({ type: 'Text', text: /\/ 3/ }))?.text).toBe("1 / 3 · réponses de l'agent")
  await ui.press({ key: 'older' })
  expect((await ui.find({ type: 'Text', text: /\/ 3/ }))?.text).toBe("3 / 3 · réponses de l'agent")
  await ui.unmount()
})

test('the focus view leaves out the text written between tool calls', async ($, on) => {
  engine(on, true)

  await find($, 'foo')
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /\/ 2/ }))?.text).toBe("2 / 2 · réponses de l'agent")
  await ui.unmount()
})

test('typing in the field searches as it goes', async ($, on) => {
  engine(on)

  await find($, '')
  const ui = await $.ui.mount(PANE)
  await $.ui.input({ plugin: 'dx', key: 'q-1', text: 'another', kind: 'change' })

  expect((await ui.find({ type: 'Text', text: /\/ 1/ }))?.text).toBe("1 / 1 · réponses de l'agent")
  await ui.unmount()
})

test('the options search again: exact capitals, a regular expression, the whole conversation', async ($, on) => {
  engine(on)

  await find($, 'FOO')
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'case' })
  expect(await ui.find({ type: 'Text', text: 'Aucune occurrence.' })).toBeDefined()
  await ui.press({ key: 'case' })
  await ui.press({ key: 'scope' })
  expect((await ui.find({ type: 'Text', text: /\/ 4/ }))?.text).toBe('4 / 4 · toute la conversation')
  await ui.press({ key: 'scope' })
  await ui.press({ key: 'regex' })
  await $.ui.input({ plugin: 'dx', key: 'q-1', text: 'fo+\\.', kind: 'change' })
  expect((await ui.find({ type: 'Text', text: /\/ 2/ }))?.text).toBe("2 / 2 · réponses de l'agent")
  await $.ui.input({ plugin: 'dx', key: 'q-1', text: '(', kind: 'change' })
  expect(await ui.find({ type: 'Text', text: /^Expression invalide : / })).toBeDefined()
  await ui.unmount()
})

test('the clear button empties the pattern, the field drawn anew', async ($, on) => {
  engine(on)

  await find($, 'foo')
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'clear' })

  expect((await ui.find({ key: 'q-2' }))?.props.value).toBe('')
  expect(await ui.find({ type: 'Text', text: /^Tapez un motif/ })).toBeDefined()
  await ui.unmount()
})

test('the search shown again holds the pattern last typed', async ($, on) => {
  engine(on)

  await find($, '')
  let ui = await $.ui.mount(PANE)
  await $.ui.input({ plugin: 'dx', key: 'q-1', text: 'another', kind: 'change' })
  await ui.unmount()
  await find($, '')
  await find($, '')
  ui = await $.ui.mount(PANE)

  expect((await ui.find({ key: 'q-2' }))?.props.value).toBe('another')
  await ui.unmount()
})

test('a read of the conversation refused is said in the panel', async ($, on) => {
  engine(on, false, { deny: 'pas maintenant' })

  await find($, 'foo')
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Recherche impossible/ }))?.text).toMatch(/pas maintenant/)
  await ui.unmount()
})

test('/find alone closes the panel showing the search, its marks with it', async ($, on) => {
  const { closed } = engine(on)
  engineRows(on)

  await find($, 'foo')
  await find($, '')

  expect(closed).toEqual(['dx-panel'])
  const ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for foo.')
  await ui.unmount()
})

// The search asks for the keyboard and for Escape to close the panel, which
// an open alone sets: another content shown takes them back.
test("the panel's tabs lead from the search to the settings and back, the marks following", async ($, on) => {
  const { opened } = engine(on)
  engineRows(on)
  const dialog = { id: 'dx-panel', title: 'dx', columns: 80, focus: true, closeOnEscape: true }
  const plain = { id: 'dx-panel', title: 'dx', columns: 80 }

  await find($, 'foo')
  expect(opened).toEqual([dialog])
  let pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Text', text: / Recherche $/, in: 'pane-find' }))?.props.inverse).toBe(true)
  await click(pane, 'pane-settings')
  await pane.unmount()
  expect(opened).toEqual([dialog, plain])
  let ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for foo.')
  await ui.unmount()

  pane = await $.ui.mount(PANE)
  await click(pane, 'pane-find')
  await pane.unmount()
  expect(opened).toEqual([dialog, plain, dialog])
  ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for **foo**.')
  await ui.unmount()
})

test('/find alone shows the search when the panel shows another view', async ($, on) => {
  const { opened, closed } = engine(on)
  engineRows(on)

  await find($, 'foo')
  const pane = await $.ui.mount(PANE)
  await click(pane, 'pane-settings')
  await pane.unmount()
  await find($, '')

  expect(closed).toEqual([])
  expect(opened.at(-1)?.closeOnEscape).toBe(true)
  const ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for **foo**.')
  await ui.unmount()
})

test('an open refused starts no search, an open panel left on what it showed', async ($, on) => {
  let isOpen = false
  let isRefused = true
  on('ui.open', (_, e) => {
    if (isRefused && e.focus === true) throw new Error('no room')
    isOpen = true
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: isOpen ? [{ id: 'dx-panel', title: 'dx', isShown: true, isFocused: true, isPlaced: true }] : [] }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', () => ({ value: ROWS }))
  engineRows(on)

  await find($, 'foo')
  let ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for foo.')
  await ui.unmount()

  isRefused = false
  await find($, 'foo')
  let pane = await $.ui.mount(PANE)
  await click(pane, 'pane-settings')
  await pane.unmount()
  isRefused = true
  pane = await $.ui.mount(PANE)
  await click(pane, 'pane-find')
  await pane.unmount()

  pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Text', text: / Réglages $/, in: 'pane-settings' }))?.props.inverse).toBe(true)
  await pane.unmount()
  ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for foo.')
  await ui.unmount()
})

test('the search is drawn where no terminal draws', async ($, on) => {
  engine(on)

  await find($, 'foo')
  const pane = await $.ui.mount({ ...PANE, surface: 'vscode' })

  expect((await pane.find({ key: 'q-1' }))?.props.value).toBe('foo')
  await pane.unmount()
})

test('a reply holding the pattern is drawn bold once the panel shows the search', async ($, on) => {
  engine(on)
  engineRows(on)

  let ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for foo.')
  await ui.unmount()

  await find($, 'foo')
  ui = await $.ui.mount(reply('Looking for foo.'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Looking for **foo**.')
  await ui.unmount()
  // In bold already, the occurrence goes italic; in code, it is left.
  ui = await $.ui.mount(reply('A **big foo** and `foo`.', { requestId: 'other' }))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('A **big _foo_** and `foo`.')
  await ui.unmount()
})

test("a summary row's text is the engine's: not marked", async ($, on) => {
  engine(on)
  engineRows(on)

  await find($, 'foo')
  const ui = await $.ui.mount(reply('A summary of foo.', { requestId: 'other', isSummary: true }))

  expect((await ui.find({ type: 'Text' }))?.text).toBe('A summary of foo.')
  await ui.unmount()
})

test('a tall current reply is cut above its line until shown whole', async ($, on) => {
  const text = [...Array.from({ length: 40 }, (_, i) => `line ${i}`), 'the foo is here', 'end'].join('\n')
  engine(on, false, [{ role: 'assistant', text, toolUses: [], uuid: 'a1' }])
  engineRows(on)
  const row = reply(text, { viewport: { columns: 120, rows: 30 } })

  await find($, 'foo')
  let ui = await $.ui.mount(row)
  expect((await ui.find({ type: 'Text', text: /au-dessus/ }))?.text).toBe('⋯ 30 lignes au-dessus · ')
  expect((await ui.find({ type: 'Text', text: /^line/ }))?.text).toBe(
    Array.from({ length: 10 }, (_, i) => `line ${30 + i}`).join('\n'),
  )
  expect((await ui.find({ type: 'Text', text: /is here/ }))?.text).toBe('the foo is here')
  await ui.press({ key: 'find-show-whole' })
  await ui.unmount()
  ui = await $.ui.mount(row)
  expect(await ui.find({ type: 'Text', text: /au-dessus/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^line/ }))?.text).toMatch(/^line 0\n/)
  await ui.unmount()
})

test('the current occurrence in a code block has its line dimmed, the block closed above and opened again below', async ($, on) => {
  const text = 'Run:\n\n```sh\ncd app\nnpm run foo\nnpm test\n```\n\nDone, **foo** ran.'
  engine(on, false, [{ role: 'assistant', text, toolUses: [], uuid: 'a1' }])
  engineRows(on)

  await find($, 'foo')
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'older' })
  await pane.unmount()
  const ui = await $.ui.mount(reply(text))

  expect((await ui.find({ type: 'Text', text: /^Run/ }))?.text).toBe('Run:\n\n```sh\ncd app\n```')
  expect((await ui.find({ type: 'Text', text: 'npm run foo' }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('```sh\nnpm test\n```\n\nDone, **_foo_** ran.')
  await ui.unmount()
})

test('of a message drawn as several rows, only the one holding the current occurrence is cut', async ($, on) => {
  engine(on, false, [{ role: 'assistant', text: 'intro foo\n\nlast foo', toolUses: [], uuid: 'a1' }])
  engineRows(on)

  await find($, 'foo')
  let ui = await $.ui.mount(reply('intro foo'))
  expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['intro **foo**'] })
  await ui.unmount()
  ui = await $.ui.mount(reply('last foo'))
  expect((await ui.find({ type: 'Text', text: 'last foo' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

test('a reply drawn with a part hidden is cut in what it draws, a block found twice is not cut', async ($, on) => {
  engine(on, false, [{ role: 'assistant', text: 'x foo\nHIDDEN\ny foo', toolUses: [], uuid: 'a1' }])
  engineRows(on)

  await find($, 'foo')
  let ui = await $.ui.mount(reply('x foo\ny foo'))
  expect((await ui.find({ type: 'Text', text: 'y foo' }))?.props.dimColor).toBe(false)
  expect(await ui.find({ type: 'Text', text: /HIDDEN/ })).toBeUndefined()
  await ui.unmount()
  ui = await $.ui.mount(reply('foo'))
  expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['**foo**'] })
  await ui.unmount()
})

test("the person's messages are marked when the whole conversation is searched", async ($, on) => {
  engine(on)
  const prompt = {
    plugin: 'dx',
    component: 'UserMessage',
    requestId: 'u1',
    surface: 'terminal',
    props: { text: 'Where is the foo?', origin: { kind: 'composer' }, isExpanded: false },
  } as const

  await find($, 'foo')
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'scope' })
  await pane.unmount()
  // The newest occurrence is the reply's: the prompt's is marked bold only.
  const ui = await $.ui.mount(prompt)
  const marks = await ui.findAll({ type: 'Text', text: 'foo' })
  expect(marks.map(m => [m.text, m.props.bold])).toContainEqual(['foo', true])
  await ui.unmount()
})

test('the rows are read again as a turn ends while the search is open, and at a compaction', async ($, on) => {
  const rows = [...ROWS]
  engine(on, false, rows)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.compact', (_, e) => ({ messages: e.messages }))

  await find($, 'foo')
  let ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /\/ 3/ })).toBeDefined()
  await ui.unmount()

  rows.push({ role: 'assistant', text: 'One more foo.', toolUses: [], uuid: 'a3' })
  await $.turn.complete({ answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' })
  ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /\/ 4/ })).toBeDefined()
  await ui.unmount()

  rows.push({ role: 'assistant', text: 'A last foo.', toolUses: [], uuid: 'a4' })
  // The test kit takes the event's whole input, where a mod's call gives less.
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'assistant', text: 'Résumé.', toolUses: [], uuid: 'c1' }] } as never)
  ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /\/ 5/ })).toBeDefined()
  await ui.unmount()
})
