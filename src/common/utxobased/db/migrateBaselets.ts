import { add } from 'biggystring'
import {
  asArray,
  asBoolean,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  Cleaner
} from 'cleaners'
import { deepList, Disklet, justFiles } from 'disklet'
import {
  EdgeLog,
  EdgeTableRows,
  EdgeTx,
  EdgeTxDatabase
} from 'edge-core-js/types'

import {
  AddressPath,
  asCurrencyFormat,
  asLocalWalletMetadata,
  ChangePath,
  LocalWalletMetadata
} from '../../plugin/types'
import { UtxoWalletTools } from '../engine/UtxoWalletTools'
import {
  addressPathToPrefix,
  makeEdgeTx,
  MAX_TX_DATE,
  MIN_TX_DATE,
  splitTransactionRows,
  TxDetail,
  WALLET_META_KEY
} from './DataLayer'
import {
  getFeeRateUsed,
  getOurReceiveAddresses
} from './Models/TransactionData'
import {
  AddressData,
  asAddressData,
  asTransactionData,
  asUtxoData,
  makeAddressData,
  TransactionData,
  UtxoData
} from './types'

/**
 * Moving a wallet's baselet files into its rows, once.
 *
 * Baselet wrote each hash base as `tables/<name>/<key prefix>.json`, a flat
 * `{ [key]: value }` object, beside a `config.json`. Three of the eight hold
 * values. The other five are indexes, and only the index from path to script
 * is ever read, to learn how many addresses a damaged wallet had.
 *
 * The files go once the rows are in. They are a snapshot from before the
 * upgrade, so importing them a second time would bring back spent coins.
 *
 * A disk that will not give up a file stops the import before it writes any
 * wallet data, and the next start tries again. After `MAX_READ_ATTEMPTS`
 * starts the file counts as damaged.
 *
 * Damaged files and records are skipped and logged, and the network fills
 * the hole: a skipped transaction sends every address back to be queried from
 * the start, and a skipped address is derived again and queried from the start.
 */

/** Rows written per transaction. */
const DEFAULT_CHUNK_SIZE = 250

/** How many starts may fail on an unreadable file before it is skipped. */
export const MAX_READ_ATTEMPTS = 3

/** Skipped entries named in the log; the rest are only counted. */
const MAX_LOGGED_SKIPS = 20

/** The `meta` row whose presence means the import has run. */
export const BASELET_IMPORT_KEY = 'baseletImport'
const MARKER_VERSION = 1

/** The `meta` row counting the starts that failed on an unreadable file. */
export const BASELET_ATTEMPTS_KEY = 'baseletImportAttempts'

const BASELET_DIR = 'tables'
const METADATA_FILE = 'metadata.json'

/**
 * The path-to-script index holds `<format>_<change>/<bucket>.json`, each an
 * array of scripts in address order. Its `config.json` has the lengths.
 */
const PATH_INDEX_DIR = `${BASELET_DIR}/scriptPubkeyByPath`
const PATH_INDEX_BUCKET_SIZE = 50

const asPathIndexConfig = asObject({
  partitions: asObject(asObject({ length: asNumber }))
})

// A damaged row must not stop every start. A marker still says that the import
// ran, so the files are deleted again, and a lost count starts over:
const asImportMarker = asMaybe(
  asObject({ filesDeleted: asOptional(asBoolean, false) }),
  () => ({ filesDeleted: false })
)
const asImportAttempts = asMaybe(asObject({ count: asNumber }), () => ({
  count: 0
}))

export interface MigrateBaseletsOptions {
  /** The wallet's database, with `dataLayerTables` already defined on it. */
  txDatabase: EdgeTxDatabase
  legacyDisklet: Disklet
  log: EdgeLog
  walletId: string
  pluginId: string
  walletTools: Pick<
    UtxoWalletTools,
    'getScriptPubkey' | 'scriptPubkeyToAddress'
  >
  chunkSize?: number
}

/** One row to write, or one transaction's two halves. */
type Item =
  | { table: string; row: object }
  | { table: 'txDetail'; row: TxDetail; edgeTx: EdgeTx }

/** What the files hold, and the names of what had to be left out. */
interface BaseletContents {
  addresses: AddressData[]
  /**
   * How many addresses each branch had, by path prefix. Empty unless some
   * address could not be read.
   */
  addressCounts: Map<string, number>
  metadata?: LocalWalletMetadata
  skipped: string[]
  skippedTxs: boolean
  txs: TransactionData[]
  utxos: UtxoData[]
}

export async function migrateBaselets(
  opts: MigrateBaseletsOptions
): Promise<void> {
  const { txDatabase: db, legacyDisklet, log } = opts
  const { chunkSize = DEFAULT_CHUNK_SIZE } = opts

  const [state] = await db.getRows([
    { table: 'meta', keys: [BASELET_IMPORT_KEY, BASELET_ATTEMPTS_KEY] }
  ])
  const [markerRow, attemptsRow] = state.rows
  if (markerRow != null) {
    if (!asImportMarker(markerRow).filesDeleted) {
      await deleteImportedFiles(opts)
    }
    return
  }

  const attempt = asImportAttempts(attemptsRow).count + 1
  let contents: BaseletContents
  try {
    contents = await readBaselets(legacyDisklet, attempt >= MAX_READ_ATTEMPTS)
  } catch (error: unknown) {
    log.error(
      `Baselet import: cannot read the files, attempt ${attempt} of ${MAX_READ_ATTEMPTS}`,
      error
    )
    await db
      .putRows([
        { table: 'meta', rows: [{ id: BASELET_ATTEMPTS_KEY, count: attempt }] }
      ])
      .catch((error: unknown) => {
        log.error('Baselet import: cannot save the attempt count', error)
      })
    throw error
  }

  const stored = await readStoredAddresses(db, contents.skipped)
  repairAddresses(contents, stored, opts.walletTools)
  matchBalances(contents, stored)
  const txItems = makeTxItems(contents, opts)
  if (contents.skippedTxs) {
    // Some history is missing, and nothing says whose. Every address is
    // queried from the start, including any an interrupted import left:
    for (const address of [...stored, ...contents.addresses]) {
      address.lastQueriedBlockHeight = 0
    }
    if (stored.length > 0) {
      await db.putRows([{ table: 'address', rows: stored }])
    }
  }
  const items = [...makeRowItems(contents), ...txItems]

  // Always at least one chunk, which is the one that carries the marker:
  const chunkCount = Math.max(1, Math.ceil(items.length / chunkSize))
  for (let index = 0; index < chunkCount; ++index) {
    const chunk = items.slice(index * chunkSize, (index + 1) * chunkSize)
    await writeChunk(db, chunk, index === chunkCount - 1)
  }

  const { addresses, skipped, utxos } = contents
  if (items.length > 0) {
    log(
      `Imported ${addresses.length} addresses, ${utxos.length} UTXOs, ${txItems.length} transactions from baselets`
    )
  }
  if (skipped.length > 0) {
    log.warn(
      `Baselet import: skipped ${skipped.length} entries:\n` +
        skipped.slice(0, MAX_LOGGED_SKIPS).join('\n')
    )
  }

  await deleteImportedFiles(opts)
}

/**
 * The address rows an interrupted import left, with any the engine has added.
 *
 * A damaged one is removed, so it cannot hold on to a path or to the place of
 * the row a file has for the same script. The engine derives it again.
 */
async function readStoredAddresses(
  db: EdgeTxDatabase,
  skipped: string[]
): Promise<AddressData[]> {
  const out: AddressData[] = []
  const damaged: string[] = []
  for (const raw of await db.findRows('address', {})) {
    try {
      out.push(asAddressData(raw))
    } catch (error: unknown) {
      const { scriptPubkey } = asObject({ scriptPubkey: asString })(raw)
      damaged.push(scriptPubkey)
      // Without the value, a script or a balance, since users send their logs:
      skipped.push(`stored address: ${describeDamage(error)}`)
    }
  }
  if (damaged.length > 0) {
    await db.removeRows([{ table: 'address', keys: damaged }])
  }
  return out
}

/** Deletes every legacy file, so no later import can read it. */
export async function deleteBaselets(legacyDisklet: Disklet): Promise<void> {
  await legacyDisklet.delete(BASELET_DIR)
  await legacyDisklet.delete(METADATA_FILE)
}

/**
 * Deletes the files an import has finished with, and notes that it did.
 *
 * The wallet works without this, so a failure is logged, and the next start
 * tries again.
 */
async function deleteImportedFiles(
  opts: Pick<MigrateBaseletsOptions, 'legacyDisklet' | 'log' | 'txDatabase'>
): Promise<void> {
  const { legacyDisklet, log, txDatabase: db } = opts
  try {
    await deleteBaselets(legacyDisklet)
    await db.putRows([{ table: 'meta', rows: [makeMarker(true)] }])
  } catch (error: unknown) {
    log.error('Baselet import: cannot delete the imported files', error)
  }
}

const makeMarker = (filesDeleted: boolean): object => ({
  id: BASELET_IMPORT_KEY,
  version: MARKER_VERSION,
  filesDeleted
})

/**
 * Why a file is skipped. The error itself can quote the file or name its keys,
 * which hold scripts, and users send their logs.
 */
const DAMAGED = 'the contents are damaged'

/**
 * What is wrong with a record and where, without the value itself. This relies
 * on how `cleaners` words its errors, and keeps any other message whole. So a
 * check written here must not quote an amount or a script.
 */
const describeDamage = (error: unknown): string =>
  String(error).replace(/, got [^]*?( at [.[]\S*)?$/, '$1')

/**
 * Reads and checks every file.
 *
 * With `skipUnreadable`, a file the disk refuses is skipped like a damaged
 * one. Without it, the refusal rejects.
 */
async function readBaselets(
  disklet: Disklet,
  skipUnreadable: boolean
): Promise<BaseletContents> {
  const skipped: string[] = []
  const skip = (name: string, error: unknown): void => {
    skipped.push(`${name}: ${String(error)}`)
  }
  const tolerate = async <T>(
    name: string,
    work: () => Promise<T>
  ): Promise<T | undefined> => {
    try {
      return await work()
    } catch (error: unknown) {
      if (!skipUnreadable) throw error
      skip(name, error)
    }
  }

  /** One hash base's records, and whether any part of it was skipped. */
  const readHashBase = async <T>(
    name: string,
    cleaner: Cleaner<T>
  ): Promise<{ complete: boolean; records: T[] }> => {
    const folder = `${BASELET_DIR}/${name}`
    const records: T[] = []
    const listing = await tolerate(
      folder,
      async () => await deepList(disklet, folder)
    )
    if (listing == null) return { complete: false, records }

    let complete = true
    const paths = justFiles(listing).filter(
      path => !path.endsWith('/config.json')
    )
    await Promise.all(
      paths.map(async path => {
        const text = await tolerate(
          path,
          async () => await disklet.getText(path)
        )
        if (text == null) {
          complete = false
          return
        }
        let bucket: { [key: string]: unknown }
        try {
          bucket = asJSON(asObject(asUnknown))(text)
        } catch {
          complete = false
          skip(path, DAMAGED)
          return
        }
        for (const key of Object.keys(bucket)) {
          try {
            records.push(cleaner(bucket[key]))
          } catch (error: unknown) {
            complete = false
            // A script is private, so its file has to do:
            skip(
              name.includes('ScriptPubkey') ? path : `${path} ${key}`,
              describeDamage(error)
            )
          }
        }
      })
    )
    return { complete, records }
  }

  const readMetadata = async (): Promise<LocalWalletMetadata | undefined> => {
    const listing = await tolerate(
      METADATA_FILE,
      async () => await disklet.list(METADATA_FILE)
    )
    if (listing?.[METADATA_FILE] !== 'file') return
    const text = await tolerate(
      METADATA_FILE,
      async () => await disklet.getText(METADATA_FILE)
    )
    if (text == null) return
    try {
      return asJSON(asLocalWalletMetadata)(text)
    } catch {
      skip(METADATA_FILE, DAMAGED)
    }
  }

  /** How many addresses the path index says each branch had. */
  const readAddressCounts = async (): Promise<Map<string, number>> => {
    const counts = new Map<string, number>()
    const listing = await tolerate(
      PATH_INDEX_DIR,
      async () => await deepList(disklet, PATH_INDEX_DIR)
    )
    if (listing == null) return counts

    const raise = (prefix: string, count: number): void => {
      counts.set(prefix, Math.max(counts.get(prefix) ?? 0, count))
    }
    await Promise.all(
      justFiles(listing).map(async path => {
        const text = await tolerate(
          path,
          async () => await disklet.getText(path)
        )
        const [prefix, file] = path.slice(PATH_INDEX_DIR.length + 1).split('/')
        try {
          if (prefix === 'config.json') {
            if (text == null) return
            const { partitions } = asJSON(asPathIndexConfig)(text)
            for (const name of Object.keys(partitions)) {
              raise(name, partitions[name].length)
            }
            return
          }
          // A bucket exists once it holds a script, even if it is damaged now:
          const start = parseInt(file) * PATH_INDEX_BUCKET_SIZE
          raise(prefix, start + 1)
          if (text == null) return
          raise(prefix, start + asJSON(asArray(asUnknown))(text).length)
        } catch {
          skip(path, DAMAGED)
        }
      })
    )
    return counts
  }

  const [
    metadata,
    addressCounts,
    utxoBase,
    addressBase,
    txBase
  ] = await Promise.all([
    readMetadata(),
    // Always, since nothing else tells that a whole bucket is gone:
    readAddressCounts(),
    readHashBase('utxoById', asStorableUtxo),
    readHashBase('addressByScriptPubkey', asAddressData),
    readHashBase('txById', asStorableTransaction)
  ])
  return {
    addresses: addressBase.records,
    addressCounts,
    metadata,
    skipped,
    skippedTxs: !txBase.complete,
    txs: txBase.records,
    utxos: utxoBase.records
  }
}

const asSignedIntegerString: Cleaner<string> = raw => {
  const text = asString(raw)
  if (!/^-?\d+$/.test(text)) {
    throw new TypeError('Expected an integer amount')
  }
  return text
}

const asStorableUtxo: Cleaner<UtxoData> = raw => {
  const utxo = asUtxoData(raw)
  asSignedIntegerString(utxo.value)
  return utxo
}

/** A transaction the core's own checks will accept. */
const asStorableTransaction: Cleaner<TransactionData> = raw => {
  const tx = asTransactionData(raw)
  asSignedIntegerString(tx.fees)
  asSignedIntegerString(tx.ourAmount)
  if (!(tx.date >= MIN_TX_DATE && tx.date <= MAX_TX_DATE)) {
    throw new TypeError(`Expected a timestamp, got ${tx.date}`)
  }
  for (const out of tx.ourOuts) {
    if (tx.outputs[parseInt(out)] == null) {
      throw new TypeError(`No output ${out}`)
    }
  }
  return tx
}

/**
 * Makes the addresses fit the database.
 *
 * One derivation path belongs to one script, so where two claim it the script
 * the wallet derives keeps it, and the other stays without a path.
 *
 * Where addresses are missing, every index the wallet had is derived again.
 * The engine only watches as far as the highest stored index, so a used
 * address past a gap would otherwise be lost, along with its coins.
 */
function repairAddresses(
  contents: BaseletContents,
  stored: AddressData[],
  walletTools: Pick<UtxoWalletTools, 'getScriptPubkey'>
): void {
  const { addresses, addressCounts, skipped } = contents
  const pathKey = (path: AddressPath): string =>
    `${addressPathToPrefix(path)}_${path.addressIndex}`
  const derive = (path: AddressPath): AddressData | undefined => {
    try {
      const { redeemScript, scriptPubkey } = walletTools.getScriptPubkey(path)
      return makeAddressData({ path, redeemScript, scriptPubkey })
    } catch (error: unknown) {
      skipped.push(`address at ${pathKey(path)}: ${String(error)}`)
    }
  }

  const owners = new Map<string, string>()
  for (const { path, scriptPubkey } of stored) {
    if (path != null) owners.set(pathKey(path), scriptPubkey)
  }
  for (const address of addresses) {
    const { path, scriptPubkey } = address
    if (path == null) continue
    const key = pathKey(path)
    const owner = owners.get(key)
    if (owner == null) {
      owners.set(key, scriptPubkey)
    } else if (owner !== scriptPubkey) {
      const derived = derive(path)?.scriptPubkey
      const isStored = stored.some(row => row.scriptPubkey === owner)
      const keeps = !isStored && derived === scriptPubkey
      const loser = keeps ? owner : scriptPubkey
      if (keeps) owners.set(key, scriptPubkey)
      for (const row of addresses) {
        if (row.scriptPubkey === loser) row.path = undefined
      }
      skipped.push(`addressByScriptPubkey: path ${key} is taken`)
    }
  }

  const byScript = new Map<string, AddressData>()
  for (const row of addresses) byScript.set(row.scriptPubkey, row)
  for (const [prefix, count] of addressCounts) {
    const changePath = prefixToChangePath(prefix)
    if (changePath == null) {
      skipped.push(`scriptPubkeyByPath ${prefix}: not an address branch`)
      continue
    }
    for (let addressIndex = 0; addressIndex < count; ++addressIndex) {
      const path: AddressPath = { ...changePath, addressIndex }
      if (owners.has(pathKey(path))) continue
      const derived = derive(path)
      // A branch that cannot derive one index cannot derive the rest:
      if (derived == null) break
      const row = byScript.get(derived.scriptPubkey)
      if (row == null) {
        addresses.push(derived)
      } else {
        row.path = path
        row.redeemScript ??= derived.redeemScript
      }
    }
  }
}

/** The reverse of `addressPathToPrefix`. */
function prefixToChangePath(prefix: string): ChangePath | undefined {
  const [name, change] = prefix.split('_')
  const format = asMaybe(asCurrencyFormat)(name)
  const changeIndex = parseInt(change)
  if (format == null || isNaN(changeIndex)) return
  return { format, changeIndex }
}

/**
 * Makes the wallet's balance add up from its address rows.
 *
 * The engine reports a balance only when it differs from the one in the
 * address row. A balance with no row to compare with would outlive the coins
 * behind it, because a server reporting zero would change nothing.
 */
function matchBalances(contents: BaseletContents, stored: AddressData[]): void {
  const { addresses, metadata } = contents
  if (metadata == null) return

  const rows = new Map<string, AddressData>()
  for (const row of [...addresses, ...stored]) rows.set(row.scriptPubkey, row)

  const addressBalances: LocalWalletMetadata['addressBalances'] = {}
  let balance = '0'
  for (const scriptPubkey of Object.keys(metadata.addressBalances)) {
    const row = rows.get(scriptPubkey)
    const addressBalance = asMaybe(asSignedIntegerString)(
      metadata.addressBalances[scriptPubkey]
    )
    if (row == null || addressBalance == null) continue
    row.balance ??= addressBalance
    addressBalances[scriptPubkey] = addressBalance
    balance = add(balance, addressBalance)
  }
  contents.metadata = { ...metadata, addressBalances, balance }
}

/** The balance, UTXO and address rows to write. */
function makeRowItems(contents: BaseletContents): Item[] {
  const { addresses, metadata, utxos } = contents
  const items: Item[] = []
  if (metadata != null) {
    items.push({ table: 'meta', row: { ...metadata, id: WALLET_META_KEY } })
  }
  for (const row of utxos) items.push({ table: 'utxo', row })
  for (const row of addresses) items.push({ table: 'address', row })
  return items
}

/**
 * The transactions to write. One that cannot be converted is skipped, like a
 * record that does not parse.
 */
function makeTxItems(
  contents: BaseletContents,
  opts: MigrateBaseletsOptions
): Item[] {
  const { addresses, skipped, txs } = contents
  const { pluginId, walletId, walletTools } = opts

  const paths = new Map<string, AddressPath>()
  for (const { path, scriptPubkey } of addresses) {
    if (path != null) paths.set(scriptPubkey, path)
  }

  const items: Item[] = []
  for (const tx of txs) {
    try {
      const { patch, detail } = splitTransactionRows(tx)
      const known = {
        feeRateUsed: getFeeRateUsed(tx),
        ourReceiveAddresses: getOurReceiveAddresses(tx, paths, walletTools)
      }
      const edgeTx = makeEdgeTx(patch, known, walletId, pluginId)
      items.push({ table: 'txDetail', row: detail, edgeTx })
    } catch (error: unknown) {
      contents.skippedTxs = true
      skipped.push(`txById ${tx.txid}: ${String(error)}`)
    }
  }
  return items
}

/**
 * Writes one chunk, filling gaps only.
 *
 * A kill before the marker lands means the next start imports again, and by
 * then the killed session's engine may have written rows of its own -- newer
 * than any file. So rows go in only under keys that have none, and a
 * transaction the core already holds is left as it is.
 */
async function writeChunk(
  db: EdgeTxDatabase,
  chunk: Item[],
  last: boolean
): Promise<void> {
  const byTable = new Map<string, object[]>()
  const edgeTxs: EdgeTx[] = []
  for (const item of chunk) {
    const rows = byTable.get(item.table) ?? []
    rows.push(item.row)
    byTable.set(item.table, rows)
    if ('edgeTx' in item) edgeTxs.push(item.edgeTx)
  }

  let saveTxs: EdgeTx[] = []
  if (edgeTxs.length > 0) {
    const present = new Set(
      (await db.getTxs({ txids: edgeTxs.map(tx => tx.txid) })).map(
        tx => tx.txid
      )
    )
    saveTxs = edgeTxs.filter(tx => !present.has(tx.txid))
  }

  const putRowsIfAbsent: EdgeTableRows[] = []
  for (const [table, rows] of byTable) putRowsIfAbsent.push({ table, rows })

  await db.batchWrite({
    removeRows: last ? [{ table: 'meta', keys: [BASELET_ATTEMPTS_KEY] }] : [],
    putRowsIfAbsent,
    saveTxs,
    // The marker rides in the final chunk, so it lands with the last rows
    // or not at all:
    putRows: last
      ? [
          {
            table: 'meta',
            rows: [makeMarker(false)]
          }
        ]
      : []
  })
}
