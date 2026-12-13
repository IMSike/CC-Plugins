#!/usr/bin/env node
// The ask-user skill's command line. Short plain-text output, meant for an agent; `answers --json` is for a script.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import tty from 'node:tty'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateSpec } from './lib/schema.mjs'
import { createQuiz, liveRun, logFile, questionsDir, readQuiz, readRun, replaceData, resolveQuiz, runFile, writeAtomic } from './lib/file.mjs'
import { soundQuiz } from './lib/intake.mjs'
import { applyUpdate, formatReport } from './lib/update.mjs'
import { oneLine, structured, summarize } from './lib/summary.mjs'
import { isMarker, isTreated, isVisible } from './lib/answers.mjs'

const SELF = fileURLToPath(import.meta.url)
const USAGE = `Usage : node ask.mjs <commande>
  new [spec.json] [--no-open]          crée un questionnaire (JSON sur stdin ou fichier), démarre le serveur
  update <id> [spec.json] [--no-open]  remplace les questions (JSON complet), garde les réponses compatibles
  answers <id> [--labels | --json]     affiche les réponses (--json : pour un script)
  stop <id>                            arrête le serveur
  serve <id> [--no-open]               (re)démarre le serveur d'un questionnaire
  list                                 liste les questionnaires de .questions/
<id> : l'identifiant donné par new, ou le chemin d'un fichier .html (questionnaire revenu d'ailleurs).`

// How long a server is given to start.
const START_WAIT_MS = 5000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

class UsageError extends Error {}

function fail(msg, code) {
  process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n')
  process.exit(code)
}

function readStdin() {
  // Asked of the descriptor, never of process.stdin: reading that property makes a pipe non-blocking, and
  // the read below then fails (EAGAIN) whenever the writer has not written everything yet.
  if (tty.isatty(0)) throw new UsageError('fournir le JSON sur stdin ou en argument')
  return fs.readFileSync(0, 'utf8')
}

function readSpec(src) {
  if (src && !fs.existsSync(src)) throw new UsageError(`fichier introuvable : ${src}`)
  const raw = src ? fs.readFileSync(src, 'utf8') : readStdin()
  let spec
  try {
    spec = JSON.parse(raw)
  } catch (e) {
    throw new UsageError(`JSON invalide : ${e.message}`)
  }
  const errors = validateSpec(spec)
  if (errors.length) throw new UsageError(`Questionnaire refusé :\n- ${errors.join('\n- ')}`)
  return spec
}

function existing(ref) {
  if (!ref) throw new UsageError(USAGE)
  const file = resolveQuiz(ref)
  if (!fs.existsSync(file)) throw new UsageError(`questionnaire introuvable : ${file}`)
  return file
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
      .on('error', () => {})
      .unref()
  } catch {}
}

// An open page polls the server every 5 s: past 15 s without a poll, none is open.
async function pageOpen(run) {
  try {
    const s = await (await fetch(new URL('/status', run.url))).json()
    return Date.now() - s.lastPage < 15000
  } catch {
    return false
  }
}

// One start at a time for a questionnaire: two commands run at once would each start a server. The
// lock is a file created exclusively; one left by a command that was killed is taken over.
async function startLock(file) {
  const lock = runFile(file).replace(/\.json$/, '.lock')
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'))
      return () => fs.rmSync(lock, { force: true })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
    if (age > 2 * START_WAIT_MS) fs.rmSync(lock, { force: true })
    else await sleep(50)
  }
}

// Starts the questionnaire's server, detached, and waits for its .run file.
async function startServer(file) {
  fs.rmSync(runFile(file), { force: true })
  // The server's error output goes to its log: a crash stays visible. It runs from the system's temporary
  // folder: on Windows a process holds its current folder, and held here, the skill's own could not be updated or removed.
  const log = logFile(file)
  const err = fs.openSync(log, 'a')
  const logged = fs.fstatSync(err).size
  const child = spawn(process.execPath, [SELF, '__serve', file], { cwd: os.tmpdir(), detached: true, stdio: ['ignore', 'ignore', err], windowsHide: true })
  fs.closeSync(err)
  let exited = false
  child.once('exit', () => (exited = true))
  child.unref()
  for (const end = Date.now() + START_WAIT_MS; Date.now() < end && !exited; await sleep(50)) {
    const run = readRun(file)
    if (run) return run
  }
  // What the server wrote before giving up says why.
  const why = fs.readFileSync(log).subarray(logged).toString('utf8').trim().slice(0, 600)
  throw new Error(`le serveur n'a pas démarré (journal : ${path.relative(process.cwd(), log)})${why ? `\n${why}` : ''}`)
}

async function ensureServer(file, open) {
  fs.mkdirSync(path.dirname(runFile(file)), { recursive: true })
  const unlock = await startLock(file)
  let run
  try {
    run = (await liveRun(file)) || (await startServer(file))
  } finally {
    unlock()
  }
  if (open && !(await pageOpen(run))) openBrowser(run.url)
  return run
}

async function main(argv) {
  const flags = new Set(argv.filter(a => a.startsWith('--')))
  const [cmd, ref, extra] = argv.filter(a => !a.startsWith('--'))
  const open = !flags.has('--no-open')

  switch (cmd) {
    case 'new': {
      const { id, file } = createQuiz(readSpec(ref))
      const run = await ensureServer(file, open)
      return `id : ${id}\nfichier : ${file}\nurl : ${run.url}`
    }
    case 'update': {
      const file = existing(ref)
      const spec = readSpec(extra)
      let report
      const running = await liveRun(file)
      if (running) {
        // A running server applies the update itself (no race with the answers being saved).
        const res = await fetch(new URL('/spec', running.url), { method: 'PUT', body: JSON.stringify(spec), headers: { 'Content-Type': 'application/json' } })
        const body = await res.json()
        if (!res.ok) throw new Error(body.error)
        report = body.report
      } else {
        // As the server does when it starts: the file's data is made sound first (see intake.mjs).
        const data = readQuiz(file)
        const { dropped } = soundQuiz(data, file)
        const r = applyUpdate(data, spec)
        writeAtomic(file, replaceData(fs.readFileSync(file, 'utf8'), r.data))
        report = [formatReport(r.report), ...dropped.map(message => `[écarté] ${message}`)].join('\n')
      }
      const run = await ensureServer(file, open)
      return `${report}\nurl : ${run.url}`
    }
    case 'serve': {
      const run = await ensureServer(existing(ref), open)
      return `url : ${run.url}`
    }
    case 'answers': {
      const file = existing(ref)
      const data = readQuiz(file)
      // The file may have been filled in elsewhere: nothing in it is trusted as it is (see intake.mjs).
      // Its embedded attachments are extracted next to it.
      const { dropped, extracted } = soundQuiz(data, file)
      if (extracted && !(await liveRun(file))) writeAtomic(file, replaceData(fs.readFileSync(file, 'utf8'), data))
      const filePath = f =>
        path
          .relative(process.cwd(), path.resolve(path.dirname(file), f.path || f.name))
          .split(path.sep)
          .join('/')
      if (flags.has('--json')) return JSON.stringify({ answers: structured(data, { filePath }), dropped })
      return [summarize(data, { labels: flags.has('--labels'), filePath }), ...dropped.map(message => `[écarté] ${message}`)].join('\n')
    }
    case 'stop': {
      const file = existing(ref)
      // Only a server that answers is stopped: a pid written before a reboot may be another process's.
      const run = await liveRun(file)
      fs.rmSync(runFile(file), { force: true })
      if (!run) return 'serveur déjà arrêté'
      try {
        // A clean stop first (the server removes its .run file), then a forced one if needed.
        await fetch(new URL('/stop', run.url), { method: 'POST', signal: AbortSignal.timeout(2000) })
        await sleep(200)
      } catch {}
      try {
        process.kill(run.pid)
      } catch {}
      return 'serveur arrêté'
    }
    case 'list': {
      const dir = questionsDir()
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.html')) : []
      if (!files.length) return 'aucun questionnaire'
      const lines = await Promise.all(
        files.map(async f => {
          const file = path.join(dir, f)
          try {
            const d = readQuiz(file)
            const id = oneLine(path.basename(f, '.html'))
            const all = d.questions.filter(q => !isMarker(q))
            const byId = new Map(all.map(q => [q.id, q]))
            const qs = all.filter(q => isVisible(q, d.answers, byId))
            const n = qs.filter(q => isTreated(q, d.answers?.[q.id])).length
            const run = await liveRun(file)
            return `${id} — ${n}/${qs.length} traitées — ${run ? `serveur actif ${run.url}` : 'serveur arrêté'}`
          } catch {
            return `${oneLine(f)} — illisible`
          }
        }),
      )
      return lines.join('\n')
    }
    case '__serve': {
      const { startServer } = await import('./lib/server.mjs')
      await startServer(path.resolve(ref))
      return null
    }
    default:
      throw new UsageError(USAGE)
  }
}

main(process.argv.slice(2)).then(
  out => out != null && process.stdout.write(out + '\n'),
  e => fail(e instanceof UsageError ? e.message : `Erreur : ${e.message}`, e instanceof UsageError ? 1 : 2),
)
