// lib/registry.mjs — reading the npm registry (or the project's own): packuments and version manifests, with retries,
// and an error that says WHY a document could not be read. A network failure is never taken for "no such package".
//
// registryUrl(r)                -> the registry as every script uses it: http(s) only, no user:password, no query nor
//   fragment, a trailing slash; the npm registry when r is empty. Throws (without echoing r, which may hold credentials)
//   when r is not an http(s) URL. Credentials are never sent: fetch refuses them, and they must not reach a report.
// registryArg(r)                -> registryUrl for a command-line value: absent -> the npm registry; empty or not an
//   http(s) URL -> usage error (exit 2).
// getJson(url, init)            -> the JSON body · null on 404 · throws RegistryError otherwise
//   (network failure or 5xx / 429: retried twice; 401 / 403 / other 4xx, or a request fetch cannot even build: thrown
//   at once, retrying changes nothing). Messages show the URL without its credentials.
// fetchPackument(registry, name, { abbreviated }) -> the packument (full by default: the abbreviated one has no `time`)
// fetchManifest(registry, name, version)          -> the manifest of one version
class RegistryError extends Error {
  constructor(message, status = null) { super(message); this.name = 'RegistryError'; this.status = status; }
}

const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';

export function registryUrl(r) {
  if (r == null || String(r).trim() === '') return DEFAULT_REGISTRY;
  let u;
  try { u = new URL(String(r).trim()); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol)) throw new Error('--registry: not an http(s) URL');
  u.username = u.password = ''; u.search = u.hash = '';
  return u.href.replace(/\/?$/, '/');
}

// registryUrl for a command-line value: absent (null/undefined) -> the npm registry; a bad one, or an empty one
// (`--registry ""`, `--registry=`: a variable the agent forgot to set), is a usage error (exit 2), never a silent fall
// back to npmjs
export function registryArg(r) {
  if (r != null && String(r).trim() === '') { console.error('--registry: empty value (expected the registry URL)'); process.exit(2); }
  try { return registryUrl(r); } catch (e) { console.error(e.message); process.exit(2); }
}

export const packumentUrl = (registry, name) => registryUrl(registry) + String(name).replace('/', '%2F');

// a URL as it may appear in a message: never its credentials
const shown = url => { try { const u = new URL(url); u.username = u.password = ''; return u.href; } catch { return '(invalid URL)'; } };

const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function getJson(url, init = {}, { attempts = 3, delayMs = 500 } = {}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(delayMs * attempt);
    let r;
    try { r = await fetch(url, init); } catch (e) {
      // fetch reports a network failure as TypeError('fetch failed', { cause }); any other error is a request it cannot
      // build (invalid URL, credentials in it…): the same on every attempt
      if (e.message !== 'fetch failed') throw new RegistryError(`request refused for ${shown(url)}: ${String(e.message).replaceAll(String(url), shown(url))}`);
      last = new RegistryError(`network error on ${shown(url)}: ${e.cause?.code || e.cause?.message || e.message}`); continue;
    }
    if (r.status === 404) return null;
    if (r.ok) {
      try { return await r.json(); } catch (e) { last = new RegistryError(`unreadable JSON from ${shown(url)}: ${e.message}`, r.status); continue; }
    }
    last = new RegistryError(`HTTP ${r.status} on ${shown(url)}`, r.status);
    if (r.status < 500 && r.status !== 429) throw last;
  }
  throw last;
}

export const fetchPackument = (registry, name, { abbreviated = false } = {}) =>
  getJson(packumentUrl(registry, name), { headers: { accept: abbreviated ? 'application/vnd.npm.install-v1+json' : 'application/json' } });

export const fetchManifest = (registry, name, version) =>
  getJson(`${packumentUrl(registry, name)}/${encodeURIComponent(version)}`, { headers: { accept: 'application/json' } });
