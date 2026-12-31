/**
 * Remembers which coins and transactions the wallet's own saves changed, and
 * in what order, so an answer that a server was asked for earlier cannot undo
 * them. It is only for answers on their way, so nothing stores it.
 */
export interface SendLog {
  /** The current time, as a count of saves. Take it when asking a server. */
  now: () => number

  /** Records one save. Its caller holds the locks of all that it changed. */
  add: (change: { scriptPubkeys: string[]; droppedTxids: string[] }) => void

  /** Whether a save has changed the coins of an address since then. */
  hasNewCoins: (scriptPubkey: string, since: number) => boolean

  /** Whether a save has dropped a transaction since then. */
  hasDropped: (txid: string, since: number) => boolean
}

export const makeSendLog = (): SendLog => {
  let count = 0
  const coinChanges = new Map<string, number>()
  const drops = new Map<string, number>()

  return {
    now: () => count,
    add({ scriptPubkeys, droppedTxids }) {
      ++count
      for (const scriptPubkey of scriptPubkeys) {
        coinChanges.set(scriptPubkey, count)
      }
      for (const txid of droppedTxids) drops.set(txid, count)
    },
    hasNewCoins: (scriptPubkey, since) =>
      (coinChanges.get(scriptPubkey) ?? 0) > since,
    hasDropped: (txid, since) => (drops.get(txid) ?? 0) > since
  }
}
