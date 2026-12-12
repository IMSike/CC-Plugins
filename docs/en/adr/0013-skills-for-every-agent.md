# ADR 0013 — Skills for every agent: a library plugin that installs them at each session's start

- **Status**: accepted
- **Date**: 2026-12-05

## Context

The maintainer writes skills (`mop`, `toolsmith`, others to come) meant for every agent they use: Claude Code, but also Codex, Cursor, Copilot, which read personal skills in `~/.agents/skills`. Claude Code reads them in `~/.claude/skills` (or `$CLAUDE_CONFIG_DIR/skills`). Those skills run scripts: Node, Git.

A plugin's own `skills/` folder serves Claude Code alone, under the plugin's name (`/sike:mop`); the other agents never see it. The repository's plugins have no runtime dependency ([ADR 0001](0001-function-hook-mods.md)), and a skill that needs Node is one.

Options studied for putting the skills where every agent reads them:

| Option | Pros | Cons |
|---|---|---|
| Skills in the plugin's `skills/` | Claude Code's own mechanism, updated with the plugin | Claude Code alone; namespaced commands (`/sike:mop`) |
| An installation script the person runs | Simple | One more step, forgotten at each update; outside Claude Code |
| A skill asked to install the others | No code | Costs tokens at each run; relies on the model |
| **A hook at `session.start` that copies the library into `~/.agents/skills` and links it from `~/.claude/skills`** | Every agent; updated at the next start after the plugin's update; no token; `/mop` as a personal skill | Writes into the home folder; uninstalling leaves the copies |

For the prerequisites, checked when the skill runs (the skill's first instructions run `node --version`: tokens at each run, the model may skip it) or at installation (the hook runs `<command> --version`: no token, a skill that could not run is not offered).

## Decision

A new plugin, `sike` (IMSkills), whose skills live in `library/<skill>/` (not `skills/`, which Claude Code would also list as `/sike:<skill>`). Each `SKILL.md` names its prerequisites in the frontmatter: `metadata.requires: "node>=18 git>=2.40"`, commands with an optional minimum version.

At `session.start`, in the background, without delaying the session, and again at each `/sike`, for each skill of the library:

1. its name, frontmatter and prerequisites are read; each command named is run once per installation with `--version` (`$.process.run`, 10 s, from the home folder, or the system folder on Windows, never the project's), and a skill whose prerequisites are missing or too old is not installed;
2. it is copied into `~/.agents/skills/<skill>` with a `.sike.json` marker (owner, skill, files, SHA-256 digest of the library files' paths, sizes and modification times, none read but `SKILL.md`): a folder without that marker (unless it is empty or holds nothing but drafts of that marker over an hour old, what a first copy killed before its marker was written leaves: the skill is installed there, and `/sike retirer` or turning the skill off removes it, with the link leading to it), a marker naming another skill, or a link or file in the copy's place (or a marker or folder of the copy that has become a link) is never touched; a copy whose digest matches and whose files are all present is left; otherwise the marker is written first (through a draft of its own, renamed: two sessions may install at once) with an empty digest (a copy cut short stays the plugin's and is written whole at the next run), then the stale files removed (with the folders they leave empty), the files copied, and the marker completed;
3. `~/.claude/skills/<skill>` (or `$CLAUDE_CONFIG_DIR/skills/<skill>`) is made a link to the copy, if nothing is there: a junction on Windows, made by Windows PowerShell (`New-Item -ItemType Junction`, the paths passed in environment variables) since the API makes no link; `ln -sn` elsewhere, which does not follow a link already there. A path already taken by something else, a link leading nowhere included, is left; after making it, the path is checked to be a link to the copy (a folder that appeared meanwhile is told as a conflict, and the link `ln` put inside it removed). A leading `~` in `CLAUDE_CONFIG_DIR` is the home folder; a value that is not an absolute path gets no link.

A folder of `~/.agents/skills` whose marker names a skill the library no longer holds (dropped or renamed) is removed, with its link.

A toast tells what was installed or updated and the problems; a problem already told (kept in `$.store`) is not told again. `/sike` lists each skill's state; `/sike retirer` removes the copies holding the plugin's marker and the links leading to them, nothing else.

This plugin is the exception to the rule of no runtime dependency: its **skills** may need tools (Node, Git), named in `metadata.requires` and checked at installation. Its **hooks module** stays without dependency: through `$.process.run` it runs only what the system ships (Windows PowerShell, `mkdir`, `ln`) and the prerequisites' `--version`, read-only.

Tests: `claude plugin test` for the hooks module (pure logic, and installation on a mocked disk), and `node --test plugins/sike/tests/*.test.mjs` for the library: each skill's structure (name, description, prerequisites, files named, encoding, no personal path or address, scripts Node reads), and its scripts end to end in temporary folders (toolsmith's scaffold, import, check and installation into a home of the test's own; mop's inventory and deletions on test repositories; sanitize-deps's scripts on test projects, against a fake npm registry on the loopback; ask-user's command line and the server it starts, on the loopback, without a browser). Node runs them (22.18 or later, for the type stripping that lets them import `skill.ts`); CI runs them.

## Consequences

- One plugin for every skill, installed once; a new skill is a folder in `library/`, with its tests.
- The plugin writes into the home folder at each start, only where it owns the place (marker, link to its copy); the documentation says so, and how to turn it off.
- Uninstalling the plugin leaves the copies and links, still usable but never updated: Claude Code gives a plugin no hook at uninstallation. `/sike retirer`, run before, removes them.
- A person's edit to a copy stays until the plugin updates that skill.
- Skills are chosen one by one in `/config`: the manifest's `userConfig` holds a boolean field per skill, named after it (hyphens as underscores, since a key may not hold a hyphen: `sanitize_deps`), on by default. A skill turned off is neither checked nor installed, and the plugin's copy and link for it are removed. Options studied: a field per skill (chosen: nothing to type, a test checks that every skill of the library has its field and every field a skill), one text field listing the skills to leave out (generic, but a typo goes unnoticed), or `/sike retirer <skill>` kept in the plugin's store (invisible in `/config`, kept on one machine alone). A change applies at the next session's start or at the next `/sike`.
- To re-examine if Claude Code comes to read `~/.agents/skills`, or offers plugins a way to give other agents their skills.
