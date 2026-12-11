// lib/holds.mjs — ineffective holds, shared by apply-lot (verdict.heldIneffective) and commit-msg (the message).
// A version held back by a registry signal (plan.held: { name, at, kept, signals }) is "ineffective" when the signalled
// version (or a later one) entered the tree anyway, as a transitive dependency of something else; or, for a
// new-publisher(X) signal, when other packages that X published for the first time entered with the lot.
import * as sv from '../semver-mini.mjs';

// who, in the tree, depends on name@version (exact spec or a range it satisfies)
const pulledBy = (tree, name, version) => [...tree.pkgs.values()]
  .filter(x => x.deps?.[name] && (x.deps[name] === version || sv.satisfies(version, x.deps[name])))
  .map(x => `${x.name}@${x.version}`);

// held names present in the next tree at or above the signalled version
export const heldInTree = (held, next, prev) => held.flatMap(h => [...next.pkgs.values()]
  .filter(p => p.name === h.name && sv.valid(p.version) && sv.valid(h.at) && !sv.gt(h.at, p.version))
  .map(p => ({ name: h.name, version: p.version, signalFrom: h.at, kept: h.kept, newInThisLot: !prev.pkgs.has(`${p.name}@${p.version}`),
    pulledBy: pulledBy(next, h.name, p.version) })));

// new-publisher signals: name -> [held names carrying it]
function heldPublishers(held) {
  const pubs = new Map();
  for (const h of held) for (const s of h.signals || []) { const m = /^new-publisher\((.+)\)$/.exec(s); if (m) pubs.set(m[1], [...(pubs.get(m[1]) || []), h.name]); }
  return pubs;
}

// packages verified by lockfile-diff (verified[].newPublisher) that share a held new-publisher signal
export const samePublisherEntries = (held, verified, next) => {
  const pubs = heldPublishers(held);
  return (verified || []).filter(v => v.newPublisher && pubs.has(v.newPublisher)).map(v => {
    const at = v.pkg.lastIndexOf('@'), name = v.pkg.slice(0, at), version = v.pkg.slice(at + 1);
    return { name, version, signal: `new-publisher(${v.newPublisher})`, sameSignalAs: pubs.get(v.newPublisher), newInThisLot: true, pulledBy: pulledBy(next, name, version) };
  });
};
