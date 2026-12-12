// Updating an existing questionnaire's questions, keeping the answers that still fit.
import { checkAnswer, isMarker } from './answers.mjs'

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function applyUpdate(data, spec) {
  const oldById = new Map(data.questions.filter(q => !isMarker(q)).map(q => [q.id, q]))
  const newById = new Map(spec.questions.filter(q => !isMarker(q)).map(q => [q.id, q]))
  const report = { added: [], modified: [], removed: [], dropped: [] }
  const changed = {}
  const answers = {}

  for (const [id, q] of newById) {
    const old = oldById.get(id)
    if (!old) {
      report.added.push(id)
      changed[id] = 'new'
      continue
    }
    const a = data.answers[id]
    const modified = !same(old, q)
    if (modified) {
      report.modified.push(id)
      changed[id] = 'modified'
    }
    if (!a) continue
    const kept = { ...a }
    if (modified) delete kept.detail // the question was reworded: the request for details is answered
    const err = checkAnswer(q, kept)
    if (err) {
      // An answer that no longer fits the question: its comment and attachments at least are kept.
      const rest = {}
      if (kept.comment) rest.comment = kept.comment
      if (kept.files?.length) rest.files = kept.files
      if (Object.keys(rest).length) answers[id] = { ...rest, at: kept.at }
      report.dropped.push(`${id} (${err})`)
    } else answers[id] = kept
  }
  for (const id of oldById.keys()) if (!newById.has(id)) report.removed.push(id)

  const next = {
    ...data,
    title: spec.title,
    intro: spec.intro ?? '',
    questions: spec.questions,
    answers,
    changed,
    specRev: (data.specRev || 1) + 1,
    updatedAt: new Date().toISOString(),
  }
  return { data: next, report }
}

export function formatReport(r) {
  const part = (label, list) => `${label} : ${list.length ? list.join(', ') : '—'}`
  const lines = [part('ajoutées', r.added), part('modifiées', r.modified), part('supprimées', r.removed)]
  if (r.dropped.length) lines.push(part('réponses retirées', r.dropped))
  return lines.join('\n')
}
