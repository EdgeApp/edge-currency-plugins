/** What the fake Blockbook servers answer to `getInfo`. */
export const fakeInfo = {
  name: 'Bitcoin',
  shortcut: 'BTC',
  decimals: 8,
  version: '0.0.0',
  bestHeight: 1,
  bestHash: '00',
  block0Hash: '00',
  testnet: false
}

/** Waits for something a server causes, such as a connection to open. */
export const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<void> => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out')
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
