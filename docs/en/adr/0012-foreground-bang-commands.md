# ADR 0012 — `!` commands: followed from what Claude Code shows of them, none of it documented

- **Status**: accepted
- **Date**: 2026-12-06

## Context

dx shows an icon per background task ([ADR 0003](0003-system-process-list.md)). A command the person runs with `!` is one too once it is moved to the background (Ctrl+B, or past its timeout), and the person may want to see it while it still runs in the foreground. Claude Code runs it through its shell tool itself, with no `tool.call`. The declarations say only that a `ToolProgress` row carries the call it belongs to (`tool_use_id`) and that a row the person's command adds enters by the `command` door of `session.append`. Nothing in them tells a `!` command's call, its rows or its output file.

What Claude Code shows of a `!` command is therefore observed, not documented. Seen as the feature was written (December 2026), the output files measured again in Claude Code 2.1.337:

1. About 2 s into a `!` command in the foreground, Claude Code draws under it the hint *ctrl+b to run in background* (`ToolProgress`, `kind: 'background_hint'`), whose `tool_use_id` ends with `:inner`; a model's call draws the same hint with an id of its own (`toolu_…`). The declarations add that while several foreground calls share one indicator, it carries the first one's id: a `!` command run while a call of the model's already runs in the foreground may draw no hint of its own.
2. Every shell call writes its output, while it runs, to `b<letters and digits>.output` in the session's tasks folder, and the file is deleted as the call ends, unless the call was moved to the background: a `!` command, a Bash call of the model's, and one of a subagent's alike (measured: a subagent's `sleep 10` in the foreground had its `b….output` for its ten seconds, then none). An agent's output file is named otherwise (`a…`).
3. Once the command ends or is moved to the background, Claude Code keeps two rows: `<bash-input>…</bash-input>`, then `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`. Moved to the background, the output reads `Command was manually backgrounded by user with ID: <id>. Output is being written to: <path>.`, or, past its timeout, `… (ID: <id>). Output is being written to: <path>.`
4. An interrupted command leaves no row.

Options studied:

| Option | Pros | Cons |
|---|---|---|
| Follow a `!` command only once moved to the background, from its rows | The fewest observations relied on | No icon while it runs in the foreground |
| Match the hint to the newest unfollowed `b….output` | An icon about 2 s in | **Wrong file** whenever another shell call writes in the same folder (observation 2): a quiet `!sleep 60` showed a subagent's output |
| **Match the hint to the one file that fits, none while a shell call runs** | An icon about 2 s in; never another command's output | No icon in the foreground while Claude or a subagent runs a shell command, or a task dx no longer follows (dx started again) keeps writing; the command shows once moved to the background |

## Decision

The third option:

- A hint whose call id ends with `:inner` starts a wait of 10 s. At each refresh, the `b….output` files of the session's tasks folder that no task follows, none matched before, and no older than 10 s before the hint, are listed; while a Bash or PowerShell tool call runs (counted by dx's `tool.call` hooks, the main conversation's and the subagents'), or more than one file fits, none is matched. Not matched within 10 s, the command is given up.
- Matched, the command is followed as a shell, its text unknown (**commande !**) until its rows tell it.
- Its rows: the id of the output row counts only if the same row names that id's output file (`…/<id>.output`); a command's own output saying `with ID: abc123.` is no task.
- Its end: its rows, or its output file gone, checked with `$.fs.exists` once a stat fails.
- What dx remembers of the commands seen (call ids, files matched) is bounded: the latest hundred.

## Consequences

- Every rule above rests on observations: a later Claude Code may rename the files, change the call id's suffix or the rows' wording. dx then shows less (no icon in the foreground, or none until a notification), and the page of dx says these details are observed, not documented.
- A `!` command run while Claude or a subagent runs a shell command gets its icon only once moved to the background, or at a refresh where no shell call runs any more within its first 10 s.
- The session's tasks folder is looked for under its id; where the shells write under another one (observed in a conversation that went on under another id in the same Claude Code), the folder is known only once a shell task's result or a `!` command's row names a file in it: until then, a `!` command gets its icon only once moved to the background.
- To be reassessed when the declarations tell `!` commands, or when the API lists background tasks ([ADR 0003](0003-system-process-list.md)).
