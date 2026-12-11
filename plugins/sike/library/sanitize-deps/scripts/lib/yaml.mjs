// lib/yaml.mjs — the one YAML reader of sanitize-deps: the subset pnpm writes (pnpm-lock.yaml v9, pnpm-workspace.yaml).
// Block mappings, block sequences ("- x", "-" followed by a nested block), plain / '…' / "…" scalars (one that goes on
// over more-indented lines is folded, as YAML does), block scalars (| and >, read as YAML 1.2 and js-yaml read them:
// strip / clip / keep chomping, an indentation indicator, folding), flow maps {a: b} and flow sequences [a, b] on one
// line, " #" comments. Not anchors, aliases, tags, directives, merge keys, nor mappings inside "- " items.
// One document: a caller that may see several ("---", pnpm's env lockfile) splits them first (lockfiles.mjs).
// Quoted scalars are scanned as YAML scans them, wherever they are (a key, a value, inside a flow collection): a "…"
// one takes every YAML escape (\" \\ \x41 \u00e9 \N …: decoded; an unknown one throws), a '…' one takes '' for a quote;
// a "#", "," or "}" inside quotes is text, never a comment nor the end of an entry.
//
// parseYaml(text, { numbers = true }) -> object | array | {}
//   numbers: false keeps every plain decimal a string (lockfiles: "1.0" must not become 1)
//   Plain scalars are typed as js-yaml (pnpm's reader) types them: null / Null / NULL / ~ / nothing, true / True / TRUE,
//   false / False / FALSE, and (numbers) a decimal; one it may read as another number or a date (0x10, 1e3, +1, .5,
//   .inf, 2024-01-01) throws, and so does a plain key it would turn into other text (~, 1.0, True: it keys by String()).
//   Fails closed: a line it cannot place (deeper than its block, a "- " item inside a mapping, a line left once the
//   top block ends), a key twice in one mapping, an anchor, alias or tag, a second document ("---", "..."), a line
//   break other than LF / CRLF (a lone CR, NEL, U+2028/2029: some YAML readers break lines there), a tab in the
//   indentation, a flow collection over several lines, a plain "<<" key anywhere (js-yaml merges the mapping it names
//   into the one holding it: a resolution or a version would come from there; a quoted '<<' is an ordinary key), a
//   deeper line after a plain value its " #" comment ended, blocks nested more than MAX_DEPTH levels: throws. It never stops in silence, leaving the rest unread, nor
//   reads a value other than the one a YAML parser reads.
// yamlKeyOf(trimmedLine)              -> the key of a "key: value" / "key:" line, unquoted, or null
const yamlError = why => new Error(`YAML: ${why}`);
const ESCAPES = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' };
const HEX_ESCAPES = { x: 2, u: 4, U: 8 };
// a quoted scalar opening at s[i]: { value, end } (end: just past its closing quote), or { unclosed: true } when the
// line ends first (it may go on over the next lines)
function readQuoted(s, i) {
  const q = s[i];
  let out = '';
  for (i++; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") {
      if (ch !== "'") { out += ch; continue; }
      if (s[i + 1] === "'") { out += "'"; i++; continue; }
      return { value: out, end: i + 1 };
    }
    if (ch === '"') return { value: out, end: i + 1 };
    if (ch !== '\\') { out += ch; continue; }
    const e = s[i + 1];
    if (e === undefined) return { unclosed: true };
    if (Object.hasOwn(ESCAPES, e)) { out += ESCAPES[e]; i++; continue; }
    const n = HEX_ESCAPES[e];
    const hex = n ? s.slice(i + 2, i + 2 + n) : '';
    if (!n || !new RegExp(`^[0-9a-fA-F]{${n}}$`).test(hex)) throw yamlError(`unknown escape "\\${s.slice(i + 1, i + 2 + (n || 0))}" in a double-quoted scalar`);
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw yamlError(`escape "\\${e}${hex}" is no character`);
    out += String.fromCodePoint(cp);
    i += 1 + n;
  }
  return { unclosed: true };
}
// a key set once: a second one throws (YAML refuses it; a reader keeping the first or the last would differ from
// pnpm's). defineProperty: "__proto__" is a key like any other.
function setKey(obj, key, value) {
  if (Object.hasOwn(obj, key)) throw yamlError(`key ${JSON.stringify(key)} twice in one mapping`);
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}
// what js-yaml (DEFAULT schema) may read as a number or a date beyond a plain decimal, wider than it to cover its
// versions (underscores, YAML 1.1 sexagesimals): never guessed
const NUMBER_LIKE = /^[-+]?(?:[0-9][0-9_]*(?::[0-5]?[0-9])*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9_]+(?:[eE][-+]?[0-9]+)?|0b[01_]+|0x[0-9a-fA-F_]+|0o[0-7_]+|\.(?:inf|Inf|INF))$|^\.(?:nan|NaN|NAN)$|^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:$|[Tt \t])/;
function plainValue(s, numbers) {
  if (s === '' || s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return numbers ? Number(s) : s;
  if (NUMBER_LIKE.test(s)) throw yamlError(`a plain value a YAML reader may take for a number or a date: ${s}`);
  return s;
}
// a plain key: js-yaml keys a mapping by String(value), so "<<" (a merge), "~" (null), "1.0" (1) or "True" are not
// the text they show: refused
function plainKey(raw) {
  if (raw === '<<') throw yamlError('a merge key "<<" (js-yaml merges the mapping it names into this one): not read');
  const v = plainValue(raw, true);
  if (typeof v !== 'string' && String(v) !== raw) throw yamlError(`a plain key YAML reads as ${JSON.stringify(String(v))}: ${JSON.stringify(raw)}`);
  return raw;
}
// the characters a plain scalar cannot start with (YAML indicators): anchors, aliases, tags, directives, reserved
const BAD_START = /^[&*!|>%@`,[\]{}#]|^[-?:](?:[ \t]|$)/;
const skipWs = (s, i) => { while (s[i] === ' ' || s[i] === '\t') i++; return i; };
const FLOW_STOP = /[,[\]{}]/;
// a node inside a flow collection, from s[i]: { value, end, raw } (raw: a plain scalar's text, kept for a key)
function flowNode(s, i, numbers) {
  i = skipWs(s, i);
  const c = s[i];
  if (c === '{' || c === '[') return flowCollection(s, i, numbers);
  if (c === '"' || c === "'") {
    const r = readQuoted(s, i);
    if (r.unclosed) throw yamlError('a quoted scalar not closed on its line, inside a flow collection');
    return r;
  }
  const start = i;
  if (i >= s.length || BAD_START.test(s.slice(i))) throw yamlError(`"${s[i] ?? 'end of line'}" where a value of a flow collection starts`);
  for (; i < s.length; i++) {
    const ch = s[i];
    if (FLOW_STOP.test(ch)) break;
    if (ch === ':' && (i + 1 >= s.length || /[ \t,[\]{}]/.test(s[i + 1]))) break;
    if (ch === '#' && /[ \t]/.test(s[i - 1])) throw yamlError('a comment inside a flow collection');
  }
  const raw = s.slice(start, i).trim();
  return { value: plainValue(raw, numbers), end: i, raw };
}
function flowCollection(s, i, numbers) {
  const open = s[i], close = open === '{' ? '}' : ']';
  const out = open === '{' ? {} : [];
  i = skipWs(s, i + 1);
  if (s[i] === close) return { value: out, end: i + 1 };
  for (;;) {
    if (open === '{') {
      const k = flowNode(s, i, false);
      if (k.value !== null && typeof k.value === 'object') throw yamlError('a collection as a key');
      i = skipWs(s, k.end);
      // "{a, b: c}" (a key without a value) is not read
      if (s[i] !== ':') throw yamlError('a flow mapping entry without ": "');
      i = skipWs(s, i + 1);
      let v = null;
      if (s[i] !== ',' && s[i] !== '}') { const n = flowNode(s, i, numbers); v = n.value; i = n.end; }
      setKey(out, k.raw != null ? plainKey(k.raw) : String(k.value), v);
    } else {
      const n = flowNode(s, i, numbers);
      i = skipWs(s, n.end);
      if (s[i] === ':') throw yamlError('a mapping inside a flow sequence');
      out.push(n.value);
    }
    i = skipWs(s, i);
    if (s[i] === ',') { i = skipWs(s, i + 1); if (s[i] === close) return { value: out, end: i + 1 }; continue; }
    if (s[i] === close) return { value: out, end: i + 1 };
    throw yamlError(i >= s.length ? 'a flow collection not closed on its line' : `unexpected "${s[i]}" in a flow collection`);
  }
}
// what may follow a quoted scalar or a flow collection on its line: nothing, or a comment after a space
const restIsEmpty = rest => /^(?:[ \t]*|[ \t]+#.*)$/.test(rest);
// a value written on one line (or folded from several): quoted, flow, or plain
function scalar(s, numbers) {
  s = s.trim();
  if (s === '') return null;
  if (s[0] === '{' || s[0] === '[') {
    const r = flowCollection(s, 0, numbers);
    if (!restIsEmpty(s.slice(r.end))) throw yamlError(`text after a flow collection: ${s.slice(r.end)}`);
    return r.value;
  }
  if (s[0] === '"' || s[0] === "'") {
    const r = readQuoted(s, 0);
    if (r.unclosed) throw yamlError(`a quoted scalar not closed: ${s}`);
    if (!restIsEmpty(s.slice(r.end))) throw yamlError(`text after a quoted scalar: ${s.slice(r.end)}`);
    return r.value;
  }
  // a plain scalar ends at " #" (a comment); it cannot hold ": " (a mapping where none can be) nor start with an indicator
  const plain = s.slice(0, commentAt(s)).trim();
  if (BAD_START.test(plain)) throw yamlError(`a value starting with "${plain[0]}" (anchor, alias, tag or indicator: not read): ${s}`);
  if (/:(?:[ \t]|$)/.test(plain)) throw yamlError(`": " inside a plain value: ${s}`);
  return plainValue(plain, numbers);
}
// where a " #" comment starts in a plain scalar's text (its length when none): one pass, whatever the spaces
function commentAt(s) {
  for (let k = 1; k < s.length; k++) if (s[k] === '#' && (s[k - 1] === ' ' || s[k - 1] === '\t')) return k;
  return s.length;
}
function splitKey(line) { // { key, rest, plain } for "key: value" / "key:", or null
  if (line[0] === '"' || line[0] === "'") {
    const r = readQuoted(line, 0);
    if (r.unclosed || line[r.end] !== ':' || (r.end + 1 < line.length && !/[ \t]/.test(line[r.end + 1]))) return null;
    return { key: r.value, rest: line.slice(r.end + 1) };
  }
  if (BAD_START.test(line)) return null;
  const m = /^(.*?):(?:[ \t]+(.*)|)$/.exec(line);
  if (!m || /[ \t]#/.test(m[1])) return null;
  return { key: m[1].trimEnd(), rest: m[2] ?? '', plain: true };
}
// lines folded as YAML folds them: a line break between two lines is a space, an empty line a line break (built in
// one array: a string read back at each line would be flattened at each line, quadratic over a long scalar)
function fold(parts) {
  const out = [];
  let atBreak = true; // at the start, or just after a line break
  for (const l of parts) {
    if (l === '') { out.push('\n'); atBreak = true; continue; }
    if (!atBreak) out.push(' ');
    out.push(l);
    atBreak = false;
  }
  return out.join('');
}
// characters some YAML readers (libyaml: YAML 1.1) take for a line break, or refuse: never guessed
// blocks nested deeper than this are refused (a lockfile nests a few levels)
const MAX_DEPTH = 64;
const ODD_CHARS = /\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]|(?!^)\ufeff/;
export function parseYaml(text, { numbers = true } = {}) {
  const odd = ODD_CHARS.exec(text);
  if (odd) throw yamlError(`character U+${odd[0].codePointAt(0).toString(16).padStart(4, '0')} at offset ${odd.index} (a line break for some readers, or not allowed)`);
  const raw = text.replace(/^\ufeff/, '').split(/\r?\n/);
  // the lines of the text: the "" after a final line break is none
  const rawEnd = raw.length > 1 && raw.at(-1) === '' ? raw.length - 1 : raw.length;
  // one document: a "---" may open it, and nothing else may start or end one
  let opened = false;
  for (let n = 0; n < raw.length; n++) {
    if (!/^(?:---|\.\.\.)(?:[ \t]|$)/.test(raw[n])) continue;
    const before = raw.slice(0, n).every(r => r.trim() === '' || r.trim().startsWith('#'));
    if (raw[n] === '---' && before && !opened) { opened = true; raw[n] = ''; continue; }
    throw yamlError(`a second YAML document (or a document marker) at line ${n + 1}: ${raw[n]}`);
  }
  for (let n = 0; n < raw.length; n++) if (/^[ \t]*\t/.test(raw[n]) && raw[n].trim() !== '') throw yamlError(`a tab in the indentation at line ${n + 1}`);
  const lines = raw.map((r, n) => ({ raw: r, n, ind: r.search(/\S/), t: r.trim() }))
    .filter(l => l.ind >= 0 && !l.t.startsWith('#'));
  let i = 0;
  const fail = (l, why) => { throw yamlError(`${why} at line ${l.n + 1}: ${l.raw}`); };
  const at = (l, f) => { try { return f(); } catch (e) { return fail(l, e.message.replace(/^YAML: /, '')); } };
  // the raw lines that go on the value of the line just read (lines[i - 1]): those indented deeper than `ind`, with
  // the blank lines between them; consumed. [{ n, raw, ind (-1 when blank), t (trimmed) }]
  function continuation(ind) {
    const from = lines[i - 1].n + 1;
    let to = from;
    for (let n = from; n < raw.length; n++) {
      const d = raw[n].search(/\S/);
      if (d >= 0 && d <= ind) break;
      if (d >= 0) to = n + 1;
    }
    while (i < lines.length && lines[i].n < to) i++;
    return raw.slice(from, to).map((r, k) => ({ n: from + k, raw: r, ind: r.search(/\S/), t: r.trim() }));
  }
  // A block scalar (YAML 1.2, read line by line as js-yaml reads it): header "|" or ">", then a chomping indicator
  // ("-" strip, "+" keep, none clip) and an indentation indicator (1-9: the text sits that many columns past `ind`) in
  // either order, then nothing or a " #" comment. Without an indicator, the first line with text sets the indentation
  // (blank lines before it may not be deeper). A line is blank when it holds no more than the indentation in spaces;
  // past it, spaces are text. A folded (">") one joins two lines of text with a space, keeps the line breaks around a
  // line starting with a space or a tab and the empty lines (each a "\n"). The scalar ends at the first line with text
  // less indented than its own; that line must be one the enclosing block takes (indented `ind` or less), else throws.
  function blockScalar(line, head, ind) {
    const h = /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?(?:[ \t]+(?:#.*)?)?$/.exec(head);
    if (!h) fail(line, 'a block scalar header not read');
    const folded = h[1] === '>', chomp = h[3] || h[4] || '', digit = h[2] || h[5];
    let detected = !!digit, textIndent = digit ? ind + Number(digit) : ind + 1;
    const out = [];
    let empty = 0, read = false, moreIndented = false, n = line.n + 1;
    for (; n < rawEnd; n++) {
      const r = raw[n];
      let sp = 0;
      while (r.charCodeAt(sp) === 32 && (!detected || sp < textIndent)) sp++;
      if (!detected && sp > textIndent) textIndent = sp;
      if (sp === r.length) { empty++; continue; }
      if (sp < textIndent) break;
      const breaks = read ? 1 + empty : empty;
      if (!folded) out.push('\n'.repeat(breaks));
      else if (r[sp] === ' ' || r[sp] === '\t') { moreIndented = true; out.push('\n'.repeat(breaks)); }
      else if (moreIndented) { moreIndented = false; out.push('\n'.repeat(empty + 1)); }
      else if (empty === 0) { if (read) out.push(' '); }
      else out.push('\n'.repeat(empty));
      out.push(r.slice(sp));
      read = true; detected = true; empty = 0;
    }
    if (n < rawEnd) {
      const d = raw[n].search(/\S/);
      if (d < 0 || d > ind) fail({ n, raw: raw[n] }, 'a block scalar line less indented than its text, or a blank line deeper than it');
    }
    if (chomp === '+') out.push('\n'.repeat(read ? 1 + empty : empty));
    else if (chomp === '' && read) out.push('\n');
    while (i < lines.length && lines[i].n < n) i++;
    return out.join('');
  }
  // the value written after a key (or a "- "), at indentation `ind`, with the deeper lines that go on it
  function value(first, ind) {
    const line = lines[i - 1];
    const head = first.trim();
    if (/^[|>]/.test(head)) return blockScalar(line, head, ind);
    if (i < lines.length && lines[i].ind > ind) {
      // a plain or quoted scalar that goes on over the next lines (a long `deprecated:` message)
      if (/^[[{]/.test(head)) fail(lines[i], 'a flow collection over several lines is not read');
      const quoted = /^['"]/.test(head);
      if (quoted && !readQuoted(head, 0).unclosed) fail(lines[i], 'a line after a closed quoted scalar');
      // a comment ends a plain scalar: deeper lines after it go on nothing (js-yaml refuses them), never read as text
      if (!quoted && commentAt(head) < head.length) fail(lines[i], 'a line after a value ended by a comment');
      const more = continuation(ind);
      // a plain one cannot go on with what YAML reads as a comment, a key or an item (js-yaml refuses them): not guessed
      const odd = !quoted && more.find(l => /^(#|- |-$)|: |:$| #/.test(l.t));
      if (odd) fail(odd, 'a line that cannot go on a multi-line scalar');
      // a "\" ending a line of a double-quoted scalar escapes the line break: not read
      const escapedBreak = head[0] === '"' && [head, ...more.slice(0, -1).map(l => l.t)].find(t => /(^|[^\\])(\\\\)*\\$/.test(t));
      if (escapedBreak) fail(line, 'an escaped line break in a double-quoted scalar');
      return at(line, () => scalar(fold([head, ...more.map(l => l.t)]), numbers));
    }
    return at(line, () => scalar(first, numbers));
  }
  let depth = 0;
  function block(ind) {
    if (i >= lines.length) return null;
    // a lockfile nests a few levels: far deeper is refused before the recursion costs time or the stack
    if (++depth > MAX_DEPTH) fail(lines[i], `blocks nested more than ${MAX_DEPTH} levels deep`);
    try { return blockAt(ind); } finally { depth--; }
  }
  function blockAt(ind) {
    if (lines[i].t.startsWith('- ') || lines[i].t === '-') {
      const arr = [];
      while (i < lines.length && lines[i].ind === ind && (lines[i].t.startsWith('- ') || lines[i].t === '-')) {
        const item = lines[i].t.slice(1).trim(); i++;
        if (item === '' || item.startsWith('#')) arr.push(i < lines.length && lines[i].ind > ind ? block(lines[i].ind) : null);
        else arr.push(value(item, ind));
      }
      return arr;
    }
    const obj = {};
    while (i < lines.length && lines[i].ind === ind) {
      if (lines[i].t.startsWith('- ') || lines[i].t === '-') fail(lines[i], 'a sequence item inside a mapping');
      const kv = at(lines[i], () => splitKey(lines[i].t));
      if (!kv) fail(lines[i], 'cannot parse line');
      if (kv.plain) at(lines[i], () => plainKey(kv.key));
      const line = lines[i];
      i++;
      let v;
      if (kv.rest.trim() === '' || kv.rest.trim().startsWith('#')) {
        v = i < lines.length && lines[i].ind > ind ? block(lines[i].ind) : (i < lines.length && lines[i].ind === ind && lines[i].t.startsWith('- ') ? block(ind) : null);
      } else v = value(kv.rest, ind);
      at(line, () => setKey(obj, kv.key, v));
    }
    return obj;
  }
  const out = lines.length ? block(lines[0].ind) : {};
  // a block ends at a line it cannot place (deeper than it, or between two indentations): never stop there in silence
  if (i < lines.length) fail(lines[i], 'line not placed in the document');
  return out;
}
export function yamlKeyOf(lineTrimmed) { try { return splitKey(lineTrimmed)?.key ?? null; } catch { return null; } }
