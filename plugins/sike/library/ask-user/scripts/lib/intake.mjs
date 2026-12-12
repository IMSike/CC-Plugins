// What a questionnaire read from disk goes through before anything trusts it. A file may come back
// from another machine, edited: its questions are validated again, its invalid answers dropped, its
// embedded attachments extracted to disk, and an attachment whose path leaves the questionnaire's own
// folder forgotten (the summary gives those paths to the agent to read).
import path from 'node:path'
import { checkAnswer, isMarker, isObj } from './answers.mjs'
import { MAX_FILE, ownPath, safeName, storeAttachment } from './file.mjs'
import { validateSpec } from './schema.mjs'
import { oneLine } from './summary.mjs'

// Writes an embedded attachment (a data URL) to disk. Returns why it could not be, or null.
function extract(file, id, entry) {
  const m = /^data:[^,]*;base64,(.*)$/s.exec(entry.data)
  if (!m) return 'contenu illisible'
  const buf = Buffer.from(m[1], 'base64')
  if (buf.length > MAX_FILE) return `plus de ${MAX_FILE / 1024 / 1024} Mo`
  Object.assign(entry, storeAttachment(file, id, entry.name, buf))
  delete entry.data
  return null
}

// Makes data sound in place. Returns what was dropped, one line each, and how many attachments were extracted.
export function soundQuiz(data, file) {
  if (!isObj(data)) throw new Error(`fichier questionnaire invalide : ${path.basename(file)}`)
  const specErrors = validateSpec({ title: data.title, intro: data.intro, questions: data.questions })
  if (specErrors.length) throw new Error(`questions invalides dans ${path.basename(file)} :\n- ${specErrors.join('\n- ')}`)
  const byId = new Map(data.questions.filter(q => !isMarker(q)).map(q => [q.id, q]))
  data.answers = isObj(data.answers) ? data.answers : {}
  const dropped = []
  let extracted = 0
  for (const [id, a] of Object.entries(data.answers)) {
    const err = byId.has(id) ? checkAnswer(byId.get(id), a) : 'question inconnue'
    if (err) {
      dropped.push(`réponse ${id} écartée : ${err}`)
      delete data.answers[id]
      continue
    }
    if (!a.files) continue
    a.files = a.files.filter(f => {
      const embedded = f.data !== undefined
      const why = embedded ? extract(file, id, f) : ownPath(file, f) ? null : 'hors du dossier du questionnaire'
      if (why) dropped.push(`réponse ${id} : pièce jointe « ${safeName(f.name)} » écartée, ${why}`)
      else if (embedded) extracted++
      return !why
    })
    if (!a.files.length) delete a.files
    if (!Object.keys(a).some(k => k !== 'at')) delete data.answers[id]
  }
  // An answer's key or an attachment's name comes from the file: none of them starts a line of its own.
  return { dropped: dropped.map(oneLine), extracted }
}
