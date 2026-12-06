// Values the dx plugin keeps in `$.state` for the session.

export type Gauge = {
  // 0 to 100.
  percent: number
  // ISO 8601, when the window resets.
  resetsAt?: string
}

// What the status band draws, read from the engine at each refresh.
export type StatusSnapshot = {
  // As the band writes it: `Opus 5.5`.
  model: string
  // The effort the last main-loop request was sent with, else the one set;
  // absent when the model takes none.
  effort?: string
  // Whether a main-loop request confirmed the effort since dx started or the
  // setting or the model changed: until then, it is the one set.
  effortConfirmed: boolean
  // The working directory, the home directory written `~`.
  cwd: string
  // Git branch of the directory, or a short commit when detached.
  branch?: string
  // Context window used, in percent, and in tokens: absent before the first
  // response (and after a compaction, until the next one).
  context?: number
  contextTokens?: number
  // The model's context window, in tokens.
  contextWindow: number
  // The token count at which auto-compaction runs (its window, the model's or
  // a smaller one set, less its buffer); absent with auto-compaction off, no
  // threshold above 0, or not read.
  compactThreshold?: number
  fiveHour?: Gauge
  sevenDay?: Gauge
  // When the session began (`$.session.usage()`), in `$.clock.now()` milliseconds.
  startedAt: number
  // `$.clock.now()` at the refresh: makes each refresh a new value, so the
  // countdowns are redrawn even when nothing else changed.
  refreshedAt: number
}

// An agent CLI found running in a background task.
export type CliAgent = 'claude' | 'cursor'

// A background shell or monitor, followed by its id.
export type Task = {
  id: string
  kind: 'shell' | 'monitor'
  // The command it runs: shown on its tab and in its terminal, and matched to
  // find its process; empty while unknown (a `!` command in the foreground).
  command: string
  // A `!` command still in the foreground: its command known once it ends or
  // is moved to the background, its end once its output file is gone.
  isForeground?: true
  // When the call that started it returned, in `$.clock.now()` milliseconds:
  // its terminal tells how long it has been running.
  startedAt: number
  // Its shell's process, once found.
  pid?: number
  // The agent CLI found running under it.
  agent?: CliAgent
  // The file its output is written to, once known.
  output?: string
  // That file's size when last read for the line written as the task ends.
  size?: number
  // The session it started in, when read: its output stays in that session's
  // folder after a `/clear`.
  session?: string
  // Index of the next check in the schedule, and when it is due
  // (`$.clock.now()` milliseconds).
  step: number
  dueAt: number
}

// What runs beside the main loop, shown on the band's bottom border.
export type Activity = {
  agents: { id: string; type: string; status: string }[]
  tasks: Task[]
}

// The task shown in dx's terminal pane: its command, how long it has run, its
// session and output file as the task has them, the last lines of its output;
// `lines` null while its file is not found, `isFolderMissing` true when the
// temporary folder Claude Code writes it under is not found, or cannot be
// read, either.
export type TaskView = {
  id: string
  command: string
  // When the task started, and `$.clock.now()` when the pane last counted
  // from it: a new value each time the duration drawn changes, so the pane is
  // redrawn. Counted no more once the task has ended (`hasEnded`).
  startedAt: number
  countedAt: number
  hasEnded?: boolean
  session?: string
  output?: string
  lines: string[] | null
  isFolderMissing?: boolean
}

// The main loop's last turn: running while it has no end.
export type TurnTime = {
  // `$.clock.now()` milliseconds.
  startedAt: number
  // Once it ends: its duration as the engine measured it, and when.
  durationMs?: number
  endedAt?: number
}

// What the settings pane lets the person change, kept in `$.store`.
export type BandSettings = {
  show: {
    model: boolean
    effort: boolean
    cwd: boolean
    branch: boolean
    context: boolean
    fiveHour: boolean
    sevenDay: boolean
    countdowns: boolean
    duration: boolean
    end: boolean
    total: boolean
    tokens: boolean
    crew: boolean
    // The top border's icons that show the search and the notes in the panel.
    find: boolean
    notes: boolean
  }
  animate: { glints: boolean; shuttle: boolean; spinner: boolean }
  // `warning` (the theme's) or `#rrggbb`; the glints lighten its hex.
  frameColor: string
  // A theme key or `#rrggbb`: the effort meter, the branch.
  effortColor: string
  branchColor: string
  // `heat` for the heat gradient, or `#rrggbb` for the gauges in one color.
  gaugeColor: string
  // `text` (dim), or `#rrggbb`: the facts of the bottom border.
  infoColor: string
  // Where the heat gradient turns orange, then red, in percent.
  heatOrange: number
  heatRed: number
  // The glints' and the shuttle's pace.
  speed: 'slow' | 'normal' | 'fast'
  // How often the activity (3 s) and the band (30 s) refresh: twice as
  // seldom, as set, or twice as often.
  refresh: 'slow' | 'normal' | 'fast'
  // The facts of the bottom border, in their order.
  bottomOrder: BottomFact[]
  // Icons of subagents, and of background tasks, in the bottom border before
  // a count stands for the rest of a kind.
  maxAgentIcons: number
  maxTaskIcons: number
  // The glyphs of the search, notes and settings icons, and of a monitor's.
  findIcon: string
  notesIcon: string
  settingsIcon: string
  monitorIcon: string
  // The notes tab a pane opens on, unless the last one shown is taken up again.
  notesTab: NoteTab
  resumeNotesTab: boolean
  // Other sessions' notes listed under the session tab.
  notesOthers: number
  // A note's selection copied as soon as it is made: the button up, ctrl+a.
  copyOnSelect: boolean
  // Leave out the 5-hour row while its window has not started.
  hideIdleFiveHour: boolean
  // The context gauge and its tokens against the auto-compaction threshold,
  // not the model's.
  contextToCompact: boolean
  // The glints and the shuttle run only while Claude works; with
  // `animateWithCrew`, also while a subagent works or a background task runs.
  animateOnlyWorking: boolean
  animateWithCrew: boolean
  // The 7-day gauge's label: `7j` (jours, the default) or `7d` (days). It sets
  // the letter of days in the band's durations too: `1j15h` or `1d15h`.
  sevenDayLabel: '7j' | '7d'
  // The clipboard written again after each copy dx sees, for a paste into a
  // Remote Desktop session (on Windows; ADR 0008).
  rdpClipboard: boolean
  // The paths of Claude's replies made links herdr's `imsike.links` plugin
  // opens on a ctrl+click (inside herdr, on Windows; ADR 0009).
  clickablePaths: boolean
}

// What the clickable paths need, as the session found it inside herdr
// (ADR 0009): herdr's `imsike.links` plugin, looked for as the session
// starts (`checking` until known, `failed` when none of herdr's lists
// came, `unchecked` when the system's folder herdr is run from is not
// known),
// whether Claude Code draws links as hyperlinks (`FORCE_HYPERLINK=1`),
// and whether `FORCE_HYPERLINK` itself turns them off (`0`, `false`…).
export type PathsFound = { plugin: 'checking' | 'listed' | 'missing' | 'failed' | 'unchecked'; hyperlinks: boolean; isForcedOff: boolean }

// The search: what its view of the panel draws and the transcript's marks follow.
export type Search = {
  // Whether the panel shows the search: the transcript is marked while it
  // does.
  isOpen: boolean
  // The pattern as typed.
  text: string
  // The text handed to the field when drawn: set only from outside (`/find`,
  // the clear button), never by typing.
  seed: string
  // Bumped with `seed`: the field is drawn anew under another key, so it
  // takes the seed even when it equals the previous one.
  seedRev: number
  caseSensitive: boolean
  isRegex: boolean
  // The person's messages searched too, not only the agent's replies.
  allRoles: boolean
  // The current hit: its stored message, which of the message's occurrences
  // it is (from 0), and the message's whole text, the one it was counted in.
  // `isWhole`: its reply is drawn whole, the person having asked for the part
  // cut above the occurrence's line; a jump writes the hit anew, without it.
  current?: { uuid: string; nth: number; text: string; isWhole?: boolean }
  // Why the last jump could not scroll the transcript, shown in the panel.
  lastScroll?: string
}

// The settings pane's tab: the band's looks, or what dx does.
export type SettingsTab = 'appearance' | 'functions'

// What dx's side panel shows.
export type PanelView = 'find' | 'notes' | 'settings' | 'task'

export type BottomFact = 'duration' | 'end' | 'total' | 'tokens'

// A note of the notes pane, kept in `$.store`.
export type Note = { text: string; updatedAt: number }

export type NoteTab = 'global' | 'project' | 'session'

// The notes, loaded from `$.store` when the session starts, and again when
// their pane is shown, a tab chosen, a note written or a prompt sent while
// they are not loaded, or loaded for another session id (after a `/clear`).
export type Notes = {
  global: Note | null
  project: Note | null
  // Every session's note, by session id.
  sessions: Record<string, Note>
  // The project's root and the session whose note is this one's: the store
  // keys of their notes; `id`, the engine's session id, which a `/clear` changes.
  root: string
  session: string
  id: string
}

// The notes pane's tab, and the other session whose note it shows, if any.
export type NotesView = { tab: NoteTab; other?: string }

// A note not saved: its store key, null when it could not be known (the
// notes not loaded, the project's root unknown), and why.
export type NotesUnsaved = { key: string | null; reason: string }

// What a note's editor selected, by its store key: Couper and Copier copy it.
export type NotesSelection = { key: string; text: string }

// A paste read from the system clipboard for the note under `key`, given to
// its editor: `seq` tells it from the one before, `text` is what goes in.
export type NotesPaste = { key: string; seq: number; text: string }

// Why the settings could not be read, the session having never read them:
// the defaults shown, or a change not applied (`isChangeRefused`). With
// `isSessionShown`, the settings shown are not the defaults but those the
// state held as dx's code was loaded anew: shown before as this session's
// own, read from the store or changed by it.
export type SettingsUnreadable = { reason: string; isChangeRefused: boolean; isSessionShown: boolean }

// The settings the session holds, and the warnings their pane says with them:
// why they were not saved (`unsaved`), null once a save succeeds (a change or
// the `⚙` icon); why they could not be read, the session having never read
// them, and what followed (`unreadable`), null once a read of the store
// succeeds.
export type HeldSettings = { value: BandSettings; unsaved: string | null; unreadable: SettingsUnreadable | null }

declare module 'claude-code' {
  interface PluginState {
    dx: {
      statusline: Shaped<StatusSnapshot | null>
      activity: Shaped<Activity>
      taskView: Shaped<TaskView | null>
      // The subagents' spinner frame, advanced while one works.
      spin: Shaped<number>
      turn: Shaped<TurnTime | null>
      // Counted up each second while the turn runs, so its duration is redrawn.
      tick: Shaped<number>
      // The search: its pattern and options, and its current hit.
      search: Shaped<Search>
      // Bumped as the rows the search reads may change, so its hit list
      // follows the conversation: at each turn's end and each `/compact`
      // while it is open, and as the panel opens for it.
      searchRev: Shaped<number>
      // Written whole, so its warnings never disagree with its settings.
      settings: Shaped<HeldSettings>
      // The hex field of the settings whose text is no color, by the key of
      // its colors, shown in their pane; null once its text changes, a color
      // is applied for it, the pane is shown anew or turned to its other tab,
      // or dx starts again.
      settingsBadHex: Shaped<string | null>
      // Why Claude Code's configuration folder did not open, said in the settings
      // pane; null once it opens, the pane is shown anew or dx starts again.
      settingsOpenFailure: Shaped<string | null>
      // The settings pane's tab in front, the last one shown.
      settingsTab: Shaped<SettingsTab>
      notes: Shaped<Notes | null>
      // Why the notes could not be loaded, shown in their pane; null once loaded.
      notesError: Shaped<string | null>
      notesView: Shaped<NotesView>
      // The note the notes pane shows, as the store last held it: key, time,
      // and the longest it may grow to.
      notesSeen: Shaped<string | null>
      // Why the last save of a note failed (the notes not loaded to keep it
      // among the reasons), or an edit was refused, and which note; null once
      // that note saves.
      notesUnsaved: Shaped<NotesUnsaved | null>
      // The last paste read for a note, given to each editor of that note
      // drawn (one opened since too) until an editor posts it taken; null
      // then.
      notesPaste: Shaped<NotesPaste | null>
      // What the note's editor selected, null once dropped.
      notesSelection: Shaped<NotesSelection | null>
      // The first of the other sessions' notes listed, the list scrolled.
      notesOthersAt: Shaped<number>
      panel: Shaped<PanelView>
      // What the clickable paths need, said in the settings pane; null outside
      // herdr or off Windows.
      paths: Shaped<PathsFound | null>
    }
  }
}
