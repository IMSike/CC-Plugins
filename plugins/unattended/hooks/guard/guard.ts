import type { EngineInterface, On } from 'claude-code'

import { appendLine, canaryCalls, causeOf, commandOf, isBypass, joinPath, refusal } from './verdict'
import type { Cause, Verdict } from './verdict'

// The guard: in bypass mode, Claude Code still puts some shell commands to a
// person (a removal it cannot check, a command it cannot read, an `ask` rule,
// the read block). Nobody answers in an unattended session. The guard reads
// Claude Code's verdict at `tool.check` and turns such an ask into a refusal
// the model reads at once, never into an allow. In doubt it answers nothing
// and Claude Code asks as before: a failure skips the hook, the verdict
// beneath it standing.

type GuardOptions = {
  // One line per refusal in the plugin's data folder.
  journal: boolean
}

const JOURNAL_FILE = 'denials.jsonl'

// The journal's writes, one after the other.
let journalWrites: Promise<void> = Promise.resolve()

export function registerGuard(on: On, options: GuardOptions): void {
  on('tool.check', { tool: ['Bash', 'Monitor'] }, async ($, e, next) => {
    const verdict: Verdict = await next(e)
    // The guard's own canaries pass through it: answered as they are.
    if (next.origin.plugin === $.plugin.name) return verdict
    // Only the ask of a call about to run: a plugin's query, with no
    // `tool_use_id`, runs nothing and waits for nobody.
    if (verdict.decision !== 'ask' || e.tool_use_id === undefined) return verdict
    const command = commandOf(e.input)
    if (command === undefined || !(await isSessionBypass($))) return verdict

    const cause = causeOf(verdict)
    if (options.journal) await record($, { tool: e.tool, agentId: e.agentId, command, cause, verdict })

    return { decision: 'deny', reason: refusal(cause, verdict) }
  })
    // A guard that fails lets Claude Code ask, as without it: the verdict
    // beneath, read again where the hook had read it, nothing run twice.
    .catch(($, e, next) => next(e))
}

// The session's mode, asked again at each ask, as the person may change it at
// any time: `tool.check` does not carry it, the canaries' verdicts tell it.
async function isSessionBypass($: EngineInterface): Promise<boolean> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return false
  const verdicts = await Promise.all(canaryCalls(home).map(call => $.tool.check(call)))

  return isBypass(verdicts)
}

type Refused = { tool: string; agentId: string | undefined; command: string; cause: Cause; verdict: Verdict }

// One line in the journal; a journal that cannot be written never keeps the
// refusal from being answered.
async function record($: EngineInterface, refused: Refused): Promise<void> {
  const write = journalWrites.then(async () => {
    const folder = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (!folder) return
    const path = joinPath(folder, JOURNAL_FILE)
    const line = JSON.stringify({
      ts: new Date(await $.clock.now()).toISOString(),
      session: await $.session.id(),
      agentId: refused.agentId ?? null,
      cwd: await $.session.cwd(),
      tool: refused.tool,
      cause: refused.cause,
      rule: refused.verdict.rule,
      setting: refused.verdict.setting,
      command: refused.command,
    })
    const journal = (await $.fs.exists(path)) ? await $.fs.read(path) : ''
    await $.fs.write(path, appendLine(journal, line))
  })
  journalWrites = write.catch(() => undefined)
  await write.catch((error: unknown) => $.ui.log(`unattended : journal non écrit (${String(error)})`, { to: 'debug' }))
}
