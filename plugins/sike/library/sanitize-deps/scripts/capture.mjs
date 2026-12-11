#!/usr/bin/env node
// capture.mjs - deterministic visual + DOM capture of routes x viewports, driven through playwright-cli (run-code).
//
// Usage:
//   node capture.mjs --base http://127.0.0.1:5173 --routes routes.json --out shots/before \
//        [--viewports 1280x800,375x667] [--mask "#promo,.ad"] [--time 2024-01-01T12:00:00Z] \
//        [--auth auth.json] [--mocks mocks.json] [--har api.har] [--warmup N | --no-warmup] [--stable-shots N] \
//        [--session qa-capture] [--browser chrome] [--reduced-motion reduce|no-preference] [--no-seed-random] [--keep-open]
//
// routes.json:
//   [ "/", "/about.html",
//     { "name": "cart", "path": "/cart", "waitFor": "#cart-ready", "mask": [".eta"], "auth": "user" },
//     { "name": "not-found", "path": "/no-such-page", "expectStatus": 404 },
//     { "name": "login-redirect", "path": "/admin", "expectRedirect": "/login" } ]
//
// auth.json (one entry per profile; values "${VAR}" are read from the environment, never write secrets in the file):
//   { "user": { "steps": [ { "goto": "/login" }, { "fill": ["#email", "${E2E_EMAIL}"] }, { "fill": ["#password", "${E2E_PASSWORD}"] },
//                          { "click": "button[type=submit]" }, { "waitForURL": "**/dashboard**" } ] },
//     "admin": { "storageState": "C:/…/admin.json" } }
//   Login runs ONCE PER INVOCATION against --base (so BEFORE and AFTER each log into their own server / database),
//   then every route with "auth": "<profile>" is captured in a fresh context carrying that storage state.
//
// mocks.json (same network fakes as the project's e2e, e.g. an external login API simulated with page.route):
//   [ { "url": "**/api/auth/login", "method": "POST", "status": 200, "json": { "token": "t", "user": { "name": "E2E" } } },
//     { "url": "**/api/data/**", "bodyFile": "C:/…/fixtures/data.json", "contentType": "application/json" },
//     { "url": "**/tiles/**", "abort": true } ]
//   Applied to every context (login AND captures) before navigation; "method" optional. The FIRST entry whose url (and
//   method) matches answers: specific entries first, a catch-all ("**/api/**", abort) LAST. Mocks win over --har.
//   --har api.har: requests found in the HAR are answered from it (routeFromHAR, notFound: fallback to the network).
//   Only BROWSER requests are faked: a fetch made by the server during SSR is not (say so in the report's limits).
//   BEFORE and AFTER must use the same mocks: their sha256 is recorded in report.json and compared by visual-compare.
//
// Determinism:
//   - warm-up: every route x viewport is captured once and discarded before the real pass (default 1 pass). Measured on a
//     Next.js app: the first capture after server start differed from the next ones on 9/12 shots (server-side caches).
//   - stable shots: inside each capture, screenshots are repeated until two consecutive ones are byte-identical
//     (max --stable-shots, default 3); otherwise the capture is reported "unstable".
//   - fixed clock, animations finished/cancelled, caret hidden, fonts awaited, masks.
//   - Math.random replaced by a seeded PRNG in every page (same sequence on each load), unless --no-seed-random: positions /
//     effects drawn at random client-side are then identical between BEFORE and AFTER. Not covered: randomness drawn
//     server-side (SSR), crypto.getRandomValues/randomUUID, a library that changes how many random numbers it draws.
//     Still differing -> mask the zone (and list it in the limits).
//
// Route sanity (exit 3 when any is found — fix routes.json before comparing anything):
//   - unexpected-redirect : the final URL differs from the requested one and the route does not declare "expectRedirect"
//                           (typical: a page behind login redirected to "/?redirect=…": it was NOT tested).
//   - unexpected-status   : document HTTP status >= 400 without "expectStatus", or different from "expectStatus".
//                           When the status is the expected one, the browser's own "Failed to load resource: … status of
//                           404" for THAT document (console + response) is expected: dropped, counted in "expectedErrors"
//                           (every other console error of the page is kept).
//   - duplicate-capture   : two different routes give byte-identical PNG + text in the same viewport (they show the
//                           same page: one of them is not what you think). Declare "sameAs": "<route name>" if intended
//                           (on either route; the links must connect every route of the identical group).
//   - auth-failed         : a login flow ended on a page matching its "failIfURL" (default: still on the first "goto");
//                           the routes of that profile are skipped (captures[].skipped), not counted as failures.
//   - unstable-capture    : --stable-shots consecutive screenshots all differed (animation, lazy content, late font).
//
// Outputs in --out:
//   <viewport>/<route>.png            full-page screenshot (masked zones painted #FF00FF)
//   <viewport>/<route>.aria.yml       accessibility snapshot (masked zones blanked)
//   <viewport>/<route>.txt            document.body.innerText
//   <viewport>/<route>.layout.json    per-element box + computed-style digest
//   report.json                       per capture: final url, HTTP status, console/page errors, failed requests,
//                                     HTTP>=400, stability; plus routeIssues[]
//   The four files of a route left in --out by an earlier run are removed before its capture: a capture that fails or is
//   skipped leaves none of them standing for this run (a failed one may leave the screenshot it had time to write).
// Exit: 0 ok · 1 capture failure(s) (a route that could not be captured) · 2 usage · 3 route sanity issue(s), login
//       failure included (listed above)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';

const { opt, need, num, flag } = parseArgs(process.argv.slice(2), {
  values: ['base', 'routes', 'out', 'viewports', 'mask', 'time', 'auth', 'mocks', 'har', 'warmup', 'stable-shots', 'session', 'browser', 'reduced-motion'],
  flags: ['no-warmup', 'no-seed-random', 'keep-open'],
});
const base = need('base').replace(/\/$/, '');
const warmup = flag('no-warmup') ? 0 : num('warmup', 1, { integer: true });
const stableShots = Math.max(1, num('stable-shots', 3, { integer: true }));
const routes = JSON.parse(fs.readFileSync(need('routes'), 'utf8')).map(normRoute);
const out = path.resolve(need('out'));
// run-code is given file names under --out: refused here, before a browser session exists (see cli())
if (process.platform === 'win32' && /["%\r\n]/.test(out)) die(`--out ${out}: cannot be passed through cmd.exe (contains ", % or a line break)`);
const viewports = (opt('viewports') || '1280x800,375x667').split(',').map(s => {
  const [w, h] = s.trim().split('x').map(Number);
  if (!w || !h) die(`bad viewport ${s}`);
  return { name: `${w}x${h}`, width: w, height: h };
});
const globalMask = (opt('mask') || '').split(',').map(s => s.trim()).filter(Boolean);
const fixedTime = Date.parse(opt('time') || '2024-01-01T12:00:00Z');
if (Number.isNaN(fixedTime)) die(`bad --time ${opt('time')}`);
const session = opt('session') || `sanitize-capture-${process.pid}`;
const reducedMotion = opt('reduced-motion') || 'no-preference';
const seedRandom = !flag('no-seed-random');
const authCfg = opt('auth') ? JSON.parse(fs.readFileSync(opt('auth'), 'utf8')) : {};
for (const r of routes) if (r.auth && !authCfg[r.auth]) die(`route ${r.name}: auth profile "${r.auth}" not defined in --auth`);
const names = new Set(); for (const r of routes) { if (names.has(r.name)) die(`duplicate route name ${r.name}`); names.add(r.name); }
const mocks = opt('mocks') ? JSON.parse(fs.readFileSync(opt('mocks'), 'utf8')).map((m, i) => {
  if (!m.url) die(`mocks[${i}]: "url" (glob) required`);
  if (m.bodyFile) { m.body = fs.readFileSync(m.bodyFile, 'utf8'); delete m.bodyFile; }
  return m;
}) : [];
const har = opt('har') ? path.resolve(opt('har')) : null;
if (har && !fs.existsSync(har)) die(`--har ${har}: not found`);
const mocksDigest = mocks.length || har ? crypto.createHash('sha256').update(JSON.stringify(mocks)).update(har ? fs.readFileSync(har) : '').digest('hex').slice(0, 16) : null;
const authSteps = Object.fromEntries(Object.entries(authCfg).map(([k, c]) => [k, expandEnv(c.steps || [])])); // fail on a missing env var before opening the browser
const tmpDir = path.join(out, '.runcode');
fs.mkdirSync(tmpDir, { recursive: true });

// ---- browser session -------------------------------------------------------------------------------------------
const openArgs = [`-s=${session}`, 'open', 'about:blank'];
if (opt('browser')) openArgs.push(`--browser=${opt('browser')}`);
cli(openArgs, { allowFail: false });

const report = { base, fixedTime: new Date(fixedTime).toISOString(), session, reducedMotion, seedRandom, warmup, stableShots, mocks: mocksDigest ? { count: mocks.length, har: har ? path.basename(har) : null, sha256: mocksDigest } : null, browser: null, auth: {}, captures: [], routeIssues: [] };
let failures = 0;
try {
  // ---- login (once per profile, against THIS base) ---------------------------------------------------------------
  const states = {};
  for (const prof of [...new Set(routes.map(r => r.auth).filter(Boolean))]) {
    const cfg = authCfg[prof];
    if (cfg.storageState) { states[prof] = JSON.parse(fs.readFileSync(cfg.storageState, 'utf8')); report.auth[prof] = { source: 'storageState file' }; continue; }
    const steps = authSteps[prof];
    const firstGoto = steps.find(s => s.goto)?.goto;
    const res = runCode(`login-${prof}`, loginFn(), { base, steps, failIfURL: cfg.failIfURL ?? firstGoto ?? null, viewport: viewports[0], mocks, har });
    if (!res.ok) { report.routeIssues.push({ code: 'auth-failed', profile: prof, detail: res.error }); console.error(`AUTH FAIL ${prof}: ${res.error.slice(0, 300)}`); continue; }
    states[prof] = res.data.state;
    report.auth[prof] = { source: 'login steps', landedOn: stripBase(res.data.url), cookies: res.data.state.cookies.length };
    console.log(`auth ${prof}: logged in, landed on ${stripBase(res.data.url)} (${res.data.state.cookies.length} cookies)`);
  }

  // ---- warm-up passes (discarded) --------------------------------------------------------------------------------
  for (let w = 0; w < warmup; w++) {
    for (const vp of viewports) for (const r of routes) {
      if (r.auth && !states[r.auth]) continue;
      const res = runCode(`warm-${vp.name}-${r.name}`, captureFn(), params(r, vp, path.join(tmpDir, 'warm.png'), states));
      if (!res.ok) console.error(`warm-up ${vp.name} ${r.name} failed (ignored, the real pass will report it)`);
    }
    console.log(`warm-up pass ${w + 1}/${warmup} done`);
  }

  // ---- real pass ---------------------------------------------------------------------------------------------------
  for (const vp of viewports) {
    fs.mkdirSync(path.join(out, vp.name), { recursive: true });
    for (const r of routes) {
      // what an earlier run left in the same --out must not stand for this capture, whether it is skipped, fails or succeeds
      const stem = path.join(out, vp.name, r.name);
      for (const ext of ['png', 'aria.yml', 'txt', 'layout.json']) fs.rmSync(`${stem}.${ext}`, { force: true });
      // login failed: already an auth-failed route issue (exit 3), not a capture failure of this route
      if (r.auth && !states[r.auth]) { report.captures.push({ route: r.name, viewport: vp.name, ok: false, skipped: 'auth-failed', error: `auth profile ${r.auth} unavailable` }); continue; }
      const shot = `${stem}.png`;
      const t0 = Date.now();
      const res = runCode(`${vp.name}-${r.name}`, captureFn(), params(r, vp, shot, states));
      if (!res.ok) {
        failures++;
        report.captures.push({ route: r.name, viewport: vp.name, ok: false, error: res.error.slice(0, 2000) });
        console.error(`FAIL ${vp.name} ${r.name}: ${res.error.slice(0, 300)}`);
        continue;
      }
      const data = res.data;
      report.browser = data.browser;
      fs.writeFileSync(`${stem}.aria.yml`, data.aria + '\n');
      fs.writeFileSync(`${stem}.txt`, data.text + '\n');
      fs.writeFileSync(`${stem}.layout.json`, JSON.stringify(data.layout, null, 0).replace(/\],\[/g, '],\n['));
      const { aria, text, layout, ...meta } = data;
      // expected error status: the browser logs the document's own 4xx/5xx — not a regression signal
      if (r.expectStatus != null && meta.status === r.expectStatus) {
        const isDoc = u => normPath(stripBase(u || '/')) === normPath(stripBase(meta.url));
        const c0 = meta.console.length, b0 = meta.badResponses.length;
        meta.console = meta.console.filter(c => !(String(c.text).includes(`status of ${r.expectStatus}`) && (!c.url || isDoc(c.url))));
        meta.badResponses = meta.badResponses.filter(b => !(b.status === r.expectStatus && isDoc(b.url)));
        meta.expectedErrors = (c0 - meta.console.length) + (b0 - meta.badResponses.length);
      }
      meta.url = stripBase(meta.url);
      report.captures.push({ route: r.name, path: r.path, viewport: vp.name, ok: true, ms: Date.now() - t0, ...meta });
      // route sanity
      const issues = [];
      const want = r.expectRedirect ? normPath(r.expectRedirect) : normPath(r.path);
      const got = normPath(meta.url);
      if (r.expectRedirect ? !got.startsWith(want) : got !== want) issues.push({ code: 'unexpected-redirect', detail: `${r.path} -> ${meta.url}${r.auth ? ` (auth "${r.auth}": session rejected?)` : ' (behind login? declare "auth", or "expectRedirect" if the redirect is the point)'}` });
      if (r.expectStatus != null ? meta.status !== r.expectStatus : meta.status >= 400) issues.push({ code: 'unexpected-status', detail: `${r.path}: HTTP ${meta.status}${r.expectStatus != null ? ` (expected ${r.expectStatus})` : ''}` });
      if (!meta.stable) issues.push({ code: 'unstable-capture', detail: `${r.path}: ${stableShots} consecutive screenshots all differed (animation, lazy content, late font?)` });
      for (const i of issues) report.routeIssues.push({ ...i, route: r.name, viewport: vp.name });
      const n = meta.console.length + meta.pageErrors.length + meta.failedRequests.length + meta.badResponses.length;
      console.log(`${issues.length ? 'WARN' : 'ok  '} ${vp.name} ${r.name}  ${Date.now() - t0}ms  status=${meta.status}${got !== normPath(r.path) ? ` -> ${meta.url}` : ''}  shots=${meta.shots}  issues=${n}${issues.length ? '  ' + issues.map(i => i.code).join(',') : ''}`);
    }
  }
} finally {
  if (!flag('keep-open')) cli([`-s=${session}`, 'close'], { allowFail: true });
  fs.rmSync(tmpDir, { recursive: true, force: true }); // also removes generated scripts that embedded credentials / cookies
}

// ---- duplicates: different routes rendering the same page --------------------------------------------------------
for (const vp of viewports) {
  const groups = new Map();
  for (const r of routes) {
    const png = path.join(out, vp.name, `${r.name}.png`), txt = path.join(out, vp.name, `${r.name}.txt`);
    // only a capture that succeeded has both files (a failed one may leave its screenshot behind)
    if (!report.captures.some(c => c.ok && c.route === r.name && c.viewport === vp.name)) continue;
    const h = crypto.createHash('sha256').update(fs.readFileSync(png)).update(fs.readFileSync(txt)).digest('hex');
    groups.set(h, [...(groups.get(h) || []), r]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    // declared = the sameAs links (either direction, any member) connect the whole group
    const seen = new Set([g[0].name]);
    for (let grew = true; grew;) { grew = false; for (const r of g) if (!seen.has(r.name) && g.some(o => seen.has(o.name) && (r.sameAs === o.name || o.sameAs === r.name))) { seen.add(r.name); grew = true; } }
    const declared = g.every(r => seen.has(r.name));
    if (!declared) report.routeIssues.push({ code: 'duplicate-capture', viewport: vp.name, route: g.map(r => r.name).join(','), detail: `identical PNG + text for ${g.map(r => r.path).join(', ')}: only one page was really tested` });
  }
}
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
if (report.routeIssues.length) {
  console.error(`\nROUTE ISSUES (${report.routeIssues.length}) — fix routes.json/auth before comparing:`);
  for (const i of report.routeIssues) console.error(`  ${i.code}  ${i.viewport ?? ''} ${i.route ?? i.profile ?? ''}  ${i.detail ?? ''}`);
}
console.log(`report: ${path.join(out, 'report.json')}`);
process.exit(failures ? 1 : report.routeIssues.length ? 3 : 0);

// ---- helpers for the run-code calls ------------------------------------------------------------------------------
function params(r, vp, shot, states) {
  return {
    url: base + r.path, viewport: vp, shot, fixedTime, reducedMotion, seedRandom, stableShots, mocks, har,
    mask: [...globalMask, ...(r.mask || [])], waitFor: r.waitFor || null, settleMs: r.settleMs ?? 300,
    storageState: r.auth ? states[r.auth] : null,
  };
}
function runCode(label, fnSrc, p) {
  const file = path.join(tmpDir, `${label.replace(/[^\w.-]+/g, '_')}.js`);
  fs.writeFileSync(file, fnSrc.replace('__MOCKS__', () => mocksSrc()).replace('__PARAMS__', () => JSON.stringify(p)));
  const res = cli([`-s=${session}`, '--raw', 'run-code', `--filename=${file}`], { allowFail: true });
  fs.rmSync(file, { force: true });
  let data = null;
  try { data = JSON.parse(res.stdout.trim().split('\n').filter(Boolean).pop()); } catch { data = null; }
  if (!data || res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || '').trim() || `exit ${res.status}` };
  return { ok: true, data };
}
// network fakes, installed on the context before any page exists (same code for login and captures)
function mocksSrc() { return `if (P.har) await ctx.routeFromHAR(P.har, { notFound: 'fallback' });
  // Playwright tries the LAST registered route first: register in reverse so that the FIRST matching entry of mocks.json
  // wins (a catch-all goes LAST); a "method" mismatch falls back to the next matching entry
  for (const m of [...(P.mocks || [])].reverse()) await ctx.route(m.url, route => {
    if (m.method && route.request().method() !== String(m.method).toUpperCase()) return route.fallback();
    if (m.abort) return route.abort();
    const isJson = m.json !== undefined;
    return route.fulfill({ status: m.status ?? 200, headers: m.headers, contentType: m.contentType ?? (isJson ? 'application/json' : undefined), body: isJson ? JSON.stringify(m.json) : (m.body ?? '') });
  });`; }
function expandEnv(v) {
  if (typeof v === 'string') return v.replace(/\$\{(\w+)\}/g, (_, k) => { if (process.env[k] == null) die(`auth: environment variable ${k} is not set`); return process.env[k]; });
  if (Array.isArray(v)) return v.map(expandEnv);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandEnv(x)]));
  return v;
}
function stripBase(u) { return String(u).startsWith(base) ? String(u).slice(base.length) || '/' : String(u); }
function normPath(u) {
  const x = new URL(String(u).startsWith('http') ? u : 'http://h' + (String(u).startsWith('/') ? '' : '/') + u);
  return (x.pathname.replace(/\/+$/, '') || '/') + x.search;
}

// ---- login flow executed inside playwright-cli ---------------------------------------------------------------------
function loginFn() { return String.raw`async page => {
  const P = __PARAMS__;
  const browser = page.context().browser();
  if (!browser) throw new Error('persistent context: cannot create isolated contexts; do not use --persistent');
  const ctx = await browser.newContext({ viewport: { width: P.viewport.width, height: P.viewport.height }, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block' });
  __MOCKS__
  const p = await ctx.newPage();
  try {
    for (const s of P.steps) {
      if (s.goto) await p.goto(P.base + s.goto, { waitUntil: 'load', timeout: 30000 });
      else if (s.fill) await p.locator(s.fill[0]).first().fill(String(s.fill[1]), { timeout: 15000 });
      else if (s.click) await p.locator(s.click).first().click({ timeout: 15000 });
      else if (s.press) await p.locator(s.press[0]).first().press(s.press[1], { timeout: 15000 });
      else if (s.waitForURL) await p.waitForURL(s.waitForURL, { timeout: 30000 });
      else if (s.waitFor) await p.locator(s.waitFor).first().waitFor({ state: 'visible', timeout: 30000 });
      else throw new Error('unknown login step ' + JSON.stringify(Object.keys(s)));
    }
    await p.waitForLoadState('networkidle', { timeout: 30000 });
    const url = p.url();
    if (P.failIfURL && new URL(url).pathname === new URL(P.base + P.failIfURL).pathname) throw new Error('still on ' + P.failIfURL + ' after the login steps: credentials or selectors are wrong');
    return { url, state: await ctx.storageState() };
  } finally { await ctx.close(); }
}`; }

// ---- capture executed inside playwright-cli (vm context: no require/process/fs) ------------------------------------
// Fresh browser context per capture (no cache/cookie/storage carry-over except the declared storage state), fake clock
// installed BEFORE navigation, load + networkidle + fonts, optional selector, clock frozen, Web Animations finished or
// cancelled, then screenshots repeated until two consecutive ones are byte-identical.
function captureFn() { return String.raw`async page => {
  const P = __PARAMS__;
  const browser = page.context().browser();
  if (!browser) throw new Error('persistent context: cannot create isolated contexts; do not use --persistent');
  const ctx = await browser.newContext({
    viewport: { width: P.viewport.width, height: P.viewport.height }, deviceScaleFactor: 1,
    locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light', reducedMotion: P.reducedMotion,
    serviceWorkers: 'block', hasTouch: false, isMobile: false, ...(P.storageState ? { storageState: P.storageState } : {}),
  });
  if (P.seedRandom) await ctx.addInitScript(() => { let a = 0x2545F491; Math.random = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; });
  __MOCKS__
  const p = await ctx.newPage();
  const consoleMsgs = [], pageErrors = [], failedRequests = [], badResponses = [];
  p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') consoleMsgs.push({ type: m.type(), text: m.text(), url: m.location().url }); });
  p.on('pageerror', e => pageErrors.push(String((e && e.stack) || e)));
  p.on('requestfailed', r => failedRequests.push({ url: r.url(), error: r.failure() && r.failure().errorText }));
  p.on('response', r => { if (r.status() >= 400) badResponses.push({ url: r.url(), status: r.status() }); });
  const fontsDone = async () => {
    for (let i = 0; i < 50; i++) {
      const st = await p.evaluate(() => document.fonts.ready.then(() => document.fonts.status));
      if (st === 'loaded') return;
      await p.waitForTimeout(100);
    }
  };
  try {
    await p.clock.install({ time: P.fixedTime });
    const resp = await p.goto(P.url, { waitUntil: 'load', timeout: 30000 });
    // status of the document finally displayed (after redirects)
    const status = resp ? resp.status() : null;
    await p.waitForLoadState('networkidle', { timeout: 30000 });
    await fontsDone();
    if (P.waitFor) await p.locator(P.waitFor).first().waitFor({ state: 'visible', timeout: 15000 });
    // Let app timers settle on the fake clock, then freeze it: Date, setTimeout/Interval, rAF, performance.now stop.
    await p.clock.runFor(P.settleMs);
    await p.clock.pauseAt(P.fixedTime + 3600000);
    await p.waitForLoadState('networkidle', { timeout: 30000 });
    await fontsDone();
    const fontsStatus = await p.evaluate(() => [...document.fonts].map(f => f.family + ':' + f.status).join(','));
    await p.evaluate(() => {
      for (const a of document.getAnimations()) {
        const t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
        if (t && Number.isFinite(t.endTime)) a.finish(); else a.cancel();
      }
    });
    await p.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation-play-state:paused!important;caret-color:transparent!important}' });
    const masks = P.mask.map(s => p.locator(s));
    const opts = { path: P.shot, fullPage: true, animations: 'disabled', caret: 'hide', scale: 'css', mask: masks, maskColor: '#FF00FF', timeout: 30000 };
    let prev = await p.screenshot(opts), shots = 1, stable = P.stableShots <= 1;
    while (!stable && shots < P.stableShots) {
      await p.waitForTimeout(shots === 1 ? 0 : 500);
      const cur = await p.screenshot(opts); shots++;
      if (cur.equals(prev)) stable = true; else prev = cur;
    }
    // DOM-level evidence. Masked zones are blanked so random content does not create false DOM diffs.
    await p.evaluate(sels => { for (const s of sels) for (const el of document.querySelectorAll(s)) { el.textContent = '[masked]'; el.removeAttribute('style'); } }, P.mask);
    const aria = await p.locator('body').ariaSnapshot();
    const text = await p.evaluate(() => document.body.innerText);
    const layout = await p.evaluate(maskSels => {
      const PROPS = ['display','position','visibility','opacity','color','background-color','background-image','font-family','font-size',
        'font-weight','font-style','line-height','letter-spacing','text-transform','text-decoration-line','margin-top','margin-right',
        'margin-bottom','margin-left','padding-top','padding-right','padding-bottom','padding-left','border-top-width','border-top-color',
        'border-top-style','border-radius','box-shadow','transform','z-index','gap','width','height','outline-style'];
      const masked = new Set(); for (const s of maskSels) for (const el of document.querySelectorAll(s)) masked.add(el);
      const rows = [];
      const walk = (el, p) => {
        const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        rows.push([p, Math.round(r.x * 100) / 100, Math.round((r.y + scrollY) * 100) / 100, Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100,
          ...(masked.has(el) ? ['[masked]'] : PROPS.map(k => cs.getPropertyValue(k)))]);
        if (masked.has(el)) return;
        [...el.children].forEach((c, i) => { if (c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE') walk(c, p + '>' + c.tagName.toLowerCase() + (c.id ? '#' + c.id : '') + ':' + i); });
      };
      walk(document.body, 'body');
      return [['path','x','y','w','h',...PROPS], ...rows];
    }, P.mask);
    return { browser: browser.version(), url: p.url(), status, title: await p.title(), fontsStatus, shots, stable,
             console: consoleMsgs, pageErrors, failedRequests, badResponses, aria, text, layout };
  } finally {
    await ctx.close();
  }
}`; }

// ---- generic helpers ---------------------------------------------------------------------------------------------
function cli(a, { allowFail }) {
  const argv = a.map(String);
  const cmd = ['playwright-cli', ...argv].join(' ');
  const o = { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, cwd: path.dirname(out) };
  let r;
  if (process.platform === 'win32') {
    // playwright-cli is a .cmd shim on Windows, which Node runs only through cmd.exe. Inside "…" cmd.exe still expands
    // %VAR% and ends at a line break, and has no escape for ": refuse those rather than pass a mangled argument.
    const bad = argv.find(x => /["%\r\n]/.test(x));
    if (bad) die(`playwright-cli: argument cannot be passed through cmd.exe (contains ", % or a line break): ${bad}`);
    r = spawnSync(['playwright-cli', ...argv.map(x => `"${x}"`)].join(' '), { ...o, shell: true });
  } else r = spawnSync('playwright-cli', argv, o); // no shell: arguments reach the program as they are
  if (r.error && !allowFail) die(`playwright-cli could not start (${r.error.message}): ${cmd}`);
  if (r.status !== 0 && !allowFail) die(`playwright-cli failed: ${cmd}\n${r.stdout}\n${r.stderr}`);
  return r;
}
function normRoute(r) {
  if (typeof r === 'string') r = { path: r };
  if (!r.name) r.name = (r.path.replace(/^\/+|\/+$/g, '') || 'index').replace(/[^\w.-]+/g, '_');
  return r;
}
function die(m) { console.error(m); process.exit(2); }
