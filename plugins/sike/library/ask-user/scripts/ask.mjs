#!/usr/bin/env node
// The ask-user skill's command line. Short plain-text output, meant for an agent.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateSpec } from './lib/schema.mjs'
import { createQuiz, liveRun, logFile, questionsDir, readQuiz, readRun, replaceData, resolveQuiz, runFile, writeAtomic } from './lib/file.mjs'
import { soundQuiz } from './lib/intake.mjs'
import { applyUpdate, formatReport } from './lib/update.mjs'
import { summarize } from './lib/summary.mjs'
import { isMarker, isTreated, isVisible } from './lib/answers.mjs'

const SELF = fileURLToPath(import.meta.url)
const USAGE = `Usage : node ask.mjs <commande>
  new [spec.json] [--no-open]          crée un questionnaire (JSON sur stdin ou fichier), démarre le serveur
  update <id> [spec.json] [--no-open]  remplace les questions (JSON complet), garde les réponses compatibles
  answers <id|chemin.html> [--labels]  affiche les réponses
  stop <id|chemin>                     arrête le serveur
  serve <id|chemin> [--no-open]        (re)démarre le serveur d'un questionnaire
  list                                 liste les questionnaires de .questions/`

class UsageError extends Error {}

function fail(msg, code) {
  process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n')
  process.exit(code)
}

function readStdin() {
  if (process.stdin.isTTY) throw new UsageError('fournir le JSON sur stdin ou en argument')
  return fs.readFileSync(0, 'utf8')
}

function readSpec(src) {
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

async function ensureServer(file, open) {
  let run = await liveRun(file)
  if (!run) {
    fs.rmSync(runFile(file), { force: true })
    // The server's error output goes to its log: a crash stays visible. It runs from the system's temporary
    // folder: on Windows a process holds its current folder, and held here, the skill's own could not be updated or removed.
    fs.mkdirSync(path.dirname(runFile(file)), { recursive: true })
    const err = fs.openSync(logFile(file), 'a')
    spawn(process.execPath, [SELF, '__serve', file], { cwd: os.tmpdir(), detached: true, stdio: ['ignore', 'ignore', err], windowsHide: true }).unref()
    fs.closeSync(err)
    for (let i = 0; i < 100 && !run; i++) {
      await new Promise(r => setTimeout(r, 50))
      run = readRun(file)
    }
    if (!run) throw new Error(`le serveur n'a pas démarré (détails : ${path.relative(process.cwd(), logFile(file))})`)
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
        const r = applyUpdate(readQuiz(file), spec)
        writeAtomic(file, replaceData(fs.readFileSync(file, 'utf8'), r.data))
        report = formatReport(r.report)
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
        await new Promise(r => setTimeout(r, 200))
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
            const all = d.questions.filter(q => !isMarker(q))
            const byId = new Map(all.map(q => [q.id, q]))
            const qs = all.filter(q => isVisible(q, d.answers, byId))
            const n = qs.filter(q => isTreated(q, d.answers?.[q.id])).length
            const run = await liveRun(file)
            return `${d.id} — ${n}/${qs.length} traitées — ${run ? `serveur actif ${run.url}` : 'serveur arrêté'}`
          } catch {
            return `${f} — illisible`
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
