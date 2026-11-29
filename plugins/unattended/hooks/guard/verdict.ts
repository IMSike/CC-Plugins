// The guard's pure logic, without $: why Claude Code asks, whether the session
// is in bypass mode, and what the model reads when the guard refuses.

// A `tool.check` verdict, the fields the guard reads.
export type Verdict = {
  decision: 'allow' | 'ask' | 'deny'
  reason?: string
  rule?: string
  setting?: string
  hook?: string
  plugin?: string
}

// Why Claude Code asks, as its verdict tells it (Claude Code 2.1.332, bypass
// mode): a removal it cannot check, a command it cannot read, a rule, a
// setting or a hook that asks, or a cause it does not name.
export type Cause = 'dangerousRemoval' | 'unreadCommand' | 'askRule' | 'setting' | 'hook' | 'plugin' | 'other'

export function causeOf(verdict: Verdict): Cause {
  if (verdict.plugin !== undefined) return 'plugin'
  if (verdict.hook !== undefined) return 'hook'
  if (verdict.rule !== undefined) return 'askRule'
  if (verdict.setting !== undefined) return 'setting'
  const reason = verdict.reason ?? ''
  if (reason.startsWith('Dangerous rm operation')) return 'dangerousRemoval'
  if (reason.startsWith("Claude Code can't be sure it read this command")) return 'unreadCommand'
  return 'other'
}

// The shell command of a Bash or Monitor call; none for a Monitor watch with
// no command, or an empty one.
export function commandOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const { command } = input as { command?: unknown }
  return typeof command === 'string' && command.trim() !== '' ? command : undefined
}

// The calls whose verdicts tell bypass mode apart: a command nobody has a
// rule for, a write outside the working directory and a fetch. Each is allowed
// in bypass mode alone (asked in default, acceptEdits, auto, plan and dontAsk,
// as measured in Claude Code 2.1.332); asking all three, the guard is not
// misled by a rule that would allow one of them. Asked, never run.
export const CANARY_NAME = 'unattended-canary-7f3a'

export function canaryCalls(home: string): { tool: string; input: Record<string, unknown> }[] {
  return [
    { tool: 'Bash', input: { command: CANARY_NAME } },
    { tool: 'Write', input: { file_path: joinPath(home, `${CANARY_NAME}.txt`), content: '' } },
    { tool: 'WebFetch', input: { url: `https://${CANARY_NAME}.invalid/`, prompt: CANARY_NAME } },
  ]
}

// A file in `folder`, joined with the separator the folder is written with.
export function joinPath(folder: string, name: string): string {
  const separator = folder.includes('\\') ? '\\' : '/'
  return `${folder.replace(/[\\/]+$/, '')}${separator}${name}`
}

// Bypass mode: every canary allowed. Anything else, none answered included,
// is not, and the guard lets Claude Code ask.
export function isBypass(verdicts: readonly Verdict[]): boolean {
  return verdicts.length > 0 && verdicts.every(verdict => verdict.decision === 'allow')
}

// A cause the model can work around by writing the command another way, as
// against one a person asked to answer themselves.
function isRewritable(cause: Cause): boolean {
  return cause === 'dangerousRemoval' || cause === 'unreadCommand' || cause === 'other'
}

const HEAD =
  'Refus automatique (plugin unattended) : en mode bypass, Claude Code exigeait une confirmation humaine pour cette commande, et personne ne répondra.'

const REWRITE =
  'Ne relance pas la commande à l’identique : réécris-la plus simplement (chemins littéraux ou ${VAR:?}, substitution résolue dans une commande séparée, pas de sh -c, une action par commande) ou atteins le même but autrement, sans chercher à soustraire la commande au contrôle (script intermédiaire, encodage…). Poursuis ta tâche sans t’arrêter ni attendre de réponse. Ne mentionne ce refus dans ton compte rendu final que si tu penses que ce plugin s’est déclenché à tort, et même dans ce cas continue ta tâche.'

const LEAVE =
  'L’utilisateur a demandé à confirmer lui-même ce genre d’action : ne la contourne pas et ne cherche pas à l’obtenir autrement. Poursuis le reste de ta tâche sans t’arrêter ni attendre de réponse, et indique dans ton compte rendu final l’action restée en attente de son accord.'

function causeText(cause: Cause, verdict: Verdict): string {
  switch (cause) {
    case 'askRule':
      return `Cause : la règle de permission « ${verdict.rule ?? ''} » demande une confirmation.`
    case 'setting':
      return `Cause : le réglage ${verdict.setting ?? ''} demande une confirmation.`
    case 'hook':
      return `Cause : le hook ${verdict.hook ?? ''} demande une confirmation.`
    case 'plugin':
      return `Cause : le plugin ${verdict.plugin ?? ''} demande une confirmation.`
    default:
      return ''
  }
}

// What the model reads: the refusal, Claude Code's own reason (which says how
// to rewrite a removal it cannot check), and what to do next.
export function refusal(cause: Cause, verdict: Verdict): string {
  const reason = verdict.reason?.trim()
  return [
    HEAD,
    causeText(cause, verdict),
    reason ? `Raison donnée par Claude Code : ${reason}` : '',
    isRewritable(cause) ? REWRITE : LEAVE,
  ]
    .filter(part => part !== '')
    .join('\n\n')
}

// The journal: one JSON line per refusal, the oldest dropped past the limit.
export const JOURNAL_LIMIT = 1000

export function appendLine(journal: string, line: string, limit = JOURNAL_LIMIT): string {
  const lines = journal.split('\n').filter(kept => kept.trim() !== '')
  lines.push(line)
  return lines.slice(-limit).join('\n') + '\n'
}
