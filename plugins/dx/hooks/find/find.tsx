import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, RenderChildren, SessionMessage, TurnCompleteInput } from 'claude-code'

import type { Search } from '../../types'
import { keepTaskTabs, paneTabs } from '../activity/activity'
import { linkedReply } from '../paths/paths'
import { errorText } from '../shared/format'
import { readMarkdown } from '../shared/markdown'
import { closeSearch, isPanelOpen, NO_SEARCH, onSearchLeft, PANEL, panelView, SEARCH_REV_SHAPE, SEARCH_SHAPE, showPanel, togglePanel } from '../shared/panes'
import { cutAt } from './cut'
import { highlight } from './marks'
import { compile, matchRanges } from './pattern'
import { sameMessage, visibleRows } from './transcript'

// The search (ADR 0010): a view of dx's panel (`/find`, the band's
// magnifier, the panel's tab) lists the occurrences of a pattern in the
// conversation and jumps to each one; while the panel shows it, the
// transcript shows them, every one in bold, the current one on a colored
// ground.

// The most occurrences the list keeps, the newest ones.
const MAX_HITS = 500
// The characters of a hit's message the list shows on each side of it.
const SNIPPET_CHARS = 30
// The most row ids `seen` keeps.
const SEEN_MAX = 2000
// The most texts the bold cache keeps.
const BOLDED_MAX = 2000

// How long a jump waits for the current message's drawing, the redraw it
// asked for, before scrolling to it again.
const DRAW_WAIT_MS = 1000

// Opened and left by ../shared/panes's showPanel, which declares both atoms
// too.
const search = atom({ plugin: 'dx', key: 'search' } as const, NO_SEARCH, { shape: SEARCH_SHAPE })
// Bumped as the rows read may change, so the hit list follows the
// conversation: at each turn's end and each `/compact` while the search is
// open, and as the search is shown.
const rev = atom({ plugin: 'dx', key: 'searchRev' } as const, 0, { shape: SEARCH_REV_SHAPE })

type Hit = {
  uuid: string
  role: 'user' | 'assistant'
  // Which occurrence of its message this is, from 0.
  nth: number
  // The message's whole text, as searched.
  text: string
  before: string
  match: string
  after: string
}

// What `$.session.messages({ last })` resolves to.
type Rows = SessionMessage[] | { deny: string }

// The ids the transcript drew AssistantMessage rows under, newest last: the
// row a stored message is drawn as (see sameMessage). A module variable: a
// reload empties it, and the rows drawn again refill it.
const seen = new Set<string>()

// The stored rows as last read, and the hits as last found, with what they
// were read for: a keystroke searches several times (the jump, each redraw of
// the panel), and the rows change only as a turn ends or a compaction swaps
// them, which bump `rev` while the search is open (a `/compact` heard at the
// command, one within a turn at its end), or as `/clear` or a resume starts
// another session.
type Cached<T> = { current?: { key: string; value: Promise<T> } }
// The hits, and whether older ones were left out past MAX_HITS.
type Found = { hits: Hit[]; isCapped: boolean }
const rowsRead: Cached<Rows> = {}
const hitsFound: Cached<Found> = {}

// The pattern last compiled: every row drawn while the search shows needs it.
let compiled: { key: string; value: ReturnType<typeof compile> } | undefined

// The texts last drawn with their occurrences marked, for the pattern of
// `key`: a jump redraws every row with only the current hit changed.
let bolded: { key: string; byText: Map<string, string> } = { key: '', byText: new Map() }

// Lets go of what the caches above hold, as the search leaves the panel: the
// panel closed, or showing another view. Shown again, the search reads the
// rows anew (`rev`).
function forgetCaches(): void {
  rowsRead.current = undefined
  hitsFound.current = undefined
  bolded = { key: '', byText: new Map() }
}

// The width of the panel docked beside the transcript, 0 when it is not
// docked, as last drawn: the transcript takes the rest of the screen. Kept
// here, not in `$.state`: a drawing measures it, and a reply is cut with it
// at the next jump only.
let dockColumns = 0

// Counts the jumps: one that a later jump started after has its scroll left
// to that one.
let jumps = 0

// Called as the current occurrence's line is drawn, for the jump waiting on it.
let onCurrentDrawn: (() => void) | undefined

// The id the transcript draws a stored message under, once seen drawn.
function drawnId(uuid: string): string {
  let drawn = uuid
  for (const id of seen) if (sameMessage(id, uuid)) drawn = id
  return drawn
}

const flat = (text: string) => text.replace(/\s+/g, ' ')

// What the hits depend on in `s`, as a key.
const patternKey = (s: Search) => `${s.caseSensitive} ${s.isRegex} ${s.allRoles} ${s.text}`

// `compile(s)`, kept while the pattern stays the same.
function pattern(s: Search): ReturnType<typeof compile> {
  const key = patternKey(s)
  if (compiled?.key !== key) compiled = { key, value: compile(s) }
  return compiled.value
}

// `text` with the occurrences of `re` marked (./marks).
function boldNow(text: string, re: RegExp): string {
  return highlight(text, matchRanges(text, re))
}

// `boldNow` for a message's whole text, kept while `s`'s pattern stays the
// same. The parts of the current occurrence's message change with each jump:
// they are marked each time, as kept they would fill the cache with texts
// drawn once.
function bold(text: string, s: Search, re: RegExp): string {
  const key = patternKey(s)
  if (bolded.key !== key) bolded = { key, byText: new Map() }
  let out = bolded.byText.get(text)
  if (out === undefined) {
    out = boldNow(text, re)
    if (bolded.byText.size >= BOLDED_MAX) bolded.byText.clear()
    bolded.byText.set(text, out)
  }
  return out
}

// The pattern of the search `s` and its current hit if in row `requestId`;
// nothing when nothing is marked: the panel closed, or showing another
// content.
function marking(s: Search, requestId: string): { re: RegExp; hit: Search['current'] } | undefined {
  if (!s.isOpen) return undefined
  const re = pattern(s)
  if (!(re instanceof RegExp)) return undefined
  return { re, hit: s.current && sameMessage(requestId, s.current.uuid) ? s.current : undefined }
}

const fieldKey = (s: Search) => `q-${s.seedRev}`

// Whether `a` and `b` are the same occurrence: the same message's same one.
const sameHit = (a: { uuid: string; nth: number }, b: { uuid: string; nth: number }) => a.uuid === b.uuid && a.nth === b.nth

// Where the current hit is in `hits`, -1 when it is not there.
const indexOf = (hits: Hit[], current: Search['current']) => (current ? hits.findIndex(hit => sameHit(hit, current)) : -1)

// The value `cache` holds for `key`, made anew for another key; one that fails is not kept.
function cached<T>(cache: Cached<T>, key: string, make: () => Promise<T>): Promise<T> {
  if (cache.current?.key !== key) cache.current = { key, value: make() }
  const { value } = cache.current
  return value.catch((error: unknown) => {
    if (cache.current?.value === value) cache.current = undefined
    throw error
  })
}

// The newest MAX_HITS occurrences of the pattern in the transcript, oldest first.
async function findHits($: EngineInterface, s: Search): Promise<Found> {
  const re = pattern(s)
  if (!(re instanceof RegExp)) return { hits: [], isCapped: false }
  const [sessionId, n, viewMode] = await Promise.all([$.session.id(), read($, rev), $.settings.read({ key: 'viewMode' })])
  const rowsKey = `${sessionId} ${n}`
  const isFocus = viewMode === 'focus'
  const key = `${rowsKey} ${isFocus} ${patternKey(s)}`
  return cached(hitsFound, key, async () => {
    // 4096, the most one read returns; naming `last` gives each row its uuid.
    const rows = await cached(rowsRead, rowsKey, () => $.session.messages({ last: 4096 }))
    // A read refused is said in the panel, as one that fails.
    if ('deny' in rows) throw new Error(rows.deny)
    return hitsIn(rows, re, s.allRoles, isFocus)
  })
}

function hitsIn(rows: SessionMessage[], re: RegExp, allRoles: boolean, isFocus: boolean): Found {
  const visible = visibleRows(rows, isFocus)
  // Walked from the newest, so the limit drops the oldest occurrences; one
  // past it tells that some were dropped.
  const hits: Hit[] = []
  for (let message = rows.length - 1; message >= 0 && hits.length <= MAX_HITS; message--) {
    const row = rows[message]
    // Every row a read naming `last` returns has its uuid: the test narrows it.
    if (row === undefined || !visible.has(message) || !row.uuid) continue
    if (!allRoles && row.role !== 'assistant') continue
    const ranges = matchRanges(row.text, re)
    const from = Math.max(0, ranges.length - (MAX_HITS + 1 - hits.length))
    for (let nth = ranges.length - 1; nth >= from; nth--) {
      const [at, end] = ranges[nth] ?? [0, 0]
      hits.push({
        uuid: row.uuid,
        role: row.role,
        nth,
        text: row.text,
        before: (at > SNIPPET_CHARS ? '…' : '') + flat(row.text.slice(Math.max(0, at - SNIPPET_CHARS), at)),
        match: flat(row.text.slice(at, end)),
        after: flat(row.text.slice(end, end + SNIPPET_CHARS)) + (end + SNIPPET_CHARS < row.text.length ? '…' : ''),
      })
    }
  }
  const isCapped = hits.length > MAX_HITS
  if (isCapped) hits.pop()
  return { hits: hits.reverse(), isCapped }
}

// Moves to a hit and scrolls the transcript to its message, leaving the
// keyboard where it is: on the field, a button or a hit. `pick` gets the hits
// and the current hit's index (undefined when there is none), and returns the
// index of the hit to move to; one out of range moves nowhere.
async function go($: EngineInterface, pick: (hits: Hit[], current: number | undefined) => number) {
  const jump = ++jumps
  const s = await read($, search)
  // A read that fails moves nowhere: the panel, drawn from the same read, says why.
  const { hits } = await findHits($, s).catch((): Found => ({ hits: [], isCapped: false }))
  // Picked from the stored current hit, so two quick presses move twice.
  const picked: { hit?: Hit } = {}
  const selected = await update($, search, old => {
    picked.hit = undefined
    // A later keystroke or toggle changed the pattern while this one searched:
    // its own move wins, this one writes nothing; nor does a jump the panel's
    // closing overtook.
    if (!old.isOpen || patternKey(old) !== patternKey(s)) return old
    if (hits.length === 0) return { ...old, current: undefined, lastScroll: undefined }
    const at = indexOf(hits, old.current)
    const hit = hits[pick(hits, at === -1 ? undefined : at)]
    if (!hit) return old
    picked.hit = hit
    return { ...old, current: { uuid: hit.uuid, nth: hit.nth, text: hit.text } }
  })
  const { hit } = picked
  if (!hit || jump !== jumps) return
  const to = { requestId: drawnId(hit.uuid) }
  let moved = await scroll($, to)
  // A message drawn outside the viewport keeps the rows it was last laid out
  // at, and a scroll tells only the messages at the viewport's edges (as the
  // types say of `onScreen`): the terminal was seen to redraw only those, so
  // one the jump lands in the middle of the screen keeps its old drawing.
  // Every one is redrawn now that it is on screen, the hit's reply cut again
  // even if it was shown whole before (`current`, written anew above).
  const drawn = currentDrawn($)
  $.ui.invalidate('ui.render')
  // Then scrolled to once more, drawn as the current one: its height has
  // changed, cut above the occurrence's line (see `ui.render`). A scroll
  // refused may have named a row not drawn yet, the redraw drawing it.
  await drawn
  if (jump !== jumps) return
  const again = { requestId: drawnId(hit.uuid) }
  if (moved.deny === undefined || again.requestId !== to.requestId) {
    const second = await scroll($, again)
    // Refused after a first one that moved the transcript: no refusal to say.
    if (moved.deny !== undefined || second.deny === undefined) moved = second
  }
  const lastScroll = moved.deny
  if (lastScroll !== selected.lastScroll) {
    await update($, search, old => (old.current && sameHit(old.current, hit) ? { ...old, lastScroll } : old))
  }
}

// `$.ui.scroll` to the middle of the window. A call that fails is read as a
// refusal, the hit selected all the same.
function scroll($: EngineInterface, to: { requestId: string }): Promise<{ deny?: string }> {
  return $.ui.scroll({ to, block: 'center' }).catch((error: unknown) => ({ deny: errorText(error) }))
}

// Resolves once the current hit's message is drawn, or after DRAW_WAIT_MS.
function currentDrawn($: EngineInterface): Promise<void> {
  return new Promise<void>(resolve => {
    onCurrentDrawn = resolve
    void $.clock.sleep(DRAW_WAIT_MS).then(resolve, resolve)
  })
}

// Tells the jump waiting on it that the current hit's message is drawn.
function currentIsDrawn(): void {
  onCurrentDrawn?.()
  onCurrentDrawn = undefined
}

// Typing starts from the newest occurrence; Enter and ↑ walk back in time,
// both ways wrapping around.
const newest = (hits: Hit[]) => hits.length - 1
const older = (hits: Hit[], current: number | undefined) => (current === undefined ? hits.length - 1 : (current - 1 + hits.length) % hits.length)
const newer = (hits: Hit[], current: number | undefined) => (current === undefined ? hits.length - 1 : (current + 1) % hits.length)

// A press on the band's magnifier, or `/find` alone: the search shown, on
// the pattern last typed, or the panel closed when it shows the search. The
// panel shown on it starts the search (../shared/panes's showPanel).
export async function toggleFind($: EngineInterface): Promise<void> {
  // The marks go with the panel (../shared/panes's closePanel), whose close
  // the `ui.close` hook below does not hear of.
  await togglePanel($, 'find')
}

// `/find` with `text` after it: the search shown, searching `text`, its
// newest occurrence jumped to.
async function runFind($: EngineInterface, text: string): Promise<void> {
  await update($, search, old => ({ ...old, text, current: undefined, lastScroll: undefined }))
  if (await showPanel($, 'find')) await go($, newest)
}

// Called by ../register as the session starts: registers `/find`.
export async function startFind($: EngineInterface): Promise<void> {
  await $.command.register({
    name: 'find',
    description: 'Rechercher un motif dans la conversation',
    argumentHint: '[motif]',
    // Showing the search or closing the panel need not wait for the turn's end.
    immediate: true,
  })
  // A panel that closed while no hook of dx listened (a reload) left `isOpen`
  // set, and the transcript marked: the engine's list says.
  if ((await read($, search)).isOpen && !(await isPanelOpen($))) await closeSearch($)
}

// Bumps `rev` while the search is open.
async function bumpOpen($: EngineInterface): Promise<void> {
  if ((await read($, search)).isOpen) await update($, rev, n => n + 1)
}

// Called by ../register as a turn ends: the rows are read again while the
// search is open. The main loop's turns only: a subagent's adds nothing to the
// transcript searched.
export async function endFindTurn($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  if (e.agentId === undefined) await bumpOpen($)
}

// The replies are drawn by one hook, here: the links the clickable paths make
// (`linkedReply`, the text itself when they make none) and the search's
// marks are written together, each occurrence found in the text as stored,
// then marked in the text with its links.
export function registerFind(on: On): void {
  // `/find` alone while the panel shows the search closes it: run again, it
  // toggles the search.
  on('command.run', { command: 'find' }, async ($, e) => {
    const text = e.args.trim()
    await (text ? runFind($, text) : toggleFind($))
    return {}
  })

  // The search's tab atop the panel (../activity's paneTabs): in front, it
  // does nothing.
  on('ui.message', { module: /press\.tsx$/, requestId: PANEL, element: 'pane-find' }, async $ => {
    if ((await panelView($)) !== 'find') await showPanel($, 'find')
    return {}
  })

  // What the search kept of the conversation goes as it leaves the panel,
  // closed or showing another view.
  onSearchLeft(forgetCaches)

  // The person closing the panel (its mark, Escape): every mark off the
  // transcript, the rows read let go of; the pattern stays for the next time.
  // A close of dx's own is closePanel's.
  on('ui.close', { id: PANEL }, async ($, e, next) => {
    const result = await next(e)
    await closeSearch($)
    return result
  })

  // A `/compact` swaps the stored rows: the next search reads them again,
  // while the search is open (shown, it reads them anyway). Heard at the
  // command, not at `session.compact`: Claude Code's built-in sec-default mod,
  // seated outermost where there are managed settings, sends that event on
  // past every plugin a person installs. A compaction within a turn is read at
  // the turn's end (endFindTurn).
  on('command.run', { command: 'compact' }, async ($, e, next) => {
    const result = await next(e)
    await bumpOpen($).catch(() => undefined)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANEL }, async ($, e, next) => {
    if ((await panelView($)) !== 'find') return next(e)
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const s = await read($, search)
    dockColumns = e.props.placement === 'inline' ? 0 : e.props.bodyColumns
    const re = pattern(s)
    // A failed read is said in the panel: a drawing that throws would drop it
    // without its `ui.close`, the marks left on.
    const found = await findHits($, s).catch(errorText)
    const { hits, isCapped } = typeof found === 'string' ? { hits: [], isCapped: false } : found
    const { tabs, rows: tabRows, actions: paneActions } = await paneTabs($, e, 'find', e.props.bodyColumns)
    // Nothing is awaited from here on: the tabs drawn replace the last ones.
    keepTaskTabs(paneActions)
    // The list takes what the tabs and six rows leave: the field, the two
    // rows of buttons, the status, a refused scroll, and one to spare.
    const room = Math.max(3, e.props.scroll.bodyRows - tabRows - 6)
    const current = indexOf(hits, s.current)
    // Centered on the current hit, else ending on the newest.
    const anchor = current === -1 ? hits.length - 1 : current
    const first = Math.max(0, Math.min(anchor - Math.floor(room / 2), hits.length - room))
    const shown = hits.slice(first, first + room)
    const status =
      re && !(re instanceof RegExp)
        ? `Expression invalide : ${re.error}`
        : typeof found === 'string'
          ? `Recherche impossible : ${found}`
          : !s.text
            ? 'Tapez un motif · Entrée : occurrence précédente · Échap : fermer'
            : hits.length === 0
              ? 'Aucune occurrence.'
              : `${current === -1 ? '–' : current + 1} / ${hits.length}${isCapped ? '+' : ''} · ` + (s.allRoles ? 'toute la conversation' : "réponses de l'agent")

    // Flipped from the stored value, not this drawing's: a second press
    // before the redraw flips it back.
    const toggle = (key: 'caseSensitive' | 'isRegex' | 'allRoles') => async () => {
      await update($, search, old => ({ ...old, [key]: !old[key], current: undefined, lastScroll: undefined }))
      await go($, newest)
    }

    return (
      <Box flexDirection="column">
        {tabs}
        <Input
          key={fieldKey(s)}
          label="⌕ "
          placeholder="motif"
          value={s.seed}
          submitLabel="précédente"
          autoFocus
          onInput={async value => {
            // The current hit goes with the pattern it was found for: a row
            // drawn before the jump below would look for it with the new one.
            await update($, search, old => ({ ...old, text: value, current: undefined, lastScroll: undefined }))
            await go($, newest)
          }}
          onSubmit={() => go($, older)}
        />
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="older" label="↑ Précédente" onPress={() => go($, older)} />
          <Button key="newer" label="↓ Suivante" onPress={() => go($, newer)} />
          <Button
            key="clear"
            label="✕ Effacer"
            onPress={async () => {
              const cleared = await update($, search, old => ({
                ...old,
                text: '',
                seed: '',
                seedRev: old.seedRev + 1,
                current: undefined,
                lastScroll: undefined,
              }))
              // The keyboard back in the field, drawn anew under another key; a
              // move refused or failed leaves it on the button.
              await $.ui.focus({ requestId: PANEL, key: fieldKey(cleared) }).catch(() => undefined)
            }}
          />
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="case" label={`${s.caseSensitive ? '☑' : '☐'} Majuscules exactes`} onPress={toggle('caseSensitive')} />
          <Button key="regex" label={`${s.isRegex ? '☑' : '☐'} Regex`} onPress={toggle('isRegex')} />
          <Button key="scope" label={s.allRoles ? 'Dans : toute la conversation' : "Dans : réponses de l'agent"} onPress={toggle('allRoles')} />
        </Box>
        <Text dimColor>{status}</Text>
        {s.lastScroll && <Text color="warning">Défilement refusé : {s.lastScroll}</Text>}
        {shown.map((hit, i) => {
          const index = first + i
          const isCurrent = index === current
          return (
            <Button key={`hit-${index}`} plain onPress={() => go($, all => indexOf(all, hit))}>
              <Text color={isCurrent ? 'warning' : undefined}>{isCurrent ? '▶ ' : '  '}</Text>
              {hit.role === 'user' && <Text dimColor>(vous) </Text>}
              <Text dimColor>{hit.before}</Text>
              {isCurrent ? (
                <Text bold backgroundColor="warning" color="inverseText">
                  {hit.match}
                </Text>
              ) : (
                <Text bold>{hit.match}</Text>
              )}
              <Text dimColor>{hit.after}</Text>
            </Button>
          )
        })}
      </Box>
    )
  })

  // Every reply's block: its paths made links (`linkedReply`), and, while the
  // panel shows the search, every occurrence marked, the current one on a colored ground.
  // Display only: the stored message is untouched.
  //
  // Markdown has no color, so the current reply is drawn in three parts
  // (./cut): the markdown above the occurrence's line, that line as Text
  // (raw, its markdown marks shown) with the occurrence highlighted, and the
  // markdown below it; `currentIn` finds the picked occurrence in the row's
  // text. The parts drawn here take the reply's indent under the engine's
  // bullet, two columns, read from the screen.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const s = await read($, search)
    seen.delete(e.requestId)
    seen.add(e.requestId)
    if (seen.size > SEEN_MAX) {
      const oldest = seen.values().next()
      if (oldest.done !== true) seen.delete(oldest.value)
    }
    const marks = marking(s, e.requestId)
    const drawn = (text: string) => (text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } }))
    if (!marks) return drawn(await linkedReply($, e.surface, e.props.text))
    const { re, hit } = marks
    const current = hit && currentIn(e.props.text, e.props.isSummary === true, hit, re)
    if (!hit || !current) {
      const linked = await linkedReply($, e.surface, e.props.text)
      // A summary row's text is the engine's, not the reply's.
      return drawn(e.props.isSummary ? linked : bold(linked, s, re))
    }
    const { source, target } = current

    const { Box, Button, Text, Markdown } = $.ui.resolve(e)
    // A scroll shows a message taller than the window from its top: of the
    // part above the line, only the end that fits a third of the screen is
    // drawn, so the line is on screen once the jump lands; a press on the
    // mark standing for the rest draws it whole. The transcript is as wide as
    // the screen less the pane docked beside it, its border and the reply's
    // indent; without a screen's size, nothing is cut.
    const screen = e.viewport
    const room =
      hit.isWhole === true || !screen
        ? undefined
        : { rows: Math.max(3, Math.floor(screen.rows / 3)), columns: Math.max(20, screen.columns - (dockColumns && dockColumns + 4) - 4) }
    const cut = cutAt(source, readMarkdown(source), target[0], target[1], room)
    const part = async (text: string) => boldNow(await linkedReply($, e.surface, text), re)
    const [above, below] = await Promise.all([cut.above ? part(cut.above) : '', cut.below ? part(cut.below) : ''])
    // The engine's own row draws the part above the line, with the reply's
    // bullet (lost when the occurrence is on the first line); a summary row
    // would add its summary mark, so that part is drawn as plain markdown.
    const first = !above ? undefined : e.props.isSummary ? (
      <Box paddingLeft={2}>
        <Markdown text={above} />
      </Box>
    ) : (
      await next({ ...e, props: { ...e.props, text: above } })
    )
    currentIsDrawn()
    return (
      <Box flexDirection="column">
        {cut.dropped > 0 && (
          <Box paddingLeft={2}>
            <Button
              key="find-show-whole"
              plain
              onPress={() => update($, search, old => (old.current && sameHit(old.current, hit) ? { ...old, current: { ...old.current, isWhole: true } } : old))}
            >
              <Text dimColor>{`⋯ ${cut.dropped} ligne${cut.dropped > 1 ? 's' : ''} au-dessus · `}</Text>
              <Text color="suggestion">[afficher]</Text>
            </Button>
          </Box>
        )}
        {first}
        <Box paddingLeft={2} marginTop={first ? 1 : 0}>
          {line(Text, cut.head, cut.match, cut.tail, re, cut.isCode)}
        </Box>
        {below && (
          <Box paddingLeft={2} marginTop={1}>
            <Markdown text={below} />
          </Box>
        )}
      </Box>
    )
  })

  // The person's own messages, searched with "Dans : toute la conversation".
  // They are drawn as plain text, so the whole message is redrawn as Text, as
  // the engine draws it (read from the screen): `> `, a row's gap above. The
  // current one is drawn from its stored text, the one its occurrence was
  // counted in, as a reply is.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const s = await read($, search)
    const marks = s.allRoles && e.props.origin.kind === 'composer' ? marking(s, e.requestId) : undefined
    if (!marks) return next(e)
    const { re, hit } = marks
    const text = hit ? hit.text : e.props.text
    const ranges = matchRanges(text, re)
    if (ranges.length === 0) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const target = hit ? ranges[hit.nth] : undefined
    const body = target
      ? line(Text, text.slice(0, target[0]), text.slice(target[0], target[1]), text.slice(target[1]), re, false)
      : line(Text, text, '', '', re, false)
    if (hit) currentIsDrawn()
    return (
      <Box flexDirection="row" marginTop={1}>
        <Text dimColor>{'> '}</Text>
        {body}
      </Box>
    )
  })
}

// The text a reply's row draws the current occurrence in, and where it is in
// it; undefined when the row does not hold it.
//
// - The row's text is the stored message's, or one block of it (a message of
//   several text blocks is drawn as as many rows), found once in it: the row
//   is cut there if the occurrence is in it.
// - The row's text is the message's with a part the transcript hides left
//   out, holding as many matches: the occurrence is the same-numbered one.
// - Else (a summary row; a hidden part holding matches): the row is drawn
//   from the stored text, the one the occurrence was counted in.
function currentIn(drawn: string, isSummary: boolean, hit: NonNullable<Search['current']>, re: RegExp): { source: string; target: readonly [number, number] } | undefined {
  const all = matchRanges(hit.text, re)
  const found = all[hit.nth]
  if (!found) return undefined
  if (drawn === hit.text) return { source: drawn, target: found }
  const offset = drawn ? hit.text.indexOf(drawn) : -1
  if (offset !== -1) {
    // A block found twice is not told from its twin: neither row is cut.
    if (hit.text.includes(drawn, offset + 1)) return undefined
    const isIn = found[0] >= offset && found[1] <= offset + drawn.length
    return isIn ? { source: drawn, target: [found[0] - offset, found[1] - offset] } : undefined
  }
  if (!isSummary) {
    const shown = matchRanges(drawn, re)
    const same = shown[hit.nth]
    if (shown.length === all.length && same !== undefined) return { source: drawn, target: same }
  }
  return { source: hit.text, target: found }
}

type TextElement = ReturnType<EngineInterface['ui']['resolve']>['Text']

// One Text: `head` and `tail` with their matches in bold, `match` (if any)
// on the theme's warning color.
function line(Text: TextElement, head: string, match: string, tail: string, re: RegExp, isCode: boolean) {
  const parts = (part: string, prefix: string): RenderChildren[] => {
    const nodes: RenderChildren[] = []
    let at = 0
    matchRanges(part, re).forEach(([a, b], i) => {
      nodes.push(
        part.slice(at, a),
        <Text key={`${prefix}${i}`} bold>
          {part.slice(a, b)}
        </Text>,
      )
      at = b
    })
    nodes.push(part.slice(at))
    return nodes
  }
  return (
    <Text dimColor={isCode}>
      {parts(head, 'h')}
      {match && (
        <Text backgroundColor="warning" color="inverseText" bold>
          {match}
        </Text>
      )}
      {parts(tail, 't')}
    </Text>
  )
}
