import type { Register } from 'claude-code'

import { excludedOf, registerInstall, startInstall } from './install/install'
import { errorText } from './shared/system'

// One hooks module per plugin: IMSkills has a single feature, the
// installation of its skills for every agent at each session's start.
export const register: Register = (on, options) => {
  // The options are fixed for this activation: a change in /config reloads
  // the module, and the next run (`/sike`, a session's start) follows it.
  const excluded = excludedOf(options)
  registerInstall(on, excluded)

  on('session.start', async ($, e, next) => {
    try {
      return await next(e)
    } finally {
      // Not waited for: the copies and links never hold the session's start.
      void startInstall($, excluded).catch((error: unknown) => $.ui.log(`sike : installation échouée (${errorText(error)})`, { to: 'debug' }))
    }
  })
}
