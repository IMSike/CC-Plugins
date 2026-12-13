#!/usr/bin/env node
// toolsmith: the tooling that makes CLI skills (Node >= 18, without dependency).
//   scaffold        --name <slug> --display <Name> --out <folder> [--kind api|cli]
//   import-openapi  --dir <folder> --spec <openapi.json> [--source <spec's URL or name>]
//   checklist       --dir <folder>            catalog.json -> catalog.md (boxes to tick)
//   apply-checklist --dir <folder>            catalog.md -> selected in catalog.json
//   questions       --dir <folder>            catalog.json -> questions.json (a questionnaire for the ask-user skill)
//   prefill         --dir <folder> --id <questionnaire>   brings the questionnaire to questions.json, each recommendation ticked
//   apply-answers   --dir <folder>            `ask answers <id> --json` on stdin -> selected in catalog.json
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
import { isatty } from 'node:tty';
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
function byResource(ops) {
  const byRes = new Map();
  for (const o of ops) { const r = o.resource || o.id.split('.')[0]; if (!byRes.has(r)) byRes.set(r, []); byRes.get(r).push(o); }
  return byRes;
}
function checklist(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  const tool = readJson(join(dir, 'tool.json'));
  refuseOddIds(join(dir, 'catalog.json'));
  const ops = readJson(join(dir, 'catalog.json')).operations;
  const byRes = byResource(ops);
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

// ------------------------------------------------------------------ questions (the ask-user skill)
// The ask-user skill's command line, when that skill is installed beside this one (both are folders of one
// skills folder); null otherwise, and the checklist is the way.
function askUser() {
  const ask = resolve(HERE, '..', '..', 'ask-user', 'scripts', 'ask.mjs');
  return existsSync(ask) ? fwd(ask) : null;
}
// The option that, ticked alone, unticks a whole resource: an empty answer is no answer, and takes the recommendation,
// which is this option for a resource nothing is proposed of.
const NONE = '(aucune)';
// One question per resource, in the catalog's order. Its id is read back by apply-answers, so it comes from
// the catalog alone: ops-<resource>, or ops-<n> for a resource whose name an id cannot hold or whose id is taken.
function questionGroups(ops) {
  const taken = new Set();
  return [...byResource(ops)].map(([resource, list], i) => {
    let id = /^[A-Za-z0-9_-]+$/.test(resource) ? `ops-${resource}` : `ops-${i + 1}`;
    for (let n = i + 1; taken.has(id); n++) id = `ops-${n}`;
    taken.add(id);
    return { id, resource, ops: list };
  });
}
const isOpsQuestion = (q) => typeof q.id === 'string' && q.id.startsWith('ops-');
const SECTION = 'Commandes à exposer';
// The questions of a questions.json that `keep` retains; a file that is not a questionnaire is refused.
function questionsOf(file, keep) {
  let list;
  try { list = readJson(file).questions; } catch { list = null; }
  if (!Array.isArray(list)) die(`${fwd(file)} absent, illisible ou sans liste « questions » : le corriger, ou le supprimer et relancer questions ; rien n'a été écrit`);
  return list.filter((q) => q !== null && typeof q === 'object' && keep(q));
}
function questions(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  const tool = readJson(join(dir, 'tool.json'));
  refuseOddIds(join(dir, 'catalog.json'));
  const ops = readJson(join(dir, 'catalog.json')).operations;
  if (!ops.length) die('catalog.json : aucune opération');
  const seen = new Set(), twice = new Set();
  for (const { id } of ops) (seen.has(id) ? twice : seen).add(id);
  if (twice.size) die(`catalog.json : id en double (${[...twice].join(', ')}) ; les corriger, rien n'a été écrit`);
  const file = join(dir, 'questions.json');
  // Written again (the catalog was corrected), the file keeps the questions the agent added to it, after the commands'.
  const added = existsSync(file) ? questionsOf(file, (q) => !isOpsQuestion(q) && !(q.type === 'section' && q.label === SECTION)) : [];
  const groups = questionGroups(ops);
  const proposed = ops.filter((o) => o.selected).length;
  // A spec's texts on a page that renders Markdown: the method and path as code (no backtick can close it),
  // the summary with no link (the page would make it one, to wherever the spec says).
  const code = (s, max) => oneLine(s, max).replaceAll('`', '');
  const list = groups.map((g) => {
    const pre = g.ops.filter((o) => o.selected).map((o) => o.id);
    const descriptions = {};
    for (const o of g.ops) {
      const where = [code(o.method), [].concat(o.paths || o.path || []).map((p) => code(p, 200)).join(' | ')].filter(Boolean).join(' ');
      const text = [where && `\`${where}\``, oneLine(o.summary).replaceAll('](', '] (')].filter(Boolean).join(' — ');
      if (text) descriptions[o.id] = text;
    }
    descriptions[NONE] = 'Aucune commande dédiée pour cette ressource.';
    return { id: g.id, type: 'multi', label: `${oneLine(g.resource) || g.id} (${g.ops.length})`, options: [...g.ops.map((o) => o.id), NONE], descriptions, recommended: pre.length ? pre : [NONE] };
  });
  const spec = {
    title: `${oneLine(tool.displayName) || 'Outil'} — choix des commandes`,
    intro: ['Pour chaque ressource, cocher les opérations à exposer comme **commandes dédiées** du skill.', '',
      '- La sélection recommandée de chaque ressource est proposée, en principe **déjà cochée** : il reste à la corriger. « Accepter » y revient ; une ressource laissée **sans réponse** la prend aussi.',
      `- « ${NONE} », cochée seule, ne retient aucune opération de la ressource : c'est la recommandation quand rien n'est proposé.`,
      '- Les opérations non retenues restent utilisables (`call <id>`, `raw`) : elles ne sont simplement pas listées dans le skill.',
      '', `Opérations : ${ops.length} ; ressources : ${groups.length} ; proposées : ${proposed}.`].join('\n'),
    questions: [{ type: 'section', label: SECTION }, ...list, ...added],
  };
  writeJson(file, spec);
  console.log(JSON.stringify({ file: fwd(file), questions: list.length, operations: ops.length, proposed }));
}
// ask-user opens a questionnaire with no answer, on purpose; toolsmith's is a long list of boxes whose proposal
// the user corrects rather than makes, so toolsmith ticks it itself: prefill brings the questionnaire to
// questions.json (ask-user's own update), then sends each recommendation to its server by the route its page
// saves through, at the address ask-user keeps of a running server.
// prefilled.json remembers, for the one questionnaire of a work folder, the recommendation each question was last
// brought to (shown) and the questions whose answer the user once changed or emptied (mine): an answer still as
// shown follows the next proposal, the user's never does; and apply-answers can tell a questions.json the page
// was not brought to.
const PREFILLED = 'prefilled.json';
const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v) => b.includes(v));
function prefilledOf(dir, id) {
  const file = join(dir, PREFILLED);
  if (!existsSync(file)) return null;
  let rec;
  try { rec = readJson(file); } catch { rec = null; }
  const ok = rec !== null && typeof rec === 'object' && typeof rec.shown === 'object' && rec.shown !== null && !Array.isArray(rec.shown) && Array.isArray(rec.mine);
  // Without it nothing tells the user's answers from the proposal: a questionnaire made again starts sound.
  if (!ok) die(`${fwd(file)} illisible : le supprimer, puis refaire le questionnaire (\`ask new\`, prefill) ; rien n'a été fait`);
  return id === undefined || rec.id === id ? rec : null;
}
async function prefill(f) {
  const dir = resolve(typeof f.dir === 'string' ? f.dir : die('--dir requis'));
  const id = typeof f.id === 'string' && /^[A-Za-z0-9_-]+$/.test(f.id) ? f.id : die('--id requis : l\'id du questionnaire, donné par `ask new`');
  const ask = askUser() || die('skill ask-user absent : pas de questionnaire à préremplir');
  const list = questionsOf(join(dir, 'questions.json'), isOpsQuestion);
  for (const q of list) if (!Array.isArray(q.options) || !Array.isArray(q.recommended) || !q.recommended.length || !q.recommended.every((v) => q.options.includes(v))) die(`questions.json : ${q.id} sans recommandation parmi ses options ; relancer questions ; rien n'a été envoyé`);
  const before = prefilledOf(dir, id) ?? { shown: {}, mine: [] };
  const run = (...a) => spawnSync(process.execPath, [ask, ...a], { cwd: dir, encoding: 'utf8' });
  // The page is brought to these questions first: an answer sent to other ones would be refused, or tick what the page does not list.
  const updated = run('update', id, 'questions.json', '--no-open');
  if (updated.status !== 0) die(`questionnaire ${id} non mis à jour (${oneLine(updated.stderr, 300) || 'ask update a échoué'}) ; rien n'a été envoyé`);
  let url;
  try { url = new URL(readJson(join(dir, '.questions', '.run', `${id}.json`)).url); } catch { die(`serveur du questionnaire ${id} introuvable ; rien n'a été envoyé`); }
  // The address is read from a file: answers go to this machine alone, and nowhere a redirect would lead.
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) die(`serveur du questionnaire ${id} : adresse inattendue (${url.origin}) ; rien n'a été envoyé`);
  const read = run('answers', id, '--json');
  let answers;
  try { answers = JSON.parse(read.stdout).answers; } catch { answers = null; }
  if (read.status !== 0 || answers === null || typeof answers !== 'object') die(`réponses du questionnaire ${id} illisibles (${oneLine(read.stderr, 200) || 'sortie inattendue de ask answers'}) ; rien n'a été envoyé`);
  const shown = {}, mine = new Set(before.mine), sent = [], kept = [];
  let failure = null;
  try {
    for (const q of list) {
      const a = answers[q.id] ?? {}, value = Array.isArray(a.value) && a.value.length ? a.value : null;
      const last = Object.hasOwn(before.shown, q.id) ? before.shown[q.id] : null;
      // Left as proposed: the value last sent, none on a question never sent to, or none because the update
      // dropped a proposal the question no longer lists. Anything else is the user's, and stays so.
      const dropped = value === null && Array.isArray(last) && !last.every((v) => q.options.includes(v));
      if (!mine.has(q.id) && !(last ? sameSet(value, last) || dropped : value === null)) mine.add(q.id);
      if (mine.has(q.id)) kept.push(q.id);
      else if (!sameSet(value, q.recommended)) {
        const answer = { value: q.recommended, ...(typeof a.comment === 'string' ? { comment: a.comment } : {}), ...(a.detail === true ? { detail: true } : {}) };
        const res = await fetch(new URL('/answers', url), { method: 'PATCH', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: q.id, answer }), signal: AbortSignal.timeout(5000) });
        const saved = res.ok ? await res.json().catch(() => null) : null;
        // Only what the questionnaire's server says it holds counts as sent.
        if (!sameSet(saved?.answer?.value, q.recommended)) throw new Error(`${q.id} refusée par le serveur (${res.status})`);
        sent.push(q.id);
      }
      shown[q.id] = q.recommended;
    }
  } catch (e) {
    failure = oneLine(e.message, 200);
  }
  // What was sent is remembered even when the rest failed: sent again unknown, it would pass for the user's.
  writeJson(join(dir, PREFILLED), { id, shown: { ...before.shown, ...shown }, mine: [...mine] });
  if (failure) die(`préremplissage interrompu (${failure}) ; relancer prefill avant d'ouvrir la page`);
  console.log(JSON.stringify({ sent, kept }));
}
function applyAnswers(f) {
  const dir = resolve(f.dir || die('--dir requis'));
  refuseOddIds(join(dir, 'catalog.json'));
  const cat = readJson(join(dir, 'catalog.json'));
  const list = questionsOf(join(dir, 'questions.json'), isOpsQuestion);
  const asked = new Map(list.map((q) => [q.id, q]));
  if (asked.size !== list.length) die('questions.json : une question ops-… en double ; relancer questions ; rien n\'a été écrit');
  // Asked of the descriptor, never of process.stdin: reading that property makes a pipe non-blocking, and
  // the read below then fails (EAGAIN) whenever `ask answers` has not written everything yet.
  if (isatty(0)) die('réponses attendues sur stdin : la sortie de `ask answers <id> --json`');
  let got;
  try { got = readJson(0); } catch (e) { die(`réponses illisibles (${e.message}) ; attendu : la sortie de \`ask answers <id> --json\``); }
  const answers = got && typeof got.answers === 'object' && got.answers !== null && !Array.isArray(got.answers) ? got.answers : die('réponses : objet « answers » absent ; attendu : la sortie de `ask answers <id> --json`');
  // An answer says the whole of its resource: what is ticked is kept, the rest is not. Without an answer the
  // resource takes its question's recommendation, as the page says. A question whose recommendation is not the
  // one prefill last ticked on the page (questions.json written again since) would apply a proposal the user
  // was not shown, or hold the earlier one for their answer: nothing is written from it either. A resource
  // questions.json does not ask about is left as it is. A question that no longer lists exactly its resource's operations, or that no
  // resource answers to (the catalog changed since), could tick or untick another's, or lose what was ticked:
  // nothing is written from it.
  const told = prefilledOf(dir), shown = told?.shown, unanswered = [], untouched = [], notAsked = [], stale = [], behind = [], claimed = new Set();
  for (const g of questionGroups(cat.operations)) {
    const q = asked.get(g.id);
    if (!q) { notAsked.push(g.id); continue; }
    claimed.add(g.id);
    const ids = new Set(g.ops.map((o) => o.id));
    const within = (list) => Array.isArray(list) && list.every((v) => ids.has(v) || v === NONE);
    const answer = answers[g.id] ?? {};
    const value = typeof answer === 'object' && !Array.isArray(answer) ? answer.value ?? [] : null;
    const options = Array.isArray(q.options) ? q.options.filter((v) => v !== NONE) : [];
    if (options.length !== ids.size || new Set(options).size !== ids.size || !within(options) || !within(q.recommended ?? []) || !within(value)) { stale.push(g.id); continue; }
    if (shown && !sameSet(shown[g.id], q.recommended)) { behind.push(g.id); continue; }
    if (!value.length) unanswered.push(g.id);
    else if (shown && sameSet(value, shown[g.id]) && !told.mine.includes(g.id)) untouched.push(g.id);
    const ticked = new Set(value.length ? value : q.recommended);
    for (const o of g.ops) o.selected = ticked.has(o.id);
  }
  stale.push(...[...asked.keys()].filter((id) => !claimed.has(id)));
  if (stale.length) die(`${stale.join(', ')} : la question ou sa réponse ne correspond plus aux opérations d'une ressource (catalogue changé depuis le questionnaire) ; relancer questions, puis prefill ; rien n'a été écrit`);
  if (behind.length) die(`${behind.join(', ')} : questions.json a changé depuis le préremplissage de la page ; relancer prefill, et redemander ; rien n'a été écrit`);
  writeJson(join(dir, 'catalog.json'), cat);
  // What ask-user set aside from the file, told as it is: an answer set aside leaves its question unanswered.
  const dropped = Array.isArray(got.dropped) ? got.dropped.map((d) => oneLine(d, 200)) : [];
  console.log(JSON.stringify({ selected: cat.operations.filter((o) => o.selected).length, total: cat.operations.length, unanswered, untouched, notAsked, dropped }));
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
  console.log(JSON.stringify({ name, installed: describeInstalled(L.target), claudeLink: { path: fwd(L.link), state: linkState(L.link, L.target) }, askUser: askUser() }, null, 2));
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
  // What chose the commands stays at the work folder's root: the checklist (catalog.md), the questionnaire
  // (questions.json), what was ticked on its page (prefilled.json) and the folder the ask-user skill keeps it
  // in (.questions). Any other file is copied.
  const CHOICE = ['catalog.md', 'questions.json', PREFILLED, '.questions'].map((n) => resolve(src, n));
  const notChoice = (p) => !CHOICE.includes(resolve(p));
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
      cpSync(src, L.target, { recursive: true, filter: notChoice });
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
    cpSync(src, L.target, { recursive: true, filter: notChoice });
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
({ scaffold, 'import-openapi': importOpenapi, checklist, 'apply-checklist': applyChecklist, questions, prefill, 'apply-answers': applyAnswers, check, status, install }[cmd]
  || (() => die('commande : scaffold | import-openapi | checklist | apply-checklist | questions | prefill | apply-answers | check | status | install')))(f);
