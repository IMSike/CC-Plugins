# Documentation

**English** · [Français](../fr/README.md)

## Plugins

| Page | Contents |
|---|---|
| [dx](plugins/dx.md) | Status band: model, effort, directory, context and usage-limit gauges; subagents and background tasks; notes and settings panes; on Windows, a clipboard repair for Remote Desktop and, inside herdr, clickable paths; a search of the conversation |
| [unattended](plugins/unattended.md) | In bypass mode, the shell commands Claude Code would still put to a person refused with its own reason, so that nobody's answer is awaited; a journal of the refusals |
| [sike](plugins/sike.md) | IMSkills: the skills `mop`, `toolsmith`, `sanitize-deps`, `ask-user` and `altitude`, installed at each session's start for every agent (`~/.agents/skills`, linked from `~/.claude/skills`), prerequisites checked; `/sike` and `/sike retirer` |

## Contributing

| Page | Contents |
|---|---|
| [Adding a plugin](adding-plugins.md) | Layout, manifest, hooks module, state, tests, marketplace entry |
| [Architecture decisions](adr/) | [0001](adr/0001-function-hook-mods.md) plugins as function-hook mods · [0002](adr/0002-plugin-versions.md) plugin versions · [0003](adr/0003-system-process-list.md) background tasks and the process list · [0004](adr/0004-settings-and-notes.md) settings and notes · [0005](adr/0005-panel-presses.md) presses in the side panel · [0006](adr/0006-system-clipboard.md) pasting into a note from the system clipboard · [0007](adr/0007-configuration-folder.md) opening Claude Code's configuration folder · [0008](adr/0008-remote-desktop-clipboard.md) copies for Remote Desktop · [0009](adr/0009-clickable-paths.md) clickable paths in herdr · [0010](adr/0010-transcript-search.md) searching the transcript · [0011](adr/0011-unattended-shell-asks.md) refusing the shell asks of bypass mode · [0012](adr/0012-foreground-bang-commands.md) following `!` commands · [0013](adr/0013-skills-for-every-agent.md) skills for every agent · [0014](adr/0014-lockfile-gate-scope.md) what the lockfile gate of sanitize-deps checks · [0015](adr/0015-mop-what-may-be-lost.md) what mop may lose · [0016](adr/0016-ask-user-local-server.md) the local server of ask-user |

See also the [contribution guide](../../CONTRIBUTING.md).
