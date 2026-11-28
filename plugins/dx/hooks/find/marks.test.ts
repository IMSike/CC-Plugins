import { expect, test } from 'claude-code/testing'

import { readMarkdown } from '../shared/markdown'
import { highlight, marksIn } from './marks'
import { compile, matchRanges } from './pattern'

// The rows below were each drawn by Claude Code 2.1.332's own markdown, with
// and without the marks: the same characters, the same looks, bold or italic
// added on the occurrences alone (ADR 0010). They pin what was checked there.

const rangesOf = (text: string, pattern: string) => {
  const re = compile({ text: pattern, caseSensitive: false, isRegex: false })
  if (!(re instanceof RegExp)) throw new Error('no pattern')
  return matchRanges(text, re)
}
const marked = (text: string, pattern: string) => highlight(text, rangesOf(text, pattern))

// A pattern, a reply, the reply with its occurrences marked.
const MARKED: readonly (readonly [string, string, string])[] = [
  ['foo', 'Looking for foo.', 'Looking for **foo**.'],
  ['foo', 'foo `foo` foo\n```\nfoo\n```', '**foo** `foo` **foo**\n```\nfoo\n```'],
  ['ui.scroll(', 'call $.ui.scroll(x) now', 'call $.**ui.scroll(x)** now'],
  ['foo', 'a **big foo** b', 'a **big _foo_** b'],
  ['foo', 'an *italic foo* here', 'an *italic __foo__* here'],
  ['foo', '[foo](https://x/foo) and https://foo.dev', '[**foo**](https://x/foo) and https://foo.dev'],
  ['l', 'hello', 'he**ll**o'],
  ['foo', '| foo | bar |\n|---|---|\n| a foo | b |', '| **foo** | bar |\n|---|---|\n| a **foo** | b |'],
  ['foo', '- item\n\n    ```\n    foo\n    ```\nfoo', '- item\n\n    ```\n    foo\n    ```\n**foo**'],
  ['(a', 'x (a(a y', 'x **(a(a** y'],
  ['one', '1. one\n2. two', '1. **one**\n2. two'],
  ['Title', '# Title', '# **Title**'],
  ['foo', '> ```\n> foo\n\nfoo', '> ```\n> foo\n\n**foo**'],
  ['my_foo', 'call my_foo now', 'call **my_foo** now'],
  ['foo', '```md\n- ```\nx foo\n```\n\nfoo bar', '```md\n- ```\nx foo\n```\n\n**foo** bar'],
  ['test', '**Run the tests** now', '**Run the _tests_** now'],
  ['foo', '*see the foobar* x', '*see the __foobar__* x'],
  ['foo', 'see the foobar', 'see the **foo**bar'],
  ['foo', 'a *b* and the foobar', 'a *b* and the **foobar**'],
  ['MAX', 'MAX_HITS and SEEN_MAX', '**MAX_HITS** and **SEEN_MAX**'],
  ['foo', 'plain foo, no mark at all', 'plain **foo**, no mark at all'],
  ['foo', 'a *b* c\n\n<div>\nfoo\n</div>\n\nfoo', 'a *b* c\n\n<div>\nfoo\n</div>\n\n**foo**'],
  ['foo', '- item\nlazy foo\n\nfoo', '- item\nlazy foo\n\n**foo**'],
  ['foo', '> quote\nlazy foo\n\nfoo', '> quote\nlazy foo\n\n**foo**'],
  ['x', '- [ ] # x', '- [ ] # **x**'],
  ['foo', '- see 2. foo', '- see 2. **foo**'],
  ['foo', '**a foo**', '**a _foo_**'],
  ['foo', '*a foo*', '*a __foo__*'],
  ['foo', '**foo** and *foo* and foo', '**_foo_** and *__foo__* and **foo**'],
  ['foo', 'see [the foo page](x.md) and foo', 'see [the **foo** page](x.md) and **foo**'],
  ['foo', 'see **[foo](x.md)** now', 'see **[**foo**](x.md)** now'],
  ['foo', 'the foo: "foo" (foo) «foo»', 'the **foo**: "**foo**" (**foo**) «**foo**»'],
  ['été', 'un été, des étés', 'un **été**, des **été**s'],
  ['foo', 'a ![foo](img.png) foo', 'a ![foo](img.png) **foo**'],
  ['foo', 'Setext foo\n---\n\nfoo', 'Setext **foo**\n---\n\n**foo**'],
  ['foo', '- [x] foo done\n- [ ] foo todo', '- [x] **foo** done\n- [ ] **foo** todo'],
  ['foo', '1) foo\n2) the foo', '1) **foo**\n2) the **foo**'],
  ['foo', 'a `code` then foo, `foo`, and [foo]', 'a `code` then **foo**, `foo`, and [foo]'],
]

// A pattern and a reply left as it is: a mark there would change what is
// drawn beside the occurrence.
const KEPT: readonly (readonly [string, string])[] = [
  ['foo | bar', '| foo | bar |'],
  ['[foo', 'see [foo bar](x)'],
  ['b', '`a``` b` b'],
  ['1', '1. one\n2. two'],
  ['#', '# Title'],
  ['Users\\', 'see C:\\Users\\ now'],
  ['Users', 'see C:\\Users now'],
  ['bar', '**foo**bar'],
  ['amp', 'a &amp; b'],
  ['1', '> - item\n>\t1. one'],
  ['foo', 'a <span class="foo">b</span> <!-- foo -->'],
  ['foo', 'a `foo\nbar` b'],
  ['foo', '> ```js\n> const foo\n> ```\nfoo'],
  ['foo', '```js``` and foo'],
  ['example', 'www.example.com, me@example.com'],
  ['foo', '[foo]: https://x'],
  ['foo', 'see acme/foo#10 now'],
  ['-', '| a | b |\n|:--|--:|'],
  ['=', 'Title\n===\n\n* * *'],
  ['--', 'a -- b'],
  ['a_ and _b', 'x _a_ and _b_ y'],
  ['~~foo', 'x ~~foo bar~~ y'],
  ['foo', 'x ~~foo bar~~ y'],
  ['install', '1. ```bash\n   cd x\n   npm install foo\n   echo\n   ```\n2. done'],
  ['foo', '- use `a` or ` b\n- run `foo` now'],
  ['foo', '### The ` key\n- press `foo` now'],
  ['foo', 'a \\` b `foo` c'],
  ['foo', '| ` | x |\n|---|---|\n| `foo` | y |'],
  ['foo', 'a * b foo **c**'],
  ['foo', 'a\n\t\nfoo'],
  ['foo', '-\tfoo'],
  ['see', '- see 2. foo'],
  ['2', '- see 2. foo'],
  ['A', '***A* and *B***'],
  ['foo', '***foo***'],
  ['foo', 'text <b>foo</b> foo'],
  ['foo', 'a < b and foo > c'],
  ['foo', 'line one\nfoo at start\n  foo indented'],
  ['foo', 'a\\*foo\\* b'],
  ['foo', 'foo\r\nbar foo\r\n'],
]

test('the occurrences are marked where the drawing stays the same', () => {
  for (const [pattern, text, expected] of MARKED) expect(marked(text, pattern)).toBe(expected)
})

test('an occurrence a mark would break something around is left as it is', () => {
  for (const [pattern, text] of KEPT) expect(marked(text, pattern)).toBe(text)
})

test('a reply too long to be drawn whole, or nested too deep to be read, is left as it is', () => {
  const long = `foo ${'x'.repeat(100_000)}`
  expect(marked(long, 'foo')).toBe(long)
  const lines = `foo${'\n\nfoo'.repeat(1000)}`
  expect(marked(lines, 'foo')).toBe(lines)
  const deep = `${'> '.repeat(101)}foo`
  expect(marked(deep, 'foo')).toBe(deep)
})

test('no occurrence, no change', () => {
  expect(highlight('a **b** c', [])).toBe('a **b** c')
})

// A reply of words and markdown signs drawn from `seed`.
function soup(seed: number): string {
  const WORDS = ['foo', 'bar', 'foobar', 'foo_bar', 'été', 'src/foo.ts', 'foo.bar', 'www.foo.com', 'a@foo.com', '(foo)', 'foo:', '2.']
  const SIGNS = ['*', '**', '_', '~~', '`', '```', '[', '](x)', '<b>', '&amp;', '\\', '|', '# ', '- ', '1. ', '> ', '    ', '\t', '[foo](x.md)', '`foo`', '**foo**', '*foo bar*']
  const GAPS = [' ', ' ', ' ', '\n', '\n\n', '']
  let state = seed
  const next = (count: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state % count
  }
  let text = ''
  for (let n = 3 + next(12); n > 0; n--) text += (next(5) < 3 ? WORDS[next(WORDS.length)] : SIGNS[next(SIGNS.length)]) + (GAPS[next(GAPS.length)] ?? '')
  return text
}

test('whatever the reply, the marks are pairs of signs put around occurrences, the text kept', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const text = soup(seed)
    const read = readMarkdown(text)
    if (read === undefined) continue
    for (const pattern of ['foo', 'o', 'bar', '2']) {
      const ranges = rangesOf(text, pattern)
      const marks = marksIn(text, read, ranges)
      let at = 0
      let rebuilt = ''
      for (const mark of marks) {
        // In order, apart, each on one occurrence at least.
        expect(mark.start).toBeGreaterThanOrEqual(at)
        expect(mark.end).toBeGreaterThan(mark.start)
        expect(ranges.some(([start, end]) => start < mark.end && end > mark.start)).toBe(true)
        rebuilt += text.slice(at, mark.start) + mark.sign + text.slice(mark.start, mark.end) + mark.sign
        at = mark.end
      }
      // Written whole, or not at all.
      expect([text, rebuilt + text.slice(at)]).toContain(highlight(text, ranges))
    }
  }
})

test('a long reply is read in linear time', () => {
  const started = Date.now()
  marked(`${'a'.repeat(40_000)} foo`, 'foo')
  marked(`${' '.repeat(40_000)}x foo`, 'foo')
  marked('ab/'.repeat(13_000), '/')
  marked('**a '.repeat(10_000), 'a')
  marked('*'.repeat(40_000), '*')
  marked('](a'.repeat(13_000), 'a')
  marked('<a:'.repeat(13_000), 'a')
  marked('<!--x '.repeat(13_000), 'x')
  marked('`a '.repeat(13_000), 'a')
  expect(Date.now() - started).toBeLessThan(2000)
})
