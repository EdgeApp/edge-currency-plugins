import { EdgeTransaction } from 'edge-core-js/types'

import { FakeTransaction } from '../../../../util/fakeBlockbook'

/** The fields of a transaction that the cases compare */
export type HistoryEntry = Pick<
  EdgeTransaction,
  | 'txid'
  | 'nativeAmount'
  | 'networkFee'
  | 'blockHeight'
  | 'date'
  | 'isSend'
  | 'ourReceiveAddresses'
>

/**
 * A wallet with three confirmed transactions, and the TestRail cases it proves.
 * Its chain data is made up, so that it exposes nobody's addresses.
 */
export interface WalletCaseFixture {
  pluginId: string
  WALLET_TYPE: string

  // The synced wallet: each path of its local disklet, with the file's JSON.
  // To make tables.json again, after a change to a table's format or for a new
  // chain: start an engine on an empty walletLocalDisklet, against
  // makeFakeBlockbook with the chain's blockbook.json, and let it sync. Then
  // call killEngine, wait about a second while the DataLayer writes its last
  // changes, and dump every file of the disklet. The resync case rebuilds the
  // wallet from blockbook.json and expects the same history, so the two files
  // check each other.
  tables: { [path: string]: unknown }

  // What the server knows. Each hex must hash to its txid, because the engine
  // signs a legacy input with the whole transaction it spends. The server reads
  // only the JSON fields, never the hex, so keep the two the same. The wallet's
  // scripts derive from the key in CurrencyPlugin.fixtures/common.ts.
  blockbook: {
    blockHeight: number
    transactions: FakeTransaction[]
  }

  // What the engine makes of either one, newest transaction first
  balance: string
  history: HistoryEntry[]

  // Test names, which start with the TestRail case id they prove
  historyCase: string
  resyncCase: string
}
