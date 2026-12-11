# ADR 0015 — mop: a wrong removal of a ref can be undone, a removal of files is made only in a closed form

- **Status**: accepted
- **Date**: 2026-12-10

## Context

`mop` ([ADR 0013](0013-skills-for-every-agent.md)) cleans a Git repository. By default it removes, without a question, what it can prove is kept elsewhere (`safe`); with `--older-than=N` it also offers what would be lost (`lossy`), and removes it only after one confirmation. Everything else is kept.

"Nothing can be lost by default" had no written scope. Review rounds looked for a state of a repository in which a default run loses something, and each one was closed by teaching mop one more place where Git or a tool keeps work: the ignored files of a worktree, its own refs, the repositories of its submodules, an unknown file in its trace, tracked files hidden from `git status`. Nine fix commits followed the first one, and the last round still found two losses that had been there from the start. Nothing said which finding counts, nor when a round is over.

The removals are not equal:

- **A ref** (a branch, a stash, a tracking ref, a tag, a branch on the server) names commits. Removing it deletes no object: Git keeps them until it next prunes what is no longer reachable, at a `git gc`, which mop never runs but which Git starts by itself after some commands. That pruning spares only the objects written in the last two weeks, whenever the ref was removed (measured, Git 2.55: a commit packed twenty days earlier is gone at the first `git gc` after its branch). Until then, the commit's sha is enough to bring the ref back.
- **Files** (a worktree's folder and its trace in `.git/worktrees`, a tool's folder in `.git`, an orphan folder) are gone for good.

Options studied:

| Option | Pros | Cons |
|---|---|---|
| Keep going: one more review, one more fix | Nothing to decide | No end: the places where work may sit are not a closed list |
| Git's own guards only (`git branch -d`, `git worktree remove` without `--force`) | Very little code | `branch -d` refuses a branch merged by squash, the common case; `worktree remove` deletes ignored files and hidden edits without a word |
| Everything through a confirmation | No removal without a human | A question at every run; the proofs must still be right to say what is lost |
| Move to a quarantine instead of removing | Any mistake can be undone | Adds files, against mop's first rule; nothing for the server; a purge to manage |
| Keep a rescue ref (`refs/mop/...`) on each removed ref's commit, purged by a later run | The undo holds whatever `git gc` does | mop writes into the repository it is there to clean, and the repository shrinks only after the purge |
| **Tell refs from files: a ref's removal can be undone, files go only in a closed form** | A mistake on a ref is repaired; what can never be repaired is decided by a short list | A worktree outside the form waits for `--older-than` and a confirmation |

## Decision

**Scope.** mop protects the work of the person who runs it, in the repository it is run on, against its own removals. It trusts the plan `inventory.mjs` wrote (a file in the system's temporary folder, never edited by hand): what `apply.mjs` checks again is what may have changed since, not a forged plan. A change made between that last check and the removal itself (milliseconds) is outside the scope.

Two invariants, and nothing else, decide whether mop is right:

1. **Every removal of a ref comes with what undoes it.** The journal `apply.mjs` prints gives, for each ref removed, with or without a question, its sha and the command that puts it back, and the skill's report repeats them; the refs of a removed worktree (`refs/worktree/*`, `refs/bisect/*`, `refs/rewritten/*`) and the HEAD of a worktree whose folder is gone are refs like the others; one of them that names something else than a commit is never proven, and a symbolic one, whose undo is not printed, keeps its worktree. mop never prunes objects (`git gc`, `git reflog expire`, `git fetch --prune` are forbidden to it). A ref is removed without a question only when its commits are proven to be in a ref that stays (ancestor, equivalent commits, content absorbed, merged pull request), and that proof is made again right before.
2. **Files are removed without a question only in one of these forms, and anything mop does not recognise is kept.**
   - A worktree: its branch or detached HEAD is proven as in 1; its own refs (`refs/worktree/*`, `refs/bisect/*`, `refs/rewritten/*`) too; `git status` is clean; every tracked file present has the content of its index entry, compared by hash, since an edit may be hidden from `git status` (a file marked `--skip-worktree` or `--assume-unchanged`, or rewritten with the same size and date); each ignored file is of a fixed list of names (`REGEN_DIRS`, `REGEN_FILE`: build outputs, dependency folders, caches, logs and temporary files, by their name at any depth) or the same, byte for byte, as the file of the same path in the main worktree; its trace holds Git's own files only; it holds no repository, worktree or submodule; nothing in it moved in the last 24 hours or since the inventory.
   - The trace of a worktree whose folder is gone: its commits are proven as in 1, it holds Git's own files only, and nothing in it moved in the last 24 hours.
   - A tool's cache in `.git`, of a fixed list (`CACHES`).

   An orphan folder, any other folder of `.git`, a worktree outside the form: never without `--older-than` and a confirmation that names what is lost.

**A finding against mop counts** when it comes with a repository, built by Git commands or by a tool that exists, in which:

- a run removes files outside the forms of invariant 2, or files inside them whose content is nowhere else and is not of the list of names: **serious**, fixed and reviewed again;
- a run removes a ref without printing what undoes it, or the command printed does not bring it back: **serious**;
- a default run removes a ref whose commits no remaining ref holds, with its undo printed: **a defect**, fixed with its test, without another review round;
- a confirmation does not name something that is lost: **a defect**.

A state mop keeps although it could have removed it is not a finding. Nor is a plan edited by hand, nor a tool that writes its data under a name Git uses for its own files.

A review round ends when it brings no serious finding.

## Consequences

- No change to what mop removes: the forms above are the ones the scripts apply since the last fixes. What changes is the rule: a new place where work may sit is a finding only when a worktree holding it passes the form.
- The proof of a ref no longer needs to be complete to be safe to ship: a wrong one is undone with one command, as long as Git has not pruned: the undo is to be run when the report is read, not weeks later. That limit is accepted: mop creates nothing in the repository, so nothing holds the commits for it, and a ref removed on a wrong proof stays a defect, not a serious finding. The journal is printed once, on standard output, and the report repeats it: a run whose report is lost before it is read leaves the shas in the conversation only.
- The byte-for-byte copy of an ignored file stays in the form: it is a proof that the content exists elsewhere, made again before the removal, and the worktrees of tools copy `.env` files from the main one (measured: `plugins/sike/library/mop/references/findings.md`). Without it, almost no such worktree would go without a question.
- A worktree with one ignored file of its own, or one hidden edit, stays until `--older-than` says how old abandoned work is.
- To re-examine if Git comes to keep work in a new place of a worktree that `git status`, `git ls-files` and its trace do not show.
