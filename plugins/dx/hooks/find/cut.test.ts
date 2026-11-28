import { expect, test } from 'claude-code/testing'

import { readMarkdown } from '../shared/markdown'
import { cutAt } from './cut'
import type { Cut } from './cut'
import { compile, matchRanges } from './pattern'

// The rows below were each checked against Claude Code 2.1.332's own markdown:
// what it draws as code in the whole reply is what it draws as code in the
// parts, the occurrence's line counted (ADR 0010). They pin what was checked.

type Room = { rows: number; columns: number }

// The reply cut around the occurrence `nth` of `pattern`.
function cut(text: string, pattern: string, nth: number, room?: Room): Cut {
  const re = compile({ text: pattern, caseSensitive: false, isRegex: false })
  if (!(re instanceof RegExp)) throw new Error('no pattern')
  const range = matchRanges(text, re)[nth]
  if (range === undefined) throw new Error('no occurrence')
  return cutAt(text, readMarkdown(text), range[0], range[1], room)
}

// A reply, a pattern, which of its occurrences, the room above it, the parts.
const CUTS: readonly (readonly [string, string, number, Room | undefined, Cut])[] = [
  ['intro\n\nsee foo here\n\nend', 'foo', 0, undefined, { above: 'intro', dropped: 0, head: 'see ', match: 'foo', tail: ' here', below: 'end', isCode: false }],
  ['a\n```ts\nx\nfoo()\ny\n```\nb', 'foo', 0, undefined, { above: 'a\n```ts\nx\n```', dropped: 0, head: '', match: 'foo', tail: '()', below: '```ts\ny\n```\nb', isCode: true }],
  ['```\nfoo\n```\nb', 'foo', 0, undefined, { above: '', dropped: 0, head: '', match: 'foo', tail: '', below: 'b', isCode: true }],
  ['- a\n  ````md\n  ```\n  foo\n  ````\nb', 'foo', 0, undefined, { above: '- a\n  ````md\n  ```\n  ````', dropped: 0, head: '  ', match: 'foo', tail: '', below: 'b', isCode: true }],
  ['Intro\n```python\nprint(1)\n```\nMore', 'python', 0, undefined, { above: 'Intro', dropped: 0, head: '```', match: 'python', tail: '', below: '```python\nprint(1)\n```\nMore', isCode: true }],
  ['Intro\n```python\nprint(1)\n```\nMore', '```', 1, undefined, { above: 'Intro\n```python\nprint(1)\n```', dropped: 0, head: '', match: '```', tail: '', below: 'More', isCode: true }],
  ['```\na\nfoo', 'foo', 0, undefined, { above: '```\na\n```', dropped: 0, head: '', match: 'foo', tail: '', below: '', isCode: true }],
  ['```js``` here\n\nsee foo\n\nend', 'foo', 0, undefined, { above: '```js``` here', dropped: 0, head: 'see ', match: 'foo', tail: '', below: 'end', isCode: false }],
  ['> ```\n> code\nsee foo', 'foo', 0, undefined, { above: '> ```\n> code', dropped: 0, head: 'see ', match: 'foo', tail: '', below: '', isCode: false }],
  ['> ```js\n> a\n> foo\n> b\n> ```\nend', 'foo', 0, undefined, { above: '> ```js\n> a\n> ```', dropped: 0, head: '> ', match: 'foo', tail: '', below: '> ```js\n> b\n> ```\nend', isCode: true }],
  ['1. ```bash\n   cd x\n   npm install foo\n   echo\n   ```\n2. done', 'install', 0, undefined, { above: '1. ```bash\n   cd x\n   ```', dropped: 0, head: '   npm ', match: 'install', tail: ' foo', below: '```bash\necho\n```\n2. done', isCode: true }],
  ['10. ```bash\n    echo a\n    echo b\n    ```\n    more', 'echo a', 0, undefined, { above: '', dropped: 0, head: '    ', match: 'echo a', tail: '', below: '```bash\necho b\n```\nmore', isCode: true }],
  ['- x\n\n    ```sh\n    a\n    b\n    ```', 'b', 0, undefined, { above: '- x\n\n    ```sh\n    a\n    ```', dropped: 0, head: '    ', match: 'b', tail: '', below: '', isCode: true }],
  ['- item\n\n  under foo\n\n  still under\n\nout', 'foo', 0, undefined, { above: '- item', dropped: 0, head: '  under ', match: 'foo', tail: '', below: 'still under\n\nout', isCode: false }],
  ['para\n\n    code a\n    code foo\n    code b\n\nend', 'foo', 0, undefined, { above: 'para\n\n    code a', dropped: 0, head: '    code ', match: 'foo', tail: '', below: '    code b\n\nend', isCode: true }],
  ['a\n\n<div>\n```\nfoo\n</div>\n\nend', 'foo', 0, undefined, { above: 'a\n\n<div>\n\\`\\`\\`', dropped: 0, head: '', match: 'foo', tail: '', below: '</div>\n\nend', isCode: false }],
  ['a\nb\nc\nfoo', 'foo', 0, { rows: 2, columns: 10 }, { above: 'b\nc', dropped: 1, head: '', match: 'foo', tail: '', below: '', isCode: false }],
  ['a\nxxxxxxxxxxxxxxxxxxxxxxxxx\nc\nfoo', 'foo', 0, { rows: 3, columns: 10 }, { above: 'c', dropped: 2, head: '', match: 'foo', tail: '', below: '', isCode: false }],
  ['a\n```ts\nx\ny\nfoo', 'foo', 0, { rows: 2, columns: 10 }, { above: '```ts\nx\ny\n```', dropped: 2, head: '', match: 'foo', tail: '', below: '', isCode: true }],
  ['```\nx\n```\nafter\nfoo', 'foo', 0, { rows: 2, columns: 10 }, { above: 'after', dropped: 3, head: '', match: 'foo', tail: '', below: '', isCode: false }],
  ['intro\n```\ncode\n```\nouter text', 'intro\n```', 0, undefined, { above: '', dropped: 0, head: '', match: 'intro', tail: '', below: '```\ncode\n```\nouter text', isCode: false }],
  ['one foo\r\ntwo\r\nthree foo', 'foo', 1, undefined, { above: 'one foo\ntwo', dropped: 0, head: 'three ', match: 'foo', tail: '', below: '', isCode: false }],
]

test('a reply is cut around the line of an occurrence, code kept code and text kept text', () => {
  for (const [text, pattern, nth, room, expected] of CUTS) expect(cut(text, pattern, nth, room)).toEqual(expected)
})

test('a reply not read is cut into its lines as written', () => {
  const text = '```\na\nfoo\nb\n```'
  expect(cutAt(text, undefined, 6, 9)).toEqual({ above: '```\na', dropped: 0, head: '', match: 'foo', tail: '', below: 'b\n```', isCode: false })
})

test('the parts and the line hold every line of the reply but the blank ones at their edges', () => {
  const text = 'one\n\ntwo foo\n\nthree'
  const parts = cut(text, 'foo', 0)
  expect([parts.above, parts.head + parts.match + parts.tail, parts.below]).toEqual(['one', 'two foo', 'three'])
})
