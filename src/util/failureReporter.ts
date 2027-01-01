import { EdgeLog } from 'edge-core-js/types'

/** Logs a failure that a retry or a timer can repeat. */
export type FailureReporter = (message: string, error: unknown) => void

/**
 * Logs each distinct failure once, then again with a count at every power of
 * ten, so a failure that repeats on a timer cannot flood the log.
 */
export const makeFailureReporter = (log: EdgeLog): FailureReporter => {
  const counts = new Map<string, number>()

  return (message, error) => {
    const cause = `${message}: ${String(error)}`
    const count = (counts.get(cause) ?? 0) + 1
    counts.set(cause, count)
    if (count === 1) {
      log.error(message, error)
    } else if (/^10+$/.test(count.toString())) {
      log.error(`${message} (${count} times)`, error)
    }
  }
}
