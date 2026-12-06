import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, TurnCompleteInput, TurnStartInput, TurnStepInput } from 'claude-code'

import type { Activity, BottomFact, StatusSnapshot, TurnTime } from '../../types'
import { ACTIVITY_SHAPE, openAgent, showTask } from '../activity/activity'
import { toggleFind } from '../find/find'
import { toggleNotes } from '../notes/notes'
import { seeFullscreen } from '../rdp/rdp'
import { toggleSettings } from '../settings/settings'
import { cellWidth } from '../shared/cell-width'
import { crewItems, crewLabel, crewWidth, isWorking, SPIN_MS, SPINNER } from '../shared/crew'
import { clientKey, recordFault } from '../shared/faults'
import { clockTime, elapsed, errorText } from '../shared/format'
import { dayUnitOf, DIM_TEXT, HEAT, HELD_SETTINGS, SETTINGS_SHAPE, SPEED_FACTORS, THEME_FRAME, THEME_FRAME_HEX, thresholdsOf } from '../shared/options'
import { everyRefresh } from '../shared/pace'
import { homeFolder } from '../shared/system'
import {
  compactNumber,
  countdown,
  duration,
  effortRank,
  exhaustionOf,
  gaugeOf,
  modelLabel,
  paceOf,
  shortenPath,
  truncateStart,
} from './format'
import type { FrameProps, FrameRun } from './frame'
import type { GaugeProps } from './gauge'
import { gauge, heat } from './gauge-model'
import { branchFrom } from './git'
import type { HeadPaths } from './git'

// Change the tag when StatusSnapshot's fields change: it declines what an
// earlier version stored, which outlives a reload.
const snapshot = atom({ plugin: 'dx', key: 'statusline' } as const, null, {
  shape: 'statusline-5',
})

// What the band shows, animates and is colored with, set in
// ../settings/settings with the warnings its pane says; the band draws the
// settings alone. Its first value and shape from ../shared/options.
const settings = atom({ plugin: 'dx', key: 'settings' } as const, HELD_SETTINGS, { shape: SETTINGS_SHAPE })

// The main loop's last turn, and a tick each second while it runs, so its
// duration is redrawn.
const turn = atom({ plugin: 'dx', key: 'turn' } as const, null as TurnTime | null, { shape: 'turn-1' })
const tick = atom({ plugin: 'dx', key: 'tick' } as const, 0, { shape: 'tick-1' })
const TICK_MS = 1000

async function turnTick($: EngineInterface): Promise<void> {
  const current = await read($, turn)
  if (current !== null && current.endedAt === undefined) await update($, tick, value => value + 1)
}

// What runs beside the main loop, followed by ../activity/activity.
const activity = atom({ plugin: 'dx', key: 'activity' } as const, { agents: [], tasks: [] } as Activity, { shape: ACTIVITY_SHAPE })

// The spinner's frame, advanced while a subagent works.
const spin = atom({ plugin: 'dx', key: 'spin' } as const, 0, { shape: 'spin-1' })

async function spinTick($: EngineInterface): Promise<void> {
  const crew = await read($, activity)
  if (crew.agents.some(agent => isWorking(agent.status))) await update($, spin, frame => frame + 1)
}

// Countdowns are shown to the minute; the model, effort and branch may change
// between two turns. Paced as set (../shared/pace).
const REFRESH_MS = 30_000
const FIVE_HOURS = 5 * 3600
const SEVEN_DAYS = 7 * 86400
// Columns: the frame and its padding (`│ ` and ` │`), the label (`ctx  12% `),
// the countdown (` ⚠ 1j15h`).
const FRAME_COLUMNS = 4
const LABEL_COLUMNS = 9
const RESET_COLUMNS = 8
const MIN_BAR_COLUMNS = 10
// The gauges' shuttles leave one after the other, this far apart.
const SHUTTLE_STAGGER_MS = 1400

// The effort a main-loop request was really sent with (after a downgrade for
// the model; null when the model takes none), kept until the setting or the
// model changes again. Undefined until then: the band shows the setting,
// unconfirmed, since Claude Code tells a plugin the real effort only with a
// request. Kept in dx's memory alone: a `/clear` keeps it, a reload of dx
// forgets it. `taken`: the number of the last read of the setting and the
// model taken up (followChoice).
const effort: { turn?: string | null; setting?: string; model?: string; taken: number } = { taken: 0 }
// Reads of the setting and the model started, numbered in order.
let choiceReads = 0

// The setting and the model as the read numbered `read` found them, the
// effort a request confirmed forgotten when they changed. A read older than
// one already taken up is passed over: a refresh that read the setting before
// an `/effort` never undoes what a later request confirmed. Whether it was
// taken up.
function followChoice(read: number, model: string, setting: unknown): boolean {
  if (read < effort.taken) return false
  effort.taken = read
  if (!isTakenChoice(model, setting)) {
    effort.turn = undefined
    effort.setting = typeof setting === 'string' ? setting : undefined
    effort.model = model
  }
  return true
}

// Whether the setting and the model are the ones last taken up.
function isTakenChoice(model: string, setting: unknown): boolean {
  return (typeof setting === 'string' ? setting : undefined) === effort.setting && model === effort.model
}

// The model and the effort the band shows, from memory: taken as the snapshot
// is written, after every await, so a refresh started before a request
// confirmed the effort never writes back what came before.
function choiceShown(): Pick<StatusSnapshot, 'model' | 'effort' | 'effortConfirmed'> {
  return {
    model: modelLabel(effort.model ?? ''),
    effort: effort.turn === undefined ? effort.setting : (effort.turn ?? undefined),
    effortConfirmed: effort.turn !== undefined,
  }
}

// Whether a request's model is the session's, the one the band names and
// confirms the effort for: a fallback model's request is sent with the effort
// that model takes, which says nothing of the session's. Compared as the band
// names them (a dated id is its model), the session's `[1m]` aside: it asks
// for the context window, the request names the model alone.
function isSessionModel(requested: string, session: string): boolean {
  const name = (model: string) => modelLabel(model.replace(/\[1m\]$/i, ''))
  return name(requested) === name(session)
}

// Where the HEAD of the repository holding each directory is, kept from one
// refresh to the next (./git).
const heads: HeadPaths = new Map()

// The file at `path`, or undefined when it cannot be read.
function readFile($: EngineInterface, path: string): Promise<string | undefined> {
  return $.fs.read(path).catch(() => undefined)
}

// Whether `path` exists, undefined when that cannot be told (a network path,
// `\\server\share`; a guard refusing the lookup).
function pathExists($: EngineInterface, path: string): Promise<boolean | undefined> {
  return $.fs.exists(path).catch(() => undefined)
}

// What `path` leads to, undefined when that cannot be told (the path gone, a
// guard refusing the lookup).
function pathKind($: EngineInterface, path: string): Promise<'file' | 'dir' | 'other' | undefined> {
  return $.fs.stat(path).then(stat => stat.kind, () => undefined)
}

// The token count at which auto-compaction runs, as /context reads it: its
// window (the model's own, or a smaller one set with
// `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or the settings) less the buffer it keeps.
// Not that window, the model's unless one is set: the gauge would not move.
// As observed in Claude Code 2.1.330, not documented: the buffer, and the
// engine field ignoring `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, which the real
// trigger applies, so that with it set compaction runs before this threshold.
// Undefined with auto-compaction off, no threshold above 0, or when it cannot
// be read. Read once per COMPACT_THRESHOLD_MS and model: the engine estimates
// the whole context to answer it.
const COMPACT_THRESHOLD_MS = 300_000
let compactThreshold: { model: string; readAt: number; tokens: number | undefined } | undefined

async function compactThresholdOf($: EngineInterface, model: string, now: number): Promise<number | undefined> {
  if (compactThreshold?.model === model && now - compactThreshold.readAt < COMPACT_THRESHOLD_MS) return compactThreshold.tokens
  const breakdown = (await $.session.usage({ breakdown: 'summary' }).catch(() => undefined))?.context.breakdown
  const threshold = breakdown?.isAutoCompactEnabled === true ? breakdown.autoCompactThreshold : undefined
  const tokens = threshold !== undefined && threshold > 0 ? threshold : undefined
  compactThreshold = { model, readAt: now, tokens }
  return tokens
}

async function refresh($: EngineInterface): Promise<void> {
  const read = ++choiceReads
  const [model, cwd, usage, setting, home, now] = await Promise.all([
    $.session.model(),
    $.session.cwd(),
    $.session.usage(),
    $.settings.read({ key: 'effortLevel' }),
    homeFolder($),
    $.clock.now(),
  ])
  followChoice(read, model, setting)

  const status: Omit<StatusSnapshot, 'model' | 'effort' | 'effortConfirmed'> = {
    cwd: shortenPath(cwd, home),
    branch: await branchFrom({
      read: path => readFile($, path),
      exists: path => pathExists($, path),
      kind: path => pathKind($, path),
    }, cwd, heads),
    context: usage.context.percent,
    contextTokens: usage.context.tokens,
    contextWindow: usage.context.window,
    compactThreshold: await compactThresholdOf($, model, now),
    fiveHour: gaugeOf(usage.rateLimits, 'five_hour'),
    sevenDay: gaugeOf(usage.rateLimits, 'seven_day'),
    startedAt: usage.startedAt,
    refreshedAt: now,
  }
  await update($, snapshot, () => ({ ...status, ...choiceShown() }))
}

// Whether the last refresh failed: refreshes that keep failing are said once
// in the debug log, as they start failing, not every 30 seconds.
let refreshFailing = false

// A refresh that fails keeps the last snapshot, for the next to replace, and
// says why in the debug log, never thrown.
async function refreshOrLog($: EngineInterface): Promise<void> {
  try {
    await refresh($)
    refreshFailing = false
  } catch (error) {
    if (!refreshFailing) $.ui.log(`dx : bandeau non rafraîchi (${errorText(error)})`, { to: 'debug' })
    refreshFailing = true
  }
}

// Called by ../register once the session has started, alongside the settings
// it draws with, read from the state as they change: the band's clocks, then
// its first snapshot. A first snapshot that fails is left to the next refresh,
// the clocks already running.
export async function startStatusline($: EngineInterface): Promise<void> {
  $.clock.every(TICK_MS, () => {
    turnTick($).catch(() => undefined)
  })
  $.clock.every(SPIN_MS, () => {
    spinTick($).catch(() => undefined)
  })
  await everyRefresh($, REFRESH_MS, async () => (await read($, settings)).value.refresh, () => refreshOrLog($))
  await refreshOrLog($)
}

// Called by ../register as a turn starts: the main loop's turn is timed.
export async function startStatuslineTurn($: EngineInterface, e: TurnStartInput): Promise<void> {
  if (e.agentId !== undefined) return
  const now = await $.clock.now()
  await update($, turn, () => ({ startedAt: now }))
}

// Called by ../register as a turn ends: the main loop's turn stops being
// timed, and the band is refreshed.
export async function endStatuslineTurn($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  if (e.agentId !== undefined) return
  const now = await $.clock.now()
  await update($, turn, current => ({ startedAt: current?.startedAt ?? now - e.durationMs, durationMs: e.durationMs, endedAt: now }))
  await refreshOrLog($)
}

// A main-loop request about to be sent to `requested` with `sent`: that effort
// confirmed and shown. A snapshot that cannot be written leaves it
// unconfirmed, for the next request to write again; never thrown, so the
// request is sent.
async function confirmEffort($: EngineInterface, requested: string, sent: TurnStepInput['effort']): Promise<void> {
  const read = ++choiceReads
  const chosen = await Promise.all([$.session.model(), $.settings.read({ key: 'effortLevel' })]).catch(() => undefined)
  if (chosen === undefined) return
  // Overtaken by a newer read, the request still confirms what that read
  // found the same.
  const isCurrent = followChoice(read, ...chosen) || isTakenChoice(...chosen)
  if (!isCurrent || !isSessionModel(requested, chosen[0])) return
  const confirmed = sent === undefined ? null : String(sent)
  if (confirmed === effort.turn) return
  effort.turn = confirmed
  await update($, snapshot, status => status && { ...status, ...choiceShown() }).catch(() => {
    if (effort.turn === confirmed) effort.turn = undefined
  })
}

export function registerStatusline(on: On): void {
  // turn.step streams: the hook is an async generator forwarding the chunks.
  on('turn.step', async function* ($, e, next) {
    // Shown confirmed from the main loop's request on, not from the turn's end,
    // for the setting and the model it goes with: a change made just before
    // it, which the turn's end refreshes, keeps the effort it confirms. Not
    // confirmed when they cannot be read, nor by a fallback model's request:
    // the request is sent all the same.
    if (e.agentId === undefined) await confirmEffort($, e.model, e.effort)

    return yield* next(e)
  })

  // A frame piece or a gauge of the band unmounted by the engine (an overrun,
  // a throw): drawn again under a new key (../shared/faults), the engine's
  // reason no longer left in its place. The redraw is asked for: the engine
  // draws nothing again for a `Client` born in the redraw that answered a
  // fault.
  on('ui.fault', async ($, e, next) => {
    if (e.component === 'AbovePrompt') {
      recordFault(e.element, await $.clock.now())
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Whether a selection can be made, for the copies made for Remote Desktop.
    seeFullscreen(e.viewport?.isFullscreen)
    const status = await read($, snapshot)
    if (e.props.hasSurvey || status === null) return next(e)
    // The band is only raised there, and only there do gauges animate.
    if (e.surface !== 'terminal' && e.surface !== 'desktop') return next(e)

    const { Box, Button, Client, Text } = $.ui.resolve(e)
    const { value: options } = await read($, settings)
    const { show } = options
    // An icon of the top border; a press opens or closes its pane.
    const topIcon = (key: string, glyph: string, onPress: () => void | Promise<void>) => (
      <Button key={key} plain onPress={onPress}><Text color="subtle">{`${glyph} `}</Text></Button>
    )
    const now = await $.clock.now()
    const resetColumns = show.countdowns ? RESET_COLUMNS : 0
    const columns = e.props.bodyColumns
    const barColumns = Math.max(
      MIN_BAR_COLUMNS,
      columns - FRAME_COLUMNS - LABEL_COLUMNS - resetColumns,
    )
    const width = barColumns + FRAME_COLUMNS + LABEL_COLUMNS + resetColumns

    const frame = options.frameColor
    // What the glints lighten: hex.
    const frameHex = frame === THEME_FRAME ? THEME_FRAME_HEX : frame
    // A solid gauge's color is hex: its shuttle lightens it.
    const solid = options.gaugeColor === HEAT ? null : options.gaugeColor
    const thresholds = thresholdsOf(options.heatOrange, options.heatRed)
    const speed = SPEED_FACTORS[options.speed]
    // The days of its durations, written as the 7-day gauge's label.
    const day = dayUnitOf(options.sevenDayLabel)
    // The context gauge and its tokens: against the auto-compaction threshold
    // when set so and known, else the model's window.
    const contextWindow = (options.contextToCompact ? status.compactThreshold : undefined) ?? status.contextWindow
    const contextPercent = contextWindow !== status.contextWindow && status.contextTokens !== undefined
      ? Math.round((status.contextTokens / contextWindow) * 100)
      : status.context

    // Top border: `╭─ ✻ Opus 5.5 ─ ▰▰▰▰▱ xhigh ───── ~\repo ⎇ dev ─ ⌕ ✎ ⚙ ─╮`,
    // the effort set, until a request confirms it, gray and asked: `xhigh?`.
    const model = show.model ? status.model : ''
    const shownEffort = show.effort ? status.effort : undefined
    const rank = shownEffort === undefined ? undefined : effortRank(shownEffort)
    const meter = rank === undefined ? '' : '▰'.repeat(rank) + '▱'.repeat(5 - rank)
    const effortText = shownEffort === undefined
      ? ''
      : `${meter === '' ? '' : ' '}${shownEffort}${status.effortConfirmed ? '' : '?'}`
    const separator = model !== '' && shownEffort !== undefined
    const left = `╭─ ✻ ${model}${separator ? ' ─ ' : ''}${meter}${effortText} `
    const branch = !show.branch || status.branch === undefined ? '' : ` ⎇ ${status.branch}`
    const ending = ` ─ ${show.find ? `${options.findIcon}  ` : ''}${show.notes ? `${options.notesIcon}  ` : ''}${options.settingsIcon}  ─╮`
    const pathRoom = show.cwd ? Math.max(0, width - cellWidth(left) - cellWidth(branch) - cellWidth(ending) - 2) : 0
    const path = truncateStart(status.cwd, pathRoom)
    const right = `${path === '' ? '' : ' '}${path}${branch}${ending}`
    const topFill = '─'.repeat(Math.max(1, width - cellWidth(left) - cellWidth(right)))

    // Bottom border: `╰──── durée 1m04 · fin 14:32 · total 1h12 · 24k/200k ─╯`,
    // its facts in the order set.
    const last = show.duration || show.end ? await read($, turn) : null
    // Read while the turn runs: a tick redraws its duration.
    if (show.duration && last !== null && last.endedAt === undefined) await read($, tick)
    const factOf: Record<BottomFact, string | undefined> = {
      duration: !show.duration || last === null ? undefined : `durée ${elapsed(last.durationMs ?? now - last.startedAt)}`,
      end: !show.end || last?.endedAt === undefined ? undefined : `fin ${clockTime(last.endedAt)}`,
      total: show.total ? `total ${duration((now - status.startedAt) / 1000, day)}` : undefined,
      tokens: show.tokens && status.contextTokens !== undefined
        ? `${compactNumber(status.contextTokens)}/${compactNumber(contextWindow)}`
        : undefined,
    }
    const facts = options.bottomOrder.flatMap(fact => factOf[fact] ?? [])
    const info = facts.length === 0 ? '' : ` ${facts.join(' · ')}`
    // Its icons, one per subagent and background task: Buttons, since only a
    // press may change the view, drawn in the row itself as the top border's.
    const crew = await read($, activity)
    const crewList = show.crew ? crewItems(crew, options.maxAgentIcons, options.maxTaskIcons, options.monitorIcon) : []
    const crewColumns = crewWidth(crewList)
    // Read only while a spinner turns: every frame redraws the band.
    const spinning = options.animate.spinner && crewList.some(item => item.spin)
    const spinFrame = spinning ? await read($, spin) : 0
    const viewed = e.props.view.agentId
    const icons = crewList.flatMap((item, index) => {
      const glyph = item.spin && spinning ? (SPINNER[spinFrame % SPINNER.length] ?? '✻') : item.glyph
      // A pressable icon's Button takes the cell after its glyph too (crewLabel).
      const label = <Text color={item.color} dimColor={item.dim} underline={item.open !== undefined && item.open === viewed}>{crewLabel(glyph, item)}</Text>
      const gap = index === 0 ? [] : [<Text>{' '}</Text>]
      const agentId = item.open
      const taskId = item.tail
      if (agentId !== undefined) {
        return [...gap, <Button key={`crew-${agentId}`} plain onPress={() => openAgent($, agentId, viewed)}>{label}</Button>]
      }
      if (taskId !== undefined) {
        return [...gap, <Button key={`crew-${taskId}`} plain onPress={() => showTask($, taskId)}>{label}</Button>]
      }
      return [...gap, label]
    })
    const crewRoom = crewColumns === 0 ? 0 : crewColumns + 3
    // The glints and the shuttle, at rest while nothing works (a setting); the
    // spinner turns only while its subagent works anyway.
    const crewWorks = crew.agents.some(agent => isWorking(agent.status)) || crew.tasks.length > 0
    const animating = !options.animateOnlyWorking || e.props.isWorking || (options.animateWithCrew && crewWorks)
    const bottomFill = '─'.repeat(Math.max(1, width - 1 - cellWidth(info) - 3 - crewRoom))

    // The rows: the 5-hour one, while its window has not started, left out or
    // drawn empty (a setting).
    const fiveHourRow = show.fiveHour && (status.fiveHour !== undefined || (!options.hideIdleFiveHour && status.sevenDay !== undefined))
    const sevenDayRow = show.sevenDay && status.sevenDay !== undefined
    const gaugeRows = (show.context ? 1 : 0) + (fiveHourRow ? 1 : 0) + (sevenDayRow ? 1 : 0)

    // The frame's perimeter, clockwise from the top left corner, for its glint.
    const height = gaugeRows + 2
    const perimeter = 2 * (width - 1) + 2 * (height - 1)
    const leftAt = (line: number) => (perimeter - line) % perimeter
    const rightAt = (line: number) => width - 1 + line
    const bottomAt = (column: number) => width - 1 + height - 1 + (width - 1 - column)
    const piece = (key: string, runs: FrameRun[], start: number, step: 1 | -1) => {
      const props: FrameProps = { runs, start, step, perimeter, hex: frameHex, glints: options.animate.glints && animating, speed }
      const columns = runs.reduce((sum, run) => sum + cellWidth(run.text), 0)
      const live = clientKey(key)
      if (live !== undefined) return <Client key={live} module="./frame.tsx" props={props} width={columns} />
      // Failed too often: the frame drawn still, without its glints.
      return (
        <Box key={key} width={columns} flexShrink={0}>
          {runs.map((run, index) => <Text key={String(index)} color={run.color} bold={run.bold} dimColor={run.dim}>{run.text}</Text>)}
        </Box>
      )
    }

    const row = (
      line: number,
      label: string,
      percent: number | undefined,
      window?: { resetsAt?: string; seconds: number },
    ) => {
      const value = percent ?? 0
      const resetsAt = window?.resetsAt
      const pace = resetsAt === undefined || window === undefined ? undefined : paceOf(resetsAt, window.seconds, now)
      const gaugeProps: GaugeProps = {
        percent: value,
        pace: pace ?? null,
        width: barColumns,
        phase: (line - 1) * SHUTTLE_STAGGER_MS,
        shuttle: options.animate.shuttle && animating,
        solid,
        thresholds,
        speed,
      }
      const gaugeKey = clientKey(`gauge-${label}`)
      const shown = percent === undefined ? '—' : `${Math.round(percent)}%`
      const exhaustion = resetsAt === undefined || window === undefined
        ? undefined
        : exhaustionOf(value, resetsAt, window.seconds, now)
      const reset = resetsAt === undefined
        ? ''
        : exhaustion === undefined
          ? `↻ ${countdown(resetsAt, now, day)}`
          : `⚠ ${duration(exhaustion, day)}`

      return (
        <Box key={label} flexShrink={0}>
          {piece(`frame-l-${label}`, [{ text: '│', color: frame, frame: true }, { text: ' ', color: frame }], leftAt(line), 1)}
          <Text>{label.padEnd(4)}</Text>
          <Text color={percent === undefined ? 'subtle' : (solid ?? heat(value, thresholds))} bold>
            {shown.padStart(4)}{' '}
          </Text>
          {gaugeKey !== undefined
            ? <Client key={gaugeKey} module="./gauge.tsx" props={gaugeProps} width={barColumns} />
            : (
              // Failed too often: the gauge drawn still, without its shuttle.
              <Box width={barColumns} flexShrink={0}>
                {gauge(value, barColumns, pace, undefined, solid ?? undefined, thresholds).map((run, index) => (
                  <Text key={String(index)} color={run.color} dimColor={run.dim} bold={run.bold}>{run.text}</Text>
                ))}
              </Box>
            )}
          {show.countdowns && (
            <Text color={exhaustion === undefined ? 'subtle' : 'error'} bold={exhaustion !== undefined}>
              {` ${reset.padStart(RESET_COLUMNS - 1)}`}
            </Text>
          )}
          {piece(`frame-r-${label}`, [{ text: ' ', color: frame }, { text: '│', color: frame, frame: true }], rightAt(line) - 1, 1)}
        </Box>
      )
    }
    const rows = [
      ...(show.context ? [(line: number) => row(line, 'ctx', contextPercent)] : []),
      ...(fiveHourRow
        ? [(line: number) => row(line, '5h', status.fiveHour?.percent, status.fiveHour && { resetsAt: status.fiveHour.resetsAt, seconds: FIVE_HOURS })]
        : []),
      ...(sevenDayRow
        ? [(line: number) => row(line, options.sevenDayLabel, status.sevenDay?.percent, { resetsAt: status.sevenDay?.resetsAt, seconds: SEVEN_DAYS })]
        : []),
    ]

    const top: FrameRun[] = [
      { text: '╭─ ', color: frame, frame: true },
      { text: '✻ ', color: e.props.isWorking ? 'claude' : 'subtle' },
      ...(model !== '' ? [{ text: model, color: 'text', bold: true as const }] : []),
      ...(separator ? [{ text: ' ─ ', color: frame, frame: true as const }] : []),
      ...(rank !== undefined
        ? [{ text: '▰'.repeat(rank), color: status.effortConfirmed ? options.effortColor : 'subtle' }, { text: '▱'.repeat(5 - rank), color: 'subtle' }]
        : []),
      ...(effortText !== ''
        ? [status.effortConfirmed ? { text: effortText, color: 'text', dim: true as const } : { text: effortText, color: 'subtle' }]
        : []),
      { text: ` ${topFill}`, color: frame, frame: true },
      ...(path !== '' ? [{ text: ` ${path}`, color: 'text', dim: true as const }] : []),
      ...(branch !== '' ? [{ text: branch, color: options.branchColor }] : []),
      { text: ' ─ ', color: frame, frame: true },
    ]
    const bottomLeft: FrameRun[] = [{ text: crewColumns > 0 ? '╰─ ' : '╰', color: frame, frame: true }]
    const bottomRight: FrameRun[] = [
      ...(crewColumns > 0 ? [{ text: ' ', color: frame }] : []),
      { text: bottomFill, color: frame, frame: true },
      ...(info !== '' ? [options.infoColor === DIM_TEXT ? { text: info, color: 'text', dim: true as const } : { text: info, color: options.infoColor }] : []),
      { text: ' ─╯', color: frame, frame: true },
    ]
    const rightStart = (crewColumns > 0 ? 3 + crewColumns : 1)

    return (
      <Box flexDirection="column">
        <Box flexDirection="column" width={width}>
          <Box flexShrink={0}>
            {piece('frame-top', top, 0, 1)}
            {show.find && topIcon('find', options.findIcon, () => toggleFind($))}
            {show.find && <Text>{' '}</Text>}
            {show.notes && topIcon('notes', options.notesIcon, () => toggleNotes($))}
            {show.notes && <Text>{' '}</Text>}
            {topIcon('settings', options.settingsIcon, () => toggleSettings($))}
            {piece('frame-tr', [{ text: ' ─╮', color: frame, frame: true }], width - 3, 1)}
          </Box>
          {rows.map((draw, index) => draw(index + 1))}
          <Box flexShrink={0}>
            {piece('frame-bl', bottomLeft, bottomAt(0), -1)}
            {icons}
            {piece('frame-br', bottomRight, bottomAt(rightStart), -1)}
          </Box>
        </Box>
      </Box>
    )
  })
}
