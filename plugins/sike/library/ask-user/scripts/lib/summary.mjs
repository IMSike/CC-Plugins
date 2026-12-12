// The answers' text summary, one line per question or form field.
import { emptyValue, hasValue, isMarker, isTreated, isVisible, scaleBounds } from './answers.mjs'

const quote = s => `« ${String(s).replace(/\r?\n/g, ' ⏎ ').trim()} »`

export function formatValue(q, a) {
  if (!a) return ''
  const parts = []
  const v = a.value
  const has = !emptyValue(v)
  if (has) {
    switch (q.type) {
      case 'multi':
        parts.push(v.join(', '))
        break
      case 'bool':
        parts.push(v ? 'oui' : 'non')
        break
      case 'text':
        parts.push(quote(v))
        break
      case 'number':
        parts.push(q.unit ? `${v} ${q.unit}` : String(v))
        break
      case 'scale': {
        const { min, max } = scaleBounds(q)
        parts.push(`${v} [${min}–${max}]`)
        break
      }
      case 'rank':
        parts.push(v.join(' > '))
        break
      default:
        parts.push(String(v))
    }
  }
  if (typeof a.other === 'string' && a.other.trim()) parts.push(`Autre : ${quote(a.other)}`)
  return parts.join(', ')
}

// filePath(entry) → the path to print for an attachment.
function line(id, q, a, labels, filePath) {
  const head = labels ? `${id} (${q.label})` : id
  const bits = []
  const val = q.type === 'form' ? '' : formatValue(q, a)
  if (val) bits.push(val)
  if (a?.files?.length) bits.push(`fichiers : ${a.files.map(filePath).join(', ')}`)
  if (a?.detail) bits.push('[à détailler]')
  if (a?.comment && a.comment.trim()) bits.push(`// ${quote(a.comment)}`)
  return `${head} → ${bits.length ? bits.join(' ') : '(sans réponse)'}`
}

export function summarize(data, { labels = false, filePath = f => f.path || f.name } = {}) {
  const all = data.questions.filter(q => !isMarker(q))
  const byId = new Map(all.map(q => [q.id, q]))
  const answers = data.answers || {}
  const qs = all.filter(q => isVisible(q, answers, byId))
  const hidden = all.length - qs.length
  const treated = qs.filter(q => isTreated(q, answers[q.id])).length
  const out = [`${data.title} — ${treated}/${qs.length} traitées${hidden ? ` (${hidden} masquée${hidden > 1 ? 's' : ''} par condition)` : ''}`]
  // With tabs, each group of lines comes after [the tab's name].
  const tabOf = new Map()
  let tab = null
  for (const q of data.questions) {
    if (q.type === 'tab') tab = q.label
    else if (!isMarker(q)) tabOf.set(q.id, tab)
  }
  let lastTab = null
  for (const q of qs) {
    const a = answers[q.id]
    const t = tabOf.get(q.id)
    if (t && t !== lastTab) out.push(`[${t}]`)
    lastTab = t
    if (q.type !== 'form') {
      out.push(line(q.id, q, a, labels, filePath))
      continue
    }
    if (a?.detail || a?.comment?.trim() || a?.files?.length) out.push(line(q.id, q, a, labels, filePath))
    for (const f of q.fields) {
      const fa = a?.value?.[f.id]
      const head = labels ? `${q.id}.${f.id} (${f.label})` : `${q.id}.${f.id}`
      out.push(`${head} → ${hasValue(f, fa) ? formatValue(f, fa) : '(sans réponse)'}`)
    }
  }
  return out.join('\n')
}
