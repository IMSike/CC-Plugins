# ADR 0010 — Searching the transcript: a view of dx's panel listing the hits, the replies redrawn while it shows

- **Status**: accepted
- **Date**: 2026-11-28

## Context

A long conversation is hard to search by eye, and in fullscreen the transcript is virtualized: rows off screen are not drawn, so a terminal's own search cannot reach them. The function-hook API offers what a search needs, piece by piece:

- `$.session.messages()` reads the stored conversation (the newest 4,096 rows; their `uuid` only on a read that names `last` or `after`);
- `$.ui.scroll({ to: { requestId } })` brings a transcript row into view, but only while it answers the person's own input (a keystroke, a press); a row taller than the window shows its top, whatever `block` asks, as the API says, and, observed in Claude Code 2.1.331, no point inside a row can be scrolled to (`{ key }` is refused in the transcript: "no element of its own is drawn under that key");
- `ui.render` on `AssistantMessage` and `UserMessage` lets a plugin rewrite the text the engine draws, or draw the row itself, the stored message untouched;
- `Markdown` takes no color (its only style prop is `dimColor`); a `Text` takes one, but draws no Markdown.

Two things the API does not say:

- **Which row draws which message.** A message of several content blocks (thinking, then text) is drawn as several rows; their `requestId`s keep the stored `uuid`'s first 24 characters (`8-4-4-4-`) and end otherwise. Observed in Claude Code 2.1.331, not documented.
- **What the focus view shows.** With the `viewMode` setting `focus`, a turn shows the person's message and the reply's last text alone; the text written between tool calls is not drawn. Read from the screen and checked against a session's stored rows, not documented; nor is the `viewMode` setting itself and its `focus` value, observed in Claude Code 2.1.331.

Options studied:

| Option | Pros | Cons |
|---|---|---|
| A list of hits only, no jump | Simple, documented API alone | The reply still has to be found by eye |
| Jump to the message, nothing marked | Documented API alone | The occurrence still has to be found in a long reply |
| Occurrences in bold (Markdown rewrite) | The engine's own drawing | Bold is easy to miss; nothing tells the current one |
| **Bold everywhere, the current occurrence's line drawn as a `Text` on a colored ground** | The current occurrence is seen at once | That line shows its Markdown marks raw; the reply drawn in three parts |

Where it lives was studied too:

| Option | Pros | Cons |
|---|---|---|
| A separate plugin, `find`, dx's band running its command | Installed on its own | A second reading of Markdown beside the one dx's clickable paths have, each with its own faults; two plugins rewriting the same replies, in an order neither sets; the band's button depends on finding the other plugin's command, and on a queued `$.command.run` |
| **A feature of dx** | One reading of Markdown, one hook drawing the replies, links then marks; the search is a view of dx's panel, with its tab, and the band shows it itself | The search comes and goes with dx |

A first version was the separate plugin. Its marks were written by rules of its own, corrected review after review without ever being done: the faults came from reading Markdown a second time, by hand, and from marking wherever no rule forbade it.

## Decision

A feature of dx, with one command, `/find [pattern]`, which shows the search in dx's side panel: a view of it (`Recherche`, the first of its tabs, before the notes and the settings) holding a field, buttons and the list of hits, the newest selected when a pattern is given. The magnifier of dx's band shows the same view, or closes the panel when it shows it, at once: no command is run. Shown, the search asks for the keyboard and for Escape to close the panel, which an open alone asks: the panel is opened anew then, and once more as it leaves the search for another view. Showing it is what starts the search, whichever way it is shown, a tab pressed on a surface that draws buttons included.

- **What is searched is what is drawn**: Claude's replies (and, with **Dans : toute la conversation**, the person's own messages), in the newest 4,096 rows; in the focus view (`viewMode` read through `$.settings.read`), only the rows that view draws, by the rule above. Tool calls and their output are not searched.
- **A jump** scrolls the transcript to the hit's message (`block: 'center'`), redraws every row (`$.ui.invalidate('ui.render')`: a scroll tells only the messages at the viewport's edges, as the API says of `onScreen`, and the terminal was seen to redraw only those) and, once the hit's reply is drawn (at most a second), scrolls again, its height having changed. The keyboard stays where it was (field, button or hit). A scroll the engine refuses is said in the pane.
- **While the panel shows the search**, the occurrences in the replies are drawn bold: the text handed to the engine is rewritten as Markdown, by the rule below. The reply holding the current occurrence is drawn in three parts: the Markdown before the occurrence's line through the engine's own row, that line as a `Text`, dim when it is code, with the occurrence on the theme's `warning` ground, and the Markdown after it. Each part is drawn alone, out of what held it: a code block cut there is closed and opened again, and lines indented under a list item left above are moved back to the left edge, so that code stays code and text stays text. A message of several text blocks, drawn as as many rows, is cut in the row holding the occurrence, and a reply drawn with a part hidden is cut in what it draws. A summary row, or a reply whose hidden part holds occurrences, is drawn from the stored text while it holds the current occurrence, so that the occurrence drawn is the one picked; other summary rows are drawn as the engine draws them.
- **A reply taller than the window is cut**, since a scroll shows its top: of the part before the occurrence's line only the end that fits a third of the screen is drawn (the transcript reckoned as wide as the screen less the pane docked beside it, from the pane's `bodyColumns` and `placement`), a code block it starts in reopened, so the line is on screen once the jump lands. A dim `⋯ N lignes au-dessus · [afficher]` stands for the rest; a press on it draws the reply whole until the next jump. Cutting only for the time of the jump, then drawing the reply whole again, was tried: the reply flickers and the scroll still lands on its top.
- **A row is matched to its message** by its `requestId`: equal to the stored `uuid`, or of the same length and sharing its first 24 characters.
- **Closing the panel** (its close mark, Escape, `/find` alone while it shows the search, the band's magnifier) takes every mark off; the pattern stays for the next `/find`. Another view of the panel shown (the notes, the settings, a terminal) takes them off too, until the search is shown again. `/find` is registered as `immediate`, so that typed it runs mid-turn.
- **One hook draws the replies.** The links of the clickable paths ([ADR 0009](0009-clickable-paths.md)) and the marks are written by the same `AssistantMessage` hook: each occurrence is placed in the text as stored, the links are made, then the marks are written in the text with its links (a link's target is never marked). The events the engine takes once per plugin when registered without a matcher (`session.start`, `turn.start`, `turn.complete`) are registered by dx's module, which calls each feature.

### What is marked

One rule: **an occurrence is marked only where the marks are sure to be drawn as emphasis, and nothing else of the reply to be drawn otherwise; anywhere else it is left as written.** An occurrence left unmarked is still found, listed, jumped to, and colored when it is the current one. The reply is read by the reader the clickable paths use (`shared/markdown`), which tells plain text from code, links, HTML and marks. An occurrence is marked when:

- it is plain text on one line, holds a letter or a digit, and none of the signs Markdown reads (`*`, a `_` other than between two letters, `~`, a backtick, brackets, `<`, `>`, a backslash, `&`, a table's `|`), in no word Claude Code makes a link of (a URL, `www.`, an e-mail address, a GitHub issue written `owner/repo#12`);
- each of its ends is at a blank, or against punctuation Markdown reads nothing in, or between two letters in a paragraph holding no `*`; an end anywhere else is moved out to the end of its word (`MAX` in `MAX_HITS` marks the word);
- in a link's text, it is marked there when that text is plain, else the link is marked whole;
- in text already bold or italic, it takes the other emphasis, written with `_` (`**a _foo_**`, `*a __foo__*`), from a word's end to a word's end.

Nothing is marked in a reply Claude Code does not draw whole (past 100,000 characters or 1,000 lines) or that the reader gives up (nested more than 100 deep), nor in the paragraphs where Claude Code was seen to read Markdown otherwise than CommonMark does, in 2.1.332 (none of it documented):

- a reply with no sign of Markdown at all is drawn as written, unread: the marks there have the whole of it read, so it is marked only when nothing in it (an escape, an entity, a tag, a line's indentation) would then be drawn otherwise;
- before emphasis is read, a link, a tag (`<` to the next `>`) and a backtick to the next backtick, across lines, are set aside: a stray backtick or `<` changes what the `*` around pair with;
- a `*` that opens or closes no emphasis, or three in a row at both ends of a bold text (`***a* … *b***`), changes how the `*` after it pair;
- an HTML block, and a line continuing a list item or a block quote without their mark, end elsewhere than in CommonMark;
- a line holding only a tab is not blank; a tab after a list item's mark makes its text code;
- in a list item, the space before a number followed by `.` or `)` is drawn unbreakable (`see 2. foo`): no mark at, in or beside that number.

### How the rule is checked

By Claude Code's own drawing, not by reading its rules: the Markdown renderer of the installed Claude Code (2.1.332) is run, on the maintainer's machine alone, on each reply with and without the marks, and the two drawings are compared cell by cell: the same characters, the same looks, emphasis added on occurrences alone. The cut is checked the same way: what is drawn as code in the whole reply is what is drawn as code in its parts. Nothing of Claude Code is copied into the repository, and no conversation leaves the machine.

- generated replies (words and Markdown signs mixed at random, a dozen runs of 40,000 to 60,000 each): none drawn otherwise once marked;
- 2,802 real replies of the maintainer's sessions, 15,750 searches, 351,578 occurrences: 83.3 % marked, none drawn otherwise, no part of a cut reply changing between code and text.

The cases met on the way are kept as tests, with what the renderer drew of each; a test without the renderer checks, on generated replies, that the marks are pairs of signs put around occurrences and nothing else.

## Consequences

- Everything is drawing: the stored conversation, and what the model reads back, are unchanged.
- The search comes with dx and needs Claude Code 2.1.332, the version its marks were checked against; it shares dx's one panel with the notes, the settings and the terminals, so that only one of them shows at a time, and the band's magnifier is drawn unless the **Loupe de recherche** setting is off.
- An occurrence is left unmarked wherever the rule is not sure of the drawing: in code, in a link's target, in a paragraph Claude Code may read otherwise (above). It is found and reached all the same.
- In a paragraph holding a `*`, an occurrence that cuts a word is marked with the whole word.
- The cut's known faults, met in generated replies only, in none of the real ones: cut inside an HTML block, or after a line continuing a list item without its mark, a part may draw indented lines as code; a part left with no sign of Markdown is drawn as written, its indented code not dim.
- The rule's exceptions are Claude Code 2.1.332's behavior: a later version may draw otherwise, which only a new run of the check tells. To be run again when the required version changes.
- The current occurrence's line shows its Markdown marks raw (`**`, `` ` ``; a list's bullet is lost when it is the item's first line); in a reply taller than the window, the part above the current occurrence is hidden until `[afficher]` is pressed, and a line wrapped more than reckoned may still push the occurrence below the screen.
- The id rule and the focus-view rule are the engine's behavior, not its promise: if Claude Code changes them, a hit may be reached without being marked, or listed without being on screen. Whether switching the view during a session changes `viewMode` at once is not confirmed.
- Past 4,096 rows the oldest messages are not searched; at most 500 hits are listed, the newest (`500+`).
- In **toute la conversation**, rows stored as the person's that they did not type (a skill's text, an image's caption, a notification) are searched too, but not marked: only what the person typed is redrawn.
- To be reassessed if the API gives each transcript row its stored message, says what a view draws, scrolls to a point inside a row, or offers a search of its own.
