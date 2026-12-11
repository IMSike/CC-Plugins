// semver-mini.mjs — minimal, dependency-free SemVer 2.0.0 + npm range subset.
// Supported: exact, =, <, <=, >, >=, ^, ~, x/X/* wildcards, partials (1, 1.2),
// hyphen ranges (1.2 - 2.3), whitespace AND, || OR. Loose "v" prefix accepted.
// Prerelease rule (npm): a prerelease version only satisfies a comparator set if
// one comparator in that set has a prerelease on the same [major,minor,patch].
// Tested in plugins/sike/tests/sanitize-deps.test.mjs.

const RE = /^\s*v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?\s*$/;

export function parse(v) {
  if (typeof v !== 'string') return null;
  const m = RE.exec(v);
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').map(x => (/^\d+$/.test(x) ? Number(x) : x)) : [];
  // SemVer: numeric prerelease identifiers must not have leading zeros
  if (m[4] && m[4].split('.').some(x => /^0\d+$/.test(x))) return null;
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (![maj, min, pat].every(Number.isSafeInteger)) return null;
  return { major: maj, minor: min, patch: pat, pre, build: m[5] || '', raw: v.trim() };
}

export const valid = v => !!parse(v);
export const isPrerelease = v => { const p = parse(v); return !!p && p.pre.length > 0; };

function cmpPre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;           // release > prerelease
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    if (a[i] === b[i]) continue;
    const an = typeof a[i] === 'number', bn = typeof b[i] === 'number';
    if (an && !bn) return -1;
    if (!an && bn) return 1;
    return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export function compare(a, b) {
  const A = typeof a === 'string' ? parse(a) : a, B = typeof b === 'string' ? parse(b) : b;
  if (!A || !B) throw new Error(`invalid version ${a} / ${b}`);
  const d = (A.major - B.major) || (A.minor - B.minor) || (A.patch - B.patch);
  return d ? Math.sign(d) : cmpPre(A.pre, B.pre);
}
export const gt = (a, b) => compare(a, b) > 0;
export const rsort = arr => [...arr].sort((a, b) => compare(b, a));

/** 'patch' | 'minor' | 'major' | 'prerelease' | 'none' — npm-style: for 0.x a minor bump is breaking under ^ */
export function diffKind(from, to) {
  const A = parse(from), B = parse(to);
  if (!A || !B) return 'unknown';
  if (compare(A, B) === 0) return 'none';
  if (A.major !== B.major) return 'major';
  if (A.minor !== B.minor) return A.major === 0 ? 'major(0.x-minor)' : 'minor';
  if (A.patch !== B.patch) return A.major === 0 && A.minor === 0 ? 'major(0.0.x)' : 'patch';
  return 'prerelease';
}

// ---- ranges -----------------------------------------------------------------
const isX = s => s === undefined || s === '' || s === 'x' || s === 'X' || s === '*';
const PARTIAL = /^v?(\d+|[xX*])?(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function partial(s) {
  const m = PARTIAL.exec(s);
  if (!m) throw new Error(`unsupported range token: ${s}`);
  return { M: m[1], m: m[2], p: m[3], pre: m[4] };
}
const V = (M, m, p, pre) => `${M}.${m}.${p}${pre ? '-' + pre : ''}`;

// returns array of [op, version] comparators (AND)
function desugar(tok) {
  let op = '';
  const mm = /^(<=|>=|<|>|=|\^|~>?)\s*(.*)$/.exec(tok);
  if (mm) { op = mm[1]; tok = mm[2]; }
  const { M, m, p, pre } = partial(tok);
  const n = x => Number(x);
  if (op === '^') {
    if (isX(M)) return [];
    if (isX(m)) return [['>=', V(M, 0, 0)], ['<', V(n(M) + 1, 0, 0, '0')]];
    if (isX(p)) return n(M) > 0 ? [['>=', V(M, m, 0)], ['<', V(n(M) + 1, 0, 0, '0')]] : [['>=', V(M, m, 0)], ['<', V(0, n(m) + 1, 0, '0')]];
    const lo = ['>=', V(M, m, p, pre)];
    if (n(M) > 0) return [lo, ['<', V(n(M) + 1, 0, 0, '0')]];
    if (n(m) > 0) return [lo, ['<', V(0, n(m) + 1, 0, '0')]];
    return [lo, ['<', V(0, 0, n(p) + 1, '0')]];
  }
  if (op === '~' || op === '~>') {
    if (isX(M)) return [];
    if (isX(m)) return [['>=', V(M, 0, 0)], ['<', V(n(M) + 1, 0, 0, '0')]];
    return [['>=', V(M, m, isX(p) ? 0 : p, isX(p) ? undefined : pre)], ['<', V(M, n(m) + 1, 0, '0')]];
  }
  // plain / comparison with partials
  if (isX(M)) return (op === '<' || op === '>') ? [['<', '0.0.0-0']] : [];
  if (isX(m) || isX(p)) {
    const lo = isX(m) ? V(M, 0, 0) : V(M, m, 0);
    const hi = isX(m) ? V(n(M) + 1, 0, 0, '0') : V(M, n(m) + 1, 0, '0');
    switch (op) {
      case '': case '=': return [['>=', lo], ['<', hi]];
      case '>=': return [['>=', lo]];
      case '<': return [['<', V(...lo.split('.'), '0')]];
      case '>': return [['>=', hi]];
      case '<=': return [['<', hi]];
    }
  }
  return [[op === '' ? '=' : op, V(M, m, p, pre)]];
}

export function parseRange(range) {
  const r = String(range).trim();
  if (/^(npm:|file:|link:|workspace:|git|github:|https?:|catalog:|portal:|patch:|jsr:)/.test(r) || r.includes('/'))
    throw new Error(`non-registry spec: ${r}`);
  const sets = r.split('||').map(part => {
    part = part.trim();
    const h = /^(\S+)\s+-\s+(\S+)$/.exec(part);
    if (h) {
      const a = partial(h[1]), b = partial(h[2]);
      const lo = ['>=', V(isX(a.M) ? 0 : a.M, isX(a.m) ? 0 : a.m, isX(a.p) ? 0 : a.p, a.pre)];
      let hi;
      if (isX(b.M)) hi = null;
      else if (isX(b.m)) hi = ['<', V(Number(b.M) + 1, 0, 0, '0')];
      else if (isX(b.p)) hi = ['<', V(b.M, Number(b.m) + 1, 0, '0')];
      else hi = ['<=', V(b.M, b.m, b.p, b.pre)];
      return hi ? [lo, hi] : [lo];
    }
    // normalise "> = 1.2" / ">= 1.2" spacing
    const toks = part.replace(/(<=|>=|<|>|=|\^|~>?)\s+/g, '$1').split(/\s+/).filter(Boolean);
    return toks.flatMap(desugar);
  });
  // a comparator whose version is no SemVer version ("01.0.0", a number past 2^53, "1.0.0-01") is no range read here:
  // validRange says so and satisfies answers false, never a throw from compare()
  for (const set of sets) for (const [, ver] of set) if (!parse(ver)) throw new Error(`unsupported version in range: ${ver}`);
  return sets;
}

function test(op, a, b) {
  const c = compare(a, b);
  switch (op) { case '=': return c === 0; case '<': return c < 0; case '<=': return c <= 0; case '>': return c > 0; case '>=': return c >= 0; }
  throw new Error('bad op ' + op);
}

export function satisfies(version, range, { includePrerelease = false } = {}) {
  const v = parse(version);
  if (!v) return false;
  let sets;
  try { sets = parseRange(range); } catch { return false; }
  return sets.some(set => {
    if (!set.every(([op, ver]) => test(op, v, parse(ver)))) return false;
    if (!v.pre.length || includePrerelease) return true;
    // npm prerelease gating; the synthetic "-0" upper bounds don't count
    return set.some(([op, ver]) => { const c = parse(ver); return c.pre.length && !(c.pre.length === 1 && c.pre[0] === 0 && op === '<') && c.major === v.major && c.minor === v.minor && c.patch === v.patch; });
  });
}

export function validRange(range) {
  try { parseRange(range); return true; } catch { return false; }
}
