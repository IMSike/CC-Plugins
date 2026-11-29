import type { Register } from 'claude-code'

import { registerGuard } from './guard/guard'

// One hooks module per plugin: unattended has a single feature, the guard on
// the shell commands Claude Code would put to a person in bypass mode.
export const register: Register = (on, options) => {
  registerGuard(on, { journal: options.journal !== false })
}
