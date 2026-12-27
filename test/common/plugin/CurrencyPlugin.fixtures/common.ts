import {
  EdgeEncodeUri,
  EdgeSpendInfo,
  EdgeWalletInfo
} from 'edge-core-js/types'

import {
  EncodeUriMetadata,
  ExtendedParseUri,
  TxOptions
} from '../../../../src/common/plugin/types'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'

export interface ExplorerLink {
  host: string
  path: string

  // The whole query string, in order. A link without one leaves this out.
  query?: { [key: string]: string }
}

export interface FixtureType {
  pluginId: string
  WALLET_TYPE: string
  WALLET_FORMAT: string
  'Test Currency code': string
  key: number[]
  xpub: string
  'invalid key name': EdgeWalletInfo
  'invalid wallet type': EdgeWalletInfo
  importKey: {
    validKeys: string[]
    invalidKeys: string[]
    unsupportedKeys: string[]
  }
  parseUri: {
    [testName: string]: [string, ExtendedParseUri] | [string]
  }
  encodeUri: {
    [testName: string]:
      | [EdgeEncodeUri & EncodeUriMetadata, string]
      | [EdgeEncodeUri & EncodeUriMetadata]
  }
  getSplittableTypes?: {
    [walletFormat: string]: string[]
  }

  // The private key's field name. Defaults to the wallet type's name + 'Key'.
  keyName?: string

  // In explorers, rejectUris and emptyWallet, test names start with the TestRail
  // case id they prove, as '#781047 …'. A parseUri test that proves a case does
  // the same.
  explorers?: {
    [testName: string]: {
      address: string
      addressLink: ExplorerLink
      txid: string
      transactionLink: ExplorerLink
    }
  }
  rejectUris?: {
    // Each entry is [uri, expected error message]
    [testName: string]: Array<[string, string]>
  }
  emptyWallet?: {
    receiveAddress?: {
      [testName: string]: {
        format?: string // Defaults to the format a new wallet gets
        publicAddress: string
        segwitAddress?: string
        legacyAddress?: string
      }
    }

    // The engine holds no coins. A case about a wallet with a balance passes
    // its coins in otherParams.txOptions.utxos.
    insufficientFunds?: { [testName: string]: EdgeSpendInfo }
  }
}

// The mnemonic and key represent the same private key
const mnemonic =
  'chicken valve parrot park animal proof youth detail glance review artwork cluster drive more charge lunar uncle neglect brain act rose job photo spot'
export const key = [
  39,
  190,
  34,
  129,
  208,
  32,
  145,
  88,
  191,
  217,
  226,
  98,
  183,
  16,
  52,
  150,
  52,
  53,
  31,
  137,
  164,
  40,
  236,
  146,
  128,
  107,
  129,
  59,
  192,
  240,
  40,
  238
]
// Any transaction id will do: the explorer tests only place it in a link
export const txid =
  'e72cf47a324b8ed0ae66697e4435124e659ece83901f379ed2158fa2440652a0'

// The txOptions of a spend that fails on the amount, from a wallet with one
// coin. Only the coin's value is real: the spend is rejected before the script
// is read. The type catches a misspelled key, which asTxOptions would drop.
export const makeFakeTxOptions = (value: string): TxOptions => ({
  utxos: [
    {
      id: `${txid}_0`,
      txid,
      vout: 0,
      value,
      scriptPubkey: '',
      script: '',
      scriptType: ScriptTypeEnum.p2pkh,
      blockHeight: 1,
      spent: false
    }
  ]
})

export const mnemonics = [mnemonic]
export const airbitzSeeds = ['AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=']
