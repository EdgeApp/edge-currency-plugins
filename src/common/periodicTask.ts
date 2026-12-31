export interface PeriodicTask {
  start: () => void
  stop: () => void
}

/**
 * Repeats a task until it is stopped, with a gap of `msGap` before the first
 * run and between the end of each run and the start of the next, so a slow run
 * never overlaps another.
 */
export function makePeriodicTask(
  task: () => Promise<void>,
  msGap: number,
  onError: (error: unknown) => void
): PeriodicTask {
  let started = false
  let running = false
  let timeout: NodeJS.Timeout | undefined

  const startWaiting = (): void => {
    timeout = setTimeout(() => {
      timeout = undefined
      running = true
      task()
        .catch(onError)
        .finally(() => {
          running = false
          if (started) startWaiting()
        })
    }, msGap)
  }

  return {
    start() {
      started = true
      // A run still under way waits again by itself:
      if (!running && timeout == null) startWaiting()
    },

    stop() {
      started = false
      if (timeout != null) clearTimeout(timeout)
      timeout = undefined
    }
  }
}
