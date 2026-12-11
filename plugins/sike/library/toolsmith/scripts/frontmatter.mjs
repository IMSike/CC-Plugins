// A SKILL.md frontmatter read line by line as YAML reads it: the values strict YAML parsers
// (Codex, Cursor, Copilot) refuse or misread, and the top-level values themselves.
//
// What is flagged: a plain (unquoted) scalar holding ': ' (read as a mapping) or ' #' (the rest
// read as a comment), on its first line or on a line continuing it, or starting with one of YAML's
// indicators (`[`, `{`, `*`, `&`, `!`, `%`, `@`, `` ` ``, `|`, `>`, `#`, `,`, `]`, `}`, and `-`,
// `?`, `:` before a space): such a value must be quoted. A quoted value must end at its closing
// quote (an inner `"` escaped as `\"`, an inner `'` doubled as `''`), with only escapes YAML knows
// (`\x` followed by 2 hexadecimal digits, `\u` by 4, `\U` by 8). A key glued to its value
// (`name:foo`) is one plain scalar for YAML, not a key. Text on a line below a value that ends on
// its own line (a quoted one, a list) is refused too, and so is a line that is neither a key, a list
// item nor the deeper continuation of a value (text at column 0 under a value, text after a
// comment line), a line continuing a quoted value or a flow collection no deeper than its key, and
// a key given twice in the same mapping.
// What is valid YAML and accepted: a quoted scalar or a flow collection (`[a, b]`) continued on the
// next, deeper lines, a tag (`!!str x`) or an anchor (`&a x`) before a value (on its line, or alone
// with the value on the next, deeper lines), an alias to an anchor defined above (`*a`), a `|` / `>`
// block scalar (its lines are its text, not keys: they are skipped).
// Shared by `toolsmith check` and the library's tests.

// The frontmatter's text, between the opening and closing `---`; undefined when there is none.
export function frontmatterOf(markdown) {
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'))
  return m ? m[1] : undefined
}

// YAML's one-character escapes in a double-quoted scalar (the character after `\`).
const ESCAPES = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' }
// The escapes followed by hexadecimal digits, and how many.
const HEX_ESCAPES = { x: 2, u: 4, U: 8 }
// Nothing, or a comment, after a quoted scalar or a flow collection.
const END = /^\s*(?:#.*)?$/
// A block scalar's header: `|` or `>`, then an indentation and a chomping indicator in either order.
const BLOCK_HEADER = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?\s*(?:#.*)?$/
// A key at a mapping's line: a name, `:`, then a space or the end of the line.
const KEY = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/
// A key glued to its value (`name:foo`).
const GLUED = /^([A-Za-z0-9_-]+):(\S.*)$/
// A value's properties: a tag (`!!str`, `!local`, `!<tag:…>`) or an anchor (`&a`).
const TAG = /^!(?:<[^>\s]*>|[^\s[\]{},]*)(?:[ \t]+|$)/
const ANCHOR = /^&([^\s[\]{},]+)(?:[ \t]+|$)/
const ALIAS = /^\*([^\s[\]{},]+)[ \t]*(?:#.*)?$/
// A list item's marker.
const ITEM = /^-(?:[ \t]+|$)/
const QUOTE_FIX = 'corriger ses guillemets'
const PLAIN_FIX = 'la mettre entre guillemets'

// A plain scalar's line YAML reads otherwise: holding `: ` or ` #`, or ending with `:`.
const plainMisread = (text) => text.includes(': ') || text.includes(':\t') || text.endsWith(':') || text.includes(' #') || text.includes('\t#')

// Lines of a multi-line flow scalar as YAML folds them: a single line break becomes a space, n
// breaks in a row n - 1 line feeds; a double-quoted line ending with `\` joins the next one as is.
function fold(parts, double) {
  let out = parts[0], breaks = 0
  for (let k = 1; k < parts.length; k++) {
    const escapedBreak = double && breaks === 0 && /(?:^|[^\\])(?:\\\\)*\\[ \t]*$/.test(out)
    if (!escapedBreak && breaks === 0) out = out.replace(/[ \t]+$/, '')
    const p = k < parts.length - 1 ? parts[k].trim() : parts[k].replace(/^[ \t]+/, '')
    if (p === '' && k < parts.length - 1) { breaks++; continue }
    if (escapedBreak) out = out.replace(/\\[ \t]*$/, '')
    else out += breaks ? '\n'.repeat(breaks) : ' '
    out += p
    breaks = 0
  }
  return out
}

function unescapeDouble(s) {
  return s.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (_, e) => (e.length > 1 ? String.fromCodePoint(parseInt(e.slice(1), 16)) : ESCAPES[e] ?? e))
}

// Reads the frontmatter: { problems: [{ key, why, fix }], values: Map(key → { value, block }) }
// for the top-level keys (value: the string YAML reads for a scalar, null when empty or not a
// scalar; block: a `|` / `>` scalar, whose text is not read).
function read(frontmatter) {
  const lines = frontmatter.split('\n')
  const problems = [], values = new Map(), anchors = new Set()
  const flag = (key, why, fix) => { problems.push({ key, why, fix }); return { kind: 'invalid' } }
  let i = 0
  let blockIndent = -1
  // The value just read: deeper lines continue a plain scalar (`plain`: its lines), and follow nothing else.
  let after = null
  // A key with nothing after it on its line: its value may start on the next, deeper line.
  let pending = null
  let parentKey = null
  // The last key read, to name a line YAML attaches to nothing.
  let lastKey = null
  // The mappings open around the current line, innermost last: { indent, keys }.
  const maps = []

  // A key at column `col` (`item`: right after a list item's `-`, which opens a new mapping).
  function seenKey(name, col, item) {
    while (maps.length && maps.at(-1).indent > col) maps.pop()
    if (item && maps.at(-1)?.indent === col) maps.pop()
    if (!maps.length || maps.at(-1).indent < col) maps.push({ indent: col, keys: new Set() })
    const m = maps.at(-1)
    if (m.keys.has(name)) flag(name, 'est définie deux fois : YAML strict refuse une clé en double, d\'autres lecteurs gardent l\'une ou l\'autre', 'ne garder qu\'une définition')
    m.keys.add(name)
    lastKey = name
  }

  // A line continuing a quoted scalar or a flow collection: strict YAML wants it deeper than the
  // key (or list item) the value belongs to, `parent` its column; an empty line is free.
  const shallow = (line, parent) => line.trim() !== '' && /^[ \t]*/.exec(line)[0].length <= parent
  const SHALLOW = 'continue sur une ligne pas plus indentée que sa clé : YAML strict la refuse'
  const SHALLOW_FIX = 'indenter les lignes suivantes de la valeur sous sa clé'

  // A quoted scalar from `first` (its opening quote at 0), over as many lines as it takes.
  function quoted(key, first, parent) {
    const q = first[0]
    const parts = []
    let line = first, pos = 1, start = 1
    for (;;) {
      for (; pos < line.length; pos++) {
        const c = line[pos]
        if (q === '"' && c === '\\') {
          const e = line[pos + 1]
          if (e === undefined) break // an escaped line break
          if (HEX_ESCAPES[e]) {
            const digits = line.slice(pos + 2, pos + 2 + HEX_ESCAPES[e])
            if (!new RegExp(`^[0-9A-Fa-f]{${HEX_ESCAPES[e]}}$`).test(digits)) return flag(key, `contient l'échappement « \\${e}${digits} », qui attend ${HEX_ESCAPES[e]} chiffres hexadécimaux`, QUOTE_FIX)
            pos += 1 + HEX_ESCAPES[e]
          } else if (!(e in ESCAPES)) return flag(key, `contient l'échappement « \\${e} », inconnu de YAML`, QUOTE_FIX)
          else pos++
        } else if (c === q) {
          if (q === "'" && line[pos + 1] === "'") { pos++; continue }
          if (!END.test(line.slice(pos + 1))) {
            return flag(key, q === '"' ? 'a du texte après son guillemet fermant (un « " » intérieur s\'écrit « \\" »)' : 'a du texte après son apostrophe fermante (une « \' » intérieure s\'écrit « \'\' »)', QUOTE_FIX)
          }
          parts.push(line.slice(start, pos))
          const text = parts.length > 1 ? fold(parts, q === '"') : parts[0]
          return { kind: 'quoted', value: q === '"' ? unescapeDouble(text) : text.replace(/''/g, "'") }
        }
      }
      if (i >= lines.length) return flag(key, q === '"' ? 'ouvre un guillemet qu\'elle ne ferme pas' : 'ouvre une apostrophe qu\'elle ne ferme pas', QUOTE_FIX)
      parts.push(line.slice(start))
      line = lines[i++]; pos = 0; start = 0
      if (shallow(line, parent)) return flag(key, SHALLOW, SHALLOW_FIX)
    }
  }

  // A flow collection from `first` (`[` or `{` at 0), over as many lines as it takes, followed by nothing.
  function flow(key, first, parent) {
    let depth = 0, quote = null, line = first
    for (;;) {
      for (let pos = 0; pos < line.length; pos++) {
        const c = line[pos]
        if (quote) {
          if (quote === '"' && c === '\\') pos++
          else if (c === quote) quote = null
        } else if (c === '"' || c === "'") quote = c
        else if (c === '#' && (pos === 0 || /\s/.test(line[pos - 1]))) break // a comment to the end of the line
        else if (c === '[' || c === '{') depth++
        else if (c === ']' || c === '}') {
          if (--depth === 0) return END.test(line.slice(pos + 1)) ? { kind: 'flow' } : flag(key, `commence par « ${first[0]} », caractère réservé de YAML`, PLAIN_FIX)
        }
      }
      if (i >= lines.length) return flag(key, `commence par « ${first[0]} », caractère réservé de YAML`, PLAIN_FIX)
      line = lines[i++]
      // A line starting with the closing `]` / `}` may sit at its key's column, not before.
      if (shallow(line, parent) && !(/^[ \t]*[\]}]/.test(line) && !shallow(line, parent - 1))) return flag(key, SHALLOW, SHALLOW_FIX)
    }
  }

  // The value `text` of `key` (not empty, trimmed), reading further lines when it spans several.
  // One misread keeps its text (a plain one without its comment) as its value, to be measured.
  function value(key, text, parent) {
    const r = valueOf(key, text, parent)
    if (r.kind === 'invalid') r.value = /^["'[{]/.test(text) ? text : text.replace(/[ \t]+#.*$/, '')
    return r
  }
  function valueOf(key, text, parent) {
    if (text[0] === '#') return flag(key, 'commence par « # », caractère réservé de YAML', PLAIN_FIX)
    let v = text
    for (let m; (m = TAG.exec(v) || ANCHOR.exec(v)); v = v.slice(m[0].length)) if (m[0][0] === '&') anchors.add(m[1])
    // Properties alone (`!tag`, `&a`): the value they belong to starts on the next, deeper line.
    if (v === '' || v[0] === '#') return { kind: 'props' }
    const c = v[0]
    if (c === '*') {
      const m = ALIAS.exec(v)
      return m && anchors.has(m[1]) ? { kind: 'alias' } : flag(key, 'commence par « * », caractère réservé de YAML', PLAIN_FIX)
    }
    if (c === '"' || c === "'") return quoted(key, v, parent)
    if (c === '|' || c === '>') return BLOCK_HEADER.test(v) ? { kind: 'block' } : flag(key, `commence par « ${c} » (bloc YAML) suivi de texte`, PLAIN_FIX)
    if (c === '[' || c === '{') return flow(key, v, parent)
    if ('*&!%@`#,]}'.includes(c)) return flag(key, `commence par « ${c} », caractère réservé de YAML`, PLAIN_FIX)
    if ('-?:'.includes(c) && (v.length === 1 || /\s/.test(v[1]))) return flag(key, `commence par « ${c} » suivi d'une espace, lu par YAML comme une structure`, PLAIN_FIX)
    if (plainMisread(v)) return flag(key, 'contient « : » ou « # »', PLAIN_FIX)
    return { kind: 'plain', value: v }
  }

  // Records a value read for `key` at column `indent`.
  function took(key, indent, r, top) {
    if (r.kind === 'props') {
      pending = { key, indent, top }
      parentKey = key
      if (top) values.set(key, { value: null, block: false })
      return
    }
    if (r.kind === 'block') blockIndent = indent
    after = { key, indent, plain: r.kind === 'plain' ? [r.value] : null, top }
    if (top) values.set(key, { value: r.value ?? null, block: r.kind === 'block' })
  }
  function endAfter() {
    if (after?.top && after.plain) {
      while (after.plain.length > 1 && after.plain.at(-1) === '') after.plain.pop()
      values.set(after.key, { value: fold(after.plain, false), block: false })
    }
    after = null
  }

  while (i < lines.length) {
    const line = lines[i++]
    const indent = /^[ \t]*/.exec(line)[0].length
    const text = line.trim()
    if (blockIndent >= 0) {
      if (text === '' || indent > blockIndent) continue
      blockIndent = -1
    }
    if (text === '') { after?.plain?.push(''); continue }
    if (text[0] === '#') { if (after?.plain) { endAfter(); after = null } continue }
    if (after && indent > after.indent) {
      if (!after.plain) flag(after.key, 'a du texte sur une ligne suivante, après sa valeur', PLAIN_FIX)
      else {
        if (plainMisread(text)) flag(after.key, `continue sur une ligne qui contient « : » ou « # » (${text.slice(0, 40)})`, PLAIN_FIX)
        after.plain.push(text.replace(/[ \t]+#.*$/, ''))
      }
      continue
    }
    endAfter()
    let col = indent, rest = text, item = false
    for (let m; (m = ITEM.exec(rest)); rest = rest.slice(m[0].length)) { item = true; col += m[0].length }
    if (rest === '') { pending = null; continue }
    const key = KEY.exec(rest)
    if (key) {
      seenKey(key[1], col, item)
      const top = col === 0 && !item
      const v = (key[2] ?? '').trim()
      pending = null
      if (v === '') {
        pending = { key: key[1], indent: col, top }
        parentKey = key[1]
        if (top) values.set(key[1], { value: null, block: false })
        continue
      }
      took(key[1], col, value(key[1], v, col), top)
      continue
    }
    if (pending && !item && indent > pending.indent) {
      // The value of the key on the line above.
      const p = pending
      pending = null
      took(p.key, p.indent, value(p.key, rest, p.indent), p.top)
      continue
    }
    pending = null
    const glued = !item && GLUED.exec(rest)
    if (glued) { flag(glued[1], 'est collée à sa clé (pas d\'espace après « : ») : YAML lit la ligne comme un seul texte', 'ajouter une espace après « : »'); continue }
    if (item) took(parentKey ?? '-', indent, value(parentKey ?? '-', rest, indent), false)
    // Neither a key, a list item nor a deeper line continuing a value: strict YAML refuses it,
    // a lenient reader drops it or glues it to the value.
    else flag(lastKey ?? '(début)', `est suivie de la ligne « ${rest.slice(0, 40)} », que YAML ne rattache à rien (ni clé, ni élément de liste, ni suite plus indentée de la valeur, et jamais après une ligne de commentaire)`, 'indenter la ligne sous sa clé, ou écrire la valeur entre guillemets')
  }
  endAfter()
  return { problems, values }
}

// The values a strict parser misreads: [{ key, why, fix }], in order.
export function frontmatterProblems(frontmatter) {
  return read(frontmatter).problems
}

// The top-level values: Map(key → { value, block }), value the string YAML reads (quotes, escapes
// and a trailing comment removed, lines folded), null for an empty value or a collection.
export function frontmatterValues(frontmatter) {
  return read(frontmatter).values
}
