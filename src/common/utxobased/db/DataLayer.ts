import * as bs from 'biggystring'
import {
  asArray,
  asBoolean,
  asJSON,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue
} from 'cleaners'
import {
  EdgeBatchWrite,
  EdgeGetTransactionsOptions,
  EdgeLog,
  EdgeMemo,
  EdgeTableKeys,
  EdgeTableRows,
  EdgeTableSpec,
  EdgeTx,
  EdgeTxDatabase,
  EdgeTxPatch
} from 'edge-core-js/types'

import { nameDamagedField } from '../../../util/damagedField'
import { unixTime } from '../../../util/unixTime'
import { AddressPath, ChangePath, CurrencyFormat } from '../../plugin/types'
import AwaitLock, { withLock } from '../engine/await-lock'
import {
  AddressData,
  TransactionData,
  TransactionDataInput,
  TransactionDataOutput,
  UtxoData
} from './types'

interface DataLayerConfig {
  /**
   * This wallet's storage, from `EdgeCurrencyEngineOptions`, with
   * `dataLayerTables` already defined on it.
   */
  txDatabase: EdgeTxDatabase
  log: EdgeLog
  walletId: string
  pluginId: string
}

/* Transaction table interfaces */

interface SaveTransactionArgs {
  tx: TransactionData
  scriptPubkeys?: string[]
  known?: KnownTxFields
  /**
   * The transaction as the caller read it. A resync can delete the row before
   * this is written, and a server's report does not say what is ours.
   */
  storedTx?: TransactionData
}

/** A new balance, for an address whose coins changed. */
export interface BalanceChange {
  scriptPubkey: string
  balance: string
}

/** One change to the wallet, which is written together or not at all. */
interface WriteArgs {
  droppedTxids?: string[]
  remove?: string[]
  save?: UtxoData[]
  scriptPubkey?: string
  transaction?: SaveTransactionArgs
}

/** A range of block heights, with both ends in it */
export interface BlockRange {
  max: number
  min: number
}

interface FetchTransactionArgs {
  blockHeight?: number
  blockHeightMax?: number
  /** Those in any of these ranges, which must not overlap */
  blockRanges?: BlockRange[]
  /** Leaves these out of the ranges, without reading their details */
  exceptTxids?: string[]
  /** The confirmed ones this many blocks below the newest, or higher */
  newestBlocks?: number
  txId?: string
  options?: EdgeGetTransactionsOptions & {
    endDate?: Date
    startDate?: Date
    startEntries?: number
    startIndex?: number
  }
}

interface FetchUtxosArgs {
  utxoIds?: string[]
  scriptPubkey?: string
}

interface DumpDataReturn {
  databaseName: string
  data: unknown
}

/**
 * The tables this engine owns.
 *
 * Addresses and UTXOs are the plugin's outright. `txDetail` holds the part of
 * a transaction the core has no concept of, and `meta` holds the wallet's own
 * state. Heights and dates are predicates on the core's transaction index.
 *
 * A wallet has one table declaration. The engine defines it once, before
 * anything reads the database.
 */
export const dataLayerTables: EdgeTableSpec = {
  version: 4,
  tables: {
    // The wallet's balance, the last block height it saw, and the state of
    // the baselet import:
    meta: { key: ['id'] },

    address: {
      key: ['scriptPubkey'],
      indexes: {
        // The database refuses two addresses at one derivation path:
        byPath: {
          paths: ['$.path.format', '$.path.changeIndex', '$.path.addressIndex'],
          unique: true
        },
        // Finds the highest used index for a change path:
        byUsed: {
          paths: [
            '$.path.format',
            '$.path.changeIndex',
            '$.used',
            '$.path.addressIndex'
          ]
        }
      }
    },
    utxo: {
      key: ['id'],
      indexes: { byScriptPubkey: { paths: ['$.scriptPubkey'] } }
    },
    txDetail: { key: ['txid'] }
  }
}

/** The `meta` row holding the wallet's balance and height. */
export const WALLET_META_KEY = 'wallet'

const MAX_LOGGED_TXIDS = 10

/**
 * The UTXO-specific half of a transaction.
 *
 * `EdgeTx` is the transaction as every consumer sees it: date, height,
 * amounts, fees. The inputs, the outputs and which of them are ours are chain
 * detail the core deliberately does not model, so they live here under the
 * same txid. Reading a transaction joins the two back together.
 */
export interface TxDetail {
  txid: string
  hex: string
  fees: string
  inputs: TransactionDataInput[]
  outputs: TransactionDataOutput[]
  ourIns: string[]
  ourOuts: string[]
}

/** The fields of an `EdgeTx` that come straight from the chain. */
export type ChainTxFields = Pick<
  EdgeTx,
  | 'blockHeight'
  | 'chainStatus'
  | 'date'
  | 'isSend'
  | 'nativeAmounts'
  | 'networkFees'
  | 'signedTx'
  | 'txid'
>

/** The chain's own asset, which `EdgeTokenId` spells `null`. */
const CHAIN = null

/** The fields of a stored transaction that this plugin reads back. */
type StoredTxFields = Pick<
  EdgeTx,
  'blockHeight' | 'chainStatus' | 'date' | 'memos' | 'nativeAmounts' | 'txid'
>

const asEdgeMemo = asObject<EdgeMemo>({
  type: asValue('text', 'number', 'hex'),
  value: asString,
  hidden: asOptional(asBoolean),
  memoName: asOptional(asString)
})

/** A `tx_chain` document, where the key '' stands for the chain's own asset. */
const asChainDocument = asJSON(
  asObject({
    txid: asString,
    blockHeight: asNumber,
    chainStatus: asOptional(asValue('confirmed', 'failed', 'dropped')),
    date: asString,
    memos: asArray(asEdgeMemo),
    nativeAmounts: asObject(asString)
  })
)

interface ChainRow {
  txid: string
  doc: string
}

/**
 * What a caller knows about a transaction beyond its chain data. A field left
 * out is one the caller does not know.
 */
export type KnownTxFields = Partial<
  Pick<EdgeTx, 'feeRateUsed' | 'memos' | 'ourReceiveAddresses'>
>

/** The years SQLite can read a date in, 0000 through 9999, as seconds. */
export const MIN_TX_DATE = Date.parse('0000-01-01T00:00:00Z') / 1000
export const MAX_TX_DATE = Date.parse('9999-12-31T23:59:59Z') / 1000

/**
 * A chain can report any number as a date, and one bad date must not lose the
 * transaction: a date the database could not read moves to the nearest one it
 * can, and a missing one becomes the epoch.
 */
const toStorableDate = (seconds: number): string => {
  const safe = isNaN(seconds)
    ? 0
    : Math.min(Math.max(seconds, MIN_TX_DATE), MAX_TX_DATE)
  return new Date(safe * 1000).toISOString()
}

/**
 * The two halves a transaction is stored as: the part of an `EdgeTx` this
 * plugin knows, and the chain detail it keeps beside it.
 */
export const splitTransactionRows = (
  tx: TransactionData
): { patch: ChainTxFields; detail: TxDetail } => ({
  patch: {
    txid: tx.txid,
    date: toStorableDate(tx.date),
    blockHeight: tx.blockHeight,
    isSend: bs.lt(tx.ourAmount, '0'),
    nativeAmounts: new Map([[CHAIN, tx.ourAmount]]),
    networkFees: new Map([[CHAIN, tx.fees]]),
    signedTx: tx.hex,
    // A final answer the height does not show, such as a Dash InstantSend
    // lock on a transaction no block holds yet:
    chainStatus:
      tx.confirmations === 'confirmed' || tx.confirmations === 'dropped'
        ? tx.confirmations
        : undefined
  },
  detail: {
    txid: tx.txid,
    hex: tx.hex,
    fees: tx.fees,
    inputs: tx.inputs,
    outputs: tx.outputs,
    ourIns: tx.ourIns,
    ourOuts: tx.ourOuts
  }
})

/** A complete transaction, for one the database does not hold yet. */
export const makeEdgeTx = (
  patch: ChainTxFields,
  known: KnownTxFields,
  walletId: string,
  pluginId: string
): EdgeTx => ({
  ...patch,
  walletId,
  pluginId,
  feeRateUsed: known.feeRateUsed,
  memos: known.memos ?? [],
  ourReceiveAddresses: known.ourReceiveAddresses ?? [],
  tokenData: new Map()
})

/**
 * An update for a transaction the database already holds.
 *
 * It names only what the caller knows, so a memo or a receive address stored
 * by the core stays. `null` clears a final answer that no longer holds.
 */
const makeTxPatch = (
  patch: ChainTxFields,
  known: KnownTxFields
): EdgeTxPatch => {
  const out: { [field: string]: unknown } = {}
  for (const [field, value] of Object.entries({ ...patch, ...known })) {
    if (value !== undefined) out[field] = value
  }
  if (patch.chainStatus == null) out.chainStatus = null
  return { ...out, txid: patch.txid }
}

/** An update for a transaction that can no longer confirm. */
const makeDropPatch = (txid: string): EdgeTxPatch => {
  const out: { [field: string]: unknown } = {
    blockHeight: -1,
    chainStatus: null
  }
  return { ...out, txid }
}

/** Identifies a change path, for the counters the engine reads. */
export const addressPathToPrefix = (path: ChangePath): string =>
  `${path.format}_${path.changeIndex}`

/**
 * The Data Access Layer for the UTXO-based wallet engine.
 *
 * It provides all the methods necessary to interact with underlying
 * database/storage mechanism.
 */
export interface DataLayer {
  /**
   * Empties the wallet. `resetBalance` has to remove the rows it is given and
   * zero the balance they add up to, in one write.
   */
  clearAll: (
    resetBalance: (addresses: EdgeTableKeys[]) => Promise<void>
  ) => Promise<void>
  dumpData: () => Promise<DumpDataReturn[]>

  /**
   * Every UTXO, or the ones at `scriptPubkey`, or the ones in `utxoIds`. An
   * empty id list selects none.
   */
  fetchUtxos: (args: FetchUtxosArgs) => Promise<Array<UtxoData | undefined>>

  saveTransaction: (args: SaveTransactionArgs) => Promise<TransactionData>

  /** What saving this transaction would store, without storing it. */
  mergeTransaction: (args: SaveTransactionArgs) => Promise<TransactionData>

  /**
   * A transaction and the UTXOs it creates, removes and changes, written
   * together or not at all.
   *
   * Saving them separately is a window in which the transaction is recorded
   * and its own change output is not -- the balance understates, and those
   * coins are unspendable until a resync.
   *
   * The same write marks the transactions in `droppedTxids` as dropped, and
   * updates the balance of each address with a changed coin. Any later, a
   * crash would leave them as they were.
   */
  saveTransactionWithUtxos: (
    args: SaveTransactionArgs & {
      droppedTxids?: string[]
      removeUtxoIds?: string[]
      utxos: UtxoData[]
    }
  ) => Promise<{ balanceChanges: BalanceChange[]; tx: TransactionData }>

  /**
   * UTXO removals and writes, applied together or not at all, along with the
   * balances and dropped transactions, as above.
   *
   * Removing first and writing second is a window in which the coins a
   * replacement spends are gone and nothing accounts for them.
   *
   * A server's answer names its address as `scriptPubkey`, which corrects the
   * stored balance of that address even if no coin changes.
   */
  updateUtxos: (args: {
    droppedTxids?: string[]
    remove: string[]
    save: UtxoData[]
    scriptPubkey?: string
  }) => Promise<BalanceChange[]>
  numTransactions: () => number
  removeTransaction: (txId: string) => Promise<void>
  fetchTransactions: (
    args: FetchTransactionArgs
  ) => Promise<Array<TransactionData | undefined>>

  saveAddress: (args: AddressData) => Promise<void>
  // used to calculate total number of addresses
  numAddressesByFormatPath: (path: ChangePath) => number
  // get the last used address index for a specific format
  lastUsedIndexByFormatPath: (path: ChangePath) => Promise<number>
  fetchAddress: (args: AddressPath | string) => Promise<AddressData | undefined>
  /** Every address stored on a change path, in no particular order. */
  fetchAddressesByChangePath: (path: ChangePath) => Promise<AddressData[]>
  /**
   * Several addresses at once, aligned to the script pubkeys that asked for
   * them, with `undefined` where one is not ours.
   *
   * Every call is a bridge round trip, so a caller walking a transaction's
   * outputs should pay for one crossing rather than one per output.
   */
  fetchAddresses: (
    scriptPubkeys: string[]
  ) => Promise<Array<AddressData | undefined>>
}

export async function makeDataLayer(
  config: DataLayerConfig
): Promise<DataLayer> {
  const { txDatabase: db, log, walletId, pluginId } = config

  /**
   * Calculates the transaction value supplied (negative) or received
   * (positive). In order to calculate a value, the `ourIns` and `ourOuts` of
   * the object must be populated with indices.
   */
  const calculateTxAmount = (tx: TransactionData): string => {
    interface TxIndexMap {
      [index: string]: TransactionDataInput | TransactionDataOutput
    }
    let ourAmount = '0'
    let txIndexMap: TxIndexMap = {}
    for (const input of tx.inputs) {
      txIndexMap[input.n.toString()] = input
    }
    for (const i of tx.ourIns) {
      const input = txIndexMap[i]
      ourAmount = bs.sub(ourAmount, input.amount)
    }
    txIndexMap = {}
    for (const output of tx.outputs) {
      txIndexMap[output.n.toString()] = output
    }
    for (const i of tx.ourOuts) {
      const output = txIndexMap[i]
      ourAmount = bs.add(ourAmount, output.amount)
    }
    return ourAmount
  }

  const joinTransaction = (
    tx: StoredTxFields,
    detail: TxDetail
  ): TransactionData => ({
    txid: tx.txid,
    hex: detail.hex,
    blockHeight: tx.blockHeight,
    // Absent unless the engine gave a final answer, which leaves the count to
    // the core. No UTXO chain reports 'failed', so it reads as unconfirmed
    // rather than widening a type the engine switches on.
    confirmations: tx.chainStatus === 'failed' ? 'unconfirmed' : tx.chainStatus,
    date: Math.round(new Date(tx.date).valueOf() / 1000),
    fees: detail.fees,
    inputs: detail.inputs,
    outputs: detail.outputs,
    ourIns: detail.ourIns,
    ourOuts: detail.ourOuts,
    ourAmount: tx.nativeAmounts.get(CHAIN) ?? '0',
    memos: tx.memos
  })

  /**
   * Puts both halves of a page of transactions back together.
   *
   * One `getRows` for the whole page rather than one per transaction, because
   * every call is a bridge round trip.
   *
   * A transaction with no detail row cannot be rebuilt. It is left out, and
   * the next report from the network writes the missing half.
   */
  const joinTransactions = async (
    txs: StoredTxFields[]
  ): Promise<TransactionData[]> => {
    if (txs.length === 0) return []
    const [result] = await db.getRows([
      { table: 'txDetail', keys: txs.map(tx => tx.txid) }
    ])
    const out: TransactionData[] = []
    const missing: string[] = []
    txs.forEach((tx, i) => {
      const detail = result.rows[i] as TxDetail | undefined
      if (detail == null) missing.push(tx.txid)
      else out.push(joinTransaction(tx, detail))
    })
    if (missing.length > 0) {
      log.warn(
        `DataLayer: ${missing.length} transactions have no txDetail row: ` +
          missing.slice(0, MAX_LOGGED_TXIDS).join(', ')
      )
    }
    return out
  }

  /**
   * Reads one transaction as the chain reported it.
   *
   * The core's own queries put the user's metadata and date on top. The engine
   * writes back what it loads, so it needs the document without them.
   */
  const readChainTx = async (
    txid: string
  ): Promise<StoredTxFields | undefined> => {
    const rows = await db.runSql<ChainRow>`
      SELECT txid, json(doc) AS doc FROM ${db.tx_chain} WHERE txid = ${txid}`
    return parseChainRows(rows)[0]
  }

  /**
   * Reads the transactions in some ranges of heights, newest first.
   *
   * Only this table has an index by height. The core's `getTxs` would go
   * through the wallet's whole history each time. The join looks up each range
   * in that index, and the lists are one value each, however long they are.
   */
  const readChainTxsByHeight = async (
    ranges: BlockRange[],
    exceptTxids: string[] = []
  ): Promise<StoredTxFields[]> =>
    parseChainRows(
      await db.runSql<ChainRow>`
        SELECT chain.txid, json(chain.doc) AS doc
          FROM json_each(${JSON.stringify(ranges)}) AS range
         CROSS JOIN ${db.tx_chain} AS chain
         WHERE chain.block_height BETWEEN range.value ->> '$.min'
                                      AND range.value ->> '$.max'
           AND chain.txid NOT IN (
                 SELECT value FROM json_each(${JSON.stringify(exceptTxids)}))
         ORDER BY chain.block_height DESC`
    )

  const parseChainRows = (rows: ChainRow[]): StoredTxFields[] => {
    const out: StoredTxFields[] = []
    for (const { doc, txid } of rows) {
      try {
        const { nativeAmounts, ...rest } = asChainDocument(doc)
        out.push({
          ...rest,
          nativeAmounts: new Map([[CHAIN, nativeAmounts[''] ?? '0']])
        })
      } catch (error: unknown) {
        log.error(
          `DataLayer: cannot read stored transaction ${txid}: ` +
            nameDamagedField(error)
        )
      }
    }
    return out
  }

  const fetchOneTransaction = async (
    txId: string
  ): Promise<TransactionData | undefined> => {
    const stored = await readChainTx(txId)
    if (stored == null) return undefined
    const [out] = await joinTransactions([stored])
    return out
  }

  /*
   * `numTransactions` and `numAddressesByFormatPath` are synchronous in this
   * interface and called from synchronous engine code, so they cannot be
   * queries. They are seeded once here and maintained on write.
   */
  let numTransactions = await countTransactions(db)
  const addressCounts = await countAddresses(db)

  /**
   * Moves a change path's count past an address that is now stored.
   *
   * The count is one more than the highest index, so filling a gap below it
   * leaves it alone.
   */
  const raiseAddressCount = (path: AddressPath): void => {
    const key = addressPathToPrefix(path)
    const count = addressCounts.get(key) ?? 0
    addressCounts.set(key, Math.max(count, path.addressIndex + 1))
  }

  /*
   * Saving a transaction or an address reads the stored row, merges into it,
   * and writes it back. Two at once would each merge into the same old row,
   * and the second write would lose what the first one learned.
   */
  const lock = new AwaitLock()

  /**
   * Merges an incoming transaction over whatever is stored.
   *
   * Shared by both save paths, so the atomic one cannot drift from the
   * ordinary one in how it accumulates `ourIns` and `ourOuts`.
   */
  const prepareTransaction = async ({
    scriptPubkeys = [],
    storedTx,
    tx
  }: SaveTransactionArgs): Promise<{ tx: TransactionData; isNew: boolean }> => {
    const stored = await readChainTx(tx.txid)
    const [existing] = await joinTransactions(stored == null ? [] : [stored])
    const base = existing ?? storedTx ?? tx
    // A copy, since the caller keeps its own:
    const transaction = {
      ...base,
      ourIns: [...base.ourIns],
      ourOuts: [...base.ourOuts]
    }

    for (const scriptPubkey of scriptPubkeys) {
      for (const input of transaction.inputs) {
        if (input.scriptPubkey === scriptPubkey) {
          if (!transaction.ourIns.includes(input.n.toString())) {
            transaction.ourIns.push(input.n.toString())
          }
        }
      }
      for (const output of transaction.outputs) {
        if (output.scriptPubkey === scriptPubkey) {
          if (!transaction.ourOuts.includes(output.n.toString())) {
            transaction.ourOuts.push(output.n.toString())
          }
        }
      }
      transaction.ourAmount = calculateTxAmount(transaction)
    }

    // The latest report decides. One that says nothing keeps the earlier
    // answer, unless the transaction has moved to another height since.
    if (
      tx.confirmations != null ||
      tx.blockHeight !== transaction.blockHeight
    ) {
      transaction.confirmations = tx.confirmations
    }
    transaction.blockHeight = tx.blockHeight
    // Kept even when the detail row is missing:
    transaction.memos = stored?.memos ?? storedTx?.memos
    return { tx: transaction, isNew: stored == null }
  }

  const fetchUtxos: DataLayer['fetchUtxos'] = async args => {
    const { scriptPubkey, utxoIds } = args
    if (utxoIds?.length === 0) return []

    if (scriptPubkey != null) {
      const byScript = (await db.findRows('utxo', {
        equals: { '$.scriptPubkey': scriptPubkey }
      })) as UtxoData[]
      if (utxoIds == null) return byScript
      const wanted = new Set(utxoIds)
      return byScript.filter(utxo => wanted.has(utxo.id))
    }

    if (utxoIds == null) {
      return (await db.findRows('utxo', {})) as UtxoData[]
    }

    const [result] = await db.getRows([{ table: 'utxo', keys: utxoIds }])
    return result.rows as Array<UtxoData | undefined>
  }

  const fetchAddresses: DataLayer['fetchAddresses'] = async scriptPubkeys => {
    if (scriptPubkeys.length === 0) return []
    const [result] = await db.getRows([
      { table: 'address', keys: scriptPubkeys }
    ])
    return result.rows as Array<AddressData | undefined>
  }

  /**
   * The addresses that these coins give another balance, with that balance.
   * Runs under the lock.
   */
  const findChangedAddresses = async (
    remove: string[],
    save: UtxoData[],
    scriptPubkey?: string
  ): Promise<AddressData[]> => {
    const scriptPubkeys = new Set(save.map(utxo => utxo.scriptPubkey))
    if (scriptPubkey != null) scriptPubkeys.add(scriptPubkey)
    for (const utxo of await fetchUtxos({ utxoIds: remove })) {
      if (utxo != null) scriptPubkeys.add(utxo.scriptPubkey)
    }
    const changedIds = new Set([...remove, ...save.map(utxo => utxo.id)])

    const out: AddressData[] = []
    for (const address of await fetchAddresses([...scriptPubkeys])) {
      if (address == null) continue
      const { scriptPubkey } = address
      const stored = await fetchUtxos({ scriptPubkey })
      let balance = '0'
      for (const utxo of [
        ...stored.filter(utxo => utxo != null && !changedIds.has(utxo.id)),
        ...save.filter(utxo => utxo.scriptPubkey === scriptPubkey)
      ]) {
        if (utxo?.spent === false) balance = bs.add(balance, utxo.value)
      }
      const oldBalance = address.balance ?? ''
      if (balance === (oldBalance === '' ? '0' : oldBalance)) continue
      out.push({ ...address, balance, used: true })
    }
    return out
  }

  /**
   * Writes a transaction, coins, balances and dropped transactions, together
   * or not at all. Runs under the lock.
   */
  const write = async (
    args: WriteArgs
  ): Promise<{ balanceChanges: BalanceChange[]; tx?: TransactionData }> => {
    const {
      droppedTxids = [],
      remove = [],
      save = [],
      scriptPubkey,
      transaction
    } = args

    // The stored transaction wins if there is one, so `ourIns` and
    // `ourOuts` accumulate across the calls that discover them.
    const prepared =
      transaction == null ? undefined : await prepareTransaction(transaction)
    const addresses = await findChangedAddresses(remove, save, scriptPubkey)

    const putRows: EdgeTableRows[] = []
    const patchTxs = droppedTxids.map(makeDropPatch)
    const ops: EdgeBatchWrite = { putRows, patchTxs }
    if (prepared != null) {
      const { known = {} } = transaction ?? {}
      const { patch, detail } = splitTransactionRows(prepared.tx)
      putRows.push({ table: 'txDetail', rows: [detail] })
      if (prepared.isNew) {
        const { memos } = prepared.tx
        ops.saveTxs = [
          makeEdgeTx(patch, { memos, ...known }, walletId, pluginId)
        ]
      } else {
        patchTxs.push(makeTxPatch(patch, known))
      }
    }
    if (save.length > 0) putRows.push({ table: 'utxo', rows: save })
    if (addresses.length > 0)
      putRows.push({ table: 'address', rows: addresses })
    if (remove.length > 0) ops.removeRows = [{ table: 'utxo', keys: remove }]

    if (putRows.length > 0 || patchTxs.length > 0 || remove.length > 0) {
      try {
        await db.batchWrite(ops)
      } catch (error: unknown) {
        // A resync deletes the transactions before it stops the engine, and
        // the core refuses to change one that is gone. The rest still counts:
        const gone = new Set<string>()
        for (const { txid } of patchTxs) {
          if ((await readChainTx(txid)) == null) gone.add(txid)
        }
        if (gone.size === 0) throw error
        return await write({
          ...args,
          droppedTxids: droppedTxids.filter(txid => !gone.has(txid)),
          // It becomes a new row, which still needs what the old one knew:
          transaction:
            transaction == null
              ? undefined
              : { ...transaction, storedTx: prepared?.tx }
        })
      }
    }

    if (prepared?.isNew === true) ++numTransactions
    return {
      balanceChanges: addresses.map(({ balance = '0', scriptPubkey }) => ({
        balance,
        scriptPubkey
      })),
      tx: prepared?.tx
    }
  }

  /** Saves an address over whatever is stored. Runs under the lock. */
  const writeAddress = async (address: AddressData): Promise<void> => {
    const [result] = await db.getRows([
      { table: 'address', keys: [address.scriptPubkey] }
    ])
    const existingAddress = result.rows[0] as AddressData | undefined

    // Insert routine:
    if (existingAddress == null) {
      if (address.path != null) {
        const [clash] = (await db.findRows('address', {
          equals: {
            '$.path.format': address.path.format,
            '$.path.changeIndex': address.path.changeIndex,
            '$.path.addressIndex': address.path.addressIndex
          }
        })) as AddressData[]
        if (clash != null && clash.scriptPubkey !== address.scriptPubkey) {
          throw new Error(
            'Attempted to save address with an existing path, but different script pubkey'
          )
        }
      }
      await db.putRows([{ table: 'address', rows: [address] }])
      if (address.path != null) raiseAddressCount(address.path)
      return
    }

    // Update routine. Every field here only ever moves forwards, which is
    // why this is a merge rather than a replace.
    if (
      address.lastQueriedBlockHeight > existingAddress.lastQueriedBlockHeight
    ) {
      existingAddress.lastQueriedBlockHeight = address.lastQueriedBlockHeight
    }
    if (address.lastQuery > existingAddress.lastQuery) {
      existingAddress.lastQuery = address.lastQuery
    }
    if (address.lastTouched > existingAddress.lastTouched) {
      existingAddress.lastTouched = address.lastTouched
    }
    if (address.balance != null) {
      existingAddress.balance = address.balance
    }

    /*
    Only update the path field if one was given and the existing address
    currently does not have one. We never update paths for addresses, only
    insert paths when they're not present.

    NOTE: Addresses can be stored in the db without a path due to the
    `EdgeCurrencyEngine.addGapLimitAddresses` function. Once an address
    path is known, it should never be updated
    */
    if (address.path != null && existingAddress.path == null) {
      existingAddress.path = address.path
      // Derived along with the path, and needed wherever the path is used:
      existingAddress.redeemScript ??= address.redeemScript
    }

    if (address.used && !existingAddress.used) {
      existingAddress.used = true
    }

    await db.putRows([{ table: 'address', rows: [existingAddress] }])
    if (existingAddress.path != null) raiseAddressCount(existingAddress.path)
  }

  const dataLayer: DataLayer = {
    async clearAll(resetBalance): Promise<void> {
      await withLock(lock, async () => {
        // The addresses go first: a clear that stops part way leaves none of
        // the heights that would keep the history from being fetched again.
        // The balance goes with them, since nothing would correct it later:
        const addresses = (await db.findRows('address', {})) as AddressData[]
        await resetBalance([
          {
            table: 'address',
            keys: addresses.map(address => address.scriptPubkey)
          }
        ])
        addressCounts.clear()

        // One statement each, as a batch has no way to say "everything":
        await db.runSql`DELETE FROM ${db.utxo}`
        // Through the scoped view, so this can only ever reach this wallet:
        await db.runSql`DELETE FROM ${db.tx_chain}`
        await db.runSql`DELETE FROM ${db.txDetail}`

        numTransactions = 0
      })
    },

    async dumpData(): Promise<DumpDataReturn[]> {
      const dump = async (table: string): Promise<DumpDataReturn> => ({
        databaseName: table,
        data: await db.findRows(table, {})
      })
      return [
        await dump('address'),
        await dump('utxo'),
        await dump('txDetail'),
        { databaseName: 'tx_chain', data: (await db.getTxs()).map(dumpTx) }
      ]
    },

    fetchUtxos,

    async mergeTransaction(args) {
      const { known = {} } = args
      const { tx: merged } = await prepareTransaction(args)
      return { ...merged, memos: known.memos ?? merged.memos }
    },

    async saveTransaction(args: SaveTransactionArgs): Promise<TransactionData> {
      const { tx } = await dataLayer.saveTransactionWithUtxos({
        ...args,
        utxos: []
      })
      return tx
    },

    async saveTransactionWithUtxos({
      droppedTxids,
      removeUtxoIds: remove,
      utxos: save,
      ...transaction
    }) {
      const { balanceChanges, tx = transaction.tx } = await withLock(
        lock,
        async () => await write({ droppedTxids, remove, save, transaction })
      )
      return { balanceChanges, tx }
    },

    async updateUtxos(args) {
      const { balanceChanges } = await withLock(
        lock,
        async () => await write(args)
      )
      return balanceChanges
    },

    numTransactions(): number {
      return numTransactions
    },

    async removeTransaction(_txId: string): Promise<void> {
      return
    },

    async fetchTransactions(
      args: FetchTransactionArgs
    ): Promise<Array<TransactionData | undefined>> {
      const {
        blockHeight,
        blockRanges,
        exceptTxids,
        newestBlocks,
        options,
        txId
      } = args
      // A `blockHeight` with no maximum means that height exactly:
      const { blockHeightMax = blockHeight } = args
      const out: Array<TransactionData | undefined> = []

      if (txId != null) {
        out.push(await fetchOneTransaction(txId))
      }

      if (blockHeightMax != null) {
        const txs = await readChainTxsByHeight([
          { max: blockHeightMax, min: blockHeight ?? 0 }
        ])
        out.push(...(await joinTransactions(txs)))
      }

      if (blockRanges != null) {
        const txs = await readChainTxsByHeight(blockRanges, exceptTxids)
        out.push(...(await joinTransactions(txs)))
      }

      if (newestBlocks != null) {
        const [newest] = await db.runSql<{ height: number }>`
          SELECT block_height AS height FROM ${db.tx_chain}
           WHERE block_height > 0 ORDER BY block_height DESC LIMIT 1`
        if (newest != null) {
          const min = Math.max(1, newest.height - newestBlocks)
          const txs = await readChainTxsByHeight([{ max: newest.height, min }])
          out.push(...(await joinTransactions(txs)))
        }
      }

      if (options != null) {
        const {
          startEntries,
          startIndex,
          startDate = new Date(0),
          endDate = new Date()
        } = options

        const txs = await db.getTxs({
          afterDate: new Date(unixTime(startDate.getTime()) * 1000),
          // `beforeDate` is exclusive, and `endDate` is not:
          beforeDate: new Date((unixTime(endDate.getTime()) + 1) * 1000),
          offset: startIndex,
          limit: startEntries
        })
        out.push(...(await joinTransactions(txs)))
      }

      return out
    },

    async saveAddress(address: AddressData): Promise<void> {
      await withLock(lock, async () => await writeAddress(address))
    },

    numAddressesByFormatPath(path: ChangePath): number {
      return addressCounts.get(addressPathToPrefix(path)) ?? 0
    },

    async lastUsedIndexByFormatPath(path: ChangePath): Promise<number> {
      const [address] = (await db.findRows('address', {
        equals: {
          '$.path.format': path.format,
          '$.path.changeIndex': path.changeIndex,
          '$.used': true
        },
        orderBy: [{ path: '$.path.addressIndex', direction: 'desc' }],
        limit: 1
      })) as AddressData[]

      return address?.path?.addressIndex ?? -1
    },

    async fetchAddress(
      fetchAddressArg: AddressPath | string
    ): Promise<AddressData | undefined> {
      if (typeof fetchAddressArg === 'string') {
        const [result] = await db.getRows([
          { table: 'address', keys: [fetchAddressArg] }
        ])
        return result.rows[0] as AddressData | undefined
      }

      const path = fetchAddressArg
      const [address] = (await db.findRows('address', {
        equals: {
          '$.path.format': path.format,
          '$.path.changeIndex': path.changeIndex,
          '$.path.addressIndex': path.addressIndex
        }
      })) as AddressData[]
      return address
    },

    async fetchAddressesByChangePath(path: ChangePath): Promise<AddressData[]> {
      return (await db.findRows('address', {
        equals: {
          '$.path.format': path.format,
          '$.path.changeIndex': path.changeIndex
        }
      })) as AddressData[]
    },

    fetchAddresses
  }
  return dataLayer
}

/**
 * One transaction in a data dump: chain data only. The user's own metadata,
 * memos and swap records stay out, and the amounts are plain objects, because
 * a `Map` serializes to `{}`.
 */
function dumpTx(tx: EdgeTx): object {
  return {
    txid: tx.txid,
    date: tx.date,
    blockHeight: tx.blockHeight,
    chainStatus: tx.chainStatus,
    isSend: tx.isSend,
    nativeAmount: tx.nativeAmounts.get(CHAIN),
    networkFee: tx.networkFees.get(CHAIN)
  }
}

async function countTransactions(db: EdgeTxDatabase): Promise<number> {
  const rows = await db.runSql<{ n: number }>`
    SELECT count(*) AS n FROM ${db.tx_chain}`
  return rows[0]?.n ?? 0
}

/** One more than the highest address index stored, for each change path. */
async function countAddresses(
  db: EdgeTxDatabase
): Promise<Map<string, number>> {
  const rows = await db.runSql<{
    format: CurrencyFormat
    change: number
    n: number
  }>`
    SELECT doc ->> '$.path.format'      AS format,
           doc ->> '$.path.changeIndex' AS change,
           max(doc ->> '$.path.addressIndex') + 1 AS n
      FROM ${db.address}
     WHERE doc ->> '$.path.format' IS NOT NULL
     GROUP BY format, change`

  const out = new Map<string, number>()
  for (const row of rows) {
    const path: ChangePath = { format: row.format, changeIndex: row.change }
    out.set(addressPathToPrefix(path), row.n)
  }
  return out
}
