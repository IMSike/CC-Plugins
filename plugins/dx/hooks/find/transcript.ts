// What the transcript draws of the stored conversation, as far as the engine
// lets a plugin tell. Pure logic, without `$`.

// A stored row, as `$.session.messages()` returns it: the fields read here.
type Row = {
  role: 'user' | 'assistant'
  text: string
  toolResults?: readonly unknown[]
}

// The indexes of the rows the transcript shows. In the focus view (the
// `viewMode` setting `focus`) a turn shows the person's message and the
// reply's last text alone: the text the model wrote between tool calls is not
// drawn, so it is not searched. A rule read from the screen: the API says
// nothing of it (ADR 0010).
export function visibleRows(rows: readonly Row[], isFocus: boolean): Set<number> {
  const shown = new Set<number>()
  let lastText: number | undefined
  rows.forEach((row, i) => {
    const isPrompt = row.role === 'user' && !row.toolResults?.length && row.text !== ''
    if (isPrompt) {
      if (lastText !== undefined) shown.add(lastText)
      lastText = undefined
      shown.add(i)
    } else if (row.role === 'assistant' && row.text !== '') {
      if (isFocus) lastText = i
      else shown.add(i)
    }
  })
  if (lastText !== undefined) shown.add(lastText)
  return shown
}

// Whether the transcript row drawn under `requestId` is the stored message
// `uuid`. The transcript draws each content block of a message as a row of its
// own: a message of several blocks (thinking, then text) has rows whose ids
// keep the message's first 24 characters (`8-4-4-4-`) and end otherwise. An
// engine detail, not a promise of the API (ADR 0010).
export function sameMessage(requestId: string, uuid: string): boolean {
  return requestId === uuid || (requestId.length === uuid.length && requestId.slice(0, 24) === uuid.slice(0, 24))
}
