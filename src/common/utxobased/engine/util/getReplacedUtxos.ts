import { filterUndefined } from '../../../../util/filterUndefined'
import { DataLayer } from '../../db/DataLayer'
import { TransactionData, TransactionDataInput, UtxoData } from '../../db/types'

export interface ReplacedTxs {
  /**
   * The replaced send, and every unconfirmed transaction that spends from it,
   * however many transactions lie between. None of them can confirm.
   */
  replacedTxs: TransactionData[]
  /** The unconfirmed transactions that the replacement leaves alone. */
  otherTxs: TransactionData[]
}

/** Every script that these transactions spend from or pay to. */
export const listScriptPubkeys = (txs: TransactionData[]): string[] => {
  const out = new Set<string>()
  for (const { inputs, outputs } of txs) {
    for (const { scriptPubkey } of inputs) out.add(scriptPubkey)
    for (const { scriptPubkey } of outputs) out.add(scriptPubkey)
  }
  return [...out]
}

/**
 * The stored coins that a transaction created, for one that cannot confirm. The
 * caller holds the UTXO lock until they are stored as returned.
 */
export const getDroppedUtxos = async (
  dataLayer: DataLayer,
  tx: TransactionData
): Promise<UtxoData[]> => {
  const utxos = await dataLayer.fetchUtxos({
    utxoIds: tx.outputs.map(output => `${tx.txid}_${output.n}`)
  })
  return filterUndefined(utxos).map(utxo => ({ ...utxo, spent: true }))
}

/** Finds what a replacement of this send ends. */
export const findReplacedTxs = async (
  dataLayer: DataLayer,
  replacedTx: TransactionData
): Promise<ReplacedTxs> => {
  const replacedTxs = [replacedTx]
  let otherTxs = filterUndefined(
    await dataLayer.fetchTransactions({ blockHeight: 0 })
  ).filter(tx => tx.txid !== replacedTx.txid)

  // The list grows as it is walked, so this reaches every generation:
  for (let i = 0; i < replacedTxs.length; ++i) {
    const { txid } = replacedTxs[i]
    const remaining: TransactionData[] = []
    for (const tx of otherTxs) {
      const isChild = tx.inputs.some(input => input.txId === txid)
      if (isChild) replacedTxs.push(tx)
      else remaining.push(tx)
    }
    otherTxs = remaining
  }
  return { replacedTxs, otherTxs }
}

/**
 * The inputs of replaced transactions that none of these other transactions
 * spend, leaving out the coins that the replaced ones created.
 */
export const getReleasedInputs = (
  replacedTxs: TransactionData[],
  otherTxs: TransactionData[]
): TransactionDataInput[] => {
  const replacedTxids = new Set(replacedTxs.map(tx => tx.txid))
  const spent = new Set<string>()
  for (const tx of otherTxs) {
    for (const input of tx.inputs) {
      spent.add(`${input.txId}_${input.outputIndex}`)
    }
  }
  const out: TransactionDataInput[] = []
  for (const tx of replacedTxs) {
    for (const input of tx.inputs) {
      if (replacedTxids.has(input.txId)) continue
      if (spent.has(`${input.txId}_${input.outputIndex}`)) continue
      out.push(input)
    }
  }
  return out
}

/**
 * The stored coins that change when a send is replaced, as they should be
 * stored: those that the replaced transactions created are gone, and those
 * that nothing else spends are free again.
 *
 * The caller holds the UTXO lock until they are.
 */
export const getReplacedUtxos = async (
  dataLayer: DataLayer,
  { replacedTxs, otherTxs }: ReplacedTxs,
  tx: TransactionData
): Promise<UtxoData[]> => {
  const createdIds: string[] = []
  for (const { outputs, txid } of replacedTxs) {
    for (const output of outputs) createdIds.push(`${txid}_${output.n}`)
  }
  const released = new Set(
    getReleasedInputs(replacedTxs, [tx, ...otherTxs]).map(
      input => `${input.txId}_${input.outputIndex}`
    )
  )
  const out: UtxoData[] = []
  for (const utxo of await dataLayer.fetchUtxos({
    utxoIds: [...createdIds, ...released]
  })) {
    // A coin marked as spent stays stored until a server's answer, which can
    // bring it back if the replaced send is the one that confirms:
    if (utxo != null) out.push({ ...utxo, spent: !released.has(utxo.id) })
  }
  return out
}
