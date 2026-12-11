import type { EngineInterface } from 'claude-code'

// What the installation needs of the system: which one it is, the home and
// configuration folders, Windows PowerShell's launch line. The function-hook
// API copies and removes files but makes no link: a link goes through the
// tools the system ships (ADR 0013), as dx does for its own needs.

// Whether the system is Windows, as its `OS` variable says.
export async function isWindows($: EngineInterface): Promise<boolean> {
  return (await $.env.get('OS').catch(() => undefined)) === 'Windows_NT'
}

// The values environment reads found: one that failed, or set empty, is
// unset. The reads are passed made, each `$.env.get` naming its variable
// literally, as the engine requires.
async function envValues(reads: readonly Promise<string | undefined>[]): Promise<(string | undefined)[]> {
  const values = await Promise.all(reads.map(value => value.catch(() => undefined)))
  return values.map(value => (value === '' ? undefined : value))
}

// The home folder: `USERPROFILE`, else `HOME`, on Windows; `HOME`, else
// `USERPROFILE`, elsewhere, where a `USERPROFILE` is another system's (one
// a Windows shell handed down, as under WSL).
export async function homeFolder($: EngineInterface): Promise<string | undefined> {
  const [profile, home] = await envValues([$.env.get('USERPROFILE'), $.env.get('HOME')])
  return (await isWindows($)) ? (profile ?? home) : (home ?? profile)
}

// Claude Code's configuration folder when `CLAUDE_CONFIG_DIR` sets it, a
// leading `~` replaced by `home`; undefined otherwise, the folder then
// `.claude` in the home folder. Not checked: see `isAbsolutePath`.
export async function configFolder($: EngineInterface, home: string): Promise<string | undefined> {
  const [configured] = await envValues([$.env.get('CLAUDE_CONFIG_DIR')])
  return configured === undefined ? undefined : expandHome(configured, home)
}

// A path whose leading `~`, alone or before a separator, stands for the
// home folder, as a shell reads it; `~user` and any other path left as is.
export function expandHome(path: string, home: string): string {
  return path.replace(/^~(?=$|[\\/])/, () => home.replace(/[\\/]+$/, ''))
}

// Whether a path names one place whatever the working directory: a drive
// and its root (`C:\`) or a network share (`\\server\share`) on Windows, a
// path from `/` elsewhere. A relative one would land wherever the system's
// tools run.
export function isAbsolutePath(path: string, isWindows: boolean): boolean {
  return isWindows ? /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path) : path.startsWith('/')
}

// The system's folder on Windows: `SystemRoot`, else `windir`.
export async function systemFolder($: EngineInterface): Promise<string | undefined> {
  const [root, windir] = await envValues([$.env.get('SystemRoot'), $.env.get('windir')])
  return root ?? windir
}

// Windows PowerShell 5.1 under the system's folder: the one Windows ships,
// whatever the `PATH` or the working directory hold.
export function windowsPowershell(systemRoot: string): string {
  return [systemRoot.replace(/[\\/]+$/, ''), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'].join('\\')
}

// The command line running a PowerShell script: no profile, no prompt.
export function powershell(script: string, executable: string): string[] {
  return [executable, '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(script)]
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// A script as PowerShell's `-EncodedCommand` takes it: UTF-16LE, in base64.
// No quoting to get right, since `$.process.run` hands arguments to no shell.
function encodeCommand(script: string): string {
  const bytes: number[] = []
  for (let index = 0; index < script.length; index += 1) {
    const code = script.charCodeAt(index)
    bytes.push(code & 0xff, code >> 8)
  }
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const b = bytes[index + 1]
    const c = bytes[index + 2]
    const n = ((bytes[index] ?? 0) << 16) | ((b ?? 0) << 8) | (c ?? 0)
    out += BASE64[(n >> 18) & 63] ?? ''
    out += BASE64[(n >> 12) & 63] ?? ''
    out += b === undefined ? '=' : (BASE64[(n >> 6) & 63] ?? '')
    out += c === undefined ? '=' : (BASE64[n & 63] ?? '')
  }
  return out
}

// The first line a failed command wrote, or its exit code. An error
// PowerShell wrote as CLIXML is read for its text.
export function failureOf(exitCode: number, stderr: string): string {
  const plain = stderr.includes('#< CLIXML')
    ? Array.from(stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g), match => match[1] ?? '')
        .join('')
        .replace(/_x([0-9A-Fa-f]{4})_/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    : stderr
  return plain.split(/\r?\n/).find(line => line.trim() !== '')?.trim() ?? `code ${exitCode}`
}

// An error's message, for a log line or a report.
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
