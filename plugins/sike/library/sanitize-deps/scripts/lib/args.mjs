// lib/args.mjs — command-line parsing shared by every script that takes options.
//
// parseArgs(argv, { values: ['registry', …], flags: ['all', …] })
//   -> { opt(name, default), need(name), num(name, default, o), flag(name), positionals, given }
//   --name value   for a name listed in `values` (the next argument is its value, even if it starts with "-");
//                  the last argument with no value after it is a usage error (exit 2), never the default
//   --name=value   for a name listed in `values`, or for a flag: --name=false (or 0, no, off) turns it off
//   --name         for a name listed in `flags`; the next argument stays a positional
//   Any other --name is a usage error (exit 2): a misspelt option (--cooldown 3, --verify-registy, --no-comit) would
//   otherwise be read as an unknown flag, or ignored, and the script would silently run with its default.
// need(name) -> the option's value; absent is a usage error (exit 2): for an option without a safe default (a cooldown).
// num(name, default, { min, integer }) -> the option as a number; anything else is a usage error (exit 2): a cooldown of
//   "abc" must not become NaN, which would disable the check comparing with it.
// given: the options as they were given, in order: [{ name, value }] (value: the string of a valued option, true/false
//   for a flag), for a script that passes its own options on to a child (apply-lot's bisection).
// Asking opt() for a name not listed in `values`, or flag() for a name in neither list, throws: a script that forgot to
// declare an option would otherwise silently use the default.
// COOLDOWN: the check of every --cooldown-days: a whole number of days (npm --min-release-age takes days, pnpm
// minimumReleaseAge minutes = days * 1440; a fraction would not mean the same thing to both).
export const COOLDOWN = { min: 0, integer: true };

export function usageError(message) {
  console.error(message);
  process.exit(2);
}

function numberArg(name, raw, def, { min = 0, integer = false } = {}) {
  if (raw == null) return def;
  const s = String(raw).trim(), n = Number(s);
  if (s === '' || !Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) usageError(`--${name} ${s || '(no value)'}: expected ${integer ? 'an integer' : 'a number'} >= ${min}`);
  return n;
}

const OFF = /^(false|0|no|off)$/i;

export function parseArgs(argv, { values = [], flags: flagNames = [] } = {}) {
  const valued = new Set(values), known = new Set(flagNames), opts = new Map(), flags = new Map(), positionals = [], given = [];
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (!a.startsWith('--') || a === '--') { positionals.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 2 ? a.slice(2, eq) : a.slice(2);
    if (!valued.has(name) && !known.has(name)) usageError(`--${name}: unknown option (known: ${[...valued, ...known].map(n => '--' + n).join(', ') || 'none'})`);
    let value;
    if (eq > 2) value = valued.has(name) ? a.slice(eq + 1) : !OFF.test(a.slice(eq + 1));
    else if (!valued.has(name)) value = true;
    else {
      if (i + 1 >= argv.length) usageError(`--${name}: a value is expected after it`);
      value = String(argv[++i]);
    }
    if (valued.has(name)) opts.set(name, value); else flags.set(name, value);
    given.push({ name, value });
  }
  const opt = (name, def = null) => {
    if (!valued.has(name)) throw new Error(`parseArgs: option --${name} is not declared as taking a value`);
    return opts.has(name) ? opts.get(name) : def;
  };
  return {
    opt,
    need: name => { const v = opt(name); if (v == null) usageError(`--${name} is required`); return v; },
    num: (name, def = null, o = {}) => numberArg(name, opt(name, null), def, o),
    flag: name => {
      if (!valued.has(name) && !known.has(name)) throw new Error(`parseArgs: option --${name} is not declared`);
      return flags.get(name) === true || (valued.has(name) && opts.has(name));
    },
    positionals,
    given,
  };
}
