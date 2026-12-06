import type { CliAgent } from '../../types'

// The background tasks' processes, read from the system (ADR 0003): which
// shell runs a task, and whether an agent CLI runs under it.

export type Proc = { pid: number; ppid: number; name: string; cmd: string }
export type ProcessTree = { self: number; procs: Proc[] }

// Lists this session's process (the parent of the PowerShell `$.process.run`
// starts) and every process under it, as JSON: `{ self, procs: [{p, pp, n, c}] }`.
export const WINDOWS_TREE = String.raw`$ProgressPreference = 'SilentlyContinue'
$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine
$me = ($all | Where-Object { $_.ProcessId -eq $PID }).ParentProcessId
$kids = @{}
foreach ($p in $all) { $k = [string]$p.ParentProcessId; if (-not $kids.ContainsKey($k)) { $kids[$k] = New-Object System.Collections.ArrayList }; [void]$kids[$k].Add($p) }
$out = New-Object System.Collections.ArrayList
$seen = @{}
$queue = New-Object System.Collections.Queue
$queue.Enqueue([string]$me)
while ($queue.Count -gt 0) {
  $id = $queue.Dequeue()
  if ($kids.ContainsKey($id)) {
    foreach ($c in $kids[$id]) {
      $cid = [string]$c.ProcessId
      if ($c.ProcessId -ne $PID -and -not $seen.ContainsKey($cid)) {
        $seen[$cid] = $true
        [void]$out.Add(@{ p = $c.ProcessId; pp = $c.ParentProcessId; n = $c.Name; c = $c.CommandLine })
        $queue.Enqueue($cid)
      }
    }
  }
}
ConvertTo-Json -Compress -Depth 3 @{ self = $me; procs = @($out) }`

// Prints the session's process id (the parent of `sh`), then every process.
export const POSIX_TREE = 'echo $PPID; ps -A -o pid=,ppid=,args='

export function parseWindowsTree(stdout: string): ProcessTree {
  const parsed = JSON.parse(stdout) as { self: number; procs: { p: number; pp: number; n: string; c: string | null }[] }
  return {
    self: parsed.self,
    procs: parsed.procs.map(proc => ({ pid: proc.p, ppid: proc.pp, name: proc.n.toLowerCase(), cmd: proc.c ?? '' })),
  }
}

export function parsePosixTree(stdout: string): ProcessTree {
  const [first = '', ...lines] = stdout.split('\n')
  const self = Number(first.trim())
  const all = lines.flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null) return []
    const cmd = match[3] ?? ''
    const name = (cmd.split(' ')[0] ?? '').split('/').pop()?.toLowerCase() ?? ''
    return [{ pid: Number(match[1]), ppid: Number(match[2]), name, cmd }]
  })
  return { self, procs: descendants(all, self) }
}

function descendants(procs: readonly Proc[], root: number): Proc[] {
  const out: Proc[] = []
  const queue = [root]
  const seen = new Set<number>([root])
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const proc of procs) {
      if (proc.ppid === parent && !seen.has(proc.pid)) {
        seen.add(proc.pid)
        out.push(proc)
        queue.push(proc.pid)
      }
    }
  }
  return out
}

// The shells a task runs in, the PowerShell tool's included.
const COMMAND_SHELLS = ['bash.exe', 'bash', 'sh', 'sh.exe', 'zsh', 'cmd.exe']
export const SHELLS = new Set([...COMMAND_SHELLS, 'powershell.exe', 'pwsh.exe', 'pwsh'])
// Those passed over under a task's shell as an agent CLI is looked for: a
// PowerShell there may be what launches one (`cursor-agent.ps1`).
const PASSED_OVER = new Set(COMMAND_SHELLS)

// The share of a command's words its shell's command line must hold.
const MIN_MATCH = 0.6

// The shell running a command: the one whose command line holds most of its
// words. Not an exact match, since a PreToolUse hook may rewrite the command
// (`rtk ping` for `ping`), the shell quotes it its own way, and Windows may
// garble what is not ASCII.
export function shellOf(command: string, shells: readonly Proc[]): Proc | undefined {
  const words = [...new Set(command.match(/[A-Za-z0-9_./:=-]{3,}/g) ?? [])]
  if (words.length === 0) return undefined
  let best: { shell: Proc; score: number } | undefined
  for (const shell of shells) {
    const score = words.filter(word => shell.cmd.includes(word)).length / words.length
    if (score >= MIN_MATCH && (best === undefined || score > best.score)) best = { shell, score }
  }
  return best?.shell
}

// The agent CLI running somewhere under a shell, from the processes alone.
export function cliAgentUnder(procs: readonly Proc[], shell: number): CliAgent | undefined {
  for (const proc of descendants(procs, shell)) {
    if (PASSED_OVER.has(proc.name)) continue
    if (proc.name === 'claude.exe' || proc.name === 'claude' || proc.cmd.includes('@anthropic-ai/claude-code')) return 'claude'
    if (/cursor-agent/i.test(proc.cmd)) return 'cursor'
  }
  return undefined
}

// The output file a tool's result names, wherever in it: `…/<id>.output`.
export function outputOf(result: unknown, id: string): string | undefined {
  const text = JSON.stringify(result ?? '').replace(/\\\\/g, '\\')
  return new RegExp(`[A-Za-z]:[\\\\/][^"'<>\\n]*?[\\\\/]${id}\\.output|/[^"'<>\\s]*?/${id}\\.output`).exec(text)?.[0]
}

// The command a row of a `!` command holds: Claude Code keeps what the person
// typed as `<bash-input>…</bash-input>`.
export function bashInputOf(text: string): string | undefined {
  return /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text)?.[1]?.trim()
}

// The background task a row of a `!` command's output names, its output as
// `<bash-stdout>…</bash-stdout>`: moved to the background (Ctrl+B, or past its
// timeout), the shell tool writes its id there, `with ID: <id>.` or
// `(ID: <id>)`, and the file its output goes to. The command's own output may
// say `with ID: …` too: only an id whose output file the row names is one.
export function backgroundedOf(text: string): string | undefined {
  if (!text.startsWith('<bash-stdout>')) return undefined
  for (const [, id] of text.matchAll(/(?:with ID: |\(ID: )([A-Za-z0-9_-]+)[.)]/g)) {
    if (id !== undefined && new RegExp(`[\\\\/]${id}\\.output\\b`).test(text)) return id
  }
  return undefined
}

// The call id the engine gives a `!` command's shell: its own, then `:inner`.
// The run-in-background hint drawn under a running call carries it.
export function isBangCall(toolUseId: string): boolean {
  return toolUseId.endsWith(':inner')
}

// A shell's output file in a tasks folder, by its name: `b` then letters and
// digits (`b6i1frk0r.output`); an agent's or a monitor's are named otherwise.
// The task's id, or undefined.
export function shellOutputId(name: string): string | undefined {
  return /^(b[a-z0-9]+)\.output$/.exec(name)?.[1]
}

// A tasks folder known for one session, moved to another: the engine names
// each session's `<…>/<session>/tasks`, the part before it however it likes.
// Undefined when `dir` does not end so.
export function tasksDirFor(dir: string, from: string, to: string): string | undefined {
  const start = dir.length - from.length - '/tasks'.length
  const isSession = /[\\/]$/.test(dir.slice(0, start)) && dir.slice(start, start + from.length) === from
  if (!isSession || !/^[\\/]tasks$/.test(dir.slice(start + from.length))) return undefined
  return `${dir.slice(0, start)}${to}${dir.slice(start + from.length)}`
}

// The statuses a task ends with, as a notification states them.
export const ENDED = /^(completed|failed|killed|stopped|cancelled|canceled|error)$/i

// Whether a task's output says it ended: Claude Code writes a last line of
// its own as one does, `[exited with code N]`, or `[killed]`.
export function hasEndedOutput(text: string): boolean {
  return /(?:^|\n)\[(?:exited with code -?\d+|killed)\]\s*$/.test(text.slice(-200))
}

// The tasks a notification's text reports ended: one `<task-notification>`
// block per task, its `<task-id>` and `<status>`.
export function endedTasks(text: string): string[] {
  const blocks = text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []
  return blocks.flatMap(block => {
    const id = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(block)?.[1]
    const status = /<status>\s*([^<]*?)\s*<\/status>/.exec(block)?.[1]
    return id !== undefined && status !== undefined && ENDED.test(status) ? [id] : []
  })
}
