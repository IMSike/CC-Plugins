// Validation of the questions' JSON the agent gives. Every error is collected in one pass.
import { checkValue, isMarker, isObj, scaleBounds } from './answers.mjs'

const TYPES = ['single', 'multi', 'bool', 'text', 'number', 'date', 'scale', 'rank', 'form', 'file', 'section', 'tab']
const COMMON = ['id', 'type', 'label', 'help', 'recommended', 'showIf']
const SHOWIF_SOURCES = ['single', 'multi', 'bool', 'text', 'number', 'date', 'scale']
const OWN = {
  single: ['options', 'other', 'descriptions'],
  multi: ['options', 'other', 'descriptions'],
  bool: ['descriptions'],
  text: ['multiline', 'placeholder'],
  number: ['min', 'max', 'step', 'unit'],
  date: [],
  scale: ['min', 'max', 'minLabel', 'maxLabel'],
  rank: ['options'],
  form: ['fields'],
  file: [],
  section: ['type', 'label', 'help'],
  tab: ['type', 'label', 'help'],
}
// Ids are keys of the answers' object: “__proto__” would not be one.
const ID_RE = /^(?!__proto__$)[A-Za-z0-9_-]+$/

export function validateSpec(spec) {
  const errors = []
  const err = (path, msg) => errors.push(`${path} : ${msg}`)

  if (!isObj(spec)) return ['racine : doit être un objet JSON']
  for (const k of Object.keys(spec)) {
    if (!['title', 'intro', 'questions'].includes(k)) err(k, 'propriété inconnue (attendu : title, intro, questions)')
  }
  if (typeof spec.title !== 'string' || !spec.title.trim()) err('title', 'texte obligatoire')
  if (spec.intro !== undefined && typeof spec.intro !== 'string') err('intro', 'doit être un texte')
  if (!Array.isArray(spec.questions) || spec.questions.length === 0) {
    err('questions', 'liste non vide obligatoire')
    return errors
  }

  const ids = new Set()
  const prev = new Map() // questions seen so far, for showIf
  spec.questions.forEach((q, i) => {
    checkQuestion(q, `questions[${i}]`, ids, false, err)
    if (isObj(q) && q.showIf !== undefined) checkShowIf(q.showIf, `questions[${i}].showIf`, prev, err)
    if (isObj(q) && typeof q.id === 'string' && !isMarker(q)) prev.set(q.id, q)
  })
  if (!spec.questions.some(q => isObj(q) && !isMarker(q))) err('questions', 'aucune question (seulement des sections ou onglets)')
  checkTabs(spec.questions, err)
  return errors
}

function checkQuestion(q, path, ids, inForm, err) {
  if (!isObj(q)) return err(path, 'doit être un objet')
  if (!TYPES.includes(q.type)) return err(`${path}.type`, `type inconnu « ${q.type} » (attendu : ${TYPES.join(', ')})`)
  if (inForm && ['form', 'section', 'tab', 'file'].includes(q.type)) return err(`${path}.type`, `${q.type} interdit dans un form`)
  if (inForm && q.showIf !== undefined) err(`${path}.showIf`, 'interdit dans un form')
  if (inForm && q.recommended !== undefined) err(`${path}.recommended`, 'interdit dans un champ : le donner sur le form, { champ: valeur }')

  const allowed = isMarker(q) ? OWN[q.type] : [...COMMON, ...OWN[q.type]]
  for (const k of Object.keys(q)) {
    if (!allowed.includes(k)) err(`${path}.${k}`, `propriété inconnue pour ${q.type} (attendu : ${allowed.join(', ')})`)
  }
  if (typeof q.label !== 'string' || !q.label.trim()) err(`${path}.label`, 'texte obligatoire')
  if (q.help !== undefined && typeof q.help !== 'string') err(`${path}.help`, 'doit être un texte')
  if (isMarker(q)) return

  if (typeof q.id !== 'string' || !ID_RE.test(q.id)) err(`${path}.id`, 'obligatoire, lettres/chiffres/-/_ uniquement')
  else if (ids.has(q.id)) err(`${path}.id`, `« ${q.id} » déjà utilisé`)
  else ids.add(q.id)

  let structureOk = true
  if (['single', 'multi', 'rank'].includes(q.type)) {
    const min = q.type === 'multi' ? 1 : 2
    if (!Array.isArray(q.options) || q.options.length < min || !q.options.every(o => typeof o === 'string' && o.trim())) {
      err(`${path}.options`, `liste d'au moins ${min} textes non vides`)
      structureOk = false
    } else if (new Set(q.options).size !== q.options.length) {
      err(`${path}.options`, 'contient des doublons')
      structureOk = false
    }
  }
  if (q.descriptions !== undefined) {
    // What each choice means (consequences, implications); for bool, the keys are “Oui” and “Non”.
    const keys = q.type === 'bool' ? ['Oui', 'Non'] : Array.isArray(q.options) ? q.options : []
    if (!isObj(q.descriptions)) err(`${path}.descriptions`, 'doit être un objet { "<choix>": "texte" }')
    else {
      for (const [k, v] of Object.entries(q.descriptions)) {
        if (!keys.includes(k)) err(`${path}.descriptions.${k}`, `choix inconnu (attendu : ${keys.join(', ')})`)
        else if (typeof v !== 'string' || !v.trim()) err(`${path}.descriptions.${k}`, 'texte non vide obligatoire')
      }
    }
  }
  if (q.other !== undefined && typeof q.other !== 'boolean') err(`${path}.other`, 'doit être true ou false')
  if (q.multiline !== undefined && typeof q.multiline !== 'boolean') err(`${path}.multiline`, 'doit être true ou false')
  for (const k of ['placeholder', 'unit', 'minLabel', 'maxLabel']) {
    if (q[k] !== undefined && typeof q[k] !== 'string') err(`${path}.${k}`, 'doit être un texte')
  }
  for (const k of ['min', 'max', 'step']) {
    if (q[k] !== undefined && (typeof q[k] !== 'number' || !Number.isFinite(q[k]))) {
      err(`${path}.${k}`, 'doit être un nombre')
      structureOk = false
    }
  }
  if (q.type === 'scale' && structureOk) {
    const { min, max } = scaleBounds(q)
    if (!Number.isInteger(min) || !Number.isInteger(max) || max - min < 1 || max - min > 10) {
      err(path, 'scale : min et max entiers, écart entre 1 et 10')
      structureOk = false
    }
  }
  if (typeof q.step === 'number' && !(q.step > 0)) err(`${path}.step`, 'doit être > 0')
  if (q.type === 'number' && q.min !== undefined && q.max !== undefined && q.min > q.max) err(path, 'min > max')

  if (q.type === 'form') {
    if (!Array.isArray(q.fields) || q.fields.length === 0) {
      err(`${path}.fields`, 'liste non vide obligatoire')
      structureOk = false
    } else {
      const fids = new Set()
      q.fields.forEach((f, i) => checkQuestion(f, `${path}.fields[${i}]`, fids, true, err))
    }
  }

  if (q.recommended !== undefined && structureOk && !inForm) {
    if (q.type === 'form') {
      if (!isObj(q.recommended)) err(`${path}.recommended`, 'doit être un objet { champ: valeur }')
      else {
        for (const [fid, v] of Object.entries(q.recommended)) {
          const f = Array.isArray(q.fields) && q.fields.find(x => isObj(x) && x.id === fid)
          if (!f) err(`${path}.recommended.${fid}`, 'champ inconnu')
          else {
            const e = safeCheck(f, v)
            if (e) err(`${path}.recommended.${fid}`, e)
          }
        }
      }
    } else {
      const e = safeCheck(q, q.recommended)
      if (e) err(`${path}.recommended`, e)
    }
  }
}

// Tabs are optional; when there are some, the first item is one and each tab holds at least one question.
function checkTabs(list, err) {
  const tabs = list.map((q, i) => [q, i]).filter(([q]) => isObj(q) && q.type === 'tab')
  if (!tabs.length) return
  if (!isObj(list[0]) || list[0].type !== 'tab') err('questions[0]', 'avec des onglets, le premier élément doit être un tab')
  tabs.forEach(([, i], k) => {
    const end = k + 1 < tabs.length ? tabs[k + 1][1] : list.length
    if (!list.slice(i + 1, end).some(q => isObj(q) && !isMarker(q))) err(`questions[${i}]`, 'onglet sans question')
  })
}

function checkShowIf(c, path, prev, err) {
  if (!isObj(c) || typeof c.id !== 'string' || !('equals' in c) || Object.keys(c).some(k => !['id', 'equals'].includes(k))) {
    return err(path, 'doit être { "id": "<question précédente>", "equals": <valeur> }')
  }
  const src = prev.get(c.id)
  if (!src) return err(`${path}.id`, `« ${c.id} » doit désigner une question placée avant`)
  if (!SHOWIF_SOURCES.includes(src.type)) return err(`${path}.id`, `une question ${src.type} ne peut pas servir de condition`)
  const e = src.type === 'multi' ? safeCheck(src, [c.equals]) : safeCheck(src, c.equals)
  if (e) err(`${path}.equals`, e)
}

function safeCheck(q, v) {
  try {
    return checkValue(q, v)
  } catch {
    return 'invalide'
  }
}
