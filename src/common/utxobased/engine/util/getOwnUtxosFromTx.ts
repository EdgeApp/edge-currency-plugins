import { EngineInfo } from '../../../plugin/types'
import { DataLayer } from '../../db/DataLayer'
import { TransactionData, UtxoData } from '../../db/types'
import { makeUtxoId } from '../../db/util/utxoId'
import { BIP43PurposeTypeEnum } from '../../keymanager/keymanager'
import { getScriptTypeFromPurposeType, pathToPurposeType } from '../utils'

/**
 * The wallet's coins that a pending or saved transaction spends and creates, as
 * they should be stored.
 *
 * The caller holds the UTXO lock until they are, or another send could change
 * the same coins in between.
 */
export const getOwnUtxosFromTx = async (
  engineInfo: EngineInfo,
  dataLayer: DataLayer,
  tx: TransactionData
): Promise<UtxoData[]> => {
  const ownUtxos: UtxoData[] = []

  //
  // Spent UTXOs (Inputs)
  //

  const inputUtxoIds = tx.inputs.map(input =>
    makeUtxoId(input.txId, input.outputIndex)
  )
  const outputUtxoIds = tx.outputs.map(output => makeUtxoId(tx.txid, output.n))
  const storedUtxos = new Map<string, UtxoData>()
  for (const utxo of await dataLayer.fetchUtxos({
    utxoIds: [...inputUtxoIds, ...outputUtxoIds]
  })) {
    if (utxo != null) storedUtxos.set(utxo.id, utxo)
  }
  for (const id of inputUtxoIds) {
    const utxo = storedUtxos.get(id)
    if (utxo == null) continue
    // A new object rather than a mutation: what comes back from the database
    // is the caller's to keep, and the stored row should not change under it.
    ownUtxos.push({ ...utxo, spent: true })
  }

  //
  // Created UTXOs (Outputs)
  //

  // One call for every output, rather than one call per output: each is a
  // bridge round trip, and a transaction can have hundreds.
  const outputAddresses = await dataLayer.fetchAddresses(
    tx.outputs.map(output => output.scriptPubkey)
  )

  for (let i = 0; i < tx.outputs.length; ++i) {
    const output = tx.outputs[i]
    const scriptPubkey = output.scriptPubkey
    const address = outputAddresses[i]
    if (address != null) {
      const id = outputUtxoIds[i]
      const storedUtxo = storedUtxos.get(id)
      const path = address.path
      if (path != null) {
        const redeemScript = address.redeemScript
        const purposeType = pathToPurposeType(path, engineInfo.scriptTemplates)

        const isAirbitzOrLegacy = [
          BIP43PurposeTypeEnum.Airbitz,
          BIP43PurposeTypeEnum.Legacy,
          BIP43PurposeTypeEnum.ReplayProtection
        ].includes(purposeType)

        const scriptType = getScriptTypeFromPurposeType(purposeType)
        const script = isAirbitzOrLegacy ? tx.hex : address.scriptPubkey
        const utxo: UtxoData = {
          id,
          txid: tx.txid,
          vout: output.n,
          value: output.amount,
          scriptPubkey,
          script,
          redeemScript,
          scriptType,
          // A server can have reported the coin already:
          blockHeight: Math.max(tx.blockHeight, storedUtxo?.blockHeight ?? 0),
          // A later send can have spent it already, so this never makes a spent
          // coin spendable again:
          spent: storedUtxo?.spent ?? false
        }
        ownUtxos.push(utxo)
      }
    }
  }

  return ownUtxos
}
