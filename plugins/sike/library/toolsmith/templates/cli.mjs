#!/usr/bin/env node
// toolsmith runtime: a generic REST CLI, without dependency (Node >= 18).
// Configured by ../tool.json and ../catalog.json, extended by ./hooks.mjs (optional).
// This file is the same for every tool generated: do not change it
// (customize through tool.json / hooks.mjs). A toolsmith update replaces it.
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir, platform } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';

const RUNTIME_VERSION = '1.2.4';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(SCRIPT_DIR, '..');
const TOOL_PATH = join(SKILL_DIR, 'tool.json');
const CATALOG_PATH = join(SKILL_DIR, 'catalog.json');
const SKILL_MD = join(SKILL_DIR, 'SKILL.md');
const CONFIG_DIR = join(homedir(), '.config', 'toolsmith');
const OS = platform();
// Windows' own tools are run by their full path under the system's folder: a bare name is looked
// for in the current directory first, where a repository may hold a program of that name. A tool
// that is not the system's (cygpath) is run from this script's folder for the same reason.
const SYSTEM32 = OS === 'win32' ? join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32') : '';

const BOOL_FLAGS = new Set(['pretty', 'all', 'envelope', 'verbose', 'help', 'window']);
// The CLI's options when running an operation. When the operation declares an API parameter
// of the same name, --name goes to the API and the option stays reachable as --cli-name.
const OUTPUT_FLAGS = new Set(['select', 'pretty', 'all', 'max', 'param', 'body', 'query', 'header', 'envelope', 'out', 'verbose', 'help']);
const MAX_PAGES = 1000;

// ---------------------------------------------------------------- helpers
const SECRETS = new Set(); // values never to print (the token, for basic its password part and base64 form, their URL encodings)
// Registers a secret with the forms it takes in a URL: percent-encoded (encodeURIComponent) and
// form-encoded (URLSearchParams, what url.searchParams writes), so that a URL printed is masked too.
function addSecret(v) {
  if (!v) return;
  SECRETS.add(v);
  SECRETS.add(encodeURIComponent(v));
  SECRETS.add(new URLSearchParams({ v }).toString().slice(2));
  SECRETS.add(JSON.stringify(v).slice(1, -1)); // as JSON output writes it (`"` and `\` escaped)
}
function redact(s) {
  let r = String(s);
  // Longest first: a form that contains another is masked whole.
  for (const v of [...SECRETS].sort((a, b) => b.length - a.length)) if (v && v.length >= 4) r = r.split(v).join('***');
  return r;
}
// Every write to stderr goes through here, masked: an API's text (a next-page cursor, an error
// body, a URL) may carry the token.
function errOut(s) { process.stderr.write(redact(s)); }
function die(msg, code = 1) { errOut(`erreur: ${msg}\n`); process.exit(code); }
function fatal(e) {
  const m = redact(e?.message || e);
  // fetch's errors about headers quote the header's value: a generic message instead.
  die(/header/i.test(m) ? "requête invalide (en-tête rejeté par Node ; le token contient peut-être un caractère interdit : relancer auth open)" : m);
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
function readJson(p) { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); }
function writeJson(p, v) { writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); }
// Everything printed is masked too: an API may echo the token (a "whoami" returning the key, a
// URL carrying it). A file written by --out keeps its bytes untouched: it is the API's content,
// never read by out() (a binary answer without --out prints only its type and size).
function out(v, pretty) {
  const s = typeof v === 'string' ? (v.endsWith('\n') ? v : v + '\n') : JSON.stringify(v, null, pretty ? 2 : 0) + '\n';
  process.stdout.write(redact(s));
}
function getPath(obj, path) {
  if (!path) return obj;
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
const list = (v) => (v === undefined ? [] : [].concat(v));
const fwdPath = (p) => p.replace(/\\/g, '/');
// A text of the catalog (it comes from a spec someone else wrote) as SKILL.md takes it, which
// agents read as instructions: its first line, spaces collapsed, capped, and no HTML comment
// opening, so that it can neither add a section nor write the commands' end marker.
function oneLine(s, max = 120) {
  let r = String(s ?? '').trim().split(/[\r\n\u2028\u2029]/)[0];
  while (r.includes('<!--')) r = r.replaceAll('<!--', '');
  return r.replace(/\s+/g, ' ').trim().slice(0, max);
}

const tool = existsSync(TOOL_PATH) ? readJson(TOOL_PATH) : die(`tool.json introuvable dans ${SKILL_DIR}`);
const catalog = existsSync(CATALOG_PATH) ? readJson(CATALOG_PATH) : { operations: [] };
const ops = catalog.operations || [];
let hooks = {};
if (existsSync(join(SCRIPT_DIR, 'hooks.mjs'))) hooks = await import(pathToFileURL(join(SCRIPT_DIR, 'hooks.mjs')).href);
const AUTH_NAMES = new Set(['authorization', tool.auth?.header, tool.auth?.queryParam].filter(Boolean).map((s) => s.toLowerCase()));

// ---------------------------------------------------------------- Git Bash (MSYS)
// MSYS turns "/x" arguments into "C:/Program Files/Git/x": the conversion is undone.
let msysRoot;
function unmsys(v) {
  if (typeof v !== 'string' || !process.env.MSYSTEM || !/[A-Za-z]:[\\/]/.test(v)) return v;
  if (msysRoot === undefined) msysRoot = (spawnSync('cygpath', ['-m', '/'], { encoding: 'utf8', cwd: SCRIPT_DIR }).stdout || '').trim().replace(/\/$/, '') || null;
  if (!msysRoot) return v;
  const esc = msysRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return v.replace(/\\/g, '/').replace(new RegExp(`(^|=)${esc}(?=/|$)`, 'i'), '$1') || '/';
}

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1).map(unmsys)); break; }
    if (a.startsWith('--')) {
      let k = a.slice(2), v;
      const eq = k.indexOf('=');
      if (eq >= 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
      else if (!BOOL_FLAGS.has(k) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) v = argv[++i];
      else v = true;
      v = unmsys(v);
      if (k in flags) flags[k] = [].concat(flags[k], v); else flags[k] = v;
    } else pos.push(unmsys(a));
  }
  return { pos, flags };
}
function kv(items, sep = '=') {
  const o = {};
  for (const it of list(items)) {
    const i = String(it).indexOf(sep);
    if (i < 0) die(`attendu clé${sep}valeur : ${it}`);
    const k = it.slice(0, i).trim(), v = unmsys(it.slice(i + 1));
    if (k in o) o[k] = [].concat(o[k], v); else o[k] = v;
  }
  return o;
}
function loadBody(v) {
  if (v === undefined || v === true) return undefined;
  const s = String(v).startsWith('@') ? readFileSync(String(v).slice(1), 'utf8') : String(v);
  try { return JSON.parse(s); } catch { die('--body doit être du JSON (ou @fichier.json)'); }
}
function refuseAuthArgs(names) {
  for (const n of names) if (AUTH_NAMES.has(String(n).toLowerCase())) {
    die(`« ${n} » ne se passe jamais en argument : le token est lu dans le trousseau (voir auth status).`, 2);
  }
}

// ---------------------------------------------------------------- secrets (the system's keychain only)
const SERVICE = `toolsmith.${tool.name}`;
// Called on Linux only (the keychain's tool, a terminal): Windows and macOS have theirs without a tool to look for.
const has = (cmd) => spawnSync('sh', ['-c', `command -v "${cmd}"`], { stdio: 'ignore' }).status === 0;
// DPAPI in plain .NET (no cmdlet: avoids module loading failures when PowerShell 5
// is started from PowerShell 7). Exchanges in base64 to avoid any encoding trouble.
const DPAPI = "[void][Reflection.Assembly]::LoadWithPartialName('System.Security'); $i=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $s=[Security.Cryptography.DataProtectionScope]::CurrentUser; [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::";
function ps(script, input) {
  const env = { ...process.env }; delete env.PSModulePath;
  const r = spawnSync(join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
    { input, env, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error((r.stderr || '').trim() || 'échec PowerShell');
  return r.stdout;
}
const dpapiFile = () => join(CONFIG_DIR, 'secrets', `${tool.name}.dpapi`);
function backend() {
  if (OS === 'win32') return 'windows-dpapi';
  if (OS === 'darwin') return 'macos-keychain';
  if (has('secret-tool')) return 'linux-secret-service';
  return null; // no keychain: no fallback in clear
}
const store = {
  set(secret) {
    const b = backend();
    if (!b) throw new Error('aucun trousseau système (Linux : installer secret-tool / libsecret-tools et un trousseau de session)');
    if (b === 'windows-dpapi') {
      mkdirSync(join(CONFIG_DIR, 'secrets'), { recursive: true });
      const blob = ps(DPAPI + 'Protect($i, $null, $s)))', Buffer.from(secret, 'utf8').toString('base64')).trim();
      if (!blob) throw new Error('chiffrement DPAPI vide');
      writeFileSync(dpapiFile(), blob + '\n');
    } else if (b === 'macos-keychain') {
      const esc = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const r = spawnSync('security', ['-i'], { input: `add-generic-password -U -s "${SERVICE}" -a "${tool.name}" -w "${esc}"\n`, encoding: 'utf8' });
      if (r.status !== 0) throw new Error('échec de security');
    } else {
      const r = spawnSync('secret-tool', ['store', '--label', `toolsmith ${tool.name}`, 'service', SERVICE, 'account', tool.name], { input: secret, encoding: 'utf8' });
      if (r.status !== 0) throw new Error('échec de secret-tool');
    }
    // Read back: some tools (security -i) return 0 even when they fail.
    if (store.get() !== secret) throw new Error('le trousseau ne restitue pas le secret enregistré');
    return b;
  },
  get() {
    const b = backend();
    try {
      if (b === 'windows-dpapi') {
        if (!existsSync(dpapiFile())) return null;
        return Buffer.from(ps(DPAPI + 'Unprotect($i, $null, $s)))', readFileSync(dpapiFile(), 'utf8')).trim(), 'base64').toString('utf8') || null;
      }
      if (b === 'macos-keychain') {
        const r = spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', tool.name, '-w'], { encoding: 'utf8' });
        return r.status === 0 ? r.stdout.replace(/\n$/, '') : null;
      }
      if (b === 'linux-secret-service') {
        const r = spawnSync('secret-tool', ['lookup', 'service', SERVICE, 'account', tool.name], { encoding: 'utf8' });
        return r.status === 0 && r.stdout ? r.stdout.replace(/\n$/, '') : null;
      }
      return null;
    } catch { errOut('attention: lecture du trousseau impossible\n'); return null; }
  },
  clear() {
    const b = backend();
    if (b === 'windows-dpapi') { if (existsSync(dpapiFile())) unlinkSync(dpapiFile()); }
    else if (b === 'macos-keychain') spawnSync('security', ['delete-generic-password', '-s', SERVICE, '-a', tool.name], { stdio: 'ignore' });
    else if (b === 'linux-secret-service') spawnSync('secret-tool', ['clear', 'service', SERVICE, 'account', tool.name], { stdio: 'ignore' });
  },
};
// The only source of credentials: the system's keychain (never an environment variable nor a file in clear).
function resolveSecret() {
  if (!backend()) return null;
  const v = store.get();
  if (v) return { value: v, source: `store:${backend()}` };
  return null;
}
const validSecret = (s) => (tool.auth?.type === 'basic' ? /^[\x20-\x7e]+$/ : /^[\x21-\x7e]+$/).test(s);

async function promptHidden(question) {
  errOut(question);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // No interactive terminal: reads stdin's first line (60 s at most).
    const read = (async () => {
      const chunks = [];
      for await (const c of stdin) { chunks.push(Buffer.from(c)); if (String(c).includes('\n')) break; }
      return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0].trim();
    })();
    const timer = new Promise((_, rej) => setTimeout(() => rej(new Error('aucune saisie reçue sur stdin')), 60000).unref());
    return Promise.race([read, timer]);
  }
  stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
  return new Promise((res) => {
    let buf = '', esc = 0;
    const done = (v) => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', on); errOut('\n'); res(v); };
    const on = (s) => {
      for (const ch of s) {
        // Escape sequences (arrows, function keys, bracketed paste): ignored.
        if (esc) { if (esc === 1 && (ch === '[' || ch === 'O')) { esc = 2; continue; } if (/[A-Za-z~]/.test(ch) || esc === 1) esc = 0; continue; }
        if (ch === '\u001b') { esc = 1; continue; }
        if (ch === '\r' || ch === '\n') return done(buf.trim());
        if (ch === '\u0003') { stdin.setRawMode(false); errOut('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }
        if (ch < ' ') continue; // other control characters (tab…): ignored
        buf += ch;
      }
    };
    stdin.on('data', on);
  });
}

// ---------------------------------------------------------------- requests
function baseUrl() {
  const raw = String(tool.baseUrl || die('baseUrl absent de tool.json')).replace(/\/+$/, '');
  let u; try { u = new URL(raw); } catch { die(`baseUrl invalide : ${raw}`); }
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) die('baseUrl doit être en https');
  return raw;
}
function authInject(headers, query, candidate) {
  const a = tool.auth || { type: 'none' };
  if (a.type === 'none') return;
  const s = candidate ? { value: candidate } : resolveSecret();
  if (!s) die(`aucun identifiant pour ${tool.displayName || tool.name}. Lancer \`auth status\` puis suivre la section Authentification du skill.`, 2);
  addSecret(s.value);
  if (a.type === 'bearer') headers[a.header || 'Authorization'] = `${a.prefix ?? 'Bearer '}${s.value}`;
  else if (a.type === 'header') headers[a.header] = `${a.prefix || ''}${s.value}`;
  else if (a.type === 'basic') {
    // `user:password`: the password alone is a secret too (an API may echo it without the user).
    const colon = s.value.indexOf(':');
    if (colon >= 0) addSecret(s.value.slice(colon + 1));
    const b64 = Buffer.from(s.value).toString('base64'); addSecret(b64); headers.Authorization = `Basic ${b64}`;
  }
  else if (a.type === 'query') query.push([a.queryParam, s.value]);
  else die(`auth.type inconnu : ${a.type}`);
}
function serializeQueryValue(v) {
  if (Array.isArray(v)) {
    const f = tool.arrayFormat || 'repeat';
    if (f === 'json') return [JSON.stringify(v)];
    if (f === 'csv') return [v.join(',')];
    return v.map(String);
  }
  if (v !== null && typeof v === 'object') return [JSON.stringify(v)];
  return [String(v)];
}
function encodeBody(body, encoding) {
  if (body === undefined) return {};
  if ((encoding || tool.bodyEncoding || 'json') === 'form') {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (v === undefined) continue;
      p.append(k, v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    return { body: p.toString(), type: 'application/x-www-form-urlencoded' };
  }
  return { body: JSON.stringify(body), type: 'application/json' };
}
async function send(req, flags, candidate) {
  // req = { method, path, query: [[k,v]...], body, headers, bodyEncoding }
  const ownHeaders = () => lowerKeys({ Accept: 'application/json', ...(tool.defaultHeaders || {}), ...(req.headers || {}) });
  const before = ownHeaders();
  if (hooks.beforeRequest) req = (await hooks.beforeRequest(req, { tool })) || req;
  // The headers a hook added or changed (a signature, a computed credential…): never sent to another origin.
  const hookHeaders = new Set(Object.entries(ownHeaders()).filter(([k, v]) => before[k] !== v).map(([k]) => k));
  const headers = { Accept: 'application/json', ...(tool.defaultHeaders || {}), ...(req.headers || {}) };
  const query = (req.query || []).filter(([k]) => !(tool.auth?.type === 'query' && k === tool.auth.queryParam));
  authInject(headers, query, candidate);
  const url = new URL(baseUrl() + (req.path.startsWith('/') ? req.path : '/' + req.path));
  for (const [k, v] of query) url.searchParams.append(k, v);
  if (['GET', 'HEAD'].includes(req.method) && req.body !== undefined) die(`pas de corps de requête avec ${req.method}`);
  const enc = encodeBody(req.body, req.bodyEncoding);
  if (enc.type && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = enc.type;
  for (let attempt = 0; ; attempt++) {
    const res = await follow(url, { method: req.method, headers, body: enc.body, hookHeaders }, flags);
    if ((res.status === 429 || res.status === 503) && attempt < 3) {
      const ra = Number(res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Math.min(Number.isFinite(ra) && ra > 0 ? ra : 2 ** attempt, 60) * 1000));
      continue;
    }
    if (flags.verbose) errOut(`< ${res.status}\n`);
    return res;
  }
}
// fetch, redirects followed by hand: fetch's own following would send the credential's header
// (auth.header, a custom bearer header) to whatever host the server names. A redirect to another
// origin (scheme, host or port) keeps only the headers known to carry nothing secret
// (CROSS_ORIGIN_HEADERS), and none a hooks.mjs beforeRequest added or changed: an unknown header
// (credential, Cookie, Proxy-Authorization, tool.json's defaultHeaders, a --header) is dropped,
// for that hop and every later one. Credential query parameters are dropped too. A redirect to
// another origin that would carry the request's body (307, 308, 301/302 after a PUT…) is refused.
const MAX_REDIRECTS = 10;
const CROSS_ORIGIN_HEADERS = new Set(['accept', 'accept-language', 'content-language', 'content-type', 'user-agent']);
// A failure of the request itself (not an HTTP status), its message free of any secret.
class RequestError extends Error {}
function lowerKeys(o) { return Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), String(v)])); }
async function follow(url, init, flags) {
  let target = new URL(url), method = init.method, body = init.body;
  const headers = { ...init.headers };
  const hookHeaders = init.hookHeaders || new Set();
  for (let hop = 0; ; hop++) {
    if (flags.verbose) errOut(`> ${method} ${target}\n`);
    const res = await fetch(target, { method, headers, body, redirect: 'manual' });
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    await res.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new RequestError(`trop de redirections (plus de ${MAX_REDIRECTS})`);
    let next;
    try { next = new URL(location, target); } catch { throw new RequestError('redirection vers une adresse invalide'); }
    if (!['http:', 'https:'].includes(next.protocol)) throw new RequestError(`redirection refusée vers ${next.protocol}`);
    if (flags.verbose) errOut(`< ${res.status}\n`);
    // 303, and 301/302 after a POST: the next request is a GET without a body (as fetch does).
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      if (method !== 'HEAD') method = 'GET';
      body = undefined;
      for (const h of Object.keys(headers)) if (h.toLowerCase() === 'content-type') delete headers[h];
    }
    if (next.origin !== target.origin) {
      // A body still sent (307, 308, 301/302 after a PUT…) was meant for this origin alone.
      if (body !== undefined) throw new RequestError(`redirection ${res.status} vers une autre origine refusée : le corps de la requête n'y est pas renvoyé`);
      for (const h of Object.keys(headers)) {
        const l = h.toLowerCase();
        if (!CROSS_ORIGIN_HEADERS.has(l) || hookHeaders.has(l) || AUTH_NAMES.has(l)) delete headers[h];
      }
      for (const k of [...next.searchParams.keys()]) if (AUTH_NAMES.has(k.toLowerCase())) next.searchParams.delete(k);
    }
    target = next;
  }
}
const isTextual = (ct) => !ct || /json|text|xml|javascript|x-www-form-urlencoded/i.test(ct);
async function readResponse(res, flags) {
  if (flags.out && res.ok) {
    writeFileSync(String(flags.out), Buffer.from(await res.arrayBuffer()));
    return { saved: String(flags.out), status: res.status };
  }
  const ct = res.headers.get('content-type') || '';
  if (res.ok && !isTextual(ct)) {
    const size = (await res.arrayBuffer()).byteLength;
    return { binary: true, contentType: ct, bytes: size, hint: 'relancer avec --out <fichier> pour enregistrer le contenu' };
  }
  const text = await res.text();
  let data = text;
  if (ct.includes('json') || /^\s*[[{]/.test(text)) { try { data = text ? JSON.parse(text) : null; } catch { /* plain text */ } }
  if (!res.ok) {
    errOut(JSON.stringify({ error: { status: res.status, body: data } }) + '\n');
    process.exit(res.status === 401 || res.status === 403 ? 2 : 1);
  }
  if (res.status === 204 || text === '') return { status: res.status };
  if (hooks.afterResponse) data = (await hooks.afterResponse(data, { tool, res })) ?? data;
  return data;
}
// The next page's request, or null. ctx = { firstLen, seen: Set }
function nextRequest(data, req, res, ctx) {
  const p = tool.pagination || { type: 'none' };
  const setQ = (k, v) => { req.query = req.query.filter(([qk]) => qk !== k); req.query.push([k, String(v)]); };
  const qv = (k) => new Map(req.query).get(k);
  if (p.type === 'token') {
    const t = getPath(data, p.responseField);
    if (!t) return null;
    if (ctx.seen.has(t)) { errOut('# pagination interrompue : jeton déjà vu\n'); return null; }
    ctx.seen.add(t); setQ(p.requestParam, t); return req;
  }
  if (p.type === 'page' || p.type === 'offset') {
    const items = getPath(data, tool.response?.dataPath);
    // End: an empty page, or one shorter than the first (the server may cap the size asked for).
    if (!Array.isArray(items) || items.length === 0 || items.length < ctx.firstLen) return null;
    if (p.type === 'page') setQ(p.pageParam, Number(qv(p.pageParam) ?? (p.start ?? 1)) + 1);
    else setQ(p.offsetParam, Number(qv(p.offsetParam) || 0) + items.length);
    return req;
  }
  if (p.type === 'link') {
    const m = /<([^>]+)>;\s*rel="?next"?/.exec(res.headers.get('link') || '');
    if (!m) return null;
    const u = new URL(m[1], baseUrl() + '/');
    if (ctx.seen.has(u.href)) return null;
    ctx.seen.add(u.href);
    req.path = u.pathname.replace(new URL(baseUrl()).pathname.replace(/\/$/, ''), '');
    req.query = [...u.searchParams.entries()];
    return req;
  }
  return null;
}
function project(item, fields) {
  if (item === null || typeof item !== 'object') return item;
  const o = {};
  for (const f of fields) {
    const v = getPath(item, f);
    if (v === undefined) continue;
    const parts = f.split('.'); let cur = o;
    parts.slice(0, -1).forEach((k) => { cur = cur[k] ??= {}; });
    cur[parts.at(-1)] = v;
  }
  return o;
}
async function execute(req, flags) {
  req.query ||= [];
  const p = tool.pagination || { type: 'none' };
  if (flags.all && p.sizeParam && p.pageSize && !req.query.some(([k]) => k === p.sizeParam)) req.query.push([p.sizeParam, String(p.pageSize)]);
  const max = flags.max ? Number(flags.max) : Infinity;
  if (flags.max && !(max > 0)) die('--max attend un nombre positif');
  const dataPath = tool.response?.dataPath;
  let res = await send(req, flags), data = await readResponse(res, flags);
  if (flags.out) return out(data, false);
  let result;
  if (flags.envelope && !flags.all) result = data;
  else {
    let items = dataPath ? getPath(data, dataPath) ?? data : data;
    if (flags.all && Array.isArray(items)) {
      const ctx = { firstLen: items.length, seen: new Set() };
      let pages = 1, nxt, prevSig = JSON.stringify(items[0]);
      while (items.length < max && (nxt = hooks.nextPage ? await hooks.nextPage(data, req, { tool, res }) : nextRequest(data, req, res, ctx))) {
        if (pages >= MAX_PAGES) { errOut(`# pagination interrompue après ${MAX_PAGES} pages (utiliser --max)\n`); break; }
        req = nxt; res = await send(req, flags); data = await readResponse(res, flags);
        const more = dataPath ? getPath(data, dataPath) : data;
        if (!Array.isArray(more) || more.length === 0) break;
        const sig = JSON.stringify(more[0]);
        if (sig === prevSig) { errOut('# pagination interrompue : page identique à la précédente\n'); break; }
        prevSig = sig; items = items.concat(more); pages++;
      }
    } else if (!flags.all && p.type === 'token') {
      const t = getPath(data, p.responseField);
      if (t) errOut(`# page suivante : --${p.requestParam} ${t}  (ou --all)\n`);
    }
    result = Array.isArray(items) && Number.isFinite(max) ? items.slice(0, max) : items;
  }
  if (flags.select && flags.select !== true) {
    const fields = String(flags.select).split(',').map((s) => s.trim()).filter(Boolean);
    result = Array.isArray(result) ? result.map((x) => project(x, fields)) : project(result, fields);
  }
  out(result, flags.pretty);
}

// ---------------------------------------------------------------- the catalog's operations
const findOp = (id) => ops.find((o) => o.id === id);
function coerce(v, type, name) {
  if (Array.isArray(v) && type !== 'array') v = v.at(-1);
  if (v === true && type && type !== 'boolean') die(`valeur manquante pour --${name}`);
  if (v === true) return v;
  switch (type) {
    case 'integer': case 'number': { const n = Number(v); if (Number.isNaN(n)) die(`nombre attendu pour --${name} : ${v}`); return n; }
    case 'boolean': return v === true || v === 'true' || v === '1';
    case 'array': {
      if (Array.isArray(v)) return v.flatMap((x) => coerce(x, 'array', name));
      const s = String(v).trim();
      if (s.startsWith('[')) { try { return JSON.parse(s); } catch { /* plain list */ } }
      return s.split(',').map((x) => x.trim()).filter((x) => x !== '');
    }
    case 'object': { try { return JSON.parse(v); } catch { die(`JSON attendu pour --${name} : ${v}`); } }
    default: return String(v);
  }
}
// Splits the CLI's options from the API's parameters for an operation.
function splitFlags(op, flags) {
  const declared = new Set((op.params || []).map((p) => p.name));
  const cli = {}, api = { ...kv(flags.param) };
  for (const [k, v] of Object.entries(flags)) {
    if (k === 'param') continue;
    if (k.startsWith('cli-')) cli[k.slice(4)] = v;
    else if (OUTPUT_FLAGS.has(k) && !declared.has(k)) cli[k] = v;
    else api[k] = v;
  }
  return { cli, api };
}
function buildOpRequest(op, cli, values) {
  refuseAuthArgs(Object.keys(values));
  const params = op.params || [];
  const paths = list(op.paths || op.path);
  const pathParams = (p) => [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  const candidates = paths.filter((p) => pathParams(p).every((n) => values[n] !== undefined));
  if (!candidates.length) {
    die(`paramètres de chemin manquants pour ${op.id} : ${paths.map((p) => `${p} (${pathParams(p).join(', ') || 'aucun'})`).join(' | ')}`);
  }
  const path0 = candidates.sort((a, b) => pathParams(b).length - pathParams(a).length)[0];
  const used = new Set(pathParams(path0));
  let path = path0;
  for (const n of used) {
    const def = params.find((p) => p.name === n);
    path = path.replace(`{${n}}`, list(coerce(values[n], def?.type === 'array' ? 'array' : 'string', n)).map(encodeURIComponent).join(','));
  }
  const req = { method: op.method.toUpperCase(), path, query: [], headers: {}, body: undefined, bodyEncoding: op.bodyEncoding };
  const bodyIn = loadBody(cli.body);
  let body = bodyIn && typeof bodyIn === 'object' && !Array.isArray(bodyIn) ? { ...bodyIn } : bodyIn;
  for (const p of params) {
    if (!p.required || used.has(p.name) || p.in === 'path' || AUTH_NAMES.has(p.name.toLowerCase())) continue;
    if (values[p.name] === undefined && !(body && typeof body === 'object' && p.name in body)) die(`paramètre requis manquant pour ${op.id} : --${p.name}`);
  }
  const noBody = ['GET', 'DELETE', 'HEAD'].includes(req.method);
  for (const [k, raw] of Object.entries(values)) {
    if (used.has(k)) continue;
    const def = params.find((p) => p.name === k);
    if (def?.in === 'path') { errOut(`# --${k} ignoré : le chemin retenu est ${path0}\n`); continue; }
    if (!def) errOut(`# --${k} absent du catalogue pour ${op.id} : envoyé en ${noBody ? 'query' : 'body'}\n`);
    const where = def?.in || (noBody ? 'query' : 'body');
    const val = coerce(raw, def?.type, k);
    if (where === 'query') for (const s of serializeQueryValue(val)) req.query.push([k, s]);
    else if (where === 'header') req.headers[k] = String(val);
    else { if (body !== undefined && (typeof body !== 'object' || Array.isArray(body))) die('--body non-objet incompatible avec des paramètres de corps'); body = { ...(body || {}), [k]: val }; }
  }
  const extraQ = kv(cli.query), extraH = kv(cli.header, ':');
  refuseAuthArgs([...Object.keys(extraQ), ...Object.keys(extraH)]);
  for (const [k, v] of Object.entries(extraQ)) for (const s of [].concat(v)) req.query.push([k, s]);
  Object.assign(req.headers, extraH);
  req.body = body;
  return req;
}
function opLine(o, withMark) {
  return `${withMark ? (o.selected ? '* ' : '  ') : ''}${o.id}  ${o.method.toUpperCase()} ${list(o.paths || o.path).join(' | ')}${o.summary ? `  — ${o.summary}` : ''}`;
}
function describe(o) {
  const lines = [`${o.id}${o.selected ? '  (commande : ' + o.id.replace('.', ' ') + ')' : '  (via : call ' + o.id + ')'}`,
    `${o.method.toUpperCase()} ${list(o.paths || o.path).join('\n    | ')}`];
  if (o.summary) lines.push(o.summary);
  if (o.description) lines.push(o.description);
  if (o.params?.length) {
    lines.push('paramètres :');
    for (const p of o.params) {
      if (AUTH_NAMES.has(p.name.toLowerCase())) continue;
      const clash = OUTPUT_FLAGS.has(p.name) ? `  (option de sortie homonyme : --cli-${p.name})` : '';
      lines.push(`  --${p.name}${p.required ? ' (requis)' : ''}  [${p.in || '?'}${p.type ? ', ' + p.type : ''}]${p.enum ? ' ∈ ' + p.enum.join('|') : ''}${p.description ? '  ' + p.description : ''}${clash}`);
    }
  }
  if (o.docUrl) lines.push(`doc : ${o.docUrl}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- SKILL.md's "Commandes" section
const START = '<!-- toolsmith:commands:start -->', END = '<!-- toolsmith:commands:end -->';
// An id is resource.action, the two words of its command, as toolsmith's `check` requires. Any other names no
// command, and printed it could read as another operation's: nothing is written for a catalog holding one, each
// named by its place and its request.
function refuseOddIds() {
  const odd = ops.flatMap((o, i) => (typeof o.id === 'string' && /^[a-z0-9-]+\.[a-z0-9-]+$/.test(o.id) ? [] : [`n° ${i + 1} (${oneLine(`${o.method} ${list(o.paths || o.path)[0]}`)})`]));
  if (odd.length) die(`opération(s) dont l'id n'est pas ressource.action : ${odd.slice(0, 10).join(', ')}${odd.length > 10 ? '…' : ''} — corriger leur id dans catalog.json`);
}
function renderCommands() {
  refuseOddIds();
  const sel = ops.filter((o) => o.selected);
  const byRes = new Map();
  for (const o of sel) { const r = o.resource || o.id.split('.')[0]; if (!byRes.has(r)) byRes.set(r, []); byRes.get(r).push(o); }
  const lines = [START, '', `${sel.length} commandes retenues sur ${ops.length} opérations au catalogue. Paramètres : \`--nom valeur\` ; \`*\` = requis ; détails : \`describe <id>\`.`, ''];
  for (const [r, list_] of byRes) {
    lines.push(`**${oneLine(r)}**`);
    for (const o of list_) {
      const ps_ = (o.params || []).filter((p) => !AUTH_NAMES.has(p.name.toLowerCase())).map((p) => `${oneLine(p.name)}${p.required ? '*' : ''}`);
      const shown = ps_.length > 10 ? ps_.slice(0, 10).concat('…') : ps_;
      lines.push(`- \`${o.id.replace('.', ' ')}\` — ${oneLine(o.summary) || oneLine(o.method.toUpperCase() + ' ' + list(o.paths || o.path)[0], 200)}${shown.length ? ` · ${shown.join(', ')}` : ''}`);
    }
    lines.push('');
  }
  lines.push(END);
  return lines.join('\n');
}
function skillDocHasMarkers() {
  if (!existsSync(SKILL_MD)) return false;
  const md = readFileSync(SKILL_MD, 'utf8');
  return md.includes(START) && md.includes(END);
}
function syncSkillDoc() {
  if (!existsSync(SKILL_MD)) return false;
  const md = readFileSync(SKILL_MD, 'utf8');
  // The last end marker: one a text of the block held is replaced with the block.
  const a = md.indexOf(START), b = md.lastIndexOf(END);
  if (a < 0 || b < a) die(`marqueurs ${START} / ${END} absents de SKILL.md`);
  writeFileSync(SKILL_MD, md.slice(0, a) + renderCommands() + md.slice(b + END.length));
  return true;
}

// ---------------------------------------------------------------- help
function help() {
  const n = tool.name;
  out(`${tool.displayName || n} — CLI toolsmith ${RUNTIME_VERSION}
usage : node cli.mjs <commande> [options]

  <ressource> <action> [--param valeur …]   opération retenue (liste : ops)
  call <id> [--param valeur …]               toute opération du catalogue
  raw <METHOD> <chemin> [--query k=v] [--body JSON|@fichier] [--header K:V]
  ops [--all] [--resource r] [--search mot]  liste les opérations (* = retenue)
  ops promote|demote <id…>                   ajoute/retire des commandes retenues (met SKILL.md à jour)
  describe <id>                              paramètres d'une opération
  auth status | open | set | test | clear    open : saisie du token dans une nouvelle fenêtre

options de sortie : --select a,b.c  --pretty  --all  --max N  --envelope  --out fichier  --verbose
paramètre d'API homonyme d'une option : --nom = paramètre d'API, --cli-nom = option de sortie
valeur commençant par « -- » : --nom=--valeur`);
}

// ---------------------------------------------------------------- entering the token (auth set / auth open)
const whoamiReq = () => {
  const w = tool.whoami;
  return w?.path ? { method: (w.method || 'GET').toUpperCase(), path: w.path, query: Object.entries(w.query || {}).map(([k, v]) => [k, String(v)]) } : null;
};
function identityLabel(data) {
  let d = getPath(data, tool.response?.dataPath) ?? data;
  if (Array.isArray(d)) d = d[0];
  const fields = tool.whoami?.select?.length ? tool.whoami.select : null;
  if (!d || typeof d !== 'object') return '';
  const vals = (fields || Object.keys(d)).map((f) => getPath(d, f)).filter((v) => typeof v === 'string' || typeof v === 'number');
  return redact(vals.slice(0, 4).join(' '));
}
// Tests a candidate token without storing it: { ok, status?, identity?, error? }
async function checkCandidate(secret, flags = {}) {
  const req = whoamiReq();
  if (!req) return { ok: true, identity: '', untested: true };
  try {
    const res = await send(req, { verbose: flags.verbose }, secret);
    if (!res.ok) return { ok: false, status: res.status, auth: res.status === 401 || res.status === 403 };
    let data = null; try { data = JSON.parse(await res.text()); } catch { /* body not JSON */ }
    return { ok: true, identity: identityLabel(data) };
  } catch (e) {
    // Never fetch's raw message: it may quote the header, hence the token. A RequestError's is ours.
    if (e instanceof RequestError) return { ok: false, reason: e.message };
    return { ok: false, error: e.cause?.code || 'requête impossible' };
  }
}
const stateFile = () => join(CONFIG_DIR, 'state', `${tool.name}.json`);
function writeState(state, extra = {}) {
  mkdirSync(join(CONFIG_DIR, 'state'), { recursive: true });
  writeFileSync(stateFile(), JSON.stringify({ state, at: new Date().toISOString(), ...extra }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function authSetInteractive(windowMode, flags = {}) {
  const label = `${tool.auth?.prompt || 'Token'} ${tool.displayName || tool.name}`;
  let finished = false;
  if (windowMode) {
    process.stdout.write(`\n  ${tool.displayName || tool.name} — connexion de la CLI (toolsmith)\n\n`);
    process.on('exit', () => { if (!finished) writeState('aborted'); });
    // The window closed / interrupted: the agent must know at once.
    for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT', 'SIGBREAK']) {
      try { process.on(sig, () => { if (!finished) { writeState('aborted'); finished = true; } process.exit(1); }); } catch { /* signal not supported */ }
    }
  }
  if (tool.auth?.help) process.stdout.write(`Où obtenir le token : ${tool.auth.help}\n`);
  process.stdout.write('Le token est saisi en masqué, testé, puis chiffré dans le trousseau du système. Ctrl+C pour abandonner.\n\n');
  const interactive = process.stdin.isTTY;
  for (;;) {
    let secret;
    try { secret = (await promptHidden(`${label} : `)).trim(); } catch (e) { die(e.message); }
    if (!secret) { if (!interactive) die('secret vide, rien enregistré'); continue; }
    if (!validSecret(secret)) {
      process.stdout.write('Caractère non autorisé dans le token (espace, accent ou caractère de contrôle). Rien n\'a été enregistré.\n\n');
      if (!interactive) process.exit(2);
      continue;
    }
    process.stdout.write('Vérification… ');
    const r = await checkCandidate(secret, flags);
    if (r.ok) {
      try { store.set(secret); } catch (e) {
        process.stdout.write(`\nstockage dans le trousseau impossible : ${redact(e.message)}\n`);
        if (windowMode) { writeState('error', { message: redact(e.message) }); finished = true; await sleep(10000); }
        process.exit(1);
      }
      process.stdout.write(r.untested ? 'enregistré (non testé : whoami absent de tool.json).\n' : `OK. Connecté : ${r.identity || '(identité non affichable)'}\n`);
      if (windowMode) {
        writeState('ok', { identity: r.identity || '' }); finished = true;
        process.stdout.write('Token enregistré. Fermeture de la fenêtre…\n');
        await sleep(2500);
      }
      return r;
    }
    const why = r.auth ? `token refusé (HTTP ${r.status})` : r.status ? `réponse HTTP ${r.status}` : r.reason ? redact(r.reason) : `erreur réseau (${r.error})`;
    process.stdout.write(`échec : ${why}. Rien n'a été enregistré.\n\n`);
    if (!interactive) process.exit(2);
  }
}
function openTerminal() {
  const cli = fileURLToPath(import.meta.url);
  const node = process.execPath;
  const title = `${tool.displayName || tool.name} - connexion`.replace(/["%^&|<>]/g, '');
  if (OS === 'win32') {
    // start opens a new console; it closes when the node process ends.
    const r = spawnSync(join(SYSTEM32, 'cmd.exe'), ['/d', '/s', '/c', `start "${title}" "${node}" "${cli}" auth set --window`],
      { windowsVerbatimArguments: true, stdio: 'ignore', windowsHide: false });
    return r.status === 0;
  }
  const q = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
  const inner = `${q(node)} ${q(cli)} auth set --window`;
  if (OS === 'darwin') {
    // An explicit sh -c: whatever the user's shell (zsh, fish…).
    const script = `/bin/sh -c ${q(inner)}; exit`;
    const as = script.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return spawnSync('osascript', ['-e', `tell application "Terminal" to do script "${as}"`, '-e', 'tell application "Terminal" to activate'], { stdio: 'ignore' }).status === 0;
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  const terms = [['x-terminal-emulator', ['-e', 'sh', '-c', inner]], ['gnome-terminal', ['--', 'sh', '-c', inner]],
    ['konsole', ['-e', 'sh', '-c', inner]], ['xfce4-terminal', ['-x', 'sh', '-c', inner]], ['xterm', ['-e', 'sh', '-c', inner]]];
  for (const [t, a] of terms) {
    if (!has(t)) continue;
    const child = spawn(t, a, { stdio: 'ignore', detached: true });
    child.on('error', () => { /* reported by the wait's timeout */ });
    child.unref();
    return true;
  }
  return false;
}
async function authOpen(timeoutSec) {
  if (!backend()) die('aucun trousseau système disponible (voir la section Authentification du skill)', 2);
  try { unlinkSync(stateFile()); } catch { /* not there */ }
  const manual = `node "${fwdPath(fileURLToPath(import.meta.url))}" auth set`;
  if (!openTerminal()) {
    out({ state: 'no-window', manual, message: "Impossible d'ouvrir une fenêtre de terminal : demander à l'utilisateur de lancer la commande manual dans son terminal." }, true);
    process.exit(5);
  }
  errOut(`# fenêtre ouverte : l'utilisateur saisit son token (attente max ${timeoutSec} s)\n`);
  const end = Date.now() + timeoutSec * 1000;
  while (Date.now() < end) {
    await sleep(1000);
    if (!existsSync(stateFile())) continue;
    let st; try { st = JSON.parse(readFileSync(stateFile(), 'utf8')); } catch { continue; }
    try { unlinkSync(stateFile()); } catch { /* already removed */ }
    out(st, true);
    process.exit(st.state === 'ok' ? 0 : 1);
  }
  out({ state: 'timeout', manual, message: 'Aucune saisie terminée dans le délai ; la fenêtre peut encore être ouverte.' }, true);
  process.exit(4);
}

// ---------------------------------------------------------------- main
const { pos, flags } = parseArgs(process.argv.slice(2));
const [cmd, ...rest] = pos;

if (!cmd || cmd === 'help') { help(); process.exit(0); }

if (cmd === 'ops') {
  const sub = rest[0];
  if (sub === 'promote' || sub === 'demote') {
    const ids = rest.slice(1); if (!ids.length) die('ids attendus');
    for (const id of ids) if (!findOp(id)) die(`opération inconnue : ${id}`);
    if (existsSync(SKILL_MD) && !skillDocHasMarkers()) die(`marqueurs ${START} / ${END} absents de SKILL.md : rien n'a été modifié`);
    refuseOddIds();
    for (const id of ids) findOp(id).selected = sub === 'promote';
    writeJson(CATALOG_PATH, catalog); syncSkillDoc();
    out(`${ids.length} opération(s) ${sub === 'promote' ? 'ajoutée(s)' : 'retirée(s)'}. Les agents déjà ouverts doivent recharger le skill.`);
  } else if (sub === 'render') {
    out(syncSkillDoc() ? 'SKILL.md mis à jour' : 'SKILL.md absent');
  } else {
    const q = flags.search && String(flags.search).toLowerCase();
    const sel = ops.filter((o) => (flags.all || o.selected)
      && (!flags.resource || (o.resource || String(o.id).split('.')[0]) === flags.resource)
      && (!q || `${o.id} ${list(o.paths || o.path).join(' ')} ${o.summary || ''}`.toLowerCase().includes(q)));
    out(sel.map((o) => opLine(o, !!flags.all)).join('\n') || '(aucune)');
  }
} else if (cmd === 'describe') {
  const o = findOp(rest[0]) || findOp(rest.join('.'));
  if (!o) die(`opération inconnue : ${rest.join(' ')} (voir : ops --all --search …)`);
  out(describe(o));
} else if (cmd === 'auth') {
  const sub = rest[0] || 'status';
  if (sub === 'status') {
    const s = tool.auth?.type === 'none' ? null : resolveSecret();
    out({ tool: tool.name, auth: tool.auth?.type || 'none', source: s?.source || null, configured: !!s || tool.auth?.type === 'none',
      backend: backend() || 'aucun (installer un trousseau)', baseUrl: tool.baseUrl, tokenHelp: tool.auth?.help || null }, true);
  } else if (sub === 'set') {
    if (tool.auth?.type === 'none') die("cet outil n'utilise pas d'authentification");
    if (!backend()) die('aucun trousseau système disponible (Linux : installer secret-tool / libsecret-tools)', 2);
    await authSetInteractive(flags.window === true, flags);
    process.exit(0);
  } else if (sub === 'open') {
    if (tool.auth?.type === 'none') die("cet outil n'utilise pas d'authentification");
    await authOpen(Number(flags.timeout) > 0 ? Number(flags.timeout) : 300);
  } else if (sub === 'clear') { store.clear(); out('secret supprimé du trousseau'); }
  else if (sub === 'test') {
    const req = whoamiReq() || die('tool.json : whoami non défini');
    await execute(req, { ...flags, select: flags.select || (tool.whoami.select?.length ? tool.whoami.select.join(',') : undefined) });
  } else die(`auth ${sub} : inconnu`);
} else if (cmd === 'raw') {
  const [method, path, ...extra] = rest;
  if (!method || !path) die('usage : raw <METHOD> <chemin>');
  if (extra.length) die(`argument inattendu : ${extra.join(' ')}`);
  const q = kv(flags.query), h = kv(flags.header, ':');
  refuseAuthArgs([...Object.keys(q), ...Object.keys(h)]);
  const query = [];
  for (const [k, v] of Object.entries(q)) for (const s of [].concat(v)) query.push([k, s]);
  await execute({ method: method.toUpperCase(), path, query, headers: h, body: loadBody(flags.body) }, flags);
} else {
  const id = cmd === 'call' ? rest[0] : (rest.length ? `${cmd}.${rest[0]}` : cmd);
  const extra = rest.slice(1);
  const o = findOp(id);
  if (!o) die(`commande inconnue : ${cmd === 'call' ? id : pos.join(' ')}. Voir : ops (retenues), ops --all --search <mot>, ou help`);
  if (extra.length) die(`argument inattendu : ${extra.join(' ')} (les paramètres s'écrivent --nom valeur ; voir describe ${o.id})`);
  const { cli, api } = splitFlags(o, flags);
  if (cli.help === true) { out(describe(o)); process.exit(0); }
  await execute(buildOpRequest(o, cli, api), cli);
}
