/** What an input without a coin names, as in a coinbase or a private spend */
export const NO_TXID = '0'.repeat(64)

/** The id a coin is stored under: the output of a transaction it is. */
export const makeUtxoId = (txid: string, vout: number | string): string =>
  `${txid}_${vout}`
