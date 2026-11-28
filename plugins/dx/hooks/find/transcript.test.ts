import { expect, test } from 'claude-code/testing'

import { sameMessage, visibleRows } from './transcript'

const rows = [
  { role: 'user', text: 'question' },
  { role: 'assistant', text: 'I will look' },
  { role: 'user', text: '', toolResults: [{}] },
  { role: 'assistant', text: 'the answer' },
  { role: 'user', text: 'next question' },
  { role: 'assistant', text: '' },
  { role: 'assistant', text: 'second answer' },
] as const

test('every text row is shown outside the focus view', () => {
  expect([...visibleRows(rows, false)]).toEqual([0, 1, 3, 4, 6])
})

test('the focus view shows each prompt and the last text of its reply', () => {
  expect([...visibleRows(rows, true)].sort((a, b) => a - b)).toEqual([0, 3, 4, 6])
})

test('a row drawn for one block of a message is that message', () => {
  const uuid = '007f3e14-1a2b-4c3d-8e4f-0123456789ab'
  expect(sameMessage(uuid, uuid)).toBe(true)
  expect(sameMessage('007f3e14-1a2b-4c3d-8e4f-000000000001', uuid)).toBe(true)
  expect(sameMessage('007f3e14-1a2b-4c3d-9999-0123456789ab', uuid)).toBe(false)
})
