# ADR 0014 — sanitize-deps: the lockfile gate checks what is fetched, the package manager judges consistency

- **Status**: accepted
- **Date**: 2026-12-09

## Context

`sanitize-deps` ([ADR 0013](0013-skills-for-every-agent.md)) updates a project's dependencies lot by lot. For each lot, npm or pnpm writes a new lockfile without installing anything, `lockfile-diff.mjs` (the gate) checks it against the lockfile of the base, then the package manager installs it, frozen and without scripts.

The gate had no written scope. Review rounds built lockfiles by hand that passed it, and each one was closed by teaching the gate a little more of what npm does when it installs: which entry npm finds for a dependency, whether that entry satisfies the range, an alias, a URL, how `overrides` apply, how npm reads a range. That meant rewriting parts of npm by hand (its range reading, its edge validation, its override rules, its spec parser). In thirteen fix commits the gate grew from 486 to 2,374 lines and its tests from 548 to 2,755; the later rounds found only differences between those copies and npm itself, and legitimate lockfiles the copies refused. A copy of a program is never that program, for one version of one package manager: the rounds could not end.

Measured (npm 11.19.1, pnpm 12.14.0, a registry on the loopback):

- `npm ci` and `pnpm install --frozen-lockfile` refuse a lockfile that is out of step with `package.json` or with itself (a range or a dependency changed in `package.json` alone, `overrides` added, a range its locked version does not satisfy, a dependency with no entry), and install nothing from it.
- `npm ci` does more than read the lockfile: for a dependency whose locked entry does not match what is asked, it resolves that dependency again. When it is asked for from the registry, the version found differs from the locked one and `npm ci` refuses. When it is asked for from a URL (or git, or a folder), npm fetches that source, and **installs it** if its manifest gives the locked version: bytes that no entry of the lockfile names.
- pnpm installs what its lockfile's entries name, or refuses.

Options studied for the consistency of the lockfile:

| Option | Pros | Cons |
|---|---|---|
| The gate works out what npm would resolve (the state before) | One verdict, before any install | Copies of npm's internal code, never equal to it, for one version; nothing for pnpm but more copies; no end to the differences |
| Load npm's own resolver (`@npmcli/arborist`) from the npm installed | npm's code, not a copy | An internal module, not a public interface; nothing for pnpm |
| `npm ls --package-lock-only` before the install | A public command | Ignores `legacy-peer-deps` (false refusals); npm only |
| **The gate checks what would be fetched; the frozen install judges consistency** | No copy; the judge is the program that installs; the same rule for npm and pnpm | The verdict on consistency comes with the install, after the gate; every install must be a frozen one |

## Decision

**Scope.** What the skill protects is its own run: a lockfile that npm or pnpm writes during the run, from a registry and packages that may be hostile, then installs frozen. The repository's own content (its code, its base lockfile, its `package.json`) is trusted as the project's choice: the skill runs the project's tests, so whoever can write to the repository needs no lockfile trick. What a later install that is not frozen would resolve, on another machine, is outside the scope.

Two invariants, and nothing else, decide whether the gate is right:

1. **Everything the lockfile can make the package manager download or link is checked before any install, or the lockfile is refused.** For each place of each entry: the source (the registry, over https, the package's own tarball path), the integrity (present, one digest, the registry's), the age against the cooldown, install scripts, links and the folders they point to; for a pnpm lockfile, the document pnpm installs from; for an npm lockfile, any dependency newly asked for from elsewhere than the registry (`dependency-spec-off-registry`), since npm fetches such a source itself. This holds for any lockfile, whoever wrote it. A lockfile the gate cannot read whole is refused.
2. **A lockfile is installed only by a frozen install without scripts, and its consistency is that install's verdict.** Whether every dependency is locked, each locked version is what its requester asks for, overrides and peers are applied: the gate does not say. `npm ci` or `pnpm install --frozen-lockfile` does, by refusing.

The gate no longer holds any model of how npm resolves. What it still reads as the package manager does is kept on purpose and may only refuse more than the original, never read differently: pnpm's lockfile as YAML (a strict subset; anything else is unreadable), npm's workspace patterns (which linked folders are the project itself).

**A finding against the gate counts** when it comes with a lockfile that passes the gate and the frozen install, and makes the package manager download or link something invariant 1 says is checked. A difference from npm's behaviour that changes nothing to what is installed is not a finding.

## Consequences

- About 1,100 lines of scripts, and 220 lines of their tests, are gone (`lib/dep-spec.mjs`, `lib/npm-overrides.mjs`, npm's reading of ranges in `semver-mini.mjs`, the edge checks of `lockfiles.mjs` and `lockfile-diff.mjs`), with the findings `direct-dependency-not-locked`, `optional-dependency-not-locked`, `dependency-range-not-satisfied`, `dependency-spec-not-locked`, `package-json-dependency-not-in-lockfile`, `package-json-spec-not-in-lockfile`, `package-json-unreadable`, `lockfile-root-overrides` and `lockfile-emptied`.
- `lockfile-diff` alone says nothing of consistency: in the skill each of its runs goes with a frozen install (the base's, each lot's, the final proof's), and `SKILL.md` forbids any other kind.
- The saved review cases (180 pairs of lockfiles) were replayed, every request of the package manager answered by a registry on the loopback. 93 pass as before and 47 are refused as before, those that ask for a URL or git now by `dependency-spec-off-registry`. Of the 40 the gate now passes, the frozen install refuses 18 as inconsistent, fails on 5 others without installing anything (a version npm cannot read or find, three lockfiles too large for it) and, for 16, fetches only entries the gate checked: the copies refused those, npm and pnpm do not. The last one is the limit below.
- Before it refuses an inconsistent lockfile, `npm ci` asks the registry for the metadata of the dependency it resolves again. Nothing is downloaded or installed from that.
- The plugin's tests run `npm ci` and `pnpm install --frozen-lockfile` on inconsistent lockfiles and expect a refusal: a version of npm or pnpm that stopped refusing would fail them. Another test runs `npm ci` on lockfiles the gate passes and expects the registry to be asked for the tarballs their entries name, and nothing else. CI installs pnpm for that.
- Known limit: an `overrides` value of `package.json`, or a dependency of a workspace's own `package.json`, that names a URL while no entry of the lockfile does, is not checked by the gate, and `npm ci` fetches it: the gate says so with a warning (`package-json-source-off-registry`) and does not refuse. Those files are the repository's content, not what a run writes: the skill only writes ranges into `package.json`, and a lockfile npm writes from such a file names that source in an entry, which is checked.
- Known limit, of the same kind: a dependency the base lockfile already asks for at a URL or a git source is the project's choice, and the gate excuses it by its requester, name and spec alone. A new lockfile that keeps the spec but replaces its entry by one from the registry passes the gate, and `npm ci` then fetches the URL, whose bytes no integrity covers any more (measured). npm writes no such lockfile from a relock: it takes a lockfile written by hand, outside what a run of the skill does. Refusing it would mean saying which entry npm finds for that spec, the model this decision removes, or refusing every lot that moves another entry of the same name.
- Known limit: under pnpm 10, the configuration dependencies are not checked. pnpm 10 keeps them in `pnpm-workspace.yaml`, which the gate does not read: a version of the registry younger than the cooldown passes there. pnpm 10 itself asks for an integrity with each one and refuses every off-registry form tried (`link:`, `file:`, a tarball of another host; measured, pnpm 10.34), and a run of the skill never changes these dependencies: it takes a lot edited by hand. pnpm 11 and 12 keep them in the lockfile's first document, whose `packages` entries the gate checks like the others (source, integrity, cooldown). Of the rest of that document the gate reads the keys alone, to tell it from a project's lockfile; the versions its importer names and its snapshots are left to pnpm, which settles them itself (measured, pnpm 11.29 and 12.14): it refuses the off-registry forms and a configuration dependency named there without an entry or at another version than its entry, and it does not install a `link:` written in an entry or a snapshot of that document.
- To re-examine if npm offers a public way to check a lockfile without installing, or if a frozen install comes to resolve more than it does.
