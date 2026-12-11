#!/usr/bin/env node
// set-specs.mjs — write target versions into a package.json while keeping each dependency's range style.
//
// usage: node set-specs.mjs <package.json> name@version [name@version ...] [--dry-run] [--exact]
//
// Style kept: "^1.2.3" -> "^4.5.6" · "~1.2.3" -> "~4.5.6" · "1.2.3" / "=1.2.3" -> exact · ">=1.2.3" -> ">=4.5.6"
//             "^1.2" / "1.x" / "^1" (partial) -> same precision ("^4.5" / "4.x" / "^4") · "npm:real@^1.2.3" -> alias kept.
// Refused (listed, exit 1): ranges with several comparators or "||", "*", "latest", tags, file:, link:, git, workspace:,
// catalog: (edit the catalog in pnpm-workspace.yaml by hand), and any target that the rewritten spec would not admit.
// --exact: write the bare version ("1.1.19", alias kept) whatever the style — apply-lot uses it to make the relock take
// EXACTLY the planned version, then writes back the package.json of the first call, in the project's style (the relock
// keeps the locked version because it satisfies the restored range).
// Formatting kept: indentation, key order, final newline. Every field where the name appears is updated
// (dependencies, devDependencies, optionalDependencies, peerDependencies is NEVER touched: it is a public contract).
import { readFileSync, writeFileSync } from 'node:fs';
import * as sv from './semver-mini.mjs';
import { parseArgs } from './lib/args.mjs';
import { formatOf, stringifyPackageJson } from './lib/package-json.mjs';

const { flag, positionals } = parseArgs(process.argv.slice(2), { flags: ['dry-run', 'exact'] });
const DRY = flag('dry-run');
const EXACT = flag('exact');
const file = positionals[0];
if (!file || file.startsWith('--')) { console.error('usage: set-specs.mjs <package.json> name@version ... [--dry-run] [--exact]'); process.exit(2); }

const targets = [];
for (const a of positionals.slice(1)) {
  const at = a.lastIndexOf('@');
  if (at <= 0) { console.error(`bad target ${a} (expected name@version)`); process.exit(2); }
  targets.push({ name: a.slice(0, at), version: a.slice(at + 1) });
}
if (!targets.length) { console.error('nothing to set'); process.exit(0); }

const text = readFileSync(file, 'utf8');
const pkg = JSON.parse(text);
const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

function rewrite(spec, version) {
  let alias = '';
  const m = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(spec);
  if (m) { alias = `npm:${m[1]}@`; spec = m[2]; }
  const s = spec.trim();
  if (/\s|\|\||^\*$|^(latest|next)$|^(file|link|git|git\+|github|workspace|catalog|https?):/.test(s)) return { error: `unsupported spec "${spec}"` };
  const r = /^(\^|~|>=|=)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(-[0-9A-Za-z.-]+)?$/.exec(s);
  if (!r) return { error: `unsupported spec "${spec}"` };
  const [, op = '', , mi, pa] = r;
  const P = sv.parse(version);
  if (!P) return { error: `bad version ${version}` };
  let body;
  if (mi === undefined) body = `${P.major}`;
  else if (mi === 'x' || mi === '*') body = `${P.major}.${mi}`;
  else if (pa === undefined) body = `${P.major}.${P.minor}`;
  else if (pa === 'x' || pa === '*') body = `${P.major}.${P.minor}.${pa}`;
  else body = version;
  const out = EXACT ? version : (op === '=' ? '' : op) + body;
  if (!sv.satisfies(version, out, { includePrerelease: sv.isPrerelease(version) })) return { error: `"${out}" would not admit ${version}` };
  return { spec: alias + out };
}

const changes = [], errors = [];
for (const t of targets) {
  let found = false;
  for (const f of FIELDS) {
    const cur = pkg[f]?.[t.name];
    if (cur == null) continue;
    found = true;
    const r = rewrite(cur, t.version);
    if (r.error) { errors.push(`${t.name} (${f}): ${r.error}`); continue; }
    if (r.spec !== cur) { pkg[f][t.name] = r.spec; changes.push({ name: t.name, field: f, from: cur, to: r.spec }); }
  }
  if (!found) errors.push(`${t.name}: not a direct dependency of ${file}`);
}
for (const c of changes) console.log(`${c.name.padEnd(40)} ${c.field.padEnd(22)} ${c.from} -> ${c.to}`);
for (const e of errors) console.error(`REFUSED ${e}`);
if (!DRY && changes.length) writeFileSync(file, stringifyPackageJson(pkg, formatOf(text)));
process.exit(errors.length ? 1 : 0);
