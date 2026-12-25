import { DataLayer } from '../../db/DataLayer'
import {
  AddressData,
  TransactionData,
  TransactionDataInput,
  UtxoData
} from '../../db/types'

/** The txid of an input that spends no UTXO: a coinbase or a private spend */
const ZERO_TXID = '0'.repeat(64)

export interface OwnInput {
  input: TransactionDataInput
  address: AddressData
  /** Missing once the stored UTXO is gone */
  utxo?: UtxoData
}

/** The id of the UTXO that an input spends */
export const getOutpoint = (input: TransactionDataInput): string =>
  `${input.txId}_${input.outputIndex}`

/**
 * Finds the inputs that spend this wallet's coins. Decides from our own
 * tables: the address recorded for the input, or the outpoint itself if it is
 * a UTXO we hold.
 */
export const findOwnInputs = async (
  dataLayer: DataLayer,
  tx: TransactionData
): Promise<OwnInput[]> => {
  // An empty id list would fetch the whole table:
  if (tx.inputs.length === 0) return []

  const utxosByOutpoint = new Map<string, UtxoData>()
  const utxos = await dataLayer.fetchUtxos({
    utxoIds: tx.inputs.map(getOutpoint)
  })
  for (const utxo of utxos) {
    if (utxo != null) utxosByOutpoint.set(utxo.id, utxo)
  }

  const ownInputs: OwnInput[] = []
  for (const input of tx.inputs) {
    if (input.txId === ZERO_TXID) continue
    const utxo = utxosByOutpoint.get(getOutpoint(input))
    let address = await dataLayer.fetchAddress(input.scriptPubkey)
    if (address?.path == null) {
      if (utxo == null) continue
      address = await dataLayer.fetchAddress(utxo.scriptPubkey)
    }
    if (address?.path == null) continue
    ownInputs.push({ input, address, utxo })
  }
  return ownInputs
}
