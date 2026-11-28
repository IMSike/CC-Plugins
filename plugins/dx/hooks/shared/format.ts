// Pure helpers several features share (times of day, elapsed times, errors
// as text): no `$`, so they are tested on their own.

// The letter a duration writes days with: `j` (jours) or `d` (days).
export type DayUnit = 'j' | 'd'

// The local time of day, `14:32`.
export function clockTime(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

// The local day and time, `31/10 14:32`.
export function dayTime(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')} ${clockTime(ms)}`
}

// An elapsed time (a turn's, a background task's), to the second under an
// hour: `0m42`, `1m04`, `1h05`.
export function elapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60

  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}`
  return `${minutes}m${String(seconds).padStart(2, '0')}`
}

// What went wrong, as text: an Error's message, anything else as a string.
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
