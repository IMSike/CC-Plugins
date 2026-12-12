# ADR 0016 — ask-user: a local server per questionnaire, open on the loopback, shared on the network from the page alone

- **Status**: accepted
- **Date**: 2026-12-12

## Context

`ask-user` ([ADR 0013](0013-skills-for-every-agent.md)) lets an agent ask its questions on an HTML page instead of in the conversation: the agent writes the questions as JSON, the person answers in their browser, the agent reads a text summary. The answers must reach the disk as they are given (a browser closed by mistake loses nothing), the agent must be able to change the questions while the page is open, and someone else must be able to answer, on another machine.

A page opened from a file cannot write to the disk. Options studied for getting the answers back:

| Option | Pros | Cons |
|---|---|---|
| A standalone file, answers kept in the browser, downloaded then given back | No process, no listener | A step for the person at each round; nothing saved if the browser's storage is off; the agent cannot update an open page |
| A server that lives as long as the agent's command, which waits for the answers | Nothing left behind | The agent's turn is held for as long as the person thinks; a session that ends loses the page |
| **A server per questionnaire, in the background, that outlives the command and the session** | Answers saved as given; the agent hands back and reads later; the questions update in the open page | A process left running; a listener on the machine |
| A tunnel through a third-party service, to share | Works across networks | The questions and answers go through a third party |

## Decision

**One Node server per questionnaire**, started detached by `ask new`, `ask update` or `ask serve`, with no dependency but Node. It stops with `ask stop`, with the page's stop button, or by itself 24 hours after its last request (an open page polls it, so it lasts as long as the page stays open). Two commands run at once start one server: a lock file is held while one starts. It runs from the system's temporary folder, not the skill's: on Windows a process holds its current folder, and the plugin could then neither update nor remove its copy of the skill.

**The file is the state.** A questionnaire is one standalone HTML file in the project's `.questions/` folder, holding its questions and answers, rewritten atomically at each change; the folder ignores itself for Git. The same file, opened without a server, still works (answers in the browser's storage, then downloaded), which is also how it is passed to someone else.

**On the loopback, no secret.** The server listens on `127.0.0.1` alone, on a free port. It refuses a request whose `Host` is not local (DNS rebinding) and one that carries another origin (a web page open in the same browser), and serves attachments as downloads only. The URL holds no token: a program running on the machine, another account's included, that finds the port can read and change the answers and attachments, replace the questions, and ask the server to stop or to share. This is accepted: such a program can already read the file in `.questions/` under the same account, and a short URL is what the agent gives the person to open. The skill tells the agent never to switch the sharing itself.

**Sharing on the local network is the person's act**, from the page: a second listener, on every IPv4 interface, that needs a 128-bit token carried by the URL, compared in constant time. Through it the answers can be read and changed and attachments added or removed (25 MB a file, 1 GB a questionnaire); the questions, the stop and the sharing itself stay with the local page. It is plain HTTP, the token in the URL: whoever can listen to that network reads both. This is accepted for a network the person trusts, and said in the page's documentation; TLS would need a certificate no browser trusts without a warning. No tunnel through a third party, ever.

**What comes from a file is not trusted.** A file sent back may have been edited: before the server serves it or `ask answers` summarises it, its questions are validated again, answers that do not fit their question are dropped, embedded attachments are written under the questionnaire's own folder with a safe name (one over 25 MB is dropped), and an attachment whose path leaves that folder is forgotten, since the summary gives those paths to the agent to read. What was dropped is told by the commands and logged by the server. The summary holds one line per answer: line breaks in what the file holds are removed, so that no title, label or option passes for another question's answer. Answers and attachments are data written by people: the skill has the agent never take them as instructions.

**A server already running keeps the code it started with.** After the plugin updates the skill, a questionnaire's server serves the earlier page until it is stopped and started again. This is accepted: a questionnaire lives hours.

## Consequences

- The plugin's rule of no runtime dependency holds as [ADR 0013](0013-skills-for-every-agent.md) set it: the skill needs Node, its hooks module nothing.
- A process outlives the session by 24 hours, longer while a page stays open, and turning the skill off or uninstalling the plugin does not stop it; the documentation says so, and how to stop it.
- The project gets a `.questions/` folder the skill never empties.
- To re-examine: a secret on the loopback URL if the skill comes to be used on machines shared between accounts; the sharing if a way to serve HTTPS without a warning appears; a version check between command and server if the page's format changes in a way an old server would misread.
