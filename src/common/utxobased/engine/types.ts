import {
  asArray,
  asBoolean,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue
} from 'cleaners'
import { EdgeSpendInfo } from 'edge-core-js/types'

import { asTxOptions } from '../../plugin/types'
import { asUtxoSignatureFormat } from '../keymanager/types'
import { Input, Output } from '../keymanager/utxopicker/types'
import { SweepKeyTicket } from './util/makeSweepKeyStore'

export interface UtxoInitOptions {
  nowNodesApiKey?: string
}
export const asUtxoInitOptions = asObject<UtxoInitOptions>({
  nowNodesApiKey: asOptional(asString)
})

export const asUtxoUserSettings = asObject({
  blockbookServers: asMaybe(asArray(asString), []),
  enableCustomServers: asMaybe(asBoolean, false)
})
export type UtxoUserSettings = ReturnType<typeof asUtxoUserSettings>

export interface UtxoTxOtherParams {
  unsignedTx: string // hex
  psbt?: {
    base64: string
    inputs: Input[]
    outputs: Output[]
  }
  /** The spend request, without the private keys of a sweep */
  edgeSpendInfo?: Omit<EdgeSpendInfo, 'privateKeys'>
  ourScriptPubkeys: string[]
  replacedTxid?: string
  /** Unlocks the private keys the engine holds for a sweep */
  sweepKeyTicket?: SweepKeyTicket
}

export type UtxoSignMessageOtherParams = ReturnType<
  typeof asUtxoSignMessageOtherParams
>
export const asUtxoSignMessageOtherParams = asObject({
  publicAddress: asString,
  // Defaults to the legacy Electrum encoding so existing callers keep the
  // format they already produce. BIP-137 and BIP-322 are opt-in, since
  // emitting either to a verifier expecting the legacy encoding is just as
  // broken as the reverse.
  signatureFormat: asMaybe(asUtxoSignatureFormat, 'electrum')
})

const asOutputSort = asValue('bip69', 'targets')

export type UtxoSpendInfoOtherParams = ReturnType<
  typeof asUtxoSpendInfoOtherParams
>
export const asUtxoSpendInfoOtherParams = asObject({
  /** @deprecated use `EdgeSpendInfo['enableRbf']` */
  enableRbf: asOptional(asBoolean),
  forceChangeAddress: asOptional(asString),
  memoIndex: asOptional(asNumber),
  outputSort: asOptional(asOutputSort, 'bip69'),
  txOptions: asOptional(asTxOptions),
  utxoSourceAddress: asOptional(asString)
})
