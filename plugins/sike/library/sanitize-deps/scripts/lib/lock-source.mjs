// lib/lock-source.mjs — where a lockfile entry comes from, judged against the registry the run uses. Shared by
// lockfile-diff (the gate), dep-usage and commit-msg (which must never look an off-registry entry up by name: the
// registry's package of that name is not what the lockfile installs).
//
// sourceFindings({ name, version, resolved }, registry, kind) -> [[level, code, detail], …] for ONE place of an entry
//   (one node_modules path of a package-lock, the entry of a pnpm-lock). `version` is the entry's registryVersion
//   (lockfiles.mjs: the key's, pnpm's `version:` field or the tarball file name's), or null when none could be had
//   (only the name is then checked in the tarball path; lockfile-diff refuses such an entry, version-not-a-version). Checks: a URL, https, on the
//   registry's host AND under its path (a registry served under a path, e.g. https://host/api/npm/remote/, owns only
//   that path on its host), and a tarball path naming the entry's own name and version
//   (<registry path><name>/-/<base>-<version>.tgz). A git, directory, other-host or outside-the-registry-path source
//   is `resolved-off-registry` (package-lock) or `pnpm-explicit-tarball-or-git` (pnpm-lock); a value that is no URL,
//   or whose path cannot be decoded, `resolved-not-a-url` — except, in a package-lock, a folder path ("./x", "../x",
//   "/x", "C:\x"), a directory source (`resolved-off-registry`). A package-lock `resolved` that is no URL nor folder
//   ("latest", "2.0.0") is a registry request in disguise (npm fetches name@<that>); a pnpm tarball that is no URL
//   (relative) or a resolution of an empty type, something pnpm may or may not refuse.
// OFF_REGISTRY: the codes that say "this place does not come from the registry".
// DEMOTABLE: those of them that may be an unchanged choice of the project (git, a folder, another host), which
//   lockfile-diff lists once as information when the place is unchanged. `resolved-not-a-url` is not one: never demoted.
// placesOf(entry) -> the places of an entry (lockfiles.mjs records them; an entry built by hand gets one).
// bundledOnly(place) -> true for a place that comes inside its bundler's tarball and says nothing of its own source
//   (inBundle, no resolved, no integrity): it has nothing to check nor to look up. A bundled place with a resolved or
//   an integrity is checked like any other (lockfiles.mjs also keeps inBundle only under a package that bundles).
// isOffRegistry(entry, registry, kind) -> true when NO place of the entry, bundled-only ones aside, comes from the
//   registry: such an entry is never looked up by name (an entry with only bundled-only places is never looked up).
import { registryUrl } from './registry.mjs';

export const OFF_REGISTRY = new Set(['resolved-off-registry', 'resolved-not-a-url', 'pnpm-explicit-tarball-or-git']);
export const DEMOTABLE = new Set(['resolved-off-registry', 'pnpm-explicit-tarball-or-git']);
// a folder path, relative or absolute (POSIX or Windows)
const FOLDER = /^(\.{1,2}([\\/]|$)|[\\/]|[A-Za-z]:[\\/])/;

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function sourceFindings({ name, version, resolved }, registry, kind = 'npm') {
  if (!resolved) return [];
  const offCode = kind === 'pnpm' ? 'pnpm-explicit-tarball-or-git' : 'resolved-off-registry';
  const reg = new URL(registryUrl(registry));
  const out = [];
  let u; try { u = new URL(resolved); } catch {
    if (kind !== 'pnpm' && FOLDER.test(resolved)) return [['high', offCode, `${resolved} (a folder)`]];
    return [['high', 'resolved-not-a-url', kind === 'pnpm' ? resolved : `${resolved} (npm asks the registry for ${name}@${resolved})`]];
  }
  // git+ssh:, git+https:, file:, directory: (pnpm), link: … : not a tarball of the registry
  if (!/^https?:$/.test(u.protocol)) return [['high', 'resolved-not-https', resolved], ['high', offCode, resolved]];
  if (u.protocol !== 'https:') out.push(['high', 'resolved-not-https', resolved]);
  if (u.host !== reg.host) return [...out, ['high', offCode, resolved]];
  let path;
  try { path = decodeURIComponent(u.pathname); } catch { return [...out, ['high', 'resolved-not-a-url', `${resolved} (undecodable path)`]]; }
  // same host, outside the registry's own path: another repository of that server, not the registry
  if (!path.startsWith(reg.pathname)) return [...out, ['high', offCode, `${resolved} (outside ${reg.pathname} on the registry host)`]];
  // the tarball must belong to the same name/version (defeats "lodash -> registry/evil/-/evil-1.0.0.tgz")
  const rest = path.slice(reg.pathname.length - 1);
  const base = name.startsWith('@') ? name.split('/')[1] : name;
  const ok = version
    ? rest === `/${name}/-/${base}-${version}.tgz`
    : new RegExp(`^/${escapeRe(name)}/-/${escapeRe(base)}-[^/]+\\.tgz$`).test(rest);
  if (!ok) out.push(['critical', 'resolved-name-version-mismatch', `${resolved} (expected ${reg.pathname}${name}/-/${base}-${version ?? '<version>'}.tgz)`]);
  return out;
}

export const placesOf = p => p.places?.length ? p.places
  : [{ path: `${p.name}@${p.version}`, resolved: p.resolved ?? null, integrity: p.integrity ?? null, hasInstallScript: p.hasInstallScript ?? null, inBundle: !!p.inBundle }];

export const bundledOnly = pl => !!pl.inBundle && !pl.resolved && !pl.integrity;

export const isOffRegistry = (p, registry, kind = 'npm') => placesOf(p).filter(pl => !bundledOnly(pl)).every(pl =>
  sourceFindings({ name: p.name, version: p.registryVersion ?? null, resolved: pl.resolved }, registry, kind).some(([, code]) => OFF_REGISTRY.has(code)));
