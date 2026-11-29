# ADR 0011 — Unattended sessions: refusing at `tool.check` the shell asks bypass mode still raises

- **Status**: accepted
- **Date**: 2026-11-29

## Context

In bypass mode (`bypassPermissions`), Claude Code still puts some shell commands to a person. Measured in Claude Code 2.1.332, a Bash or Monitor command is asked about in that mode only when:

- it removes something Claude Code cannot check (`rm -rf "$(…)"`, `rm -rf "$X"/`, `rm -rf /`, `~`, `.`, `*`): the reason starts with `Dangerous rm operation`;
- Claude Code cannot be sure it read the command as the shell will (`echo $((1+`);
- an `ask` rule of the settings covers it (`Bash(git push:*)`);
- the read block (`permissions.blockReadsOutsideWorkingDirectories`) covers it;
- a hook or a plugin asks.

In a session nobody watches (a background subagent, a teammate, a long autonomous run) that question waits for an answer that will not come. Claude Code 2.1.332 bounds the wait for one cause alone: a removal it cannot check, asked in the main loop, is refused after two minutes, then without a dialog once three such questions went unanswered (seen in a session, and in its code: `CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT` turns it off); an `ask` rule is left out of it. Nor does that countdown run in every case: the maintainer has seen such a question wait with none, in bypass mode, which is why they had written a script. The maintainer had written a settings hook for it, a Node script on `PermissionRequest` that refused such asks in bypass mode, guessing the cause from the input (an empty `permission_suggestions` list), since the hook's input does not carry it.

The repository's plugins are function-hook mods with no runtime dependency ([ADR 0001](0001-function-hook-mods.md)): the script cannot be shipped as is. Options studied, measured with a probe mod in Claude Code 2.1.332:

| Option | Pros | Cons |
|---|---|---|
| The script as a plugin's settings hook | Unchanged | Needs Node; not a mod |
| A mod on `classic.PermissionRequest`, the script ported | Same input as the script | **Never runs**: Claude Code's built-in `cc-plugin-sec-default` mod passes every `classic.*` event of a person's plugin by (*"its classic.PermissionRequest hook was skipped. "cc-plugin-sec-default" runs first and sent the event on past it"*) |
| **A mod on `tool.check`** | Runs for the main loop and for subagents, background ones included; `next(e)` is Claude Code's verdict with its `reason`, `rule` or `setting`: the cause is known, not guessed; a `{ decision: 'deny' }` refuses the call before any dialog, the model reading the reason | The event does not carry the permission mode |

The permission mode, which `tool.check` does not carry, was looked for elsewhere: `agent.spawn` carries it for a subagent alone; `CLAUDE_CODE_SESSION_ATTENDED` (`$.process.hookEnv()`) says whether the session has a person, not whether a background subagent's question will be answered. A `$.tool.check` query, which runs nothing and opens no dialog, tells it: a command nobody has a rule for, a write outside the working directory and a fetch are allowed in bypass mode, and asked in every other mode (default, acceptEdits, auto, plan, dontAsk).

## Decision

A new plugin, `unattended`, separate from dx (another theme, installed on its own). Its one hook, on `tool.check` for `Bash` and `Monitor`:

1. reads Claude Code's verdict (`next(e)`);
2. passes it on unchanged unless it is an `ask` of a call about to run (with a `tool_use_id`, never a plugin's query) whose command is a non-empty string;
3. asks the three canary queries above; unless all three are allowed, the session is not in bypass mode and the verdict passes on unchanged;
4. otherwise answers `{ decision: 'deny' }`, whatever the cause, `ask` rules, the read block, a hook's or a plugin's ask included: in bypass mode nobody answers any of them. The reason the model reads:
   - for a removal Claude Code cannot check, a command it cannot read, or a cause it does not name: the refusal, Claude Code's own reason (which says how to rewrite the command), and the request to rewrite the command more simply without dodging the check, to go on, and to mention the refusal only if the plugin fired wrongly;
   - for an `ask` rule, the read block, a hook or a plugin: the refusal, the cause, and the request not to work around it, to go on with the rest and to say in the final report what is left for the person.
5. keeps a line per refusal in `denials.jsonl`, in the plugin's data folder (`CLAUDE_PLUGIN_DATA`), the 1,000 newest kept, unless the `journal` option (`userConfig`, in `/config`) is off.

The plugin never answers `allow`. Where it fails (a query rejected, a hook error), its `.catch` hands back the verdict beneath: Claude Code asks, as without the plugin.

## Consequences

- No Node and no settings hook: the plugin replaces the maintainer's `PermissionRequest` script, which, beside it, would have nothing left to answer (the plugin refuses before any permission request).
- The mode is found again at each ask (three queries, a few milliseconds), so a mode changed during the session (`shift+tab`) is followed. Asks are rare in bypass mode: nothing is asked otherwise.
- A person whose rules allow all three canaries (Bash for any command, Write outside the working directory, WebFetch) is taken for a session in bypass mode: their remaining asks are refused.
- Claude Code's own rewriting of a command by a settings hook happens before `tool.check`: a `PreToolUse` hook that rewrites commands (RTK's `rtk git push …`) can make an `ask` rule miss, with or without this plugin.
- `cc-plugin-sec-default` and the `classic.*` events are undocumented; a later version may let a person's mod hear them, or change the reasons' wording (the cause would then read `other`, refused all the same).
- To re-examine if `tool.check` carries the permission mode, or Claude Code comes to refuse on its own, at once, every ask nobody can answer.
