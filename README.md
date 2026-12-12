# CC-Plugins

**English** · [Français](README.fr.md)

A [Claude Code](https://code.claude.com) plugin marketplace: the plugins [OS-Setup](https://github.com/IMSike/OS-Setup) offers to install, usable on their own too.

> **Status: early stage.** The plugins are function-hook mods, an early-access Claude Code API: they need Claude Code 2.1.332 or later (2.1.337 for `sike`). Displayed text is in French for now.

## Plugins

| Plugin | Contents |
|---|---|
| [`dx`](docs/en/plugins/dx.md) | Developer experience: a status band above the prompt with the model, the effort, the current directory, and gauges for the context and the 5-hour and 7-day usage limits, colored by level; an icon per subagent and background task, a click away from its transcript or output; the turn's duration; personal notes and settings panes; on Windows, a clipboard repair for pasting into Remote Desktop and, inside herdr, clickable paths in Claude's replies; a search of the conversation like ctrl+f: `/find` lists, in dx's side panel, the occurrences of a pattern in Claude's replies, jumps to each one and highlights it in the transcript |
| [`unattended`](docs/en/plugins/unattended.md) | Sessions nobody watches: in bypass mode, the shell commands Claude Code would still put to a person (a removal it cannot check, a command it cannot read, an `ask` rule…) are refused with Claude Code's own reason, so that a background subagent or an autonomous session never waits for an answer; it never allows anything, does nothing outside bypass mode, and keeps a journal of its refusals |
| [`sike`](docs/en/plugins/sike.md) | IMSkills, skills for every agent: `mop` cleans a Git repository of what is already merged (branches, worktrees, stashes), `toolsmith` gives agents command-line access to an external tool instead of an MCP server, `sanitize-deps` updates npm/pnpm dependencies with proof (cooldown, registry checks, majors tried one by one), `ask-user` asks you questions on a local HTML page whose answers the agent reads as a summary, `altitude` goes from a task up to the outcome it serves and offers three levels of ambition, up to a lasting mechanism, before anything is built; at each session's start they are copied into `~/.agents/skills` (Codex, Cursor, Copilot…) and linked from `~/.claude/skills`, updated with the plugin, and left out when their prerequisites (Node, Git) are missing |

## Installation

In a Claude Code session:

```text
/plugin marketplace add IMSike/CC-Plugins
/plugin install dx@cc-plugins
/plugin install unattended@cc-plugins
/plugin install sike@cc-plugins
```

Or from a shell:

```sh
claude plugin marketplace add IMSike/CC-Plugins
claude plugin install dx@cc-plugins
claude plugin install unattended@cc-plugins
claude plugin install sike@cc-plugins
```

Updates: `/plugin marketplace update cc-plugins`, or turn on auto-update for the marketplace under **Marketplaces** in `/plugin`.

## Documentation

| | |
|---|---|
| [Plugins](docs/en/README.md) | What each plugin shows or does, implications, how to turn it off |
| [Adding a plugin](docs/en/adding-plugins.md) | Layout, manifest, hooks module, tests |
| [Architecture decisions](docs/en/adr/) | Why mods, why no plugin version, why read the process list, why keep settings and notes in the plugin's store, why the panel's presses are drawn by a Client, why a note pastes from the system clipboard with a button, why the settings pane opens Claude Code's configuration folder in the File Explorer, why the clipboard is written again after a copy for Remote Desktop, why clickable paths are made by dx and opened by a herdr plugin, how the conversation is searched and its occurrences highlighted, why unattended refuses bypass mode's shell asks at `tool.check`, how dx follows `!` commands from what Claude Code shows of them, why sike installs its skills for every agent at each session's start, what sanitize-deps checks of a lockfile and what it leaves to the frozen install, what mop may remove without a question and which finding against it counts, why ask-user runs a local server per questionnaire and what may reach it |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): conventions, commit messages, tests.

## License

[MIT](LICENSE)
