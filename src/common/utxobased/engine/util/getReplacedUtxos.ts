import { DataLayer } from '../../db/DataLayer'
import { TransactionData, TransactionDataInput, UtxoData } from '../../db/types'

/** The inputs of a replaced send that its replacement leaves unspent. */
export const getReleasedInputs = (
  replacedTx: TransactionData,
  tx: TransactionData
): TransactionDataInput[] => {
  const spent = new Set(
    tx.inputs.map(input => `${input.txId}_${input.outputIndex}`)
  )
  return replacedTx.inputs.filter(
    input => !spent.has(`${input.txId}_${input.outputIndex}`)
  )
}

/**
 * The stored coins that change when a send is replaced, as they should be
 * stored: those it created are gone, and those that its replacement does not
 * spend are free again.
 *
 * The caller holds the UTXO lock until they are.
 */
export const getReplacedUtxos = async (
  dataLayer: DataLayer,
  replacedTx: TransactionData,
  tx: TransactionData
): Promise<UtxoData[]> => {
  const createdIds = replacedTx.outputs.map(
    output => `${replacedTx.txid}_${output.n}`
  )
  const releasedIds = getReleasedInputs(replacedTx, tx).map(
    input => `${input.txId}_${input.outputIndex}`
  )
  const released = new Set(releasedIds)
  const out: UtxoData[] = []
  for (const utxo of await dataLayer.fetchUtxos({
    utxoIds: [...createdIds, ...releasedIds]
  })) {
    // A coin marked as spent stays stored until a server's answer, which can
    // bring it back if the replaced send is the one that confirms:
    if (utxo != null) out.push({ ...utxo, spent: !released.has(utxo.id) })
  }
  return out
}
