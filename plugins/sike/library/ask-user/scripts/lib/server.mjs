// A questionnaire's server: a loopback listener (127.0.0.1), and an optional network one turned on from the page.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { buildHtml, filesDir, freeName, logFile, parseHtml, replaceData, runFile, safeName, writeAtomic } from './file.mjs'
import { soundQuiz } from './intake.mjs'
import { checkAnswer, isMarker } from './answers.mjs'
import { validateSpec } from './schema.mjs'
import { applyUpdate, formatReport } from './update.mjs'

const MAX_BODY = 256 * 1024
const MAX_FILE = 25 * 1024 * 1024
// The cap on all of a questionnaire's attachments together (the tests lower it).
const MAX_TOTAL = Number(process.env.ASK_USER_MAX_TOTAL) || 1024 ** 3
const IDLE_MS = Number(process.env.ASK_USER_IDLE_MS) || 24 * 60 * 60 * 1000
const KEEP_ALIVE_MS = 65_000
// The network listener's fixed port (0: any free port).
const LAN_PORT = process.env.ASK_USER_LAN_PORT !== undefined ? Number(process.env.ASK_USER_LAN_PORT) : 47800

// The token is compared in constant time.
function sameToken(given, token) {
  const a = Buffer.from(String(given ?? '')),
    b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function lanAddresses() {
  const out = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, address: a.address })
  }
  return out
}

export async function startServer(file) {
  // A log next to the .run file: start, reason of the stop, crash if any.
  const journal = logFile(file)
  const log = msg => {
    try {
      fs.mkdirSync(path.dirname(journal), { recursive: true })
      fs.appendFileSync(journal, `${new Date().toISOString()} [${process.pid}] ${msg}\n`)
    } catch {}
  }
  process.on('uncaughtException', e => stop(`plantage : ${e?.stack || e}`, 1))
  process.on('unhandledRejection', e => log(`promesse rejetée : ${e?.stack || e}`))
  // The file is rebuilt from the current template: an old questionnaire gets the page's improvements.
  let data = parseHtml(fs.readFileSync(file, 'utf8'))
  // The page only ever gets sound data (see intake.mjs).
  for (const message of soundQuiz(data, file).dropped) log(message)
  let byId
  const index = () => (byId = new Map(data.questions.filter(q => !isMarker(q)).map(q => [q.id, q])))
  index()
  let html = buildHtml(data)
  writeAtomic(file, html)
  let rev = 1
  let lastRequest = Date.now()
  let lastPage = 0 // the last poll by an open page
  let lan = null // { server, port, token }
  let localPort = 0

  const save = () => {
    data.updatedAt = new Date().toISOString()
    html = replaceData(html, data)
    writeAtomic(file, html)
    rev++
  }

  const send = (res, code, body, type = 'application/json; charset=utf-8', extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra })
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
  }

  const readBody = (req, max) =>
    new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', c => {
        size += c.length
        if (size > max) {
          // The rest of the body is ignored without cutting the connection, so that a 413 can be answered.
          req.removeAllListeners('data')
          req.resume()
          reject(Object.assign(new Error('trop gros'), { status: 413 }))
        } else chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })

  const readJson = async req => {
    try {
      return JSON.parse((await readBody(req, MAX_BODY)).toString('utf8'))
    } catch (e) {
      throw Object.assign(new Error(e.status ? 'requête trop grosse' : 'JSON invalide'), { status: e.status || 400 })
    }
  }

  const shareInfo = () => (lan ? { active: true, port: lan.port, urls: lanAddresses().map(a => ({ iface: a.iface, url: `http://${a.address}:${lan.port}/?t=${lan.token}` })) } : { active: false })

  const totalFiles = () => Object.values(data.answers).reduce((sum, a) => sum + (a.files || []).reduce((s, f) => s + (f.size || 0), 0), 0)

  const fileOf = (qid, name) => {
    const entry = data.answers[qid]?.files?.find(f => f.name === name)
    if (!entry || !entry.path) return null
    const abs = path.resolve(path.dirname(file), entry.path)
    return abs.startsWith(filesDir(file) + path.sep) ? { entry, abs } : null
  }

  async function handle(req, res, channel) {
    lastRequest = Date.now()
    const isLocal = channel === 'local'
    const remote = channel === 'lan' ? lan : null
    const url = new URL(req.url, 'http://x')
    if (isLocal) {
      // Against DNS rebinding: only a local Host is accepted.
      const host = (req.headers.host || '').toLowerCase()
      if (host !== `127.0.0.1:${localPort}` && host !== `localhost:${localPort}`) return send(res, 403, { error: 'hôte refusé' })
      // A request sent by another web page open in the browser (stop, share…) is refused.
      const origin = req.headers.origin
      if (origin && origin !== `http://${host}`) return send(res, 403, { error: 'origine refusée' })
    } else if (!remote || !sameToken(url.searchParams.get('t'), remote.token)) {
      return send(res, 403, { error: 'jeton manquant ou invalide' })
    }
    const p = url.pathname

    try {
      if (req.method === 'GET' && p === '/') return send(res, 200, html, 'text/html; charset=utf-8')
      if (req.method === 'GET' && p === '/favicon.ico') return send(res, 204, '')

      if (req.method === 'GET' && p === '/state') {
        lastPage = Date.now()
        const known = Number(url.searchParams.get('rev'))
        const base = { rev, specRev: data.specRev || 1, local: isLocal }
        if (isLocal) base.share = shareInfo()
        if (known === rev) return send(res, 200, base)
        return send(res, 200, { ...base, answers: data.answers })
      }

      if (req.method === 'PATCH' && p === '/answers') {
        const body = await readJson(req)
        const q = byId.get(body?.id)
        if (!q) return send(res, 400, { error: 'question inconnue' })
        const files = data.answers[q.id]?.files // attachments only ever come through /files
        if (body.answer === null) {
          if (files?.length) data.answers[q.id] = { files, at: new Date().toISOString() }
          else delete data.answers[q.id]
        } else {
          const { files: _ignored, ...answer } = body.answer || {}
          const err = checkAnswer(q, answer)
          if (err) return send(res, 400, { error: `${q.id} : ${err}` })
          data.answers[q.id] = { ...answer, ...(files?.length ? { files } : {}), at: new Date().toISOString() }
        }
        save()
        return send(res, 200, { rev, answer: data.answers[q.id] || null })
      }

      if (p === '/files' && (req.method === 'POST' || req.method === 'DELETE')) {
        const q = byId.get(url.searchParams.get('id'))
        if (!q) return send(res, 400, { error: 'question inconnue' })
        let added = null
        let found = null
        if (req.method === 'POST') {
          let buf
          try {
            buf = await readBody(req, MAX_FILE)
          } catch (e) {
            return send(res, e.status || 400, { error: e.status === 413 ? `fichier trop gros (max ${MAX_FILE / 1024 / 1024} Mo)` : 'envoi interrompu' })
          }
          if (totalFiles() + buf.length > MAX_TOTAL) {
            return send(res, 413, { error: `limite atteinte : ${MAX_TOTAL / 1024 ** 3} Go de pièces jointes au total pour ce questionnaire` })
          }
          const dir = path.join(filesDir(file), safeName(q.id))
          fs.mkdirSync(dir, { recursive: true })
          const name = freeName(dir, safeName(url.searchParams.get('name')))
          fs.writeFileSync(path.join(dir, name), buf)
          added = { name, size: buf.length, path: path.relative(path.dirname(file), path.join(dir, name)).split(path.sep).join('/') }
        } else {
          found = fileOf(q.id, url.searchParams.get('name'))
          if (!found) return send(res, 404, { error: 'pièce jointe introuvable' })
          fs.rmSync(found.abs, { force: true })
        }
        const a = (data.answers[q.id] = data.answers[q.id] || {})
        a.files = (a.files || []).filter(f => f !== found?.entry).concat(added || [])
        if (!a.files.length) delete a.files
        a.at = new Date().toISOString()
        if (Object.keys(a).length === 1) delete data.answers[q.id]
        save()
        return send(res, 200, { rev, answer: data.answers[q.id] || null })
      }

      if (req.method === 'GET' && p.startsWith('/files/')) {
        let qid, name
        try {
          ;[qid, name] = p.slice(7).split('/').map(decodeURIComponent)
        } catch {
          return send(res, 400, { error: 'adresse invalide' })
        }
        const found = fileOf(qid, name)
        if (!found || !fs.existsSync(found.abs)) return send(res, 404, { error: 'pièce jointe introuvable' })
        // Always a download: an attached HTML or SVG never runs in the page.
        return send(res, 200, fs.readFileSync(found.abs), 'application/octet-stream', {
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.entry.name)}`,
        })
      }

      if (isLocal && req.method === 'GET' && p === '/status') return send(res, 200, { pid: process.pid, lastPage, rev, specRev: data.specRev || 1 })

      if (isLocal && req.method === 'PUT' && p === '/spec') {
        const spec = await readJson(req)
        const errors = validateSpec(spec)
        if (errors.length) return send(res, 400, { error: errors.join('\n') })
        const r = applyUpdate(data, spec)
        data = r.data
        index()
        html = replaceData(html, data)
        writeAtomic(file, html)
        rev++
        return send(res, 200, { report: formatReport(r.report) })
      }

      if (p === '/share') {
        if (!isLocal) return send(res, 403, { error: 'partage réservé au poste local' })
        if (req.method === 'POST') {
          if (!lan) lan = await openLan()
          return send(res, 200, shareInfo())
        }
        if (req.method === 'DELETE') {
          closeLan()
          return send(res, 200, shareInfo())
        }
      }

      if (isLocal && req.method === 'POST' && p === '/stop') {
        send(res, 200, { ok: true })
        return setTimeout(() => stop('demandé par la page ou ask stop'), 50)
      }
      return send(res, 404, { error: 'introuvable' })
    } catch (e) {
      return send(res, e.status || 500, { error: String(e.message || e) })
    }
  }

  function listen(server, port, host) {
    // An idle connection is kept well past the page's 5 s poll: closed at Node's default 5 s, it would
    // be closed just as the page uses it again, and a save would now and then fail for no reason.
    server.keepAliveTimeout = KEEP_ALIVE_MS
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve(server.address().port))
    })
  }

  async function openLan() {
    const server = http.createServer((req, res) => handle(req, res, 'lan'))
    let port
    try {
      port = await listen(server, LAN_PORT, '0.0.0.0')
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || !LAN_PORT) throw e
      port = await listen(server, 0, '0.0.0.0') // the fixed port is taken (another shared questionnaire)
    }
    return { server, port, token: randomBytes(16).toString('hex') }
  }

  function closeServer(srv) {
    srv.closeAllConnections?.()
    srv.close()
  }

  function closeLan() {
    if (lan) closeServer(lan.server)
    lan = null
  }

  const local = http.createServer((req, res) => handle(req, res, 'local'))
  localPort = await listen(local, 0, '127.0.0.1')

  const run = runFile(file)
  fs.mkdirSync(path.dirname(run), { recursive: true })
  log(`démarré sur le port ${localPort}`)
  fs.writeFileSync(run, JSON.stringify({ pid: process.pid, port: localPort, url: `http://127.0.0.1:${localPort}/`, startedAt: new Date().toISOString() }))

  function stop(reason, code = 0) {
    log(code ? reason : `arrêt : ${reason}`)
    try {
      const cur = JSON.parse(fs.readFileSync(run, 'utf8'))
      if (cur.pid === process.pid) fs.rmSync(run, { force: true })
    } catch {}
    process.exit(code)
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGHUP', () => stop('SIGHUP (console fermée)'))
  process.on('SIGBREAK', () => stop('SIGBREAK'))
  // Unref'd: the HTTP server is enough to keep the process alive.
  setInterval(() => Date.now() - lastRequest > IDLE_MS && stop('inactivité'), Math.min(IDLE_MS, 60_000)).unref?.()
  return { port: localPort }
}
