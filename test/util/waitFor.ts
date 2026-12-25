import { delay } from '../../src/util/delay'

/** Polls until the condition holds, and throws once the timeout passes. */
export const waitFor = async (
  isDone: () => boolean,
  timeoutMs = 5000
): Promise<void> => {
  const start = Date.now()
  while (!isDone()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await delay(25)
  }
}
