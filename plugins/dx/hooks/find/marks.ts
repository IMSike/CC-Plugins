import { readMarkdown } from '../shared/markdown'
import type { Markdown } from '../shared/markdown'
import { AUTOLINK, ISSUE_LINK, isDrawnWhole, linesOf } from '../shared/reply'
import type { Range } from './pattern'

// The search's marks in a reply's markdown: each occurrence written in bold
// (`**`), in italic (`_`) where the text is bold already, so that Claude Code
// draws it standing out (ADR 0010). Pure, without `$`.
//
// One rule decides what is marked: an occurrence is marked only where the
// marks are sure to be drawn as emphasis and nothing else of the reply to be
// drawn otherwise; anywhere else it is left as written, never marked at a
// guess. The reply is read by ../shared/markdown, as the paths are:
//
// - the occurrence is plain text on one line, with a letter or a digit, and
//   none of the signs markdown reads (FRAGILE, a table's `|`), but a `_`
//   between two letters; in no word that Claude Code makes a link of;
// - each of its ends is at a blank; or, the occurrence starting or ending
//   there on a letter, against punctuation markdown reads nothing in; or
//   between two letters, in a paragraph with no `*`. An end anywhere else is
//   moved out to the blank that ends its word;
// - in a link's text, it is marked there when that text is plain, else the
//   link is marked whole;
// - between the `**` or the `*` of text already emphasized, it takes the
//   other mark, written with `_`, which Claude Code never pairs with the
//   `*` around, and only from a word's end to a word's end;
// - nothing is marked in lines Claude Code may not read as CommonMark does
//   (`readChunks`).

// One mark: `sign` written before `start` and after `end`.
type Mark = { start: number; end: number; sign: '**' | '_' | '__' }

const SPACE = /\s/
const WORD = /[\p{L}\p{N}\p{M}]/u
const PUNCT = /[\p{P}\p{S}]/u
// The signs markdown may read something in: none in an occurrence marked
// (but a `_` inside a word), none right beside one.
const FRAGILE = '*_~`[]<>\\&'
// What may start a line's text besides a letter and starts no block.
const LINE_OPENERS = '"\'(«“‘'
// A word that may number a list item.
const ITEM_NUMBER = /^\d{1,9}[.)]$/
// A word that starts as such a number, anything but a letter after it.
const GLUED_NUMBER = /^\d{1,9}[.)](?![\p{L}\p{N}_])/u
// All that may stand before a list item's text on its line.
const ITEM_MARKS = /^(?:[ \t>]|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])|\[[ xX]\](?=[ \t]))*$/
// A line that starts a list item, in block quotes or not.
const ITEM = /^[ \t>]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
// What may open raw HTML; and HTML that runs past blank lines, to its own end.
const HTML = /^<[A-Za-z/!?]/
const HTML_PAST_BLANKS = /^<(?:!|\?|(?:pre|script|style|textarea)(?![A-Za-z0-9-]))/i

const isSpace = (sign: string | undefined) => sign === undefined || SPACE.test(sign)
const isWord = (sign: string | undefined) => sign !== undefined && WORD.test(sign)
const isInert = (sign: string | undefined) => sign !== undefined && PUNCT.test(sign) && !FRAGILE.includes(sign)

// Whether marks leave the rest of `text` drawn as it is. Claude Code draws a
// text with no sign of markdown as written, unread (as read in Claude Code
// 2.1.332, not documented): a mark has it read, so nothing else in it may
// then be drawn otherwise, an escape, an entity, a tag, a line's indentation,
// the blank lines around it.
function staysAsDrawn(text: string): boolean {
  return /[#*`|[>\-_~]|\n\n/.test(text) || (!/[\\&<\t\r]|^ | $/m.test(text) && text.trim() === text)
}

// `text` with each of `matches` marked where the rule above allows; `text`
// itself when nothing is marked, or when Claude Code does not draw it whole.
export function highlight(text: string, matches: readonly Range[]): string {
  if (matches.length === 0 || !isDrawnWhole(text) || !staysAsDrawn(text)) return text
  const read = readMarkdown(text)
  if (read === undefined) return text
  const marks = marksIn(text, read, matches)
  if (marks.length === 0) return text
  let out = ''
  let at = 0
  for (const { start, end, sign } of marks) {
    out += text.slice(at, start) + sign + text.slice(start, end) + sign
    at = end
  }
  out += text.slice(at)
  return isDrawnWhole(out) ? out : text
}

// For each place of a text, where the run of characters `inRun` takes starts
// and ends around it: read once, as many occurrences in one long run would
// each walk it.
type Runs = { start: Int32Array; end: Int32Array }

function runsOf(text: string, inRun: (sign: string) => boolean): Runs {
  const start = new Int32Array(text.length + 1)
  const end = new Int32Array(text.length + 1)
  for (let at = 1; at <= text.length; at++) start[at] = inRun(text[at - 1] ?? '') ? (start[at - 1] ?? 0) : at
  end[text.length] = text.length
  for (let at = text.length - 1; at >= 0; at--) end[at] = inRun(text[at] ?? '') ? (end[at + 1] ?? 0) : at
  return { start, end }
}

// The lines between two blank ones, up to `end`: no paragraph spans them.
// `hasStar`: they hold a `*` in plain text. `hasItem`: a list item starts
// there. `isWild`: Claude Code may not read them as CommonMark does, nothing
// is marked there.
type Chunk = { end: number; hasStar: boolean; hasItem: boolean; isWild: boolean }
// Text already emphasized, from `open` to `close`, between two runs of
// `length` `*`.
type Emphasis = { open: number; close: number; length: number }

// The chunks of `text`, and the emphasis `*` already writes in the tame
// ones. A chunk is wild when it holds:
//
// - what may open raw HTML outside code, which Claude Code's reader ends
//   elsewhere than CommonMark does; HTML that runs past blank lines makes
//   the rest of the reply wild;
// - what Claude Code's reader sets aside before it looks for emphasis, where
//   CommonMark reads plain text: from a `<` to a `>`, from a backtick to
//   the next (so any backtick but those of a code span between two single
//   ones), a `](` that makes no link;
// - a tab outside a code block, which Claude Code does not always take for
//   the blank CommonMark reads;
// - a `*` in plain text that is not, with another on its line, around text
//   it emphasizes: a run of one to three, opening after a blank or inert
//   punctuation, closing before one, nested or not. Claude Code pairs a
//   stray `*` with marks CommonMark would not;
// - after a list item's first line, a line that starts at the left edge and
//   starts no item, or, after a block quote's line, a line out of the quote:
//   lazy lines, which Claude Code ends an item or a quote on otherwise.
function readChunks(text: string, read: Markdown): { chunks: Chunk[]; emphasis: Emphasis[] } {
  const inBlock = new Uint8Array(text.length + 1)
  for (const fence of read.fences) inBlock.fill(1, fence.open, fence.end)
  for (const [from, to] of read.indented) inBlock.fill(1, from, to)
  const inCode = inBlock.slice()
  for (const [from, to] of read.code) inCode.fill(1, from, to)
  // The backticks Claude Code pairs as CommonMark does: those around a code
  // span between two single ones, and such pairs in a link's text.
  const isPaired = new Uint8Array(text.length + 1)
  for (const [from, to] of read.code) {
    if (text[from + 1] === '`' || text.slice(from + 1, to - 1).includes('`')) continue
    isPaired[from] = 1
    isPaired[to - 1] = 1
  }
  for (const [from, textEnd] of read.links) {
    const ticks: number[] = []
    for (let at = from; at < textEnd; at++) if (text[at] === '`') ticks.push(at)
    if (ticks.length % 2 === 1 || ticks.some((at, index) => ticks[index + 1] === at + 1)) continue
    for (const at of ticks) isPaired[at] = 1
  }

  const chunks: Chunk[] = []
  const emphasis: Emphasis[] = []
  let chunk = { hasStar: false, isWild: false, hasItem: false, hasQuote: false, hasAngle: false, emphasisFrom: 0 }
  let isWildOn = false
  const close = (end: number) => {
    if (chunk.isWild) emphasis.length = chunk.emphasisFrom
    chunks.push({ end, hasStar: chunk.hasStar, hasItem: chunk.hasItem, isWild: chunk.isWild })
    chunk = { hasStar: false, isWild: isWildOn, hasItem: false, hasQuote: false, hasAngle: false, emphasisFrom: emphasis.length }
  }
  for (const { start: lineStart, end: lineEnd, next } of linesOf(text)) {
    const content = text.slice(lineStart, lineEnd)
    // A line of tabs is no blank line to Claude Code.
    if (/^ *$/.test(content)) {
      close(next)
    } else {
      const isItem = ITEM.test(content)
      const isQuote = /^[ \t]*>/.test(content)
      if (chunk.hasItem && !isItem && !/^(?: {2}|\t)/.test(content)) chunk.isWild = true
      if (chunk.hasQuote && !isQuote) chunk.isWild = true
      chunk.hasItem ||= isItem
      chunk.hasQuote ||= isQuote
      for (let at = lineStart; at < lineEnd; at++) {
        const sign = text[at]
        if (sign === '>' && chunk.hasAngle) chunk.isWild = true
        if (sign === '\t' && inBlock[at] !== 1) chunk.isWild = true
        if (inCode[at] === 1) {
          if (sign === '`' && isPaired[at] !== 1 && inBlock[at] !== 1) chunk.isWild = true
        } else if (sign === '<') {
          chunk.hasAngle = true
          if (HTML.test(text.slice(at, at + 2))) chunk.isWild = true
          if (HTML_PAST_BLANKS.test(text.slice(at, lineEnd))) isWildOn = true
        } else if (sign === '`' ? isPaired[at] !== 1 : sign === ']' && text[at + 1] === '(' && read.text[at] === 1) {
          chunk.isWild = true
        }
      }
      // The runs of `*` in plain text, each opening or closing emphasis.
      const open: { from: number; to: number }[] = []
      for (let at = lineStart; at < lineEnd; at++) {
        if (text[at] !== '*' || read.text[at] !== 1) continue
        let to = at
        while (to < lineEnd && text[to] === '*' && read.text[to] === 1) to++
        chunk.hasStar = true
        const before = at > lineStart ? text[at - 1] : undefined
        const after = to < lineEnd ? text[to] : undefined
        const opens = !isSpace(after) && (isSpace(before) || (isInert(before) && isWord(after)))
        const closes = !isSpace(before) && (isSpace(after) || (isInert(after) && isWord(before)))
        const last = open.at(-1)
        if (to - at > 3 || opens === closes) {
          chunk.isWild = true
        } else if (opens) {
          open.push({ from: at, to })
        } else if (last === undefined || last.to - last.from !== to - at) {
          chunk.isWild = true
        } else {
          open.pop()
          emphasis.push({ open: last.to, close: at, length: to - at })
        }
        at = to - 1
      }
      if (open.length > 0) chunk.isWild = true
    }
    // The line a last line ending leaves empty closes nothing.
    if (next >= text.length) break
  }
  close(text.length + 1)
  emphasis.sort((a, b) => a.open - b.open)
  return { chunks, emphasis }
}

// Where an occurrence is marked: the whole text, or a link's plain text
// (`lo`..`hi`, its brackets left out), whose ends are as good as blanks.
type Zone = { lo: number; hi: number; inLink: boolean }
// A span to mark: an occurrence moved out to where marks can stand, or a
// link whole (`isLink`).
type Span = { start: number; end: number; zone: Zone; isLink: boolean }
// What an end of a span stands against: a blank (or its zone's end), a `*`,
// inert punctuation, a letter (inside a word), or nothing a mark is sure to
// be read against.
type Edge = 'blank' | 'star' | 'punct' | 'inside' | 'none'

// The marks for `matches` (in order, as `matchRanges` gives them) in `text`,
// read as `read`: in order, none touching another.
export function marksIn(text: string, read: Markdown, matches: readonly Range[]): Mark[] {
  const whole: Zone = { lo: 0, hi: text.length, inLink: false }
  const { chunks, emphasis } = readChunks(text, read)
  let words: Runs | undefined
  let starless: Runs | undefined
  let lines: Runs | undefined
  // Words between blanks; the same, ending at a `*` too; lines.
  const wordsOf = () => (words ??= runsOf(text, sign => !SPACE.test(sign)))
  const starlessOf = () => (starless ??= runsOf(text, sign => !SPACE.test(sign) && sign !== '*'))
  const lineRunsOf = () => (lines ??= runsOf(text, sign => sign !== '\n' && sign !== '\r'))

  const chunkAt = (at: number): Chunk | undefined => {
    let low = 0
    let high = chunks.length - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if ((chunks[middle]?.end ?? 0) > at) high = middle
      else low = middle + 1
    }
    return chunks[low]
  }
  // The innermost text already emphasized that holds `start`..`end`.
  const emphasisAround = (start: number, end: number): Emphasis | undefined => {
    let low = 0
    let high = emphasis.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((emphasis[middle]?.open ?? 0) <= start) low = middle + 1
      else high = middle
    }
    const lineStart = lineRunsOf().start[start] ?? 0
    for (let index = low - 1; index >= 0; index--) {
      const around = emphasis[index]
      if (around === undefined || around.open < lineStart) return undefined
      if (end <= around.close) return around
    }
    return undefined
  }

  const isPlain = (at: number, zone: Zone) => zone.inLink || read.text[at] === 1
  const isRead = (at: number) => {
    const sign = text[at] ?? ''
    return FRAGILE.includes(sign) && !(sign === '_' && isWord(text[at - 1]) && isWord(text[at + 1]))
  }

  const edgeBefore = (start: number, zone: Zone): Edge => {
    if (start <= zone.lo) return 'blank'
    const before = text[start - 1]
    if (isSpace(before)) return 'blank'
    if (before === '*') return zone.inLink ? 'none' : 'star'
    if (!isWord(text[start])) return 'none'
    if (isInert(before) && isPlain(start - 1, zone)) return 'punct'
    return isWord(before) ? 'inside' : 'none'
  }
  const edgeAfter = (end: number, zone: Zone): Edge => {
    if (end >= zone.hi) return 'blank'
    const after = text[end]
    if (isSpace(after)) return 'blank'
    if (after === '*') return zone.inLink ? 'none' : 'star'
    if (!isWord(text[end - 1])) return 'none'
    if (isInert(after) && isPlain(end, zone)) return 'punct'
    return isWord(after) ? 'inside' : 'none'
  }
  // Whether marks may stand between two letters there.
  const mayCutWord = (at: number, zone: Zone) => zone.inLink || chunkAt(at)?.hasStar === false

  // The link whose text holds `start`..`end`, the matches asked in order.
  let nextLink = 0
  const linkAround = (start: number, end: number): [number, number, number] | undefined => {
    while ((read.links[nextLink]?.[2] ?? Number.POSITIVE_INFINITY) <= start) nextLink++
    const link = read.links[nextLink]
    return link !== undefined && link[0] < start && end < link[1] ? link : undefined
  }
  // Whether a link's text is plain: nothing markdown reads in it, on one line.
  const isPlainText = (lo: number, hi: number): boolean => {
    for (let at = lo; at < hi; at++) {
      const sign = text[at] ?? ''
      if (sign === '\n' || sign === '\r' || sign === '\t' || sign === '|' || isRead(at)) return false
    }
    return text[lo] !== '_' && text[hi - 1] !== '_'
  }

  // An occurrence as the span to mark: its blanks left out, each end that
  // stands against nothing good moved out to its word's.
  const spanOf = (from: number, to: number): Span | undefined => {
    let start = from
    let end = to
    while (start < end && text[start] === ' ') start++
    while (end > start && text[end - 1] === ' ') end--
    if (start >= end) return undefined
    let zone = whole
    const link = linkAround(start, end)
    if (link !== undefined) {
      const [open, textEnd, linkEnd] = link
      if (!isPlainText(open + 1, textEnd - 1)) return { start: open, end: linkEnd, zone: whole, isLink: true }
      zone = { lo: open + 1, hi: textEnd - 1, inLink: true }
    }
    const before = edgeBefore(start, zone)
    if (before === 'none' || (before === 'inside' && !mayCutWord(start, zone))) start = Math.max(zone.lo, starlessOf().start[start] ?? start)
    const after = edgeAfter(end, zone)
    if (after === 'none' || (after === 'inside' && !mayCutWord(end, zone))) end = Math.min(zone.hi, starlessOf().end[end] ?? end)
    return { start, end, zone, isLink: false }
  }

  // Whether a mark's end at `at` stands against a number that may read as a
  // list item's, in a list: Claude Code glues such a number to the word
  // before it there, and would not past a mark.
  const isAtItemNumber = (at: number): boolean => {
    const lineStart = lineRunsOf().start[at] ?? 0
    if (chunkAt(at)?.hasItem !== true && !isSpace(text[lineStart])) return false
    const isNumber = (from: number) => text[from - 1] === ' ' && GLUED_NUMBER.test(text.slice(from, wordsOf().end[from] ?? from))
    // A mark right after one glued to a letter would end the number there.
    if (/ \d{1,9}[.)]$/.test(text.slice(Math.max(0, at - 11), at))) return true
    return isNumber(wordsOf().start[at] ?? at) || (text[at] === ' ' && isNumber(at + 1))
  }

  // The mark of a span, none when the rule does not allow it.
  const markOf = ({ start, end, zone, isLink }: Span): Mark | undefined => {
    if (chunkAt(start)?.isWild !== false || chunkAt(end - 1)?.isWild !== false) return undefined
    if (isAtItemNumber(start) || isAtItemNumber(end)) return undefined
    if (isLink) return isSpace(text[start - 1]) && isSpace(text[end]) ? { start, end, sign: '**' } : undefined
    let hasWord = false
    for (let at = start; at < end; at++) {
      const sign = text[at] ?? ''
      if (!isPlain(at, zone) || sign === '\n' || sign === '\r' || sign === '\t' || sign === '|' || isRead(at)) return undefined
      hasWord ||= isWord(sign)
    }
    if (!hasWord) return undefined
    const wordStart = Math.max(zone.lo, wordsOf().start[start] ?? start)
    const wordEnd = Math.min(zone.hi, wordsOf().end[end] ?? end)
    const word = text.slice(wordStart, wordEnd)
    if (AUTOLINK.test(word) || ISSUE_LINK.test(word)) return undefined
    // A link glued after a URL is the URL's, not a link.
    if (zone.inLink && AUTOLINK.test(text.slice(wordsOf().start[zone.lo - 1] ?? 0, zone.lo - 1))) return undefined
    const before = edgeBefore(start, zone)
    const after = edgeAfter(end, zone)
    if (before === 'none' || after === 'none') return undefined
    if ((before === 'inside' && !mayCutWord(start, zone)) || (after === 'inside' && !mayCutWord(end, zone))) return undefined
    if (before === 'punct' || before === 'inside' || after === 'punct' || after === 'inside') {
      // A mark inside a word: nothing else of the word is read by markdown.
      const from = Math.max(zone.lo, starlessOf().start[start] ?? start)
      const to = Math.min(zone.hi, starlessOf().end[end] ?? end)
      for (let at = from; at < to; at++) if (isRead(at)) return undefined
    }
    if (zone.inLink) return { start, end, sign: '**' }
    // A number that may start a list item, in Claude Code's reading if not
    // in CommonMark's: left alone.
    const lineStart = lineRunsOf().start[start] ?? 0
    if (ITEM_MARKS.test(text.slice(lineStart, wordStart)) && ITEM_NUMBER.test(text.slice(wordStart, wordsOf().end[wordStart] ?? wordStart))) return undefined
    // What starts a line starts no block: a letter, or what opens a quote.
    if (ITEM_MARKS.test(text.slice(lineStart, start)) && !isWord(text[start]) && !LINE_OPENERS.includes(text[start] ?? '')) return undefined
    const around = emphasisAround(start, end)
    if (before === 'star' && around?.open !== start) return undefined
    if (after === 'star' && around?.close !== end) return undefined
    // Bold and italic already: no mark left to take.
    if (around?.length === 3) return undefined
    if (around === undefined) return { start, end, sign: '**' }
    // `_` marks nothing inside a word.
    if (before === 'inside' || after === 'inside') return undefined
    return { start, end, sign: around.length === 2 ? '_' : '__' }
  }

  // Spans overlapping or touching are one: two marks side by side would
  // write `****`. A link marked whole is one span however many occurrences
  // its text holds.
  const isOneWith = (last: Span, span: Span) =>
    span.start <= last.end && last.isLink === span.isLink && (span.isLink ? last.start === span.start : last.zone.lo === span.zone.lo)
  const spans: Span[] = []
  for (const [from, to] of matches) {
    let span = spanOf(from, to)
    if (span === undefined) continue
    for (let last = spans.at(-1); last !== undefined && isOneWith(last, span); last = spans.at(-1)) {
      span = { ...span, start: Math.min(last.start, span.start), end: Math.max(last.end, span.end) }
      spans.pop()
    }
    spans.push(span)
  }
  const marks: Mark[] = []
  for (const span of spans) {
    const mark = markOf(span)
    if (mark !== undefined && mark.start > (marks.at(-1)?.end ?? -1)) marks.push(mark)
  }
  return marks
}
