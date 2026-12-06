// The surface modules that failed, by their `Client`'s key. The engine
// unmounts a module that throws or overruns its budget (a second per call),
// draws its reason in its place, and keeps it there until a reload: a stall of
// the whole terminal is enough for the band's frame to overrun. A render that
// reads `clientKey` draws the module again under a new key, a fresh instance;
// one that fails again and again within a minute is drawn without it.

const RETRIES = 3
const WINDOW_MS = 60_000

type Faults = { generation: number; recent: number[] }
const faults = new Map<string, Faults>()

// The fault of the instance drawn under `key`, which may be one `clientKey`
// gave, at `now`.
export function recordFault(key: string, now: number): void {
  const base = key.replace(/~\d+$/, '')
  const previous = faults.get(base) ?? { generation: 0, recent: [] }
  faults.set(base, {
    generation: previous.generation + 1,
    recent: [...previous.recent.filter(at => now - at < WINDOW_MS), now],
  })
}

// The key to draw the module under, `key` until it fails, then one more for
// each fault; undefined once it failed too often: draw without it.
export function clientKey(key: string): string | undefined {
  const known = faults.get(key)
  if (known === undefined) return key
  if (known.recent.length >= RETRIES) return undefined
  return `${key}~${known.generation}`
}

// For the tests: no fault heard yet.
export function forgetFaults(): void {
  faults.clear()
}
