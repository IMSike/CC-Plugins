// Validation of answers and values, shared by the schema, the server and the update.

const MAX_TEXT = 20000
const TOO_LONG = `texte trop long (${MAX_TEXT} caractères au plus)`
export const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

export function scaleBounds(q) {
  return { min: q.min ?? 1, max: q.max ?? 5 }
}

// Returns an error message, or null when the value fits the question's type.
export function checkValue(q, v) {
  switch (q.type) {
    case 'single':
      return typeof v === 'string' && q.options.includes(v) ? null : 'doit être une des options'
    case 'multi':
      if (!Array.isArray(v) || !v.every(x => q.options.includes(x))) return "doit être une liste d'options"
      return new Set(v).size === v.length ? null : 'contient des doublons'
    case 'bool':
      return typeof v === 'boolean' ? null : 'doit être true ou false'
    case 'text':
      if (typeof v !== 'string') return 'doit être un texte'
      return v.length <= MAX_TEXT ? null : TOO_LONG
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'doit être un nombre'
      if (q.min !== undefined && v < q.min) return `doit être ≥ ${q.min}`
      if (q.max !== undefined && v > q.max) return `doit être ≤ ${q.max}`
      return null
    case 'date':
      return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? null : 'doit être une date AAAA-MM-JJ'
    case 'scale': {
      const { min, max } = scaleBounds(q)
      return Number.isInteger(v) && v >= min && v <= max ? null : `doit être un entier entre ${min} et ${max}`
    }
    case 'rank':
      if (!Array.isArray(v) || v.length !== q.options.length) return 'doit contenir toutes les options'
      return q.options.every(o => v.includes(o)) ? null : 'doit être un ordre des options'
    case 'form': {
      if (!isObj(v)) return 'doit être un objet { champ: réponse }'
      for (const [fid, fa] of Object.entries(v)) {
        const f = q.fields.find(x => x.id === fid)
        if (!f) return `champ inconnu « ${fid} »`
        const err = checkAnswer(f, fa, true)
        if (err) return `${fid} : ${err}`
      }
      return null
    }
    case 'file':
      return "une question file n'a pas de valeur (pièces jointes uniquement)"
    default:
      return 'type inconnu'
  }
}

function checkFiles(files) {
  if (!Array.isArray(files)) return 'files doit être une liste'
  for (const f of files) {
    if (!isObj(f) || typeof f.name !== 'string' || !Number.isFinite(f.size) || f.size < 0) return 'pièce jointe invalide'
    if (f.path !== undefined && typeof f.path !== 'string') return 'pièce jointe invalide'
    if (f.data !== undefined && typeof f.data !== 'string') return 'pièce jointe invalide'
  }
  return null
}

// An answer: { value?, other?, detail?, comment?, files?, at? }. A form field has value/other/at alone.
export function checkAnswer(q, a, isField = false) {
  if (!isObj(a)) return 'doit être un objet'
  const allowed = isField ? ['value', 'other', 'at'] : ['value', 'other', 'detail', 'comment', 'files', 'at']
  for (const k of Object.keys(a)) if (!allowed.includes(k)) return `propriété inconnue « ${k} »`
  if (a.value !== undefined && a.value !== null) {
    const err = checkValue(q, a.value)
    if (err) return err
  }
  if (a.other !== undefined) {
    if (!q.other) return '« Autre » non autorisé pour cette question'
    if (typeof a.other !== 'string') return 'other doit être un texte'
    if (a.other.length > MAX_TEXT) return `other : ${TOO_LONG}`
  }
  if (a.detail !== undefined && typeof a.detail !== 'boolean') return 'detail doit être true ou false'
  if (a.comment !== undefined && typeof a.comment !== 'string') return 'comment doit être un texte'
  if (a.comment?.length > MAX_TEXT) return `comment : ${TOO_LONG}`
  if (a.files !== undefined) {
    const err = checkFiles(a.files)
    if (err) return err
  }
  if (a.at !== undefined && typeof a.at !== 'string') return 'at doit être une date ISO'
  return null
}

export function emptyValue(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
}

// Whether a question has an answer (a value, an “Autre” text or an attachment).
export function hasValue(q, a) {
  if (!a) return false
  if (Array.isArray(a.files) && a.files.length) return true
  if (q.type === 'form') {
    return isObj(a.value) && q.fields.some(f => hasValue(f, a.value[f.id]))
  }
  return !emptyValue(a.value) || (typeof a.other === 'string' && a.other.trim() !== '')
}

// Treated: an answer, or a request for details.
export function isTreated(q, a) {
  return hasValue(q, a) || a?.detail === true
}

// A conditional question (showIf) is visible when its source question has the expected value.
export function isVisible(q, answers, byId, depth = 0) {
  if (!q.showIf || depth > 20) return true
  const src = byId.get(q.showIf.id)
  if (!src) return true
  if (!isVisible(src, answers, byId, depth + 1)) return false
  const v = answers?.[src.id]?.value
  if (src.type === 'multi') return Array.isArray(v) && v.includes(q.showIf.equals)
  return v === q.showIf.equals
}

// Structure items (heading, tab): not questions.
export const isMarker = q => q?.type === 'section' || q?.type === 'tab'
