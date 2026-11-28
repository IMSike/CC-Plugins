import { expect, test } from 'claude-code/testing'

import { clockTime, dayTime, elapsed, errorText } from './format'

test('times of day are local, to the minute', () => {
  const ms = new Date(2026, 9, 31, 9, 5).getTime()
  expect(clockTime(ms)).toBe('09:05')
  expect(dayTime(ms)).toBe('31/10 09:05')
})

test('an elapsed time is to the second under an hour, to the minute past it', () => {
  expect(elapsed(0)).toBe('0m00')
  expect(elapsed(42_900)).toBe('0m42')
  expect(elapsed(64_000)).toBe('1m04')
  expect(elapsed(3_900_000)).toBe('1h05')
})

test('an error reads as its message, anything else as a string', () => {
  expect(errorText(new Error('disk full'))).toBe('disk full')
  expect(errorText('store over 4 MiB')).toBe('store over 4 MiB')
  expect(errorText(undefined)).toBe('undefined')
})
