# Adding a plugin

**English** · [Français](../fr/adding-plugins.md)

A plugin of this marketplace is a function-hook mod ([ADR 0001](adr/0001-function-hook-mods.md)): a folder under `plugins/`, listed in `.claude-plugin/marketplace.json`.

## Layout

```text
plugins/<name>/
├── .claude-plugin/
│   └── plugin.json          manifest
├── hooks/
│   ├── hooks.json           { "modules": ["./register.ts"] }
│   ├── register.ts          the hooks module: calls each feature's register function, holds session.start, turn.start and turn.complete
│   ├── <feature>/
│   │   ├── <feature>.tsx    the feature's hooks, its register and start functions
│   │   ├── <part>.tsx       a Client module, drawn on the surface's own thread (<Client module="./<part>.tsx">)
│   │   ├── <logic>.ts       its pure logic, without $
│   │   ├── <module>.ts      another module of its hooks, which may use $
│   │   └── *.test.ts(x)     its tests
│   └── shared/              modules that belong to no feature in particular (Client modules among them), with their tests
│       └── testing.ts       what the tests share, imported by *.test.ts(x) alone
├── types/
│   └── index.d.ts           contract: the values kept in $.state
├── tsconfig.json            type checking against the engine's declarations
└── README.md                short summary, linking to docs/{en,fr}/plugins/<name>.md
```

A plugin has **one** hooks module: a new feature is a folder under `hooks/`, registering its own hooks, whose register function `register.ts` calls, not a new plugin. The engine takes a single hook per event without a matcher in the whole plugin: the hooks of events several features answer, such as `session.start`, `turn.start` and `turn.complete`, live in `register.ts`, which calls one start function per feature (in dx `startSettings`, `startNotes`, `startActivity`, `startStatusline`, `startRdp`, `startPaths`, `startFind`) in an order written and explained there; each feature does its own loading and starts its own clocks in it. A feature may call the functions another feature exports: in dx, the band opens the notes and settings panes, those panes draw the activity's row of tabs, and the one hook that draws a reply, the search's, calls the clickable paths' function for its links. A feature may split its hooks over several modules that use `$` (in dx, the notes' loading and store-size estimate, `notes-load.ts` and `store-size.ts`), next to its pure logic. A module that belongs to no feature in particular goes in `hooks/shared/`, a Client module several features draw included (`shared/press.tsx` in dx); a module of one feature stays in its folder. A module the tests alone import (`shared/testing.ts` in dx) is never imported by the hooks module. A new plugin is for a separate theme that people would install on its own.

## Manifest

`plugin.json` holds `name` (the install id, identical to the marketplace entry's), `description`, `author`, `homepage` (its documentation page), `repository`, `license`, `keywords` and, when the plugin keeps values in `$.state`, `types`. **No `version`** ([ADR 0002](adr/0002-plugin-versions.md)).

## Hooks module

- `export const register: Register = on => { ... }`, the type imported from `'claude-code'`.
- Every hook is `($, e, next)`: return `next(e)` when there is nothing to add. A streaming event (`turn.step`) takes an async generator: `async function* ($, e, next) { return yield* next(e) }`.
- `$` is only passed to functions declared at the top level of a file (or imported): `claude plugin validate` refuses a closure that receives it.
- No DOM, no Node: the session, the settings, the environment, the clock go through `$`. A path is never written down: it is read (`$.session.cwd()`, `$.env.get('USERPROFILE')`).
- Values a drawing reads are atoms in `$.state` (`atom`, `read`, `update`), declared in `types/index.d.ts` under the plugin's name, with a `shape` tag changed whenever their fields change.

The full API (events, `$` nouns, element props) is the declaration file the engine writes into `plugins/<name>/.claude-plugin/types/` when it loads the plugin from disk (ignored by Git).

## Tests

```sh
claude plugin validate plugins/<name>    # manifest, hooks module, contract
claude plugin test plugins/<name>        # *.test.ts(x), with the engine beneath mocked
claude --plugin-dir plugins/<name>       # try it in a real session, reloaded on each save
```

A test mounts what the plugin draws on the surface it names (`$.ui.mount`) and answers the engine's calls itself (`on('session.usage', () => ({ value: ... }))`, `mock.clock`, `mock.env`).

What the engine does not run, such as the skills of `sike` and their scripts, is tested with Node in `plugins/<name>/tests/*.test.mjs`: `node --test "plugins/<name>/tests/*.test.mjs"` (Node 22.18 or later, which strips the types of a `.ts` module those tests import). CI runs them for every plugin that has them, with pnpm installed: the tests of `sanitize-deps` that hold pnpm to what the skill expects of it ([ADR 0014](adr/0014-lockfile-gate-scope.md)) are skipped where pnpm is missing.

## A skill in sike

A skill for every agent is a folder `plugins/sike/library/<skill>/` ([ADR 0013](adr/0013-skills-for-every-agent.md)), not a new plugin: its `SKILL.md` names its prerequisites in the frontmatter (`metadata:` then `requires: "node>=18 git>=2.40"`), its scripts go in `scripts/`, its switch in `/config` is a field named after it in the manifest's `userConfig`, hyphens as underscores (`sanitize_deps`) (`"type": "boolean"`, `"title": "Skill <skill>"`, a description, `"default": true`), and `plugins/sike/tests/skills.test.mjs` checks its structure with no change. Its scripts get their own `plugins/sike/tests/<skill>.test.mjs`, working in temporary folders alone, never in the person's home folder nor on the network. Name the skill wherever the list is repeated: `docs/{en,fr}/plugins/sike.md` (its row, and the `/config` line), `plugins/sike/README.md`, the `sike` rows of `README.md`, `README.fr.md` and `docs/{en,fr}/README.md`, and the descriptions in `plugins/sike/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.

## Marketplace entry and documentation

1. Add the entry to `.claude-plugin/marketplace.json`: `name`, `source` (`./plugins/<name>`), `description`, `category`.
2. Write `docs/en/plugins/<name>.md` and `docs/fr/plugins/<name>.md`: each feature, what it shows or does, its implications, how to turn it off.
3. Add the plugin to the tables of `README.md`, `README.fr.md` and `docs/{en,fr}/README.md`.
4. `claude plugin validate .` passes.
