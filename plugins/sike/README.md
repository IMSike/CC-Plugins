# sike — IMSkills

A library of skills for every agent: `mop` (cleans a Git repository of what is already merged), `toolsmith` (gives agents command-line access to an external tool instead of an MCP server), `sanitize-deps` (updates a project's npm/pnpm dependencies with proof), `ask-user` (asks you questions on a local HTML page, when there are many or they need a form) and `altitude` (goes from a task up to the outcome it serves and offers three levels of ambition before anything is built). The skills speak French for now.

At each session's start the plugin copies each skill into `~/.agents/skills` (read by Codex, Cursor, Copilot…) and links it from `~/.claude/skills` for Claude Code (`/mop`, `/toolsmith`, `/sanitize-deps`, `/ask-user`, `/altitude`), updates the copies when the plugin changes, and leaves out a skill whose prerequisites (Node, Git) are missing, saying so once. It never touches a folder it did not make. Each skill can be turned off in `/config`. `/sike` lists the skills' state; `/sike retirer` removes what it made, to run before uninstalling.

Requires Claude Code 2.1.337 or later (function hooks, early access), and, for the skills, Node 18 or later (20 for `sanitize-deps`), Git (2.40 for `mop`) and, for `sanitize-deps`, bash (Git Bash on Windows), which is not checked at installation; `altitude` needs none of them.

```text
/plugin marketplace add IMSike/CC-Plugins
/plugin install sike@cc-plugins
```

Documentation: [English](../../docs/en/plugins/sike.md) · [Français](../../docs/fr/plugins/sike.md)
