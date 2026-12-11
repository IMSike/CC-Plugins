#!/usr/bin/env node
// serve.mjs — start / wait / stop a project server in the background (Windows/Git Bash included), and port helpers.
//
//   node serve.mjs free-port                                  -> prints a free TCP port
//   node serve.mjs check-port <port>                          -> exit 0 free · 1 in use (prints the owning PID when known)
//                                                                · 2 no port given, or not a port number
//   node serve.mjs start --name before --dir $ART/servers --cwd <worktree> --cmd "npm run start -- -p {port}"
//                        [--port N|auto] [--ready-path /] [--timeout-s 180] [--env K=V,K=V]
//        -> spawns `bash -c <cmd>` detached ({port} replaced, PORT=<port> exported too), log in <dir>/<name>.log,
//           waits until <url><ready-path> answers ANY HTTP status on 127.0.0.1 or [::1], writes <dir>/<name>.json
//           {pid, pidStart, port, url, listenerPids, log}, prints the base URL. Exit 1 (log tail printed) if the
//           process dies (exit code or signal) or never answers; the port's listeners that belong to the tree it
//           started (and started after it) are then recorded and stopped with it. A server still recorded as running
//           under the same name is stopped first (its messages on stderr): its record is replaced, stop-all would
//           never find it again.
//   node serve.mjs stop --name before --dir $ART/servers     -> kills the whole process tree (taskkill /T on Windows,
//           process group elsewhere), then the listeners recorded at start that still LISTEN on its port; waits until
//           the port is free. Kills nothing whose identity no longer matches the record (PID gone or reused: same
//           start time, or still listening on the recorded port): the record is then just marked stopped. Idempotent.
//   node serve.mjs stop-all --dir $ART/servers               -> stop every server recorded in <dir> (use in a trap / Fin).
//   node serve.mjs playwright-config --cwd <worktree> --port 3100 [--config playwright.config.ts]
//        -> writes <cwd>/playwright.sanitize-port.config.ts, a wrapper that imports the project's config and changes ONLY
//           the port (baseURL, webServer url/port/command, PORT env; reuseExistingServer off). Prints its file name; pass
//           it with `npx playwright test --config <file>`. Untracked file: delete it at the end (never commit it).
//
// Why: a port imposed by the e2e config (3000) may be taken by another project on the machine (measured: another
// local service on that port) — never stop a process this run did not start; move the run to a free port instead.
import { spawn, spawnSync } from 'node:child_process';
import { openSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { parseArgs } from './lib/args.mjs';

// the subcommand first; an unknown option (or one left without its value) is a usage error, exit 2
const [sub, ...rest] = process.argv.slice(2);
const args = parseArgs(rest, { values: ['name', 'dir', 'cwd', 'cmd', 'port', 'ready-path', 'timeout-s', 'env', 'config'] });
const opt = args.opt, argv = args.positionals;
const WIN = process.platform === 'win32';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const freePort = () => new Promise((res, rej) => { const s = net.createServer().once('error', rej).listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
// a server may listen on IPv4 only, IPv6 only (::1, e.g. `localhost` resolved to ::1 first) or both
const HOSTS = ['127.0.0.1', '::1'];
const connects = (port, host) => new Promise(res => {
  const c = net.connect({ port: Number(port), host });
  const t = setTimeout(() => { c.destroy(); res(false); }, 1500);
  c.once('connect', () => { clearTimeout(t); c.destroy(); res(true); }); c.once('error', () => { clearTimeout(t); res(false); });
});
const portInUse = async port => { for (const h of HOSTS) if (await connects(port, h)) return true; return false; };
const urlOf = (host, port) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
const alive = pid => { if (!pid) return false; try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// start time of a process, to tell it from a later process that reuses its PID (null when it cannot be read)
function startTime(pid) {
  if (!pid) return null;
  const r = WIN
    ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true })
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(Number(pid))], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}
function listeners(port) {
  if (WIN) {
    const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
    return [...new Set((r.stdout || '').split('\n').filter(l => /LISTENING/i.test(l) && new RegExp(`:${port}\\s`).test(l)).map(l => l.trim().split(/\s+/).pop()).filter(p => /^\d+$/.test(p) && p !== '0'))];
  }
  const r = spawnSync('bash', ['-c', `(lsof -nP -iTCP:${port} -sTCP:LISTEN -t 2>/dev/null || fuser ${port}/tcp 2>/dev/null) | tr -s ' ' '\\n'`], { encoding: 'utf8' });
  return [...new Set((r.stdout || '').split('\n').map(s => s.trim()).filter(s => /^\d+$/.test(s)))];
}
// listeners of `port` that belong to the tree started as `rootPid` (same process group on POSIX, parent chain on
// Windows, where the parent id stays recorded after the parent exits) AND started after `sinceMs`, so that a PID
// reused by an unrelated process is never taken for ours. Used when the server never answered: a detached
// grandchild may hold the port while the root is already gone.
function treeListeners(rootPid, port, sinceMs) {
  const candidates = listeners(port);
  if (!rootPid || !candidates.length) return [];
  const r = WIN
    ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.ProcessId)" }'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 })
    : spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) return [];
  const parent = new Map(), group = new Map();
  for (const l of (r.stdout || '').split('\n')) { const [pid, ppid, pgid] = l.trim().split(/\s+/); if (/^\d+$/.test(pid || '')) { parent.set(pid, ppid); group.set(pid, pgid); } }
  const root = String(rootPid);
  const inTree = pid => {
    if (!WIN && group.get(pid) === root) return true;
    for (let p = pid, n = 0; p && n < 64; p = parent.get(p), n++) if (p === root) return true;
    return false;
  };
  return candidates.filter(p => inTree(String(p)) && Date.parse(startTime(p) || '') >= sinceMs - 2000);
}
function killTree(pid) {
  if (!pid) return;
  if (WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGTERM'); } catch {} try { process.kill(pid, 'SIGTERM'); } catch {} }
}
// say: where the outcome is printed (start prints the base URL alone on stdout)
async function stop(dir, name, say = console.log) {
  const f = join(dir, `${name}.json`);
  if (!existsSync(f)) { say(`${name}: not running (no ${f})`); return; }
  const s = JSON.parse(readFileSync(f, 'utf8'));
  if (s.stoppedAt) { say(`${name}: already stopped`); return; }
  // kill only what is still ours: a recorded PID may since belong to another process, and the port to another server.
  //   - the root process: alive AND (same start time as recorded, or it, or a listener recorded at start, still
  //     listens on the port);
  //   - a listener: recorded when the server became ready AND still listening on the recorded port.
  const recorded = new Set([s.pid, ...(s.listenerPids || [])].filter(Boolean).map(String));
  const owned = () => listeners(s.port).filter(p => recorded.has(String(p)));
  const rootStart = s.pidStart ? startTime(s.pid) : null;
  const rootOurs = alive(s.pid) && (s.pidStart ? rootStart === s.pidStart : owned().length > 0);
  const listenersOurs = owned();
  if (!rootOurs && !listenersOurs.length) {
    const others = (await portInUse(s.port)) ? listeners(s.port) : [];
    s.stoppedAt = new Date().toISOString(); s.portFreed = !others.length; s.note = 'process already gone: nothing killed';
    writeFileSync(f, JSON.stringify(s, null, 2));
    say(`${name}: already gone (pid ${s.pid})${others.length ? ` — port ${s.port} now used by PID ${others.join(', ')}, not started by this run: left alone` : ''}`);
    return;
  }
  if (rootOurs) killTree(s.pid);
  for (let i = 0; i < 20 && await portInUse(s.port); i++) {
    // the tree kill may miss a re-parented server (npm -> node on Windows): kill the recorded listeners still on OUR port
    if (i === 3 || !rootOurs) for (const p of owned()) killTree(p);
    await sleep(500);
  }
  const still = await portInUse(s.port);
  s.stoppedAt = new Date().toISOString(); s.portFreed = !still;
  writeFileSync(f, JSON.stringify(s, null, 2));
  say(`${name}: stopped (port ${s.port} ${still ? 'STILL IN USE' : 'free'})`);
  if (still) process.exitCode = 1;
}

if (sub === 'free-port') console.log(await freePort());
else if (sub === 'check-port') {
  const p = argv[0];
  if (!/^\d+$/.test(p ?? '') || +p < 1 || +p > 65535) { console.error('usage: serve.mjs check-port <port>'); process.exit(2); }
  if (await portInUse(p)) { const l = listeners(p); console.log(`port ${p} in use${l.length ? ` by PID ${l.join(', ')}` : ''}`); process.exit(1); }
  console.log(`port ${p} free`);
} else if (sub === 'start') {
  const name = opt('name'), dir = resolve(opt('dir', '.')), cwd = resolve(opt('cwd', '.')), cmdT = opt('cmd');
  if (!name || !cmdT) { console.error('usage: serve.mjs start --name <n> --dir <d> --cwd <wt> --cmd "<cmd with {port}>"'); process.exit(2); }
  mkdirSync(dir, { recursive: true });
  const recFile = join(dir, `${name}.json`);
  if (existsSync(recFile) && !JSON.parse(readFileSync(recFile, 'utf8')).stoppedAt) {
    await stop(dir, name, console.error);
    if (process.exitCode) { console.error(`${name}: the server already recorded under this name could not be stopped`); process.exit(1); }
  }
  let port = opt('port', 'auto');
  port = port === 'auto' ? await freePort() : Number(port);
  if (await portInUse(port)) { console.error(`port ${port} already in use (${listeners(port).join(', ') || 'unknown PID'}): pick another one (never stop a process this run did not start)`); process.exit(1); }
  const cmd = cmdT.replaceAll('{port}', String(port));
  const env = { ...process.env, PORT: String(port) };
  for (const kv of (opt('env') || '').split(',').filter(Boolean)) { const i = kv.indexOf('='); env[kv.slice(0, i)] = kv.slice(i + 1); }
  const log = join(dir, `${name}.log`);
  const fd = openSync(log, 'w');
  const child = spawn('bash', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  child.unref();
  let url = urlOf(HOSTS[0], port);
  const rec = { name, pid: child.pid, pidStart: startTime(child.pid), port, url, cmd, cwd, log, startedAt: new Date().toISOString() };
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(rec, null, 2));
  // a child killed by a signal exits with code null: it has exited all the same
  let exited = null; child.on('exit', (c, sig) => { exited = c ?? sig ?? 'unknown'; });
  const deadline = Date.now() + args.num('timeout-s', 180, { min: 1 }) * 1000;
  const readyPath = opt('ready-path', '/');
  while (Date.now() < deadline) {
    if (exited !== null) break;
    for (const h of HOSTS) {
      try {
        const r = await fetch(urlOf(h, port) + readyPath, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
        url = urlOf(h, port);
        Object.assign(rec, { url, readyStatus: r.status, readyAt: new Date().toISOString(), listenerPids: listeners(port) });
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(rec, null, 2)); console.log(url); process.exit(0);
      } catch {}
    }
    await sleep(500);
  }
  const ready = url + readyPath;
  const tail = existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(-30).join('\n') : '';
  console.error(`${name}: ${exited !== null ? `process exited (${exited})` : 'no answer before timeout'} — ${ready}\n${tail}`);
  // listeners of our own tree, recorded before giving up so that stop() also kills a detached server holding the port
  // (only processes of the tree just started: never one this run did not start)
  const ours = treeListeners(child.pid, port, Date.parse(rec.startedAt));
  if (ours.length) { rec.listenerPids = ours; writeFileSync(join(dir, `${name}.json`), JSON.stringify(rec, null, 2)); }
  if (exited === null) killTree(child.pid); // our own child, just started: no identity check needed
  await stop(dir, name);
  process.exit(1);
} else if (sub === 'stop') {
  if (!opt('name')) { console.error('usage: serve.mjs stop --name <n> --dir <d>'); process.exit(2); }
  await stop(resolve(opt('dir', '.')), opt('name'));
} else if (sub === 'stop-all') {
  const dir = resolve(opt('dir', '.'));
  if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) await stop(dir, f.slice(0, -5));
} else if (sub === 'playwright-config') {
  const cwd = resolve(opt('cwd', '.')), port = Number(opt('port'));
  if (!port) { console.error('usage: serve.mjs playwright-config --cwd <wt> --port <n> [--config playwright.config.ts]'); process.exit(2); }
  const cfg = opt('config') || ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs'].find(f => existsSync(join(cwd, f)));
  if (!cfg) { console.error('no playwright.config.* in ' + cwd); process.exit(2); }
  const out = 'playwright.sanitize-port.config.ts';
  writeFileSync(join(cwd, out), `// generated by sanitize-deps serve.mjs — the project's Playwright config with ONLY the port changed. Never commit.
import * as m from './${cfg.replace(/\.(ts|mts|js|mjs)$/, '')}'
const base: any = (m as any).default ?? (m as any).config
const PORT = ${port}
const firstUrl = base.use?.baseURL ?? (Array.isArray(base.webServer) ? base.webServer[0]?.url : base.webServer?.url)
let OLD: string | null = null
try { OLD = firstUrl ? new URL(firstUrl).port || null : null } catch {}
if (!OLD) OLD = String((Array.isArray(base.webServer) ? base.webServer[0]?.port : base.webServer?.port) ?? '') || null
const fix = (s: any) => typeof s === 'string' && OLD ? s.split(':' + OLD).join(':' + PORT) : s
const fixCmd = (c: any) => typeof c === 'string' && OLD
  ? c.replace(new RegExp('(-p|--port)([ =])' + OLD + '\\\\b', 'g'), '$1$2' + PORT).replace(new RegExp('PORT=' + OLD + '\\\\b', 'g'), 'PORT=' + PORT).split(':' + OLD).join(':' + PORT)
  : c
const ws = (w: any) => w && ({ ...w, command: fixCmd(w.command), ...(w.url ? { url: fix(w.url) } : {}), ...(w.port ? { port: PORT } : {}),
  env: { ...(w.env || {}), PORT: String(PORT) }, reuseExistingServer: false })
export default {
  ...base,
  use: { ...base.use, ...(base.use?.baseURL ? { baseURL: fix(base.use.baseURL) } : {}) },
  ...(base.webServer ? { webServer: Array.isArray(base.webServer) ? base.webServer.map(ws) : ws(base.webServer) } : {}),
  ...(base.projects ? { projects: base.projects.map((p: any) => ({ ...p, use: { ...p.use, ...(p.use?.baseURL ? { baseURL: fix(p.use.baseURL) } : {}) } })) } : {}),
}
`);
  console.log(out);
} else {
  console.error('usage: serve.mjs free-port | check-port <p> | start … | stop --name n --dir d | stop-all --dir d | playwright-config --cwd wt --port p');
  process.exit(2);
}
