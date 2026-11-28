import { errorText } from '../shared/format'

// The pattern searched, and where it is found in a text. Pure, without `$`.

// What the pattern needs to compile: the fields of Search it reads.
type Pattern = { text: string; caseSensitive: boolean; isRegex: boolean }

export type Range = readonly [start: number, end: number]

// The pattern as a global RegExp; `{ error }` for an invalid regular
// expression, undefined when empty.
export function compile(pattern: Pattern): RegExp | { error: string } | undefined {
  if (!pattern.text) return undefined
  const source = pattern.isRegex ? pattern.text : pattern.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  try {
    return new RegExp(source, pattern.caseSensitive ? 'g' : 'gi')
  } catch (error) {
    return { error: errorText(error) }
  }
}

// The non-empty matches of `re` in `text`, in order, each on one line: of a
// match that spans lines, what its first line with anything holds.
export function matchRanges(text: string, re: RegExp): Range[] {
  const out: Range[] = []
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0].length === 0) {
      re.lastIndex++
      continue
    }
    const line = /[^\r\n]+/.exec(m[0])
    if (line !== null) out.push([m.index + line.index, m.index + line.index + line[0].length])
  }
  return out
}
