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
  // scripts derive from the key in CurrencyPlugin.fixtures/common.ts, and
  // incoming pays its first unused receive address.
  blockbook: {
    blockHeight: number
    transactions: FakeTransaction[]

    // A payment to the wallet that it does not know yet, and no block holds.
    // Blockbook reports the height of such a transaction as -1.
    incoming?: FakeTransaction
  }

  // What the engine makes of either one, newest transaction first
  balance: string
  history: HistoryEntry[]

  // Test names, which start with the TestRail case id they prove. TestRail has no
  // case for bitcoingold or eboost, so theirs start with none.
  historyCase: string
  resyncCase: string

  // A spend of more than either confirmed coin holds
  send?: SpendCase

  // What the engine makes of blockbook.incoming. The address is the one the
  // wallet shows before it arrives. A bip49 wallet shows a segwitAddress beside
  // it, the second one of its bip84 branch, because the history used the first.
  // Derive that one with code that uses neither altcoin-js nor src/, as was done
  // for the values here. The four fields below, from receiveCase to nextAddress,
  // each need both this and blockbook.incoming.
  incoming?: { address: string; segwitAddress?: string; nativeAmount: string }

  receiveCase?: string
  unconfirmedBalanceCase?: string

  // A spend of more than the confirmed balance
  unconfirmedSpend?: SpendCase

  // The address the wallet shows once incoming has used the one before.
  // #780140 covers every fixture that has one.
  nextAddress?: string
}

/** A spend that needs every coin in the wallet, and what comes of it */
export interface SpendCase {
  title: string
  publicAddress: string
  nativeAmount: string
  networkFee: string
  txid: string

  // The signed bytes, in hex. A segwit signature is not part of the txid, so
  // only these show a wrong one. The send cases check each signature with
  // verifyInputs, which uses neither altcoin-js nor src/. It does not know the
  // rules of bitcoincash, ecash and groestlcoin. Before changing this value for
  // one of those, verify the ECDSA signature of each input with other code of
  // that kind, as was done for the value here. Check it against the input's
  // public key, which must hash to the coin's script, and the chain's sighash:
  // BIP143 with the fork id for any bitcoincash or ecash input, and BIP143 over a
  // single SHA-256 for a segwit groestlcoin input.
  signedTx: string

  // Each coin it spends, as txid:vout
  inputs: string[]
}
