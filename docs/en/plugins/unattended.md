# unattended — sessions nobody watches

**English** · [Français](../../fr/plugins/unattended.md)

Install: `/plugin install unattended@cc-plugins` (after `/plugin marketplace add IMSike/CC-Plugins`). Requires Claude Code 2.1.332 or later. Why it works this way: [ADR 0011](../adr/0011-unattended-shell-asks.md).

## Refusing the shell asks of bypass mode

- **Effect**: in bypass mode (`--dangerously-skip-permissions`, or `"defaultMode": "bypassPermissions"`), Claude Code still asks a person before some shell commands (`Bash`, and `Monitor`'s commands). Nobody answers in a session nobody watches. Claude Code 2.1.332 refuses on its own only a removal it cannot check, after two minutes without an answer (and without asking once three such questions went unanswered), and not in every case: such a question has been seen waiting with no countdown, in bypass mode too. An `ask` rule waits for a person. The plugin turns each of these questions, at once, into a refusal the model reads, and the session goes on:
  - **removal Claude Code cannot check**: `rm`/`rmdir` whose target comes from a substitution (`"$(…)"`, backticks), from a variable that may be empty before a `/` (`"$X"/`), or that would remove a system, home or working folder (`/`, `~`, `.`, `*`);
  - **command Claude Code cannot read** as the shell will;
  - **an `ask` rule** of your settings (`"permissions": { "ask": ["Bash(git push:*)"] }`);
  - **the read block** (`permissions.blockReadsOutsideWorkingDirectories`);
  - **a hook or a plugin** that asks.

  For the first two, the model reads Claude Code's own reason, which says how to rewrite the command (a literal path, `${X:?}`, the substitution run on its own first), and is asked to rewrite it without dodging the check, then to go on. For the others, it is asked not to work around them, to go on with the rest of its task, and to say in its final report what is left for you to approve.
- **What it never does**: allow anything. A command Claude Code allows runs as before; a refused command does not run. Outside bypass mode (default, acceptEdits, auto, plan, dontAsk) the plugin answers nothing: Claude Code asks you as before. Other tools (Edit, Write, MCP tools…) and `AskUserQuestion` are left alone.
- **Data**: Claude Code's verdict on the call (`tool.check`), with its reason, rule or setting. The mode is not given to plugins: at each such question the plugin asks Claude Code, without running anything, for its verdict on three calls (an unknown command, a write in your home folder, a fetch), all allowed in bypass mode alone.
- **Journal**: one JSON line per refusal (time, session, subagent, folder, tool, cause, rule or setting, command) in `denials.jsonl`, in the plugin's data folder (`~/.claude/plugins/data/unattended-cc-plugins/`, kept across updates), the 1,000 newest kept. Nothing is sent anywhere.
- **Implications**:
  - The decision is the person's who chose bypass mode: a removal you would have approved by hand is refused when the session runs in bypass mode, even when you are watching it. Approve it by running the command yourself, or switch mode (`shift+tab`) before Claude runs it.
  - If your rules allow all three calls the plugin asks about (Bash for any command, Write outside the working folder, WebFetch), it takes any session for one in bypass mode and refuses the remaining questions.
  - A settings hook that rewrites commands before they are checked (RTK's `rtk git push …`) can make an `ask` rule miss: the plugin only sees what Claude Code still asks about.
  - Should the plugin fail (a query refused, an error), Claude Code asks as without it.
  - A `PermissionRequest` settings hook used for the same purpose has nothing left to answer: the plugin refuses before any permission request.

## Turn off

- The journal alone: `/config` > **Journal des refus** off.
- The whole plugin: `/plugin` > Installed > `unattended` > Disable, or `claude plugin disable unattended@cc-plugins`; uninstall with `claude plugin uninstall unattended@cc-plugins`. The journal stays in the data folder until you delete it.
