import type { Fence, Markdown } from '../shared/markdown'
import { linesOf } from '../shared/reply'

// A reply cut around the line of the current occurrence, which is drawn on
// its own between the markdown above it and the markdown below it (ADR 0010).
// Each of the two is drawn alone, out of what held it: a code block the cut
// falls in is closed above and opened again below, and lines indented under
// a list item whose start is left out are moved back to the left edge, so
// that code stays code and text stays text. Pure, without `$`.

// The reply in parts: the markdown `above` the occurrence's line, less the
// `dropped` lines left out of its start; that line as `head`, `match` and
// `tail`; the markdown `below` it. `isCode`: the line is in a code block.
export type Cut = { above: string; dropped: number; head: string; match: string; tail: string; below: string; isCode: boolean }

// A line that opens a fenced code block, in block quotes or not: its start,
// and the fence.
const FENCE = /^((?: {0,3}>)* {0,3})(`{3,}(?=[^`]*$)|~{3,})/
const escaped = (_: string, before: string, fence: string) => before + fence.replace(/[`~]/g, '\\$&')

// How many blanks start `line`.
function indentOf(line: string): number {
  let at = 0
  while (line[at] === ' ' || line[at] === '\t') at++
  return at
}

// `text` cut around the line that holds `start`..`end` (several lines, when
// the occurrence spans them), read as `read`: with none (a reply nested too
// deep to be read), the parts are the lines as written. With `room`, a
// screen's part in rows `columns` wide, only the end of the part above that
// fits it is kept, its lines counted as wrapped.
export function cutAt(text: string, read: Markdown | undefined, start: number, end: number, room?: { rows: number; columns: number }): Cut {
  const lines = linesOf(text)
  const lineAt = (place: number): number => {
    let low = 0
    let high = lines.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if ((lines[middle]?.start ?? 0) <= place) low = middle
      else high = middle - 1
    }
    return low
  }
  const first = lineAt(start)
  const last = lineAt(Math.max(start, end - 1))
  const lineStart = lines[first]?.start ?? 0
  const lineEnd = Math.max(end, lines[last]?.end ?? text.length)
  const fences = read?.fences ?? []
  const indented = read?.indented ?? []

  // The first line kept above: all of them, or as many as fit the room.
  let from = 0
  if (room !== undefined) {
    from = first
    for (let used = 0; from > 0; from--) {
      const line = lines[from - 1]
      used += Math.max(1, Math.ceil(((line?.end ?? 0) - (line?.start ?? 0)) / room.columns))
      if (used > room.rows) break
    }
  }

  // The fenced block open as the line at `place` starts: opened above it,
  // not ended yet.
  const fenceOpenAt = (place: number): Fence | undefined => fences.find(fence => fence.open < place && place < fence.end)
  // A fence's opening line: what comes before the fence, the marks of list
  // items made blanks so that it starts no item again, and the fence itself
  // with what follows it.
  const openerOf = (fence: Fence) => {
    const line = lines[lineAt(fence.open)]
    return { before: text.slice(fence.open, fence.mark).replace(/[^>\s]/g, ' '), rest: text.slice(fence.mark, line?.end ?? fence.markEnd) }
  }

  // The lines `begin`..`stop` as markdown drawn alone, and how many of its
  // first lines were left out. `isClosed`: a fenced block still open at
  // `stop` is closed.
  const part = (begin: number, stop: number, isClosed: boolean): { text: string; skipped: number } => {
    let at = begin
    const startOf = (index: number) => lines[index]?.start ?? text.length
    const lineOf = (index: number) => text.slice(startOf(index), lines[index]?.end ?? text.length)
    let open = at < stop ? fenceOpenAt(startOf(at)) : undefined
    // Starting on a block's closing fence: left out with the block.
    if (open !== undefined && open.close === startOf(at)) {
      at++
      open = undefined
    }
    if (open === undefined) while (at < stop && lineOf(at).trim() === '') at++
    if (at >= stop) return { text: '', skipped: stop - begin }

    const out: string[] = []
    // How many blanks each line loses, from the line at `dedentFrom` to the
    // first one indented less: none yet known, the first line there says.
    let dedent: number | undefined
    let dedentFrom = startOf(at)
    let isQuoted = false
    if (open !== undefined) {
      const { before, rest } = openerOf(open)
      isQuoted = before.includes('>')
      // Opened again at the left edge, its lines moved with it: under a list
      // item left out, four columns before a fence would make text of it. In
      // a block quote, as written, the quote's marks kept.
      out.push(isQuoted ? before + rest : rest)
      dedent = isQuoted || before.includes('\t') ? 0 : before.length
    } else {
      // An indented code block stays one: what follows it is moved alone.
      const block = indented.find(([blockStart, blockEnd]) => blockStart <= startOf(at) && startOf(at) < blockEnd)
      if (block !== undefined) dedentFrom = block[1]
    }
    const lost = new Map<number, number>()
    for (let index = at; index < stop; index++) {
      let line = lineOf(index)
      const lineStartAt = startOf(index)
      if (lineStartAt >= dedentFrom && dedent !== 0) {
        const indent = indentOf(line)
        const isInOpen = open !== undefined && lineStartAt < open.end
        if (dedent === undefined) {
          if (line.trim() !== '') dedent = indent
        } else if (!isInOpen && line.trim() !== '' && indent < dedent) {
          dedent = 0
        }
        if (dedent !== undefined && dedent > 0) {
          // A line of an indented code block keeps the four blanks that make
          // it code: the first line may be a paragraph's, indented for nothing.
          const isIndented = indented.some(([blockStart, blockEnd]) => blockStart <= lineStartAt && lineStartAt < blockEnd)
          const taken = Math.min(indent, dedent, isIndented ? Math.max(0, indent - 4) : indent)
          lost.set(lineStartAt, taken)
          line = line.slice(taken)
        }
      }
      // What would open a code block alone and opens none in the reply (in an
      // HTML block, or moved back from too far right) is escaped: the rest
      // of the part would be drawn as code.
      if (read !== undefined && !fences.some(fence => fence.open <= lineStartAt && lineStartAt < fence.end)) line = line.replace(FENCE, escaped)
      out.push(line)
    }

    const unclosed = isClosed ? fenceOpenAt(startOf(stop)) : undefined
    if (unclosed !== undefined) {
      if (unclosed !== open && startOf(stop - 1) === unclosed.open) {
        // A block left empty is left out rather than drawn empty.
        out.pop()
      } else {
        const { before } = openerOf(unclosed)
        const fence = text.slice(unclosed.mark, unclosed.markEnd)
        out.push(unclosed === open ? (isQuoted ? before + fence : fence) : before.slice(lost.get(unclosed.open) ?? 0) + fence)
      }
    }
    while (out.length > 0 && out.at(-1)?.trim() === '') out.pop()
    return { text: out.join('\n'), skipped: at - begin }
  }

  const above = part(from, first, true)
  const below = part(last + 1, lines.length, false)
  const isCode = fences.some(fence => fence.open <= lineEnd && lineStart < fence.end) || indented.some(([blockStart, blockEnd]) => blockStart <= lineEnd && lineStart < blockEnd)
  return {
    above: above.text,
    dropped: from === 0 ? 0 : from + above.skipped,
    head: text.slice(lineStart, start),
    match: text.slice(start, end),
    tail: text.slice(end, lineEnd),
    below: below.text,
    isCode,
  }
}
