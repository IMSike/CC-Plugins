import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { PanelView, Search } from '../../types'

// dx's side panel: one pane, whose content is the search, the notes, the
// settings or a background task's terminal. Going from one to another redraws
// it in place, with no close, so nothing flickers and the surface draws no
// tabs of its own: the row of tabs atop it (activity's paneTabs) leads
// around.

export const PANEL = 'dx-panel'
const PANE_COLUMNS = 80
// What the panel shows, read by each content's render hook.
const panel = atom({ plugin: 'dx', key: 'panel' } as const, 'notes' as PanelView, { shape: 'panel-1' })

// The panel's name, drawn only while another plugin's pane is open beside it:
// one for every content, so that switching retitles nothing.
const TITLE = 'dx'
// The contents' names, on the tabs atop the panel.
export const TITLES: Record<Exclude<PanelView, 'task'>, string> = { find: 'Recherche', notes: 'Notes', settings: 'Réglages' }

// Whether the panel is open, as the engine's list says; a list that fails
// says no.
export async function isPanelOpen($: EngineInterface): Promise<boolean> {
  const panes = await $.ui.panes().catch(() => [])
  return panes.some(pane => pane.id === PANEL)
}

// Closes the panel, whatever it shows. The engine runs no hook of a plugin on
// what the plugin's own code raised (its debug log: "skipped: re-entry"), so
// ../find's `ui.close` hook hears only the person's closes: the search is
// closed here.
export async function closePanel($: EngineInterface): Promise<void> {
  await $.ui.close({ id: PANEL }).catch(() => undefined)
  if (!(await isPanelOpen($))) await closeSearch($)
}

// What ../find keeps of the conversation while the panel shows the search
// (the rows read, the hits found, the replies marked), let go of as the
// search leaves the panel. Handed by ../find, which imports this file.
let forgetSearch: (() => void) | undefined
export function onSearchLeft(forget: () => void): void {
  forgetSearch = forget
}

// The search as the panel's closing leaves it, whoever closed it: no mark on
// the transcript, the pattern kept for the next time. Written only when it
// changes: every reply drawn reads it.
export async function closeSearch($: EngineInterface): Promise<void> {
  const s = await read($, search)
  if (s.isOpen || s.current !== undefined || s.lastScroll !== undefined) {
    await update($, search, old => ({ ...old, isOpen: false, current: undefined, lastScroll: undefined }))
  }
  // Once no reply is drawn marked any more: one drawn before would keep its
  // text again.
  forgetSearch?.()
}

// Whether the panel was last opened for the search, as a dialog. Not read by
// a drawing; a reload forgets it, the view stored then telling as much.
let isDialog = false

// The search's state (../find, which draws from it), written here too as the
// panel comes to show the search, leaves it or closes, by whichever way: each
// of the two files declares its atoms, their first value and shapes being
// these.
export const NO_SEARCH: Search = { isOpen: false, text: '', seed: '', seedRev: 0, caseSensitive: false, isRegex: false, allRoles: false }
export const SEARCH_SHAPE = 'search-1'
export const SEARCH_REV_SHAPE = 'search-rev-1'
const search = atom({ plugin: 'dx', key: 'search' } as const, NO_SEARCH, { shape: SEARCH_SHAPE })
const searchRev = atom({ plugin: 'dx', key: 'searchRev' } as const, 0, { shape: SEARCH_REV_SHAPE })

// Shows `view` in the panel, opened when it is not; resolves to whether the
// panel is open. An open panel is redrawn, not closed and opened, so nothing
// flickers and a content's `ui.open` hook does not see the switch to it: what
// a content needs first, its feature does before calling this (../notes's
// showNotes).
//
// The search is a dialog: Escape closes the panel, and the panel asks for the
// keyboard. Both are an open's to ask (an open id is not opened twice), and
// each open sets `closeOnEscape` anew, as the types say: the panel is opened
// for the search even when it is open, and once more as it leaves the
// search. That last open is made while the view stored is not the one being
// shown, so that no content's `ui.open` hook takes it for its own opening:
// before the switch, or after it when the view stored is no longer the
// search's (a `/clear` having emptied dx's state under an open panel).
export async function showPanel($: EngineInterface, view: PanelView): Promise<boolean> {
  const pane = { id: PANEL, title: TITLE, columns: PANE_COLUMNS }
  const [stored, isOpen] = await Promise.all([read($, panel), isPanelOpen($)])
  const plain = async () => {
    await $.ui.open(pane).catch(() => undefined)
    isDialog = false
  }
  const isLeaving = isOpen && view !== 'find' && (isDialog || stored === 'find')
  if (isLeaving && stored === 'find') await plain()
  await update($, panel, () => view)
  if (isLeaving && stored !== 'find') await plain()
  if (!isOpen || view === 'find') {
    try {
      await $.ui.open(view === 'find' ? { ...pane, focus: true, closeOnEscape: true } : pane)
    } catch {
      // An open panel stays on what it showed.
      if (isOpen) await update($, panel, () => stored)
      return isOpen
    }
    isDialog = view === 'find'
  }
  if (view === 'find') {
    // The search is open: its field, drawn anew, takes the pattern, and the
    // turns that ended meanwhile are read again.
    await update($, search, old => ({ ...old, isOpen: true, seed: old.text, seedRev: old.seedRev + 1 }))
    await update($, searchRev, n => n + 1)
  } else {
    // The marks go, the current occurrence kept for the way back.
    if ((await read($, search)).isOpen) await update($, search, old => ({ ...old, isOpen: false }))
    forgetSearch?.()
  }
  return true
}

// A click on a view's icon: the view shown, or the panel closed when it
// already shows it.
export async function togglePanel($: EngineInterface, view: PanelView): Promise<void> {
  if (await isShowing($, view)) await closePanel($)
  else await showPanel($, view)
}

// Whether the panel is open on `view`.
export async function isShowing($: EngineInterface, view: PanelView): Promise<boolean> {
  return (await isPanelOpen($)) && (await read($, panel)) === view
}

// What the panel shows: each content's render hook draws only its own.
export async function panelView($: EngineInterface): Promise<PanelView> {
  return read($, panel)
}
