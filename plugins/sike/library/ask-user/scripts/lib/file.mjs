// Reading and writing the questionnaire file: a standalone HTML page holding a JSON data block.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const QUESTIONS_DIR = '.questions'
// One attachment's largest size, sent to the server or embedded in a file that comes back.
export const MAX_FILE = 25 * 1024 * 1024
const TEMPLATE = fileURLToPath(new URL('../../assets/template.html', import.meta.url))
const PLACEHOLDER = '<script type="application/json" id="ask-user-data">{}</script>'
const DATA_RE = /(<script type="application\/json" id="ask-user-data">)([\s\S]*?)(<\/script>)/

// “<” written as its \u escape: the JSON can never close the <script> tag.
const encodeData = data => JSON.stringify(data).replace(/</g, '\\u003c')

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

// <id> → .questions/<id>.html; a path (it ends in .html or names a folder) is taken as it is.
export function resolveQuiz(ref, cwd = process.cwd()) {
  if (ref.endsWith('.html') || /[\\/]/.test(ref)) return path.resolve(cwd, ref)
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
    id,
    uid: randomUUID(),
    title: spec.title,
    intro: spec.intro ?? '',
    questions: spec.questions,
    answers: {},
    changed: {},
    specRev: 1,
  }
  const file = path.join(dir, `${id}.html`)
  writeAtomic(file, buildHtml(data))
  return { id, file }
}

export function buildHtml(data) {
  const tpl = fs.readFileSync(TEMPLATE, 'utf8')
  if (!tpl.includes(PLACEHOLDER)) throw new Error('template.html : bloc de données introuvable')
  return tpl.replace(PLACEHOLDER, () => PLACEHOLDER.replace('{}', encodeData(data)))
}

export function parseHtml(html) {
  const m = html.match(DATA_RE)
  if (!m) throw new Error('bloc ask-user-data introuvable')
  try {
    return JSON.parse(m[2])
  } catch (e) {
    throw new Error(`bloc ask-user-data illisible (${e.message})`)
  }
}

export function replaceData(html, data) {
  return html.replace(DATA_RE, (_, a, __, c) => a + encodeData(data) + c)
}

export function readQuiz(file) {
  try {
    return parseHtml(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    throw new Error(`fichier questionnaire invalide (${path.basename(file)}) : ${e.message}`)
  }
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
    return s.pid === run.pid ? run : null // another server may have taken the port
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

// Writes an attachment under a free, safe name. Returns its entry: the name taken, the real size, the path from the questionnaire's folder.
export function storeAttachment(file, qid, name, buf) {
  const dir = path.join(filesDir(file), safeName(qid))
  fs.mkdirSync(dir, { recursive: true })
  const taken = freeName(dir, safeName(name))
  fs.writeFileSync(path.join(dir, taken), buf)
  return { name: taken, size: buf.length, path: path.relative(path.dirname(file), path.join(dir, taken)).split(path.sep).join('/') }
}

// The absolute path of an attachment's entry, or null when it leaves the questionnaire's own folder.
export function ownPath(file, entry) {
  if (typeof entry.path !== 'string' || /[\u0000-\u001f]/.test(entry.path)) return null
  const abs = path.resolve(path.dirname(file), entry.path)
  return abs.startsWith(filesDir(file) + path.sep) ? abs : null
}
