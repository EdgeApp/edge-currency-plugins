import { expect } from 'chai'

import { makePeriodicTask } from '../../src/common/periodicTask'

const GAP = 5

/** Long enough for several gaps to pass. */
const waitGaps = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, GAP * 10))
}

/** A task whose every run lasts until the test ends it. */
const makeHeldTask = (): {
  runs: Array<{ end: () => void; fail: (error: unknown) => void }>
  /** Resolves once the task has run this many times. */
  started: (count: number) => Promise<void>
  task: () => Promise<void>
} => {
  const runs: Array<{ end: () => void; fail: (error: unknown) => void }> = []
  return {
    runs,
    async started(count) {
      while (runs.length < count) {
        await new Promise(resolve => setTimeout(resolve, 1))
      }
    },
    task: async () =>
      await new Promise<void>((resolve, reject) => {
        runs.push({ end: resolve, fail: reject })
      })
  }
}

const noError = (error: unknown): void => {
  throw error
}

describe('makePeriodicTask', function () {
  it('waits for a run to end before the next', async function () {
    const { runs, started, task } = makeHeldTask()
    const periodic = makePeriodicTask(task, GAP, noError)
    periodic.start()
    expect(runs.length).equals(0)
    await started(1)
    await waitGaps()
    expect(runs.length).equals(1)

    runs[0].end()
    await started(2)
    periodic.stop()
    runs[1].end()
  })

  it('does not run when stopped during the wait', async function () {
    const { runs, task } = makeHeldTask()
    const periodic = makePeriodicTask(task, GAP, noError)
    periodic.start()
    periodic.stop()
    await waitGaps()
    expect(runs.length).equals(0)
  })

  it('does not run again when stopped during a run', async function () {
    const { runs, started, task } = makeHeldTask()
    const periodic = makePeriodicTask(task, GAP, noError)
    periodic.start()
    await started(1)
    periodic.stop()
    runs[0].end()
    await waitGaps()
    expect(runs.length).equals(1)
  })

  it('keeps one run at a time when started again during a run', async function () {
    const { runs, started, task } = makeHeldTask()
    const periodic = makePeriodicTask(task, GAP, noError)
    periodic.start()
    await started(1)
    periodic.stop()
    periodic.start()
    await waitGaps()
    expect(runs.length).equals(1)

    // The run that was under way goes on to the next, once:
    runs[0].end()
    await started(2)
    await waitGaps()
    expect(runs.length).equals(2)
    periodic.stop()
    runs[1].end()
  })

  it('ignores a second start', async function () {
    const { runs, started, task } = makeHeldTask()
    const periodic = makePeriodicTask(task, GAP, noError)
    periodic.start()
    periodic.start()
    await started(1)
    await waitGaps()
    expect(runs.length).equals(1)

    // One stop is enough, as there is only one timer:
    periodic.stop()
    runs[0].end()
    await waitGaps()
    expect(runs.length).equals(1)
  })

  it('reports a failed run and goes on', async function () {
    const { runs, started, task } = makeHeldTask()
    const errors: unknown[] = []
    const periodic = makePeriodicTask(task, GAP, error => {
      errors.push(error)
    })
    periodic.start()
    await started(1)
    const failure = new Error('offline')
    runs[0].fail(failure)
    await started(2)
    expect(errors).deep.equals([failure])
    periodic.stop()
    runs[1].end()
  })
})
