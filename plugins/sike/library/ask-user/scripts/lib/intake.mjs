// What a questionnaire read from disk goes through before anything trusts it. A file may come back
// from another machine, edited: its questions are validated again, its embedded attachments extracted
// to disk, its invalid answers dropped, and an attachment whose path leaves the questionnaire's own
// folder forgotten (the summary gives those paths to the agent to read).
import path from 'node:path'
import { checkAnswer, isMarker, isObj } from './answers.mjs'
import { filesDir, materializeFiles } from './file.mjs'
import { validateSpec } from './schema.mjs'

function ownFile(entry, file) {
  if (typeof entry.path !== 'string' || /[\u0000-\u001f]/.test(entry.path)) return false
  return path.resolve(path.dirname(file), entry.path).startsWith(filesDir(file) + path.sep)
}

// Makes data sound in place. Returns what was dropped, one message each, and how many attachments were extracted.
export function soundQuiz(data, file) {
  if (!isObj(data)) throw new Error(`fichier questionnaire invalide : ${path.basename(file)}`)
  const specErrors = validateSpec({ title: data.title, intro: data.intro, questions: data.questions })
  if (specErrors.length) throw new Error(`questions invalides dans ${path.basename(file)} :\n- ${specErrors.join('\n- ')}`)
  const byId = new Map(data.questions.filter(q => !isMarker(q)).map(q => [q.id, q]))
  data.answers = isObj(data.answers) ? data.answers : {}
  const dropped = []
  for (const [id, a] of Object.entries(data.answers)) {
    const err = byId.has(id) ? checkAnswer(byId.get(id), a) : 'question inconnue'
    if (!err) continue
    dropped.push(`réponse ${id} écartée : ${err}`)
    delete data.answers[id]
  }
  const extracted = materializeFiles(data, file)
  for (const [id, a] of Object.entries(data.answers)) {
    if (!a.files) continue
    const kept = a.files.filter(f => ownFile(f, file))
    if (kept.length < a.files.length) dropped.push(`réponse ${id} : ${a.files.length - kept.length} pièce(s) jointe(s) écartée(s), hors du dossier du questionnaire`)
    if (kept.length) a.files = kept
    else delete a.files
    if (!Object.keys(a).some(k => k !== 'at')) delete data.answers[id]
  }
  return { dropped, extracted }
}
