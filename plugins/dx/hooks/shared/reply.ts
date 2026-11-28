// What dx may write into a reply's text, the paths' links and the search's
// marks: only into one Claude Code draws whole.

// What Claude Code makes a link of in plain text, looked for in a word
// between whitespace: a URL (`://`, `www.` anywhere), which it extends over
// all that is glued after it, a link dx made included; an email address
// (`a@b.com`, `a@.b`).
export const AUTOLINK = /:\/\/|www\.|[A-Za-z0-9._+-]@[A-Za-z0-9._-]*\.[A-Za-z0-9]/i

// A word Claude Code may make a link to a GitHub issue of (`owner/repo#12`),
// taken wider than it does: as read in Claude Code 2.1.332 (not documented).
export const ISSUE_LINK = /\/[^/\s]*#\d/

// The longest reply Claude Code draws whole, in characters and in lines.
// Past 1,000 lines (or about 100,000 characters), it draws a reply in
// windows, each read on its own, its links as `label (url)`, no hyperlink: as
// read in Claude Code 2.1.330 (not documented).
const MAX_TEXT = 100_000
const MAX_LINES = 1000

// Whether Claude Code draws `text` whole: a text dx has written into is
// asked again, its length changed.
export function isDrawnWhole(text: string): boolean {
  return text.length <= MAX_TEXT && !hasLinesPast(text, MAX_LINES)
}

// A line of a text: from `start` to `end`, its ending left out; the line
// after it starts at `next`.
export type Line = { start: number; end: number; next: number }

// The lines of `text`, each ending at `\n`, `\r\n` or a `\r` alone, as
// ./markdown reads them; a text that ends on a line ending has a last line,
// empty.
export function linesOf(text: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (let at = 0; at < text.length; at++) {
    const sign = text.charCodeAt(at)
    if (sign !== 10 && sign !== 13) continue
    const next = sign === 13 && text.charCodeAt(at + 1) === 10 ? at + 2 : at + 1
    lines.push({ start, end: at, next })
    start = next
    at = next - 1
  }
  lines.push({ start, end: text.length, next: text.length })
  return lines
}

// Whether `text` holds more than `max` lines, each ending at `\n`, `\r\n` or
// a `\r` alone.
function hasLinesPast(text: string, max: number): boolean {
  let lines = 1
  for (let at = 0; at < text.length; at++) {
    const sign = text.charCodeAt(at)
    if (sign !== 10 && sign !== 13) continue
    if (sign === 13 && text.charCodeAt(at + 1) === 10) at++
    lines += 1
    if (lines > max) return true
  }
  return false
}
