#!/usr/bin/env node
// toolsmith: the tooling that makes CLI skills (Node >= 18, without dependency).
//   scaffold        --name <slug> --display <Name> --out <folder> [--kind api|cli]
//   import-openapi  --dir <folder> --spec <openapi.json> [--source <spec's URL or name>]
//   checklist       --dir <folder>            catalog.json -> catalog.md (boxes to tick)
//   apply-checklist --dir <folder>            catalog.md -> selected in catalog.json
//   check           --dir <folder>            checks tool.json / catalog.json / SKILL.md
//   status          --name <slug> [--home <dir>]
//   install         --dir <folder> --name <slug> [--mode update|complete|replace] [--home <dir>]
// Installed skills go to <home>/.agents/skills/<slug>, linked from Claude Code's skills folder:
// $CLAUDE_CONFIG_DIR/skills when that variable is set (a leading ~ expanded), <home>/.claude/skills
// otherwise, and always with --home (a home folder of its own, the variable left aside). A value of the variable
// that is not an absolute path is refused.
import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, rmSync, lstatSync, readlinkSync, symlinkSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, platform } from 'node:os';
import { spawnSync } from 'node:child_process';
import { frontmatterOf, frontmatterProblems, frontmatterValues } from './frontmatter.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATES = resolve(HERE, '..', 'templates');

function die(msg, code = 1) { process.stderr.write(`erreur: ${msg}\n`); process.exit(code); }
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const RESERVED = new Set(['auth', 'ops', 'raw', 'describe', 'call', 'help']); // the runtime's own commands
const OUTPUT_FLAGS = new Set(['select', 'pretty', 'all', 'max', 'param', 'body', 'query', 'header', 'envelope', 'out', 'verbose', 'help']);
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n');
function args(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    f[k] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return f;
}
const slugOk = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(s);
const fwd = (p) => p.replace(/\\/g, '/');
// An operation's id: resource.action, the two words of its command. A catalog written by hand may hold anything
// there, and a pattern alone would take a number or a list for the text it prints as.
const OPERATION_ID = /^[a-z0-9-]+\.[a-z0-9-]+$/;
const isOperationId = (id) => typeof id === 'string' && OPERATION_ID.test(id);
// Nothing is written from a catalog holding another id: the checklist is read back by id and SKILL.md shows
// the id as a command, where any other text (a line break, a backtick) could pass for another operation's.
function refuseOddIds(file) {
  const odd = existsSync(file) ? (readJson(file).operations || []).filter((o) => !isOperationId(o.id)).length : 0;
  if (odd) die(`${fwd(file)} : ${odd} opération(s) dont l'id n'est pas ressource.action (check les nomme) ; corriger ces id, rien n'a été écrit`);
}
// A text of a spec (someone else wrote it) as the catalog keeps it for SKILL.md, which agents read
// as instructions: its first line, spaces collapsed, capped, and no HTML comment opening, so that
// it can neither add a section nor write the commands' end marker.
function oneLine(s, max = 120) {
  let r = String(s ?? '').trim().split(/[\r\n\u2028\u2029]/)[0];
  while (r.includes('<!--')) r = r.replaceAll('<!--', '');
  return r.replace(/\s+/g, ' ').trim().slice(0, max);
}
// Whether a path names one place whatever the current directory: a drive and its root or a network
// share on Windows, a path from / elsewhere.
const isAbsolutePath = (p) => (platform() === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p) : p.startsWith('/'));
const runtimeVersion = (file) => (existsSync(file) ? (/RUNTIME_VERSION = '([^']+)'/.exec(readFileSync(file, 'utf8')) || [])[1] : null);

// ------------------------------------------------------------------ scaffold
function scaffold(f) {
  const name = f.name, kind = f.kind || 'api';
  if (!['api', 'cli'].includes(kind)) die('--kind : api | cli');
  if (!name || !slugOk(name)) die('--name : slug minuscule [a-z0-9-] requis');
  if (!f.out) die('--out requis');
  const dir = resolve(f.out);
  if (existsSync(dir) && readdirSync(dir).length) die(`${dir} existe et n'est pas vide`);
  mkdirSync(dir, { recursive: true });
  const display = f.display || name;
  const tpl = readFileSync(join(TEMPLATES, kind === 'cli' ? 'SKILL.cli.md' : 'SKILL.api.md'), 'utf8')
    .replaceAll('{{NAME}}', name).replaceAll('{{DISPLAY}}', () => display);
  writeFileSync(join(dir, 'SKILL.md'), tpl);
  if (kind === 'api') {
    mkdirSync(join(dir, 'scripts'));
    cpSync(join(TEMPLATES, 'cli.mjs'), join(dir, 'scripts', 'cli.mjs'));
    writeJson(join(dir, 'tool.json'), {
      name, displayName: display, toolsmith: { kind: 'api', created: new Date().toISOString().slice(0, 10) },
      baseUrl: '',
      auth: { type: 'bearer', prompt: 'Token', help: '' },
      defaultHeaders: {}, bodyEncoding: 'json', arrayFormat: 'repeat',
      response: { dataPath: '' },
      pagination: { type: 'none' },
      whoami: { method: 'GET', path: '', query: {}, select: [] },
    });
    writeJson(join(dir, 'catalog.json'), { source: '', generated: new Date().toISOString().slice(0, 10), operations: [] });
  } else {
    writeJson(join(dir, 'tool.json'), { name, displayName: display, toolsmith: { kind: 'cli', created: new Date().toISOString().slice(0, 10) } });
  }
  console.log(fwd(dir));
}

// ------------------------------------------------------------------ OpenAPI -> catalog
const ACTION = { get: 'get', post: 'create', put: 'update', patch: 'update', delete: 'delete' };
function camelWords(s) { return s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
function importOpenapi(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  const spec = readJson(resolve(f.spec || die('--spec requis (JSON ; convertir un YAML au préalable)')));
  const v3 = !!spec.openapi;
  const resolveRef = (o) => {
    let cur = o, n = 0;
    while (cur && cur.$ref && n++ < 20) cur = cur.$ref.replace(/^#\//, '').split('/').reduce((a, k) => a?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
    return cur || o;
  };
  const typeOf = (s) => { s = resolveRef(s || {}); return s.type || (s.properties ? 'object' : s.items ? 'array' : undefined); };
  // Authentication parameters: never in the catalog (the token comes from the keychain).
  const authNames = new Set(['authorization']);
  for (const sc of Object.values(spec.components?.securitySchemes || spec.securityDefinitions || {})) {
    const r = resolveRef(sc);
    if (r.type === 'apiKey' && r.name && (r.in === 'header' || r.in === 'query')) authNames.add(r.name.toLowerCase());
  }
  const isAuth = (p) => (p.in === 'header' || p.in === 'query') && authNames.has(String(p.name).toLowerCase());
  const prev = existsSync(join(dir, 'catalog.json')) ? readJson(join(dir, 'catalog.json')) : {};
  const wasSelected = new Set((prev.operations || []).filter((o) => o.selected).map((o) => o.id));
  const out = [], seen = new Set();
  // An operation's resource and action. An operationId without a letter or a digit of ASCII names nothing: the
  // method's own word then, taken after every other operation has its id, so that it takes none of theirs.
  const naming = (path, m, op) => {
    const segs = path.split('/').filter((s) => s && !s.startsWith('{'));
    let resource = camelWords(op.tags?.[0] || segs.at(-1) || 'root') || 'root';
    if (RESERVED.has(resource)) resource += '-api';
    const single = resource.replace(/s$/, '');
    const named = typeof op.operationId === 'string' ? camelWords(op.operationId) : '';
    let action = named || (m === 'get' && !path.trim().endsWith('}') ? 'list' : ACTION[m]);
    if (named) action = action.split('-').filter((w) => w !== resource && w !== single).join('-') || action;
    return { resource, action, isLate: typeof op.operationId === 'string' && op.operationId !== '' && !named };
  };
  const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
  const all = Object.entries(spec.paths || {}).flatMap(([path, item]) => METHODS.filter((m) => item[m]).map((m) => ({ key: `${m} ${path}`, ...naming(path, m, item[m]) })));
  const named = new Map();
  for (const { key, resource, action } of [...all.filter((o) => !o.isLate), ...all.filter((o) => o.isLate)]) {
    let id = `${resource}.${action}`, k = 2;
    while (seen.has(id)) id = `${resource}.${action}-${k++}`;
    seen.add(id); named.set(key, { id, resource });
  }
  for (const [path, item] of Object.entries(spec.paths || {})) {
    const common = item.parameters || [];
    for (const m of METHODS) {
      const op = item[m]; if (!op) continue;
      const { id, resource } = named.get(`${m} ${path}`);
      const params = []; let formBody = false;
      for (const p0 of [...common, ...(op.parameters || [])]) {
        const p = resolveRef(p0);
        if (p.in === 'body') { // OpenAPI 2
          const s = resolveRef(p.schema);
          for (const [pn, ps] of Object.entries(s?.properties || {})) params.push({ name: pn, in: 'body', type: typeOf(ps), required: (s.required || []).includes(pn), description: ps.description });
          continue;
        }
        if (p.in === 'cookie' || isAuth(p)) continue;
        if (p.in === 'formData') formBody = true;
        const i = params.findIndex((x) => x.name === p.name && x.in === p.in);
        const def = { name: p.name, in: p.in === 'formData' ? 'body' : p.in, type: typeOf(p.schema || p), required: !!p.required || p.in === 'path', description: p.description, enum: (resolveRef(p.schema || p)).enum };
        if (i >= 0) params[i] = def; else params.push(def);
      }
      if (v3 && op.requestBody) {
        const rb = resolveRef(op.requestBody), content = rb.content || {};
        const ct = Object.keys(content).find((c) => c.includes('json')) || Object.keys(content)[0];
        const s = resolveRef(content[ct]?.schema);
        for (const [pn, ps] of Object.entries(s?.properties || {})) params.push({ name: pn, in: 'body', type: typeOf(ps), required: (s.required || []).includes(pn), description: resolveRef(ps).description });
        if (ct && ct.includes('form')) formBody = true;
      }
      for (const p of params) for (const key of Object.keys(p)) if (p[key] === undefined) delete p[key];
      out.push({ id, resource, method: m.toUpperCase(), paths: [path], summary: oneLine(op.summary) || undefined, description: op.summary ? undefined : op.description?.slice(0, 300), params, bodyEncoding: formBody ? 'form' : undefined, selected: wasSelected.has(id) });
    }
  }
  // The source names the spec's origin (its URL), not the local file it was read from, often temporary.
  const source = typeof f.source === 'string' ? f.source : prev.source || '';
  writeJson(join(dir, 'catalog.json'), { ...prev, source, operations: out });
  const tool = readJson(join(dir, 'tool.json'));
  if (!tool.baseUrl) {
    tool.baseUrl = v3 ? (spec.servers?.[0]?.url || '') : spec.host ? `${(spec.schemes || ['https'])[0]}://${spec.host}${spec.basePath || ''}` : '';
    writeJson(join(dir, 'tool.json'), tool);
  }
  console.log(JSON.stringify({ operations: out.length, resources: new Set(out.map((o) => o.resource)).size, baseUrl: tool.baseUrl }));
}

// ------------------------------------------------------------------ checklist
function checklist(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  const tool = readJson(join(dir, 'tool.json'));
  refuseOddIds(join(dir, 'catalog.json'));
  const ops = readJson(join(dir, 'catalog.json')).operations;
  const byRes = new Map();
  for (const o of ops) { const r = o.resource || o.id.split('.')[0]; if (!byRes.has(r)) byRes.set(r, []); byRes.get(r).push(o); }
  const L = [`# ${tool.displayName} — choix des commandes`, '',
    `Cocher (\`[x]\`) les opérations à exposer comme commandes dédiées ; décocher celles à retirer.`,
    `Les opérations non cochées restent utilisables (\`call <id>\`, \`raw\`) : elles ne sont simplement pas listées dans le skill.`,
    `Pré-cochées : sélection proposée par toolsmith. ${ops.length} opérations, ${byRes.size} ressources.`, ''];
  for (const [r, list] of byRes) {
    // One line each, whatever the catalog holds: a line break would write a ticked box of its own.
    L.push(`## ${oneLine(r)}`, '');
    for (const o of list) L.push(`- [${o.selected ? 'x' : ' '}] \`${o.id}\` — ${oneLine(o.method)} ${[].concat(o.paths || o.path).map((p) => oneLine(p, 200)).join(' | ')}${o.summary ? ` — ${oneLine(o.summary)}` : ''}`);
    L.push('');
  }
  writeFileSync(join(dir, 'catalog.md'), L.join('\n'));
  console.log(fwd(join(dir, 'catalog.md')));
}
function applyChecklist(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  const md = readFileSync(join(dir, 'catalog.md'), 'utf8');
  const cat = readJson(join(dir, 'catalog.json'));
  const marks = new Map();
  for (const m of md.matchAll(/^\s*[-*]\s*\[([ xX])\]\s*`([^`]+)`/gm)) marks.set(m[2], m[1].toLowerCase() === 'x');
  const unknown = [...marks.keys()].filter((id) => !cat.operations.some((o) => o.id === id));
  for (const o of cat.operations) if (marks.has(o.id)) o.selected = marks.get(o.id);
  writeJson(join(dir, 'catalog.json'), cat);
  console.log(JSON.stringify({ selected: cat.operations.filter((o) => o.selected).length, total: cat.operations.length, unknownIds: unknown }));
}

// ------------------------------------------------------------------ check
function check(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  const problems = [], warnings = [];
  const tool = readJson(join(dir, 'tool.json'));
  const kind = tool.toolsmith?.kind || 'api';
  const raw = existsSync(join(dir, 'SKILL.md')) ? readFileSync(join(dir, 'SKILL.md'), 'utf8') : (problems.push('SKILL.md absent'), '');
  if (raw.startsWith('\uFEFF')) problems.push('SKILL.md : BOM UTF-8 à retirer (gêne la lecture du frontmatter)');
  const md = raw.replace(/^\uFEFF/, '');
  const fm = frontmatterOf(md);
  if (fm === undefined) problems.push('SKILL.md : frontmatter absent');
  else {
    // The values YAML reads: `name: "demo"` is demo, and the quotes the check requires do not count in a length.
    const values = frontmatterValues(fm);
    if (values.get('name')?.value !== tool.name) problems.push(`SKILL.md : name doit valoir ${tool.name} (= nom du dossier)`);
    for (const p of frontmatterProblems(fm)) problems.push(`SKILL.md : la valeur de ${p.key} ${p.why} ; ${p.fix} (sinon YAML invalide pour Codex, Cursor, Copilot)`);
    const d = values.get('description');
    const length = (d?.value ?? '').length;
    if (d?.block) problems.push('SKILL.md : description attendue sans bloc YAML | ou >');
    else if (length < 40) problems.push('SKILL.md : description absente ou trop courte');
    else if (length > 1024) problems.push('SKILL.md : description > 1024 caractères');
  }
  for (const m of md.matchAll(/\{\{([A-Z_]+)\}\}/g)) if (m[1] !== 'SKILL_DIR') problems.push(`SKILL.md : gabarit non rempli {{${m[1]}}}`);
  if (/A COMPLETER|À COMPLÉTER/.test(md)) problems.push('SKILL.md : section « À COMPLÉTER » restante');
  if (kind === 'api') {
    if (!tool.baseUrl) problems.push('tool.json : baseUrl vide');
    else {
      try {
        const u = new URL(tool.baseUrl);
        if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) problems.push('tool.json : baseUrl doit être en https');
      } catch { problems.push('tool.json : baseUrl invalide'); }
    }
    if ('baseUrlEnv' in tool) problems.push("tool.json : baseUrlEnv n'est pas pris en charge (à retirer)");
    if (tool.auth?.type === 'header' && !tool.auth.header) problems.push('tool.json : auth.header requis pour le type header');
    if (tool.auth?.type === 'query' && !tool.auth.queryParam) problems.push('tool.json : auth.queryParam requis pour le type query');
    // The names the runtime keeps for the credential: headers, and a query parameter no header is compared with.
    const authHeaders = new Set(['authorization', tool.auth?.header].filter(Boolean).map((x) => x.toLowerCase()));
    const authNames = new Set([...authHeaders, tool.auth?.queryParam].filter(Boolean).map((x) => x.toLowerCase()));
    for (const h of Object.keys(tool.defaultHeaders || {})) if (authHeaders.has(h.toLowerCase())) problems.push(`tool.json : defaultHeaders.${h} est un en-tête d'authentification, à retirer (le token vient du trousseau)`);
    if (!tool.whoami?.path) problems.push('tool.json : whoami.path vide (requis pour auth test)');
    if (!['none', 'bearer', 'header', 'basic', 'query'].includes(tool.auth?.type)) problems.push('tool.json : auth.type invalide');
    if (tool.auth?.type !== 'none' && !tool.auth?.help) warnings.push('tool.json : auth.help vide (où créer le token)');
    const p = tool.pagination || {};
    const need = { token: ['requestParam', 'responseField'], page: ['pageParam'], offset: ['offsetParam'] }[p.type] || [];
    for (const k of need) if (!p[k]) problems.push(`tool.json : pagination.${k} requis pour le type ${p.type}`);
    const ops = readJson(join(dir, 'catalog.json')).operations || [];
    if (!ops.length) problems.push('catalog.json : aucune opération');
    if (!ops.some((o) => o.selected)) problems.push('catalog.json : aucune opération retenue');
    const ids = new Set();
    for (const o of ops) {
      // as a message shows it: one capped line, whatever the catalog holds there
      const shown = isOperationId(o.id) ? oneLine(o.id, 200) : oneLine(JSON.stringify(o.id) ?? 'undefined', 200);
      if (!isOperationId(o.id)) problems.push(`opération ${shown} : id doit être ressource.action (minuscules)`);
      const res0 = String(o.id ?? '').split('.')[0];
      if (RESERVED.has(res0)) problems.push(`opération ${shown} : ressource réservée (${[...RESERVED].join(', ')}) ; renommer, ex. ${res0}-api`);
      for (const p of o.params || []) {
        if (authNames.has(String(p.name).toLowerCase())) problems.push(`opération ${shown} : paramètre d'authentification ${p.name} à retirer du catalogue`);
        else if (o.selected && OUTPUT_FLAGS.has(p.name)) warnings.push(`opération ${shown} : --${p.name} va à l'API ; l'option de sortie s'écrit alors --cli-${p.name}`);
      }
      const allPaths = [].concat(o.paths || o.path || []);
      const sig = (x) => [...x.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort().join(',');
      if (new Set(allPaths.map(sig)).size < allPaths.length) warnings.push(`opération ${shown} : plusieurs chemins avec les mêmes paramètres (seul le premier est utilisé)`);
      if (ids.has(o.id)) problems.push(`opération ${shown} : id en double`); ids.add(o.id);
      if (!o.method || ![].concat(o.paths || o.path || []).length) problems.push(`opération ${shown} : method/paths manquant`);
      for (const path of [].concat(o.paths || o.path || [])) for (const m of path.matchAll(/\{([^}]+)\}/g)) if (!(o.params || []).some((p) => p.name === m[1])) warnings.push(`opération ${shown} : {${m[1]}} non déclaré dans params`);
    }
    if (!md.includes('<!-- toolsmith:commands:start -->')) problems.push('SKILL.md : marqueurs de commandes absents');
  }
  console.log(JSON.stringify({ ok: problems.length === 0, problems, warnings }, null, 2));
  process.exit(problems.length ? 1 : 0);
}

// ------------------------------------------------------------------ installation
// The link for Claude Code goes into CLAUDE_CONFIG_DIR when it is set, a leading ~ in it replaced
// by the home folder; into <home>/.claude otherwise, and always with --home: a home folder of its
// own has its own .claude, and the variable names the real one's. A value that is not an absolute
// path is refused: the link would be made under the current directory.
function locations(name, home) {
  const H = resolve(home || homedir());
  const v = process.env.CLAUDE_CONFIG_DIR;
  const config = home || !v ? join(H, '.claude') : v.replace(/^~(?=$|[\\/])/, () => homedir());
  if (!isAbsolutePath(config)) die(`CLAUDE_CONFIG_DIR n'est pas un chemin absolu (${v}) : le corriger, ou passer --home`);
  const claude = resolve(config);
  return { target: join(H, '.agents', 'skills', name), link: join(claude, 'skills', name), backups: join(H, '.config', 'toolsmith', 'backups') };
}
function linkState(link, target) {
  let st; try { st = lstatSync(link); } catch { return 'absent'; }
  if (st.isSymbolicLink() || (platform() === 'win32' && st.isDirectory() && (() => { try { readlinkSync(link); return true; } catch { return false; } })())) {
    try { return realpathSync(link) === realpathSync(target) ? 'ok' : 'autre-cible'; } catch { return 'cassé'; }
  }
  return 'dossier-réel';
}
function describeInstalled(dir) {
  if (!existsSync(dir)) return null;
  const tool = existsSync(join(dir, 'tool.json')) ? readJson(join(dir, 'tool.json')) : {};
  const ops = existsSync(join(dir, 'catalog.json')) ? readJson(join(dir, 'catalog.json')).operations : [];
  return { path: fwd(dir), kind: tool.toolsmith?.kind || (ops.length ? 'api' : 'inconnu'), runtime: runtimeVersion(join(dir, 'scripts', 'cli.mjs')),
    operations: ops.length, selected: ops.filter((o) => o.selected).length, hooks: existsSync(join(dir, 'scripts', 'hooks.mjs')), created: tool.toolsmith?.created };
}
function status(f) {
  const name = f.name || die('--name requis');
  if (!slugOk(name)) die('--name invalide');
  const L = locations(name, f.home);
  console.log(JSON.stringify({ name, installed: describeInstalled(L.target), claudeLink: { path: fwd(L.link), state: linkState(L.link, L.target) } }, null, 2));
}
function renderSkillDir(target) {
  const md = join(target, 'SKILL.md');
  writeFileSync(md, readFileSync(md, 'utf8').replaceAll('{{SKILL_DIR}}', () => fwd(target)));
  if (existsSync(join(target, 'scripts', 'cli.mjs')) && existsSync(join(target, 'catalog.json'))) {
    const r = spawnSync(process.execPath, [join(target, 'scripts', 'cli.mjs'), 'ops', 'render'], { encoding: 'utf8' });
    if (r.status !== 0) die(`rendu des commandes : ${r.stderr}`);
  }
}
function install(f) {
  const src = resolve(f.dir || die('--dir requis'));
  const name = f.name || die('--name requis');
  if (!slugOk(name)) die('--name invalide');
  if (f.mode !== undefined && !['update', 'complete', 'replace'].includes(f.mode)) die('--mode : update | complete | replace');
  if (!existsSync(join(src, 'tool.json')) || !existsSync(join(src, 'SKILL.md'))) die(`${fwd(src)} : tool.json / SKILL.md absents (dossier de travail toolsmith attendu)`);
  const L = locations(name, f.home);
  // The checklist (catalog.md at the work folder's root) stays there; any other file is copied.
  const notChecklist = (p) => resolve(p) !== resolve(src, 'catalog.md');
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const a = fwd(real(src)).toLowerCase() + '/', b = fwd(real(L.target)).toLowerCase() + '/';
  if (a.startsWith(b) || b.startsWith(a)) die("--dir et la cible d'installation se chevauchent : installer depuis un dossier de travail distinct");
  // Nothing is copied for a catalog the commands cannot be written from: the copy would stay there half installed.
  for (const d of [src, L.target]) refuseOddIds(join(d, 'catalog.json'));
  const staged = describeInstalled(src);
  const existing = describeInstalled(L.target);
  const report = { name, mode: null, path: fwd(L.target), backup: null, claudeLink: null, notes: [] };

  if (existing) {
    if (!f.mode) {
      const sOps = existsSync(join(src, 'catalog.json')) ? readJson(join(src, 'catalog.json')).operations.map((o) => o.id) : [];
      const iOps = existsSync(join(L.target, 'catalog.json')) ? readJson(join(L.target, 'catalog.json')).operations.map((o) => o.id) : [];
      console.log(JSON.stringify({ status: 'exists', installed: existing, staged,
        diff: { newOps: sOps.filter((x) => !iOps.includes(x)), removedOps: iOps.filter((x) => !sOps.includes(x)) },
        modes: { update: 'garde tool.json, hooks et sélection ; remplace runtime et SKILL.md ; catalogue réaligné',
          complete: 'garde tout ; ajoute seulement les nouvelles opérations', replace: 'sauvegarde puis remplace entièrement' } }, null, 2));
      process.exit(3);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
    const bk = join(L.backups, `${name}-${stamp}`);
    mkdirSync(L.backups, { recursive: true });
    cpSync(L.target, bk, { recursive: true });
    report.backup = fwd(bk); report.mode = f.mode;
    if (f.mode === 'replace') {
      rmSync(L.target, { recursive: true, force: true });
      cpSync(src, L.target, { recursive: true, filter: notChecklist });
    } else if (staged.kind !== 'api' || existing.kind !== 'api') {
      // An official CLI: toolsmith only manages the usage skill.
      cpSync(join(src, 'SKILL.md'), join(L.target, 'SKILL.md'));
      cpSync(join(src, 'tool.json'), join(L.target, 'tool.json'));
      report.notes.push('skill de CLI officielle : SKILL.md remplacé');
    } else {
      const iCat = readJson(join(L.target, 'catalog.json'));
      const sCat = readJson(join(src, 'catalog.json'));
      const iById = new Map(iCat.operations.map((o) => [o.id, o]));
      if (f.mode === 'update') {
        iCat.operations = sCat.operations.map((o) => (iById.has(o.id) ? { ...o, selected: !!iById.get(o.id).selected } : { ...o, selected: !!o.selected }));
        iCat.source = sCat.source; iCat.generated = sCat.generated;
        cpSync(join(src, 'scripts', 'cli.mjs'), join(L.target, 'scripts', 'cli.mjs'));
        cpSync(join(src, 'SKILL.md'), join(L.target, 'SKILL.md'));
        report.notes.push('tool.json et hooks.mjs conservés : reporter à la main les changements de tool.json proposés si besoin');
      } else {
        const added = sCat.operations.filter((o) => !iById.has(o.id));
        iCat.operations.push(...added);
        report.notes.push(`${added.length} opération(s) ajoutée(s)`);
      }
      writeJson(join(L.target, 'catalog.json'), iCat);
    }
  } else {
    mkdirSync(dirname(L.target), { recursive: true });
    cpSync(src, L.target, { recursive: true, filter: notChecklist });
    report.mode = 'new';
  }
  renderSkillDir(L.target);

  // A link already there is left, one leading nowhere too: nothing says toolsmith made it.
  const ls = linkState(L.link, L.target);
  if (ls === 'absent') {
    mkdirSync(dirname(L.link), { recursive: true });
    symlinkSync(L.target, L.link, platform() === 'win32' ? 'junction' : 'dir');
    report.claudeLink = { path: fwd(L.link), state: 'créé' };
  } else {
    report.claudeLink = { path: fwd(L.link), state: ls };
    if (ls !== 'ok') report.notes.push(`${fwd(L.link)} existe déjà (${ls}) : non modifié, à régler avec l'utilisateur`);
  }
  console.log(JSON.stringify(report, null, 2));
}

const [cmd, ...rest] = process.argv.slice(2);
const f = args(rest);
({ scaffold, 'import-openapi': importOpenapi, checklist, 'apply-checklist': applyChecklist, check, status, install }[cmd]
  || (() => die('commande : scaffold | import-openapi | checklist | apply-checklist | check | status | install')))(f);
