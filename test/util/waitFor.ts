export const snooze = async (ms: number): Promise<void> =>
  await new Promise(resolve => setTimeout(resolve, ms))

/** Waits for something the engine does on its own time. */
export const waitFor = async (
  what: string,
  check: () => boolean | Promise<boolean>
): Promise<void> => {
  // The engine can look for work before a message's work is queued, and then
  // only looks again after up to 5.5 s:
  const deadline = Date.now() + 10000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
    await snooze(1)
  }
}
