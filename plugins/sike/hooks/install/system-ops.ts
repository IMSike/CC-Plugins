import type { EngineInterface } from 'claude-code'

import { failureOf, powershell, systemFolder, windowsPowershell } from '../shared/system'
import { parentOf, versionOf } from './skill'

// What the installation asks of the system's own tools, the function-hook
// API making no link and running no prerequisite (ADR 0013): a tool's
// version, a link to a folder. The paths are handed over in a variable of
// the environment on Windows and as arguments elsewhere, never through a
// shell's quoting. Each command runs in `cwd`, a folder the run chose (the
// system's on Windows, the home folder elsewhere), never the session's
// project, where Windows would look for the command first.

const PROBE_TIMEOUT_MS = 10_000
const POWERSHELL_TIMEOUT_MS = 20_000

// The version `<command> --version` prints, or undefined when the command
// cannot start, fails, or prints none.
export async function probeVersion($: EngineInterface, command: string, cwd: string): Promise<number[] | undefined> {
  try {
    const ran = await $.process.run([command, '--version'], { cwd, timeoutMs: PROBE_TIMEOUT_MS })
    return ran.exitCode === 0 ? versionOf(`${ran.stdout}\n${ran.stderr}`) : undefined
  } catch {
    return undefined
  }
}

// The script making a junction on Windows: the variables name the link and
// its target, the link's parent folder is made first.
export const WINDOWS_LINK = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $env:SIKE_LINK) | Out-Null
New-Item -ItemType Junction -Path $env:SIKE_LINK -Target $env:SIKE_TARGET | Out-Null`

// Makes `link` lead to the folder `target`: a junction on Windows, which
// needs neither an administrator's right nor the developer mode, through
// Windows PowerShell run by its full path; a symbolic link elsewhere, with
// `ln -sn`, which fails rather than follow a link already at `link` and put
// the new one inside its target. Rejects with what the tool wrote when it
// fails, something already at `link` included. A real folder at `link` gets
// the link inside it, named after `target`, and `ln` succeeds: the caller
// checks what stands at `link` afterwards.
export async function makeLink($: EngineInterface, link: string, target: string, isWindows: boolean, cwd: string): Promise<void> {
  if (isWindows) {
    const root = await systemFolder($)
    if (root === undefined) throw new Error('dossier système de Windows introuvable')
    const ran = await $.process.run(powershell(WINDOWS_LINK, windowsPowershell(root)), {
      cwd: root,
      env: { SIKE_LINK: link, SIKE_TARGET: target },
      timeoutMs: POWERSHELL_TIMEOUT_MS,
    })
    if (ran.exitCode !== 0) throw new Error(failureOf(ran.exitCode, ran.stderr))
    return
  }
  for (const argv of [['mkdir', '-p', '--', parentOf(link)], ['ln', '-sn', '--', target, link]]) {
    const ran = await $.process.run(argv, { cwd, timeoutMs: PROBE_TIMEOUT_MS })
    if (ran.exitCode !== 0) throw new Error(failureOf(ran.exitCode, ran.stderr))
  }
}
