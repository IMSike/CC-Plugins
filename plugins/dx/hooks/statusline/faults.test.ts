import { expect, test } from 'claude-code/testing'

import { clientKey, forgetFaults, recordFault } from './faults'

// The test kit raises no `ui.fault` and draws in the hooks' worker, out of the
// test's reach: the keys are checked here, the band's render reads them.

test('a module unmounted is drawn again under a new key, then still once it fails three times in a minute', () => {
  forgetFaults()
  expect(clientKey('frame-top')).toBe('frame-top')

  recordFault('frame-top', 0)
  expect(clientKey('frame-top')).toBe('frame-top~1')
  // The fault of the instance drawn again counts for the same piece.
  recordFault('frame-top~1', 1000)
  expect(clientKey('frame-top')).toBe('frame-top~2')
  recordFault('frame-top~2', 2000)
  expect(clientKey('frame-top')).toBeUndefined()

  // Another piece goes on.
  expect(clientKey('gauge-5h')).toBe('gauge-5h')
  forgetFaults()
})

test('faults far apart never stop a module from being drawn again', () => {
  forgetFaults()
  recordFault('gauge-5h', 0)
  recordFault('gauge-5h~1', 61_000)
  recordFault('gauge-5h~2', 122_000)
  recordFault('gauge-5h~3', 183_000)
  expect(clientKey('gauge-5h')).toBe('gauge-5h~4')
  forgetFaults()
  expect(clientKey('gauge-5h')).toBe('gauge-5h')
})
