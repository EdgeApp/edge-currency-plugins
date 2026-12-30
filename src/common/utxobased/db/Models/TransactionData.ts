import { Transaction } from 'altcoin-js'
import { lt } from 'biggystring'
import BN from 'bn.js'
import { EdgeTransaction, JsonObject } from 'edge-core-js/types'

import { AddressPath, PluginInfo } from '../../../plugin/types'
import { UtxoTxOtherParams } from '../../engine/types'
import { UtxoWalletTools } from '../../engine/UtxoWalletTools'
import { DataLayer } from '../DataLayer'
import { TransactionData } from '../types'

export const fromEdgeTransaction = (tx: EdgeTransaction): TransactionData => {
  const otherParams = tx.otherParams as UtxoTxOtherParams
  if (otherParams == null) throw new Error('Invalid transaction data')
  if (otherParams.psbt == null)
    throw new Error('Missing PSBT in edge transaction data')

  /**
   * [1]: Buffer.from is necessary because Buffers are converted to Uint8Arrays
   * after through passing the bridge.
   */
  const inputs = otherParams.psbt.inputs.map((input, n) => ({
    amount: input.value.toString(),
    scriptPubkey: Buffer.from(input.scriptPubkey).toString('hex'), // [1]
    sequence: input.sequence,
    n,
    txId: Buffer.from(input.hash).reverse().toString('hex'), // [1]
    outputIndex: input.index
  }))
  const outputs = otherParams.psbt.outputs.map((output, n) => ({
    amount: output.value.toString(),
    scriptPubkey: Buffer.from(output.scriptPubkey).toString('hex'), // [1]
    n
  }))

  return {
    txid: tx.txid,
    hex: tx.signedTx,
    blockHeight: tx.blockHeight,
    date: tx.date,
    fees: tx.networkFee,
    inputs: inputs,
    outputs: outputs,
    // We can leave ourIns/ourOuts blank because they'll be updated by the
    // DataLayer when receiving the transaction from blockbook.
    // We may want to calculate these preemptively, but for now this will work.
    ourIns: [],
    ourOuts: [],
    ourAmount: tx.nativeAmount ?? '0'
  }
}

/** The scripts of the outputs that pay this wallet. */
const listOurOutputScripts = (tx: TransactionData): string[] =>
  tx.ourOuts.map(out => tx.outputs[parseInt(out)].scriptPubkey)

/** This wallet's own addresses that a transaction paid. */
export const getOurReceiveAddresses = (
  tx: TransactionData,
  /** The derivation path of each known script. */
  paths: Map<string, AddressPath>,
  walletTools: Pick<UtxoWalletTools, 'scriptPubkeyToAddress'>
): string[] => {
  const out: string[] = []
  for (const scriptPubkey of listOurOutputScripts(tx)) {
    const changePath = paths.get(scriptPubkey)
    if (changePath == null) continue
    const { address } = walletTools.scriptPubkeyToAddress({
      changePath,
      scriptPubkey
    })
    out.push(address)
  }
  return out
}

/** The fee rate a transaction paid, or undefined if its hex will not parse. */
export const getFeeRateUsed = (tx: TransactionData): JsonObject | undefined => {
  try {
    const vBytes = Transaction.fromHex(tx.hex).virtualSize()
    // feeRate must be of a number type (limited to 53 bits)
    const feeRate: number = new BN(tx.fees, 10)
      .div(new BN(vBytes, 10))
      .toNumber()
    // GUI repo uses satPerVByte rather than satPerByte defined in customFeeTemplate
    return { satPerVByte: feeRate }
  } catch (error: unknown) {
    // Some chains have transaction formats this parser does not know, and the
    // fee rate is optional:
    return undefined
  }
}

interface ToEdgeTransactionArgs {
  walletId: string
  tx: TransactionData
  walletTools: UtxoWalletTools
  dataLayer: DataLayer
  pluginInfo: PluginInfo
}

export const toEdgeTransaction = async (
  args: ToEdgeTransactionArgs
): Promise<EdgeTransaction> => {
  const { tx, dataLayer, walletTools, pluginInfo, walletId } = args
  const { currencyInfo } = pluginInfo
  const scriptPubkeys = listOurOutputScripts(tx)
  const addresses = await dataLayer.fetchAddresses(scriptPubkeys)
  const paths = new Map<string, AddressPath>()
  for (const address of addresses) {
    if (address?.path != null) paths.set(address.scriptPubkey, address.path)
  }

  return {
    blockHeight: tx.blockHeight,
    confirmations: tx.confirmations,
    currencyCode: currencyInfo.currencyCode,
    date: tx.date,
    feeRateUsed: getFeeRateUsed(tx),
    isSend: lt(tx.ourAmount, '0'),
    // The core overwrites its stored memos with these, and no server reports
    // any, so this returns the stored ones:
    memos: tx.memos ?? [],
    nativeAmount: tx.ourAmount,
    networkFee: tx.fees,
    networkFees: [
      {
        tokenId: null,
        nativeAmount: tx.fees
      }
    ],
    ourReceiveAddresses: getOurReceiveAddresses(tx, paths, walletTools),
    signedTx: tx.hex,
    tokenId: null,
    txid: tx.txid,
    walletId
  }
}
