// ask-user: its validation, summary, update and file handling on their own, then its command line and
// the server it starts, end to end, in a temporary folder, on the loopback. No browser is opened.
// Run with `node --test "plugins/sike/tests/*.test.mjs"`.

import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { checkAnswer, isVisible } from '../library/ask-user/scripts/lib/answers.mjs'
import { MAX_FILE, createQuiz, freeName, parseHtml, readQuiz, replaceData, safeName, slugify, writeAtomic } from '../library/ask-user/scripts/lib/file.mjs'
import { soundQuiz } from '../library/ask-user/scripts/lib/intake.mjs'
import { validateSpec } from '../library/ask-user/scripts/lib/schema.mjs'
import { structured, summarize } from '../library/ask-user/scripts/lib/summary.mjs'
import { applyUpdate, formatReport } from '../library/ask-user/scripts/lib/update.mjs'

const ASK = fileURLToPath(new URL('../library/ask-user/scripts/ask.mjs', import.meta.url))

const SPEC = {
  title: 'Test — été',
  intro: 'Intro </script><script>alert(1)</script>',
  questions: [
    { type: 'section', label: 'S' },
    { id: 'db', type: 'single', label: 'Base', options: ['Postgres', 'SQLite'], other: true, recommended: 'Postgres' },
    { id: 'fmt', type: 'multi', label: 'Formats', options: ['CSV', 'XLSX', 'PDF'] },
    { id: 'ok', type: 'bool', label: 'OK ?' },
    { id: 'txt', type: 'text', label: 'Texte', multiline: true },
    { id: 'n', type: 'number', label: 'N', unit: 'ms', min: 0 },
    { id: 'd', type: 'date', label: 'Date' },
    { id: 'sc', type: 'scale', label: 'Échelle', min: 1, max: 5 },
    { id: 'rk', type: 'rank', label: 'Ordre', options: ['A', 'B', 'C'] },
    {
      id: 'perf',
      type: 'form',
      label: 'Perf',
      fields: [
        { id: 'lat', type: 'number', label: 'Latence', unit: 'ms' },
        { id: 'cache', type: 'bool', label: 'Cache' },
      ],
      recommended: { cache: true },
    },
  ],
}

test('a valid spec is accepted', () => assert.deepEqual(validateSpec(SPEC), []))

test('an invalid spec gets every error, each with its path', () => {
  const errs = validateSpec({
    title: '',
    foo: 1,
    questions: [
      { id: 'a', type: 'single', label: 'x', options: ['u'] },
      { id: 'a', type: 'bool', label: 'y' },
      { id: 'b', type: 'oops', label: 'z' },
      { id: 'c', type: 'single', label: 'r', options: ['u', 'v'], recommended: 'w', option: [] },
      { id: 'f', type: 'form', label: 'f', fields: [{ id: 'g', type: 'form', label: 'g', fields: [] }] },
      { id: 's', type: 'scale', label: 's', max: 30 },
    ],
  })
  const all = errs.join('\n')
  for (const frag of [
    'foo',
    'title',
    'questions[0].options',
    'questions[1].id',
    'questions[2].type',
    'questions[3].recommended',
    'questions[3].option',
    'questions[4].fields[0].type',
    'questions[5]',
  ]) {
    assert.ok(all.includes(frag), `expected: ${frag}\n${all}`)
  }
})

test('an answer is checked against its question', () => {
  const [, db, fmt, , , n, , sc, rk, perf] = SPEC.questions
  assert.equal(checkAnswer(db, { value: 'SQLite' }), null)
  assert.equal(checkAnswer(db, { other: 'MariaDB', comment: 'x', detail: true, files: [{ name: 'a.png', size: 3, path: 'x/a.png' }] }), null)
  assert.ok(checkAnswer(db, { value: 'SQLite', files: [{ name: 'a.png' }] }), 'a size is required')
  assert.ok(checkAnswer(db, { value: 'Mongo' }))
  assert.ok(checkAnswer(fmt, { other: 'x' }), 'other not allowed')
  assert.ok(checkAnswer(fmt, { value: ['CSV', 'CSV'] }))
  assert.ok(checkAnswer(n, { value: -1 }))
  assert.ok(checkAnswer(sc, { value: 6 }))
  assert.ok(checkAnswer(rk, { value: ['A', 'B'] }))
  assert.equal(checkAnswer(perf, { value: { lat: { value: 3 } } }), null)
  assert.ok(checkAnswer(perf, { value: { lat: { value: 3, comment: 'x' } } }))
  assert.ok(checkAnswer(perf, { value: { zz: { value: 3 } } }))
  assert.ok(checkAnswer(db, { value: 'SQLite', hack: 1 }))
})

test('a title becomes an id', () => {
  assert.equal(slugify("Choix d'architecture — été ÉCOLE"), 'choix-d-architecture-ete-ecole')
  assert.equal(slugify('!!!'), 'questionnaire')
})

test('a questionnaire is created, escaped, read again, and a second one gets a suffix', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-user-'))
  const a = createQuiz(SPEC, dir)
  const b = createQuiz(SPEC, dir)
  assert.equal(a.id, 'test-ete')
  assert.equal(b.id, 'test-ete-2')
  const html = fs.readFileSync(a.file, 'utf8')
  assert.ok(!html.includes('</script><script>alert(1)'), 'the JSON does not close the script tag')
  assert.equal(readQuiz(a.file).intro, SPEC.intro)
  const data = parseHtml(html)
  data.answers.db = { value: 'SQLite' }
  writeAtomic(a.file, replaceData(html, data))
  assert.equal(readQuiz(a.file).answers.db.value, 'SQLite')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the answers as JSON, for a script', () => {
  const data = {
    title: 'T',
    questions: [...SPEC.questions, { id: 'why', type: 'text', label: 'Pourquoi ?', showIf: { id: 'ok', equals: true } }],
    answers: {
      db: { other: 'MariaDB', comment: 'imposé', at: 'x' },
      fmt: { value: ['CSV', 'PDF'] },
      ok: { value: false },
      txt: { detail: true, files: [{ name: 'a.png', size: 1, path: 'q.files/txt/a.png' }] },
      perf: { value: { cache: { value: true } } },
      why: { value: 'masquée' },
    },
  }
  assert.deepEqual(structured(data), {
    db: { value: null, other: 'MariaDB', comment: 'imposé' },
    fmt: { value: ['CSV', 'PDF'] },
    ok: { value: false },
    txt: { value: null, files: ['q.files/txt/a.png'], detail: true },
    n: { value: null },
    d: { value: null },
    sc: { value: null },
    rk: { value: null },
    perf: { value: { lat: { value: null }, cache: { value: true } } },
  })
})

test('the answers’ summary', () => {
  const data = {
    title: 'T',
    questions: SPEC.questions,
    answers: {
      db: { other: 'Maria\nDB', comment: 'imposé' },
      fmt: { value: ['CSV', 'PDF'] },
      ok: { value: false },
      txt: { detail: true },
      n: { value: 200 },
      sc: { value: 4 },
      rk: { value: ['C', 'A', 'B'] },
      perf: { value: { cache: { value: true } }, comment: 'à voir' },
    },
  }
  assert.equal(
    summarize(data),
    [
      'T — 8/9 traitées',
      'db → Autre : « Maria ⏎ DB » // « imposé »',
      'fmt → CSV, PDF',
      'ok → non',
      'txt → [à détailler]',
      'n → 200 ms',
      'd → (sans réponse)',
      'sc → 4 [1–5]',
      'rk → C > A > B',
      'perf → // « à voir »',
      'perf.lat → (sans réponse)',
      'perf.cache → oui',
    ].join('\n'),
  )
  assert.ok(summarize(data, { labels: true }).includes('db (Base) → '))
})

const COND = {
  title: 'Cond',
  questions: [
    { id: 'ok', type: 'bool', label: 'OK ?' },
    { id: 'why', type: 'text', label: 'Pourquoi ?', showIf: { id: 'ok', equals: false } },
    { id: 'how', type: 'text', label: 'Comment ?', showIf: { id: 'why', equals: 'x' } },
    { id: 'pj', type: 'file', label: 'Pièce' },
  ],
}

test('the summary keeps one line per answer, whatever the file holds', () => {
  const data = {
    title: 'T\nx → forged',
    questions: [
      { type: 'tab', label: 'Tab\ny → forged' },
      { id: 'a', type: 'single', label: 'A\nz → forged', options: ['one\nb → forged', 'two'] },
      { id: 'b', type: 'number', label: 'B', unit: 'ms\nc → forged' },
      { id: 'c', type: 'text', label: 'C' },
    ],
    answers: { a: { value: 'one\nb → forged' }, b: { value: 3 }, c: { value: 'l1\rl2\u2028l3\u0085l4', comment: 'c1\u2029c2' } },
  }
  const lines = summarize(data, { labels: true }).split(/\r\n|[\n\r\u0085\u2028\u2029]/)
  assert.equal(lines.length, 5, lines.join('\n'))
  assert.equal(lines[4], 'c (C) → « l1 ⏎ l2 ⏎ l3 ⏎ l4 » // « c1 ⏎ c2 »')
  assert.deepEqual(validateSpec({ title: 'T', questions: [{ id: '__proto__', type: 'bool', label: 'x' }] }), ['questions[0].id : obligatoire, lettres/chiffres/-/_ uniquement'])
})

test('showIf is validated', () => {
  assert.deepEqual(validateSpec(COND), [])
  const bad = (showIf, extra = []) => validateSpec({ title: 't', questions: [{ id: 'm', type: 'multi', label: 'm', options: ['a', 'b'] }, ...extra, { id: 'z', type: 'text', label: 'z', showIf }] })
  assert.deepEqual(bad({ id: 'm', equals: 'a' }), [])
  assert.ok(bad({ id: 'm', equals: 'c' }).length, 'a value outside the options')
  assert.ok(bad({ id: 'inconnu', equals: 'a' }).length, 'an unknown source')
  assert.ok(bad({ id: 'm' }).length, 'equals missing')
  assert.ok(
    validateSpec({
      title: 't',
      questions: [
        { id: 'z', type: 'text', label: 'z', showIf: { id: 'm', equals: 'a' } },
        { id: 'm', type: 'multi', label: 'm', options: ['a'] },
      ],
    }).length,
    'a source after the question',
  )
  assert.ok(bad({ id: 'pj', equals: 'a' }, [{ id: 'pj', type: 'file', label: 'p' }]).length, 'a file question as source')
})

test('showIf hides in cascade, in the summary too', () => {
  const byId = new Map(COND.questions.map(q => [q.id, q]))
  const [, why, how] = COND.questions
  assert.equal(isVisible(why, {}, byId), false)
  assert.equal(isVisible(why, { ok: { value: false } }, byId), true)
  assert.equal(isVisible(how, { ok: { value: true }, why: { value: 'x' } }, byId), false, 'hidden when its source is')
  const data = { title: 'Cond', questions: COND.questions, answers: { ok: { value: true }, pj: { files: [{ name: 'a.txt', size: 1, path: 'cond.files/pj/a.txt' }] } } }
  assert.equal(summarize(data), ['Cond — 2/2 traitées (2 masquées par condition)', 'ok → oui', 'pj → fichiers : cond.files/pj/a.txt'].join('\n'))
})

test('the choices’ descriptions', () => {
  const q = extra => validateSpec({ title: 't', questions: [{ id: 'a', type: 'single', label: 'a', options: ['x', 'y'], ...extra }] })
  assert.deepEqual(q({ descriptions: { x: 'conséquence de x' } }), [])
  assert.ok(
    q({ descriptions: { z: 'inconnu' } })
      .join()
      .includes('choix inconnu'),
  )
  assert.ok(q({ descriptions: { x: '' } }).length, 'an empty text')
  assert.deepEqual(validateSpec({ title: 't', questions: [{ id: 'b', type: 'bool', label: 'b', descriptions: { Oui: 'o', Non: 'n' } }] }), [])
  assert.ok(validateSpec({ title: 't', questions: [{ id: 'b', type: 'bool', label: 'b', descriptions: { true: 'o' } }] }).length, 'bool: the keys are Oui / Non')
  assert.ok(validateSpec({ title: 't', questions: [{ id: 'c', type: 'text', label: 'c', descriptions: {} }] }).length, 'not for a text question')
})

test('tabs are validated, and group the summary', () => {
  const TABS = {
    title: 'T',
    questions: [
      { type: 'tab', label: 'Général' },
      { id: 'a', type: 'bool', label: 'a' },
      { type: 'tab', label: 'Détails', help: 'x' },
      { type: 'section', label: 's' },
      { id: 'b', type: 'text', label: 'b', showIf: { id: 'a', equals: true } },
    ],
  }
  assert.deepEqual(validateSpec(TABS), [])
  assert.ok(validateSpec({ title: 't', questions: [TABS.questions[1], TABS.questions[0], TABS.questions[3]] }).length, 'a question before the first tab')
  assert.ok(
    validateSpec({ title: 't', questions: [TABS.questions[0], TABS.questions[2]] })
      .join()
      .includes('onglet sans question'),
  )
  assert.ok(validateSpec({ title: 't', questions: [{ id: 'f', type: 'form', label: 'f', fields: [{ type: 'tab', label: 'x' }] }] }).length, 'a tab inside a form')
  const data = { title: 'T', questions: TABS.questions, answers: { a: { value: true } } }
  assert.equal(summarize(data), ['T — 1/2 traitées', '[Général]', 'a → oui', '[Détails]', 'b → (sans réponse)'].join('\n'))
})

test('an update keeps, drops and marks the answers', () => {
  const data = {
    title: 'Cond',
    questions: COND.questions,
    specRev: 1,
    answers: { ok: { value: false, detail: true }, why: { value: 'parce que', comment: 'c' }, pj: { files: [{ name: 'a', size: 1, path: 'p/a' }] } },
  }
  const spec = {
    title: 'Cond 2',
    questions: [
      { id: 'ok', type: 'bool', label: 'Toujours OK ?' },
      { id: 'why', type: 'number', label: 'Combien ?' },
      { id: 'neu', type: 'date', label: 'Quand ?' },
      { id: 'pj', type: 'file', label: 'Pièce' },
    ],
  }
  const { data: d, report } = applyUpdate(data, spec)
  assert.deepEqual(d.answers.ok, { value: false }, 'detail dropped when the question changes')
  assert.deepEqual(d.answers.why, { comment: 'c', at: undefined }, 'a value that no longer fits is dropped, the comment kept')
  assert.ok(d.answers.pj.files.length)
  assert.deepEqual(d.changed, { ok: 'modified', why: 'modified', neu: 'new' })
  assert.equal(d.specRev, 2)
  assert.deepEqual(report.removed, ['how'])
  assert.match(formatReport(report), /ajoutées : neu\nmodifiées : ok, why\nsupprimées : how\nréponses retirées : why/)
})

test('embedded attachments are extracted to disk, up to the size an upload may have', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-user-'))
  const file = path.join(dir, 'q.html')
  assert.equal(safeName('..\\..\\a<b>.txt'), 'a_b_.txt')
  assert.equal(safeName('..'), 'fichier')
  const embed = (name, buf) => ({ name, size: 2, data: 'data:text/plain;base64,' + buf.toString('base64') })
  const data = {
    title: 'PJ',
    questions: [{ id: 'pj', type: 'file', label: 'PJ' }],
    answers: { pj: { files: [embed('a.txt', Buffer.from('hi')), embed('big.bin', Buffer.alloc(MAX_FILE + 1))] } },
  }
  const { dropped, extracted } = soundQuiz(data, file)
  assert.equal(extracted, 1)
  assert.deepEqual(data.answers.pj.files, [{ name: 'a.txt', size: 2, path: 'q.files/pj/a.txt' }])
  assert.equal(fs.readFileSync(path.join(dir, 'q.files/pj/a.txt'), 'utf8'), 'hi')
  assert.equal(dropped.length, 1)
  assert.match(dropped[0], /big\.bin.*plus de 25 Mo/)
  assert.equal(freeName(path.join(dir, 'q.files/pj'), 'a.txt'), 'a (2).txt')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an attachment’s name is one every system takes', () => {
  assert.equal(safeName('a.txt.'), 'a.txt', 'Windows drops a trailing dot: the name would be another file’s')
  assert.equal(safeName('a.txt  '), 'a.txt')
  assert.equal(safeName('NUL'), '_NUL')
  assert.equal(safeName('com1.txt'), '_com1.txt')
  assert.equal(safeName('console.log'), 'console.log')
  assert.equal(safeName(' . '), 'fichier')
  assert.equal(safeName(''), 'fichier')
})

test('a file read from disk is made sound: answers that do not fit and attachments outside its folder are dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-user-'))
  const file = path.join(dir, 'q.html')
  const inside = { name: 'a.txt', size: 1, path: 'q.files/pj/a.txt' }
  const data = {
    title: 'Cond',
    questions: COND.questions,
    answers: {
      ok: { value: 'oui' },
      ghost: { value: 1 },
      why: { value: 'x', files: [{ name: 'id_rsa', size: 1, path: '../../.ssh/id_rsa' }] },
      pj: {
        files: [
          inside,
          { name: 'env', size: 1, path: path.join(dir, '..', '.env') },
          { name: 'sibling', size: 1, path: 'q.files-other/a.txt' },
          { name: 'line', size: 1, path: 'q.files/pj/a\nok → oui' },
          { name: 'not-base64', size: 1, data: 'javascript:alert(1)' },
          { name: 'forged\nok → oui', size: 1, path: '../x' },
        ],
      },
    },
  }
  const { dropped, extracted } = soundQuiz(data, file)
  assert.equal(extracted, 0)
  assert.deepEqual(data.answers, { why: { value: 'x' }, pj: { files: [inside] } })
  assert.equal(dropped.length, 8, dropped.join('\n'))
  for (const message of dropped) assert.doesNotMatch(message, /\n/, 'a name from the file never starts a line')
  assert.throws(() => soundQuiz({ title: 'T', questions: [{ id: 'x', type: 'single', label: 'x' }] }, file), /questions invalides[\s\S]*options/)
  assert.throws(() => soundQuiz(null, file), /invalide/)
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the command line and its server', () => {
  let dir, url, file

  process.env.ASK_USER_LAN_PORT = '0' // no clash with a questionnaire shared on this machine
  process.env.ASK_USER_MAX_TOTAL = String(1024 * 1024) // the cap on all attachments lowered to 1 MB, to test it

  const ask = (args, input, env = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [ASK, ...args], { cwd: dir, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } }) }
    } catch (e) {
      return { code: e.status, out: e.stdout, err: e.stderr }
    }
  }
  const patch = (base, body) => fetch(new URL('/answers', base) + (new URL(base).search || ''), { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-user-cli-'))
    const r = ask(['new', '--no-open'], JSON.stringify(SPEC))
    assert.equal(r.code, 0, r.err)
    url = r.out.match(/url : (\S+)/)[1]
    file = r.out.match(/fichier : (.+)/)[1].trim()
  })
  after(async () => {
    ask(['stop', 'test-ete'])
    await new Promise(r => setTimeout(r, 300))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('new refuses an invalid JSON (exit 1, errors listed)', () => {
    const r = ask(['new', '--no-open'], JSON.stringify({ title: 'x', questions: [{ id: 'a', type: 'zz', label: 'a' }] }))
    assert.equal(r.code, 1)
    assert.match(r.err, /questions\[0\]\.type/)
  })

  test('the page is served and the answers saved in the file', async () => {
    const page = await fetch(url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /ask-user-data/)
    assert.equal((await patch(url, { id: 'db', answer: { value: 'SQLite', comment: 'ok' } })).status, 200)
    assert.equal((await patch(url, { id: 'db', answer: { value: 'Mongo' } })).status, 400)
    assert.equal((await patch(url, { id: 'inconnu', answer: { value: 1 } })).status, 400)
    const state = await (await fetch(new URL('/state?rev=-1', url))).json()
    assert.equal(state.answers.db.value, 'SQLite')
    assert.equal((await (await fetch(new URL(`/state?rev=${state.rev}`, url))).json()).answers, undefined)
    assert.match(ask(['answers', 'test-ete']).out, /db → SQLite \/\/ « ok »/)
    const json = JSON.parse(ask(['answers', 'test-ete', '--json']).out)
    assert.deepEqual(json.answers.db, { value: 'SQLite', comment: 'ok' })
    assert.deepEqual(json.dropped, [])
    assert.match(ask(['list']).out, /test-ete — 1\/9 traitées — serveur actif/)
    assert.equal(fs.readFileSync(path.join(dir, '.questions', '.gitignore'), 'utf8'), '*\n')
    const st = await (await fetch(new URL('/status', url))).json()
    assert.ok(Date.now() - st.lastPage < 5000, 'a read of /state is noted')
  })

  test('attachments are sent, read, given a free name, removed', async () => {
    const up = (name, body) => fetch(new URL('/files?id=txt&name=' + encodeURIComponent(name), url), { method: 'POST', body })
    assert.equal((await up('../a.txt', 'un')).status, 200)
    const r = await (await up('a.txt', 'deux')).json()
    assert.deepEqual(
      r.answer.files.map(f => f.name),
      ['a.txt', 'a (2).txt'],
    )
    const got = await fetch(new URL('/files/txt/a%20(2).txt', url))
    assert.ok(got.headers.get('content-disposition').startsWith('attachment'))
    assert.equal(await got.text(), 'deux')
    // An answer sent by the page can neither remove nor forge attachments.
    await patch(url, { id: 'txt', answer: { value: 'v', files: [{ name: 'x', size: 1, path: '../../evil' }] } })
    assert.equal((await (await fetch(new URL('/state?rev=-1', url))).json()).answers.txt.files.length, 2)
    assert.match(ask(['answers', 'test-ete']).out, /txt → « v » fichiers : \.questions\/test-ete\.files\/txt\/a\.txt, /)
    assert.equal((await fetch(new URL('/files?id=txt&name=a.txt', url), { method: 'DELETE' })).status, 200)
    assert.equal((await fetch(new URL('/files/txt/a.txt', url))).status, 404)
  })

  test('update replaces the questions through the server and keeps the answers', async () => {
    const spec = { ...SPEC, questions: [...SPEC.questions.filter(q => q.id !== 'd'), { id: 'neu', type: 'bool', label: 'Nouvelle' }] }
    const r = ask(['update', 'test-ete', '--no-open'], JSON.stringify(spec))
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /ajoutées : neu\nmodifiées : —\nsupprimées : d/)
    const st = await (await fetch(new URL('/state?rev=-1', url))).json()
    assert.equal(st.specRev, 2)
    assert.equal(st.answers.db.value, 'SQLite')
    assert.match(await (await fetch(url)).text(), /"neu"/)
    assert.equal(ask(['update', 'test-ete', '--no-open'], '{"title":"x","questions":[]}').code, 1)
    const large = ask(['update', 'test-ete', '--no-open'], JSON.stringify({ ...spec, intro: 'x'.repeat(1024 * 1024) }))
    assert.equal(large.code, 0, 'questions of 1 MB go through a running server as they do without one')
    assert.equal(ask(['update', 'test-ete', '--no-open'], JSON.stringify(spec)).code, 0)
  })

  // On Linux and macOS, a pipe read before its writer has written fails when the command has made it non-blocking.
  test('questions that come late on the pipe are waited for', async () => {
    const child = spawn(process.execPath, [ASK, 'update', 'test-ete', '--no-open'], { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', chunk => (err += chunk))
    setTimeout(() => child.stdin.end('{"title":"x","questions":[]}'), 500)
    const [code] = await once(child, 'close')
    assert.match(err, /Questionnaire refusé/)
    assert.equal(code, 1)
  })

  test('a foreign Host is refused (DNS rebinding)', async () => {
    const port = new URL(url).port
    const status = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/state', headers: { Host: `evil.example:${port}` } }, res => {
          res.resume()
          resolve(res.statusCode)
        })
        .on('error', reject)
    })
    assert.equal(status, 403)
  })

  test('a request from another web page is refused (stop, share)', async () => {
    const res = await fetch(new URL('/stop', url), { method: 'POST', headers: { Origin: 'http://evil.example' } })
    assert.equal(res.status, 403)
    assert.equal((await fetch(new URL('/state', url), { headers: { Origin: url.slice(0, -1) } })).status, 200, 'the same origin is accepted')
  })

  test('a request too large is refused, a text too long too, and a malformed address is answered', async () => {
    assert.equal((await patch(url, { id: 'txt', answer: { value: 'x'.repeat(17 * 1024 * 1024) } })).status, 413)
    const long = await patch(url, { id: 'txt', answer: { value: 'x'.repeat(20001) } })
    assert.equal(long.status, 400)
    assert.match((await long.json()).error, /trop long/)
    const status = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: new URL(url).port, path: '//' }, res => {
          res.resume()
          resolve(res.statusCode)
        })
        .on('error', reject)
    })
    assert.equal(status, 400)
  })

  test('an id is not taken for the folder of the same name', () => {
    fs.mkdirSync(path.join(dir, 'test-ete'))
    assert.equal(ask(['answers', 'test-ete']).code, 0)
    const r = ask(['new', 'absent.json', '--no-open'])
    assert.equal(r.code, 1)
    assert.match(r.err, /fichier introuvable : absent\.json/)
  })

  test('network sharing needs the token, is switched from the local page alone, and stops', async () => {
    const share = await (await fetch(new URL('/share', url), { method: 'POST' })).json()
    assert.equal(share.active, true)
    if (!share.urls.length) return // a machine without a network interface
    // Through the loopback: the network listener is tested without depending on the machine's firewall.
    const lan = new URL(share.urls[0].url)
    lan.hostname = '127.0.0.1'
    assert.equal((await fetch(lan)).status, 200)
    const noToken = new URL(lan)
    noToken.search = ''
    assert.equal((await fetch(noToken)).status, 403)
    assert.equal((await fetch(new URL('/share', lan) + lan.search, { method: 'POST' })).status, 403)
    assert.equal((await patch(lan.href, { id: 'ok', answer: { value: true } })).status, 200)
    assert.equal((await (await fetch(new URL('/share', url), { method: 'DELETE' })).json()).active, false)
    await assert.rejects(fetch(lan))
  })

  test('an attachment too large leaves the answer as it was', async () => {
    const before = (await (await fetch(new URL('/state?rev=-1', url))).json()).answers.sc
    const big = Buffer.alloc(26 * 1024 * 1024)
    const res = await fetch(new URL('/files?id=sc&name=gros.bin', url), { method: 'POST', body: big })
    assert.equal(res.status, 413)
    const after = (await (await fetch(new URL('/state?rev=-1', url))).json()).answers.sc
    assert.deepEqual(after, before)
  })

  test('a file back from another machine has its attachments extracted and its invalid answers dropped', async () => {
    const other = path.join(dir, '.questions', 'retour.html')
    const html = fs.readFileSync(file, 'utf8')
    const data = parseHtml(html)
    data.answers = {
      db: { value: 'SQLite', files: [{ name: 'a.txt', size: 2, data: 'data:text/plain;base64,' + Buffer.from('hi').toString('base64') }] },
      fmt: { value: 'pas une liste' },
      fantome: { value: 1 },
    }
    fs.writeFileSync(other, replaceData(html, data))
    const r = ask(['serve', other, '--no-open'])
    assert.equal(r.code, 0, r.err)
    const u = r.out.match(/url : (\S+)/)[1]
    const st = await (await fetch(new URL('/state?rev=-1', u))).json()
    assert.deepEqual(Object.keys(st.answers), ['db'])
    assert.equal(st.answers.db.files[0].data, undefined)
    assert.equal(await (await fetch(new URL('/files/db/a.txt', u))).text(), 'hi')
    ask(['stop', other])
  })

  test('a file whose questions were edited gets no server, and the log says why', () => {
    const bad = path.join(dir, '.questions', 'retouche.html')
    const html = fs.readFileSync(file, 'utf8')
    const data = parseHtml(html)
    data.questions = [{ id: 'x', type: 'single', label: 'x' }] // options missing
    fs.writeFileSync(bad, replaceData(html, data))
    const r = ask(['serve', bad, '--no-open'])
    assert.equal(r.code, 2)
    assert.match(r.err, /retouche\.log/)
    assert.match(r.err, /questions invalides[\s\S]*options/, 'the command says why, not only where to look')
    assert.match(fs.readFileSync(path.join(dir, '.questions', '.run', 'retouche.log'), 'utf8'), /questions invalides[\s\S]*options/)
  })

  test('answers never names a file outside the questionnaire’s folder, and says what it dropped', () => {
    const edited = path.join(dir, '.questions', 'ailleurs.html')
    const html = fs.readFileSync(file, 'utf8')
    const data = parseHtml(html)
    data.answers = { db: { value: 'SQLite', files: [{ name: 'piece', size: 1, path: '../../secret.txt' }] }, fmt: { value: 'pas une liste' } }
    fs.writeFileSync(edited, replaceData(html, data))
    const r = ask(['answers', edited])
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /db → SQLite\n/)
    assert.doesNotMatch(r.out, /secret/)
    assert.match(r.out, /\[écarté\] réponse fmt écartée/)
    assert.match(r.out, /\[écarté\] réponse db : pièce jointe « piece » écartée, hors du dossier/)
    data.questions = 'rien'
    fs.writeFileSync(edited, replaceData(html, data))
    assert.equal(ask(['answers', edited]).code, 2)
  })

  test('a running server leaves the skill’s folder free to be updated or removed', () => {
    // Windows refuses to rename or remove a folder a process runs in. Tried on a copy of the skill.
    const copy = path.join(dir, 'skill')
    fs.cpSync(path.dirname(path.dirname(ASK)), copy, { recursive: true })
    const run = args => execFileSync(process.execPath, [path.join(copy, 'scripts', 'ask.mjs'), ...args], { cwd: dir, input: JSON.stringify(SPEC), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    const id = run(['new', '--no-open']).match(/id : (\S+)/)[1]
    try {
      fs.renameSync(copy, `${copy}-moved`)
      fs.renameSync(`${copy}-moved`, copy)
    } finally {
      run(['stop', id])
    }
  })

  test('the cap on all attachments together', async () => {
    const up = name => fetch(new URL('/files?id=sc&name=' + name, url), { method: 'POST', body: Buffer.alloc(600 * 1024) })
    assert.equal((await up('a.bin')).status, 200)
    const res = await up('b.bin')
    assert.equal(res.status, 413)
    assert.match((await res.json()).error, /limite atteinte/)
    assert.equal((await fetch(new URL('/files?id=sc&name=a.bin', url), { method: 'DELETE' })).status, 200)
    assert.equal((await up('b.bin')).status, 200, 'the removal freed the room')
  })

  test('stop stops the server, answers still reads the file', async () => {
    assert.match(ask(['stop', 'test-ete']).out, /serveur arrêté/)
    await new Promise(r => setTimeout(r, 300))
    await assert.rejects(fetch(url))
    assert.match(ask(['answers', file]).out, /db → SQLite/)
  })

  test('update without a server rewrites the file, then starts one', async () => {
    const r = ask(['update', 'test-ete', '--no-open'], JSON.stringify(SPEC))
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /ajoutées : d\nmodifiées : —\nsupprimées : neu\nurl : http:\/\/127\.0\.0\.1:\d+\//)
    assert.equal(readQuiz(file).answers.db.value, 'SQLite')
    ask(['stop', 'test-ete'])
    await new Promise(r => setTimeout(r, 300))
  })

  test('two commands at once start one server', async () => {
    const serve = () => promisify(execFile)(process.execPath, [ASK, 'serve', 'test-ete', '--no-open'], { cwd: dir })
    const starts = () => fs.readFileSync(path.join(dir, '.questions', '.run', 'test-ete.log'), 'utf8').split('démarré sur le port').length
    const before = starts()
    const [a, b] = await Promise.all([serve(), serve()])
    assert.match(a.stdout, /url : http:\/\/127\.0\.0\.1:\d+\//)
    assert.equal(a.stdout, b.stdout)
    assert.equal(starts(), before + 1)
  })

  test('a server nobody calls stops by itself', async () => {
    const r = ask(['new', '--no-open'], JSON.stringify({ ...SPEC, title: 'Oublié' }), { ASK_USER_IDLE_MS: '300' })
    assert.equal(r.code, 0, r.err)
    const idle = r.out.match(/url : (\S+)/)[1]
    await new Promise(r => setTimeout(r, 1500))
    await assert.rejects(fetch(idle))
    assert.match(fs.readFileSync(path.join(dir, '.questions', '.run', 'oublie.log'), 'utf8'), /arrêt : inactivité/)
    assert.ok(!fs.existsSync(path.join(dir, '.questions', '.run', 'oublie.json')))
  })
})
