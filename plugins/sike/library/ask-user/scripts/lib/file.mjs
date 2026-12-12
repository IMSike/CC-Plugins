// Reading and writing the questionnaire file: a standalone HTML page holding a JSON data block.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const QUESTIONS_DIR = '.questions'
const TEMPLATE = fileURLToPath(new URL('../../assets/template.html', import.meta.url))
const PLACEHOLDER = '<script type="application/json" id="ask-user-data">{}</script>'
const DATA_RE = /(<script type="application\/json" id="ask-user-data">)([\s\S]*?)(<\/script>)/

// “<” written as its \u escape: the JSON can never close the <script> tag.
export const encodeData = data => JSON.stringify(data).replace(/</g, '\\u003c')

export function slugify(title) {
  const s = title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  return s || 'questionnaire'
}

export function questionsDir(cwd = process.cwd()) {
  return path.join(cwd, QUESTIONS_DIR)
}

// <id> → .questions/<id>.html; a path (ending in .html, or existing) is taken as it is.
export function resolveQuiz(ref, cwd = process.cwd()) {
  if (ref.endsWith('.html') || fs.existsSync(ref)) return path.resolve(cwd, ref)
  return path.join(questionsDir(cwd), `${ref}.html`)
}

export function createQuiz(spec, cwd = process.cwd()) {
  const dir = questionsDir(cwd)
  fs.mkdirSync(dir, { recursive: true })
  // Questionnaires are not versioned: the folder ignores itself, the project's .gitignore is left alone.
  const gi = path.join(dir, '.gitignore')
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n')
  const base = slugify(spec.title)
  let id = base
  for (let n = 2; fs.existsSync(path.join(dir, `${id}.html`)); n++) id = `${base}-${n}`
  const data = {
    version: 1,
    id,
    uid: randomUUID(),
    title: spec.title,
    intro: spec.intro ?? '',
    questions: spec.questions,
    answers: {},
    changed: {},
    specRev: 1,
    updatedAt: null,
  }
  const file = path.join(dir, `${id}.html`)
  writeAtomic(file, buildHtml(data))
  return { id, file, data }
}

export function buildHtml(data) {
  const tpl = fs.readFileSync(TEMPLATE, 'utf8')
  if (!tpl.includes(PLACEHOLDER)) throw new Error('template.html : bloc de données introuvable')
  return tpl.replace(PLACEHOLDER, () => PLACEHOLDER.replace('{}', encodeData(data)))
}

export function parseHtml(html) {
  const m = html.match(DATA_RE)
  if (!m) throw new Error('fichier questionnaire invalide : bloc ask-user-data introuvable')
  return JSON.parse(m[2])
}

export function replaceData(html, data) {
  return html.replace(DATA_RE, (_, a, __, c) => a + encodeData(data) + c)
}

export function readQuiz(file) {
  return parseHtml(fs.readFileSync(file, 'utf8'))
}

// Atomic write: a temporary file, then a rename (retried while Windows holds the file).
export function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content)
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (e) {
      if (i >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        fs.rmSync(tmp, { force: true })
        throw e
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)
    }
  }
}

// The server's run state: .questions/.run/<id>.json (never in the shared HTML).
export function runFile(file) {
  return path.join(path.dirname(file), '.run', `${path.basename(file, '.html')}.json`)
}

// The server's log (start, stop, crash): .questions/.run/<id>.log
export function logFile(file) {
  return runFile(file).replace(/\.json$/, '.log')
}

export function readRun(file) {
  try {
    const run = JSON.parse(fs.readFileSync(runFile(file), 'utf8'))
    process.kill(run.pid, 0)
    return run
  } catch {
    return null
  }
}

// A server that can really be reached. After a reboot, the pid written may be another process's:
// only a server that answers counts as running.
export async function liveRun(file) {
  const run = readRun(file)
  if (!run) return null
  try {
    const s = await (await fetch(new URL('/status', run.url), { signal: AbortSignal.timeout(1500) })).json()
    return s.pid === run.pid ? run : null // un autre serveur a pu reprendre le port
  } catch {
    return null
  }
}

// Attachments: <questionnaire's folder>/<id>.files/<question>/<name>
export function filesDir(file) {
  return path.join(path.dirname(file), `${path.basename(file, '.html')}.files`)
}

// A name Windows would not take as it is, or would take for a device: a trailing dot or space
// (dropped by Windows: “a.txt.” would be “a.txt”), CON, NUL, COM1… with or without an extension.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

export function safeName(name) {
  const base = path
    .basename(String(name || 'fichier').replace(/\\/g, '/'))
    .replace(/[<>:"/|?*\u0000-\u001f]/g, '_')
    .slice(0, 120)
    .replace(/[. ]+$/, '')
    .trim()
  if (!base) return 'fichier'
  return WINDOWS_DEVICE.test(base) ? `_${base}` : base
}

// Picks a free name in dir: “name.ext”, then “name (2).ext”…
export function freeName(dir, name) {
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length)
  let n = name
  for (let i = 2; fs.existsSync(path.join(dir, n)); i++) n = `${stem} (${i})${ext}`
  return n
}

// Embedded attachments (data URLs, a file filled in without a server): written to disk next to the questionnaire.
export function materializeFiles(data, file) {
  let count = 0
  for (const [qid, a] of Object.entries(data.answers || {})) {
    for (const f of a.files || []) {
      if (!f.data) continue
      const m = /^data:[^,]*;base64,(.*)$/s.exec(f.data)
      if (!m) continue
      const dir = path.join(filesDir(file), safeName(qid))
      fs.mkdirSync(dir, { recursive: true })
      const name = freeName(dir, safeName(f.name))
      const buf = Buffer.from(m[1], 'base64')
      fs.writeFileSync(path.join(dir, name), buf)
      f.name = name
      f.size = buf.length // the real size, not the one the file claims
      f.path = path.relative(path.dirname(file), path.join(dir, name)).split(path.sep).join('/')
      delete f.data
      count++
    }
  }
  return count
}
