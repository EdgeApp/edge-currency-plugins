import { Transaction } from 'altcoin-js'
import { expect } from 'chai'
import { Disklet, makeMemoryDisklet } from 'disklet'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyPlugin,
  EdgeTxDatabase,
  makeFakeIo
} from 'edge-core-js'
import { readdirSync, readFileSync, statSync } from 'fs'
import { describe, it } from 'mocha'
import { join, relative } from 'path'

import { EngineEmitter } from '../../../../src/common/plugin/EngineEmitter'
import { makeMetadata } from '../../../../src/common/plugin/Metadata'
import { WALLET_META_KEY } from '../../../../src/common/utxobased/db/DataLayer'
import {
  BASELET_ATTEMPTS_KEY,
  BASELET_IMPORT_KEY,
  deleteBaselets,
  MAX_READ_ATTEMPTS,
  migrateBaselets,
  MigrateBaseletsOptions
} from '../../../../src/common/utxobased/db/migrateBaselets'
import { AddressData } from '../../../../src/common/utxobased/db/types'
import edgeCorePlugins from '../../../../src/index'
import { testLog } from '../../../util/testLog'
import {
  makeFakeNativeIo,
  makeMemoryPluginStore,
  makeReadOnlyDisklet,
  makeRecordingLog,
  makeWalletTables
} from '../../../utils'

/**
 * A wallet's baselet files, moved into its rows once.
 */

const WALLET_ID = Buffer.alloc(32, 0x44).toString('base64')

/** Every engine callback, doing nothing. */
const noCallbacks = new Proxy(
  {},
  { get: () => () => {} }
) as EdgeCurrencyEngineCallbacks
const PLUGIN_ID = 'bitcointestnet'

const address = (n: number): object => ({
  scriptPubkey: `a914${n}`,
  used: n % 2 === 0,
  lastQueriedBlockHeight: 100,
  lastQuery: 0,
  lastTouched: 0,
  balance: '0',
  path: { format: 'bip49', changeIndex: 0, addressIndex: n }
})

const utxo = (n: number): object => ({
  id: `tx${n}_0`,
  txid: `tx${n}`,
  vout: 0,
  value: '1000',
  scriptPubkey: `a914${n}`,
  script: 'ab',
  scriptType: 'p2sh',
  blockHeight: 100,
  spent: false
})

const tx = (n: number): object => ({
  txid: `tx${n}`,
  hex: 'ab',
  blockHeight: 100 + n,
  date: 1700000000 + n,
  fees: '10',
  inputs: [],
  outputs: [{ amount: '1000', n: 0, scriptPubkey: `a914${n}` }],
  ourIns: [],
  ourOuts: ['0'],
  ourAmount: '1000'
})

/**
 * A `tables/` directory laid out as baselet writes it: a `config.json` in
 * each base, and bucket files named by key prefix holding flat objects.
 */
async function writeBaselets(
  disklet: Disklet,
  counts: { addresses: number; utxos: number; txs: number }
): Promise<void> {
  const base = async (
    name: string,
    values: Array<[string, object]>
  ): Promise<void> => {
    await disklet.setText(
      `tables/${name}/config.json`,
      JSON.stringify({ type: 'HASH_BASE', prefixSize: 2 })
    )
    const buckets = new Map<string, { [key: string]: object }>()
    for (const [key, value] of values) {
      const prefix = key.slice(0, 2)
      const bucket = buckets.get(prefix) ?? {}
      bucket[key] = value
      buckets.set(prefix, bucket)
    }
    for (const [prefix, bucket] of buckets) {
      await disklet.setText(
        `tables/${name}/${prefix}.json`,
        JSON.stringify(bucket)
      )
    }
  }
  const range = (count: number): number[] =>
    Array.from({ length: count }, (_, i) => i)

  await base(
    'addressByScriptPubkey',
    range(counts.addresses).map(n => [`a914${n}`, address(n)])
  )
  await base(
    'utxoById',
    range(counts.utxos).map(n => [`tx${n}_0`, utxo(n)])
  )
  await base(
    'txById',
    range(counts.txs).map(n => [`tx${n}`, tx(n)])
  )
  // An index base, which is never read:
  await disklet.setText(
    'tables/txIdsByDate/config.json',
    JSON.stringify({ type: 'RANGE_BASE' })
  )
  await disklet.setText('tables/txIdsByDate/0.json', '[not json')
}

const metadataFile = {
  balance: '12345',
  addressBalances: { a9140: '12345' },
  lastSeenBlockHeight: 2000
}

async function freshDatabase(): Promise<EdgeTxDatabase> {
  return await makeWalletTables({ walletId: WALLET_ID, pluginId: PLUGIN_ID })
}

/** Derives the scripts that `address` and `tx` use. */
const walletTools: MigrateBaseletsOptions['walletTools'] = {
  getScriptPubkey: path => ({
    scriptPubkey: `a914${path.addressIndex}`,
    redeemScript: 'ab'
  }),
  scriptPubkeyToAddress: ({ scriptPubkey }) => ({
    address: `address-${scriptPubkey}`,
    legacyAddress: ''
  })
}

const runImport = async (
  opts: Pick<
    MigrateBaseletsOptions,
    'chunkSize' | 'legacyDisklet' | 'log' | 'txDatabase'
  >
): Promise<void> => {
  await migrateBaselets({
    ...opts,
    walletId: WALLET_ID,
    pluginId: PLUGIN_ID,
    walletTools
  })
}

async function counts(
  db: EdgeTxDatabase
): Promise<{ addresses: number; utxos: number; details: number; txs: number }> {
  return {
    addresses: (await db.findRows('address', {})).length,
    utxos: (await db.findRows('utxo', {})).length,
    details: (await db.findRows('txDetail', {})).length,
    txs: (await db.getTxs({ limit: 10000 })).length
  }
}

async function hasMarker(db: EdgeTxDatabase): Promise<boolean> {
  const [result] = await db.getRows([
    { table: 'meta', keys: [BASELET_IMPORT_KEY] }
  ])
  return result.rows[0] != null
}

describe('migrateBaselets', function () {
  it('imports every address, UTXO and transaction, and the balance', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 5, utxos: 3, txs: 4 })
    await files.setText('metadata.json', JSON.stringify(metadataFile))
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()

    await runImport({
      txDatabase: db,
      legacyDisklet: makeReadOnlyDisklet(files),
      log
    })

    expect(await counts(db)).deep.equals({
      addresses: 5,
      utxos: 3,
      details: 4,
      txs: 4
    })
    const [meta] = await db.getRows([
      { table: 'meta', keys: [WALLET_META_KEY] }
    ])
    expect(meta.rows[0]).deep.include({ balance: '12345' })
    expect(await hasMarker(db)).equals(true)

    expect(lines).deep.equals([
      {
        level: 'info',
        text: 'Imported 5 addresses, 3 UTXOs, 4 transactions from baselets'
      }
    ])

    const [imported] = await db.getTxs({ txids: ['tx2'] })
    expect(imported.blockHeight).equals(102)
    expect(imported.nativeAmounts.get(null)).equals('1000')
  })

  it('reads two keys from one bucket as two rows, and skips config.json', async function () {
    const files = makeMemoryDisklet()
    // Keys `a9140` and `a9141` share the bucket `a9.json`:
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    expect(
      Object.keys(
        await files.list('tables/addressByScriptPubkey')
      ).sort((a, b) => a.localeCompare(b))
    ).deep.equals([
      'tables/addressByScriptPubkey/a9.json',
      'tables/addressByScriptPubkey/config.json'
    ])
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await runImport({
      txDatabase: db,
      legacyDisklet: files,
      log
    })
    expect((await counts(db)).addresses).equals(2)
    // Had `config.json` been read as a bucket, its values would have failed
    // the cleaner and been logged:
    expect(lines.map(line => line.text)).deep.equals([
      'Imported 2 addresses, 0 UTXOs, 0 transactions from baselets'
    ])
  })

  it('shows the imported balance on the same run, with no restart', async function () {
    const db = await freshDatabase()
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 0, txs: 0 })
    await files.setText('metadata.json', JSON.stringify(metadataFile))
    const log = makeRecordingLog().log

    await runImport({
      txDatabase: db,
      legacyDisklet: files,
      log
    })
    const metadata = await makeMetadata({
      txDatabase: db,
      emitter: new EngineEmitter(),
      log
    })
    expect(metadata.state.balance).equals('12345')
  })

  it('does not list tables/ once the marker is there', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 1, txs: 1 })
    const db = await freshDatabase()
    const log = makeRecordingLog().log
    await runImport({
      txDatabase: db,
      legacyDisklet: files,
      log
    })

    const listed: string[] = []
    const spy: Disklet = {
      ...files,
      list: async path => {
        listed.push(path ?? '')
        return await files.list(path)
      },
      getText: async path => {
        throw new Error(`Read ${path}`)
      }
    }
    const { log: quiet, lines } = makeRecordingLog()
    await runImport({
      txDatabase: db,
      legacyDisklet: spy,
      log: quiet
    })
    expect(listed).deep.equals([])
    expect(lines).deep.equals([])
  })

  it('writes the marker and logs nothing when there is nothing to import', async function () {
    for (const setUp of [
      async (_: Disklet) => {},
      async (files: Disklet) => {
        await files.setText('tables/utxoById/config.json', '{}')
      }
    ]) {
      const files = makeMemoryDisklet()
      await setUp(files)
      const db = await freshDatabase()
      const { log, lines } = makeRecordingLog()
      await runImport({
        txDatabase: db,
        legacyDisklet: files,
        log
      })
      expect(await hasMarker(db)).equals(true)
      expect(lines).deep.equals([])
    }
  })

  it('stops before writing when the disk fails, and imports on the next start', async function () {
    const files = makeMemoryDisklet()
    const { log } = makeRecordingLog()

    const diskError = new Error('EIO')
    const failing: { [name: string]: Disklet } = {
      'the root listing': {
        ...files,
        list: async () => await Promise.reject(diskError)
      },
      'a table listing': {
        ...files,
        list: async path => {
          if (path === 'tables/utxoById') throw diskError
          return await files.list(path)
        }
      },
      'a bucket': {
        ...files,
        getText: async path => {
          if (path.startsWith('tables/txById/')) throw diskError
          return await files.getText(path)
        }
      },
      'the metadata': {
        ...files,
        getText: async path => {
          if (path === 'metadata.json') throw diskError
          return await files.getText(path)
        }
      }
    }
    for (const name of Object.keys(failing)) {
      await writeBaselets(files, { addresses: 5, utxos: 3, txs: 4 })
      await files.setText('metadata.json', JSON.stringify(metadataFile))
      const db = await freshDatabase()
      let caught: unknown
      await runImport({
        txDatabase: db,
        legacyDisklet: failing[name],
        log
      }).catch((error: unknown) => {
        caught = error
      })
      expect(caught, name).equals(diskError)
      expect(await hasMarker(db), name).equals(false)
      expect(await counts(db), name).deep.equals({
        addresses: 0,
        utxos: 0,
        details: 0,
        txs: 0
      })

      await runImport({ txDatabase: db, legacyDisklet: files, log })
      expect(await hasMarker(db), name).equals(true)
      expect(await counts(db), name).deep.equals({
        addresses: 5,
        utxos: 3,
        details: 4,
        txs: 4
      })
    }
  })

  it('rejects with the read error when the attempt cannot be counted', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 0, txs: 0 })
    const db = await freshDatabase()
    db.putRows = async () => {
      throw new Error('disk full')
    }
    const { log, lines } = makeRecordingLog()
    const outcome = await runImport({
      txDatabase: db,
      legacyDisklet: {
        ...files,
        list: async () => await Promise.reject(new Error('EIO'))
      },
      log
    }).then(
      () => 'imported',
      (error: unknown) => String(error)
    )
    expect(outcome).equals('Error: EIO')
    expect(lines.map(line => line.level)).deep.equals(['error', 'error'])
    expect(lines[0].text).includes('EIO')
    expect(lines[1].text).includes('disk full')
  })

  it('counts from the start when the stored count is damaged', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 1, txs: 1 })
    const db = await freshDatabase()
    await db.putRows([
      { table: 'meta', rows: [{ id: BASELET_ATTEMPTS_KEY, count: 'two' }] }
    ])
    const { log, lines } = makeRecordingLog()
    let caught: unknown
    await runImport({
      txDatabase: db,
      legacyDisklet: {
        ...files,
        list: async () => await Promise.reject(new Error('EIO'))
      },
      log
    }).catch((error: unknown) => {
      caught = error
    })
    expect(String(caught)).equals('Error: EIO')
    expect(lines[0].text).includes('attempt 1 of')
    const [result] = await db.getRows([
      { table: 'meta', keys: [BASELET_ATTEMPTS_KEY] }
    ])
    expect(result.rows[0]).deep.equals({ id: BASELET_ATTEMPTS_KEY, count: 1 })
  })

  it('deletes the files again when the marker is damaged', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 1, txs: 1 })
    const db = await freshDatabase()
    await db.putRows([
      { table: 'meta', rows: [{ id: BASELET_IMPORT_KEY, filesDeleted: 'no' }] }
    ])
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })

    // The import has run, so the files bring nothing back:
    expect(await files.list()).deep.equals({})
    expect((await counts(db)).utxos).equals(0)
    const [result] = await db.getRows([
      { table: 'meta', keys: [BASELET_IMPORT_KEY] }
    ])
    expect(result.rows[0]).deep.includes({ filesDeleted: true })
  })

  it('leaves out a coin whose amount is not a whole number', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 1, txs: 0 })
    await files.setText(
      'tables/utxoById/zz.json',
      JSON.stringify({
        zz_0: { ...utxo(7), value: '1234.5' },
        zz_1: { ...utxo(8), value: 5678 }
      })
    )
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const rows = (await db.findRows('utxo', {})) as Array<{ value: string }>
    expect(rows.map(row => row.value)).deep.equals(['1000'])
    // Users send their logs, so these do not say the amounts:
    expect(lines[1].text).includes(
      'zz_0: TypeError: Expected an integer amount'
    )
    expect(lines[1].text).includes(
      'zz_1: TypeError: Expected a string at .value'
    )
    expect(lines[1].text).not.matches(/1234|5678/)
  })

  it('leaves the path with an address the database already holds', async function () {
    // The stored row is not the script the wallet derives, and still keeps
    // its path, because only the imported rows can give theirs up:
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 0, txs: 0 })
    const db = await freshDatabase()
    const stored = { ...address(0), scriptPubkey: 'a914ff' }
    await db.putRows([{ table: 'address', rows: [stored] }])
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const [first] = await db.getRows([
      { table: 'address', keys: ['a914ff', 'a9140'] }
    ])
    expect(first.rows[0]).deep.include({
      path: { format: 'bip49', changeIndex: 0, addressIndex: 0 }
    })
    expect(first.rows[1]).not.have.property('path')
  })

  it('replaces a damaged stored address with the one in the files', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    const db = await freshDatabase()
    // One holds a script the files have, one a path they have, and one a
    // balance that is not text:
    const { lastQueriedBlockHeight: _height, ...damaged } = address(0) as any
    await db.putRows([
      {
        table: 'address',
        rows: [
          damaged,
          { ...address(1), scriptPubkey: 'a914ff', used: 'yes' },
          { ...address(2), balance: 5678 }
        ]
      }
    ])
    const { log, lines } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })

    const rows = await addressRows(db)
    expect([...rows.keys()].sort((a, b) => a.localeCompare(b))).deep.equals([
      'a9140',
      'a9141'
    ])
    expect(rows.get('a9140')?.lastQueriedBlockHeight).equals(100)
    expect(rows.get('a9141')?.path?.addressIndex).equals(1)
    expect(lines[1].text).includes(
      'stored address: TypeError: Expected a string at .balance'
    )
    // Users send their logs, so no script or amount may be in there:
    expect(lines[1].text).not.matches(/a914|5678/)
  })

  it('queries a stored address from the start when history is missing', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 0, txs: 1 })
    await files.setText('tables/txById/zz.json', '{"torn": ')
    const db = await freshDatabase()
    const stored = {
      ...address(5),
      lastQueriedBlockHeight: 700
    }
    await db.putRows([{ table: 'address', rows: [stored] }])
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const rows = (await db.findRows('address', {})) as Array<{
      lastQueriedBlockHeight: number
    }>
    expect(rows.length).greaterThan(1)
    for (const row of rows) expect(row.lastQueriedBlockHeight).equals(0)
  })

  it('leaves the text of a damaged file out of the log', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    // The error of a file cut short can quote it, and one of a wrong value can
    // name the key that holds it:
    const torn = 'a914bbccddee": {}}'
    const index = 'tables/addressByScriptPubkey/zz.json'
    await files.setText(index, torn)
    const pathIndex = 'tables/scriptPubkeyByPath/bip49_0/9.json'
    await files.setText(pathIndex, torn)
    await files.setText(
      'metadata.json',
      JSON.stringify({ balance: '0', addressBalances: { a914ff: 5 } })
    )
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const text = lines.map(line => line.text).join('\n')
    for (const path of [index, pathIndex, 'metadata.json']) {
      expect(text).includes(`${path}: `)
    }
    expect(text).not.includes('a914')
  })

  it('still writes the marker when a file will not parse, and logs it once', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 1 })
    await files.setText('tables/utxoById/zz.json', '{"torn": ')
    await files.setText('tables/txById/yy.json', '{"bad": {"txid": 1}}')
    await files.setText('metadata.json', '{"balance": 5')
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()

    await runImport({
      txDatabase: db,
      legacyDisklet: files,
      log
    })

    expect(await hasMarker(db)).equals(true)
    expect((await counts(db)).addresses).equals(2)
    expect(lines.length).equals(2)
    expect(lines.map(line => line.level)).deep.equals(['info', 'warn'])
    expect(lines[0].text).equals(
      'Imported 2 addresses, 0 UTXOs, 1 transactions from baselets'
    )
    expect(lines[1].text).matches(/^Baselet import: skipped 3 entries:\n/)
    for (const name of [
      'tables/utxoById/zz.json',
      'tables/txById/yy.json bad',
      'metadata.json'
    ]) {
      expect(lines[1].text).includes(`${name}: `)
    }
  })

  it('finishes after a kill, with the same rows as a clean run', async function () {
    const files = makeMemoryDisklet()
    const log = makeRecordingLog().log
    const allCounts = { addresses: 5, utxos: 5, txs: 5 }

    await writeBaselets(files, allCounts)
    const clean = await freshDatabase()
    await runImport({ txDatabase: clean, legacyDisklet: files, log })

    await writeBaselets(files, allCounts)
    const db = await freshDatabase()
    let writes = 0
    const killed: EdgeTxDatabase = {
      ...db,
      batchWrite: async ops => {
        if (++writes > 1) throw new Error('killed')
        await db.batchWrite(ops)
      }
    }
    let error: unknown
    await runImport({
      txDatabase: killed,
      legacyDisklet: files,
      log,
      chunkSize: 4
    }).catch((e: unknown) => (error = e))
    expect(String(error)).includes('killed')
    expect(await hasMarker(db)).equals(false)
    expect((await counts(db)).utxos).equals(4)

    await runImport({ txDatabase: db, legacyDisklet: files, log, chunkSize: 4 })
    expect(await hasMarker(db)).equals(true)
    expect(await counts(db)).deep.equals(await counts(clean))
  })

  it('leaves a row the engine wrote after a partial import', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 1, txs: 1 })
    const db = await freshDatabase()

    // What the engine of a killed session wrote, newer than any file:
    const newer = { ...utxo(0), spent: true }
    await db.putRows([{ table: 'utxo', rows: [newer] }])
    await db.saveTxs([
      {
        walletId: WALLET_ID,
        txid: 'tx0',
        pluginId: PLUGIN_ID,
        date: new Date(1800000000 * 1000).toISOString(),
        blockHeight: 999,
        isSend: false,
        nativeAmounts: new Map([[null, '1000']]),
        networkFees: new Map([[null, '10']]),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      }
    ])

    await runImport({
      txDatabase: db,
      legacyDisklet: files,
      log: makeRecordingLog().log
    })
    const [kept] = await db.getRows([{ table: 'utxo', keys: ['tx0_0'] }])
    expect(kept.rows[0]).deep.include({ spent: true })
    const [tx0] = await db.getTxs({ txids: ['tx0'] })
    expect(tx0.blockHeight).equals(999)

    // The replacing write is what the import must not use:
    await db.putRows([{ table: 'utxo', rows: [utxo(0)] }])
    const [replaced] = await db.getRows([{ table: 'utxo', keys: ['tx0_0'] }])
    expect(replaced.rows[0]).deep.include({ spent: false })
  })

  /** Every imported address row, by its script. */
  const addressRows = async (
    db: EdgeTxDatabase
  ): Promise<Map<string, AddressData>> => {
    const rows = (await db.findRows('address', {})) as AddressData[]
    return new Map(rows.map(row => [row.scriptPubkey, row]))
  }

  it('keeps the receive addresses and fee rate of a transaction', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    const parsed = new Transaction()
    parsed.addInput(Buffer.alloc(32, 1), 0)
    parsed.addOutput(Buffer.from('ab', 'hex'), 1000)
    await files.setText(
      'tables/txById/tx.json',
      JSON.stringify({
        tx1: {
          ...tx(1),
          hex: parsed.toHex(),
          fees: String(parsed.virtualSize() * 7)
        }
      })
    )
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const [imported] = await db.getTxs({ txids: ['tx1'] })
    expect(imported.ourReceiveAddresses).deep.equals(['address-a9141'])
    expect(imported.feeRateUsed).deep.equals({ satPerVByte: 7 })
  })

  it('skips an unreadable file after a bounded number of starts', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 1, txs: 2 })
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    const legacyDisklet: Disklet = {
      ...files,
      getText: async path => {
        if (path === 'tables/txById/tx.json') throw new Error('EIO')
        return await files.getText(path)
      }
    }

    for (let attempt = 1; attempt < MAX_READ_ATTEMPTS; ++attempt) {
      let error: unknown
      await runImport({ txDatabase: db, legacyDisklet, log }).catch(
        (e: unknown) => (error = e)
      )
      expect(String(error)).includes('EIO')
      expect(await hasMarker(db)).equals(false)
    }
    expect(lines.map(line => line.level)).deep.equals(lines.map(() => 'error'))

    await runImport({ txDatabase: db, legacyDisklet, log })
    expect(await hasMarker(db)).equals(true)
    expect(await counts(db)).deep.equals({
      addresses: 2,
      utxos: 1,
      details: 0,
      txs: 0
    })
    expect(lines[lines.length - 1].text).includes('tables/txById/tx.json: ')
    // The history is gone, so every address is queried from the start:
    for (const row of (await addressRows(db)).values()) {
      expect(row.lastQueriedBlockHeight).equals(0)
    }
  })

  it('queries every address again when a transaction is damaged', async function () {
    const damage: { [name: string]: object } = {
      'no fields': { txid: 1 },
      'a fee the core rejects': { ...tx(9), fees: '1.5' },
      'an amount the core rejects': { ...tx(9), ourAmount: '1.5' },
      'an output that is not there': { ...tx(9), ourOuts: ['4'] },
      'a date out of range': { ...tx(9), date: 1e20 },
      'a date in the year 10000': { ...tx(9), date: 253402300800 }
    }
    for (const name of Object.keys(damage)) {
      const files = makeMemoryDisklet()
      await writeBaselets(files, { addresses: 2, utxos: 0, txs: 1 })
      await files.setText(
        'tables/txById/yy.json',
        JSON.stringify({ bad: damage[name] })
      )
      const db = await freshDatabase()
      const { log, lines } = makeRecordingLog()
      await runImport({ txDatabase: db, legacyDisklet: files, log })
      expect((await counts(db)).txs, name).equals(1)
      expect(lines[1].text, name).includes('tables/txById/yy.json bad: ')
      for (const row of (await addressRows(db)).values()) {
        expect(row.lastQueriedBlockHeight, name).equals(0)
      }
    }
  })

  it('keeps the queried heights when only a UTXO is damaged', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 1 })
    await files.setText('tables/utxoById/zz.json', '{"torn": ')
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    for (const row of (await addressRows(db)).values()) {
      expect(row.lastQueriedBlockHeight).equals(100)
    }
  })

  it('leaves out the balance of an address it could not read', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    await files.setText('tables/addressByScriptPubkey/00.json', '{"torn": ')
    await files.setText(
      'metadata.json',
      JSON.stringify({
        balance: '1700',
        addressBalances: { a9140: '1000', '00ff': '700' },
        lastSeenBlockHeight: 2000
      })
    )
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const [meta] = await db.getRows([
      { table: 'meta', keys: [WALLET_META_KEY] }
    ])
    expect(meta.rows[0]).deep.include({
      addressBalances: { a9140: '1000' },
      balance: '1000',
      lastSeenBlockHeight: 2000
    })
  })

  it('derives the addresses it could not read, up to the last one', async function () {
    // The index from path to script, as baselet writes it. The wallet had 60
    // addresses, and the file holding `a91455` is damaged:
    const scripts = Array.from({ length: 60 }, (_, n) => `a914${n}`)
    const index = 'tables/scriptPubkeyByPath'
    const config = JSON.stringify({
      type: 'COUNT_BASE',
      bucketSize: 50,
      partitions: { bip49_0: { length: 60 } }
    })
    const cases: { [name: string]: { [path: string]: string } } = {
      'an intact index': {
        [`${index}/config.json`]: config,
        [`${index}/bip49_0/0.json`]: JSON.stringify(scripts.slice(0, 50)),
        [`${index}/bip49_0/1.json`]: JSON.stringify(scripts.slice(50))
      },
      'damaged buckets': {
        [`${index}/config.json`]: config,
        [`${index}/bip49_0/0.json`]: '["torn',
        [`${index}/bip49_0/1.json`]: '["torn'
      },
      'a damaged config': {
        [`${index}/config.json`]: '{"torn',
        [`${index}/bip49_0/0.json`]: JSON.stringify(scripts.slice(0, 50)),
        [`${index}/bip49_0/1.json`]: JSON.stringify(scripts.slice(50))
      }
    }
    for (const name of Object.keys(cases)) {
      const files = makeMemoryDisklet()
      await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
      await files.setText('tables/addressByScriptPubkey/b0.json', '{"torn": ')
      for (const path of Object.keys(cases[name])) {
        await files.setText(path, cases[name][path])
      }
      await files.setText(
        'metadata.json',
        JSON.stringify({
          balance: '1700',
          addressBalances: { a9140: '1000', a91455: '700' },
          lastSeenBlockHeight: 2000
        })
      )
      const db = await freshDatabase()
      const { log } = makeRecordingLog()
      await runImport({ txDatabase: db, legacyDisklet: files, log })

      const rows = await addressRows(db)
      expect(rows.size, name).equals(60)
      // What was read stays as it was:
      expect(rows.get('a9141')?.lastQueriedBlockHeight, name).equals(100)
      // What was not is queried from the start, and keeps its balance:
      expect(rows.get('a91455'), name).deep.include({
        balance: '700',
        lastQueriedBlockHeight: 0,
        path: { format: 'bip49', changeIndex: 0, addressIndex: 55 }
      })
      const [meta] = await db.getRows([
        { table: 'meta', keys: [WALLET_META_KEY] }
      ])
      expect(meta.rows[0], name).deep.include({ balance: '1700' })
    }
  })

  it('derives the addresses of a bucket that is gone', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    await files.setText(
      'tables/scriptPubkeyByPath/config.json',
      JSON.stringify({ partitions: { bip49_0: { length: 60 } } })
    )
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const rows = await addressRows(db)
    expect(rows.size).equals(60)
    expect(rows.get('a9141')?.lastQueriedBlockHeight).equals(100)
    expect(rows.get('a91459')?.lastQueriedBlockHeight).equals(0)
  })

  it('completes an address the files hold without its path', async function () {
    const files = makeMemoryDisklet()
    await files.setText(
      'tables/addressByScriptPubkey/a9.json',
      JSON.stringify({ a9141: { ...address(1), path: undefined } })
    )
    await files.setText('tables/addressByScriptPubkey/b0.json', '{"torn": ')
    await files.setText(
      'tables/scriptPubkeyByPath/config.json',
      JSON.stringify({ partitions: { bip49_0: { length: 2 } } })
    )
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    expect((await addressRows(db)).get('a9141')).deep.include({
      lastQueriedBlockHeight: 100,
      path: { format: 'bip49', changeIndex: 0, addressIndex: 1 },
      redeemScript: 'ab'
    })
  })

  it('gives a balance to an address stored without one', async function () {
    const files = makeMemoryDisklet()
    await files.setText(
      'tables/addressByScriptPubkey/a9.json',
      JSON.stringify({ a9140: { ...address(0), balance: undefined } })
    )
    await files.setText('metadata.json', JSON.stringify(metadataFile))
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    expect((await addressRows(db)).get('a9140')?.balance).equals('12345')
  })

  it('gives a contested path to the script the wallet derives', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 0, txs: 0 })
    await files.setText(
      'tables/addressByScriptPubkey/00.json',
      JSON.stringify({ '00ff': { ...address(1), scriptPubkey: '00ff' } })
    )
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const rows = await addressRows(db)
    expect(rows.size).equals(3)
    expect(rows.get('a9141')?.path?.addressIndex).equals(1)
    expect(rows.get('00ff')?.path).equals(undefined)
    expect(lines[1].text).matches(/addressByScriptPubkey: path .* is taken/)
    expect(lines[1].text).not.includes('00ff')
  })

  it('imports an address stored without a path', async function () {
    const files = makeMemoryDisklet()
    await files.setText(
      'tables/addressByScriptPubkey/00.json',
      JSON.stringify({
        '00ff': { ...address(1), path: undefined, scriptPubkey: '00ff' }
      })
    )
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    const row = (await addressRows(db)).get('00ff')
    expect(row?.lastQueriedBlockHeight).equals(100)
    expect(row?.path).equals(undefined)
    expect(lines.length).equals(1)
  })

  it('deletes the files, so a lost marker brings nothing back', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 2, txs: 2 })
    await files.setText('metadata.json', JSON.stringify(metadataFile))
    const db = await freshDatabase()
    const { log } = makeRecordingLog()
    await runImport({ txDatabase: db, legacyDisklet: files, log })
    expect(await files.list()).deep.equals({})
  })

  it('deletes the files on the next start when the first delete fails', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 1, txs: 1 })
    const db = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    const legacyDisklet: Disklet = {
      ...files,
      delete: async () => {
        throw new Error('EBUSY')
      }
    }
    await runImport({ txDatabase: db, legacyDisklet, log })
    expect(await hasMarker(db)).equals(true)
    expect(lines[1].level).equals('error')
    expect(lines[1].text).includes(
      'Baselet import: cannot delete the imported files'
    )

    await runImport({ txDatabase: db, legacyDisklet: files, log })
    expect(await files.list()).deep.equals({})
  })

  it('imports nothing after a resync deleted the files', async function () {
    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 2, utxos: 2, txs: 2 })
    await files.setText('metadata.json', JSON.stringify(metadataFile))
    await files.setText('walletKeys.json', '{}')
    const db = await freshDatabase()
    const log = makeRecordingLog().log
    await runImport({
      txDatabase: db,
      legacyDisklet: files,
      log
    })

    // Files an earlier delete left behind:
    await writeBaselets(files, { addresses: 2, utxos: 2, txs: 2 })
    await deleteBaselets(makeReadOnlyDisklet(files))
    expect(Object.keys(await files.list())).deep.equals(['walletKeys.json'])

    // The marker lost, as a table version bump loses it:
    const fresh = await freshDatabase()
    const { log: quiet, lines } = makeRecordingLog()
    await runImport({
      txDatabase: fresh,
      legacyDisklet: files,
      log: quiet
    })
    expect(await counts(fresh)).deep.equals({
      addresses: 0,
      utxos: 0,
      details: 0,
      txs: 0
    })
    expect(lines).deep.equals([])
  })
})

describe('UtxoEngine baselet import', function () {
  it('runs before the metadata, so the engine reports the imported balance', async function () {
    const fakeIo = makeFakeIo()
    const pluginOpts: EdgeCorePluginOptions = {
      initOptions: {},
      infoPayload: {},
      io: fakeIo,
      log: testLog,
      nativeIo: makeFakeNativeIo(),
      pluginDatabase: makeMemoryPluginStore(),
      pluginDisklet: makeMemoryDisklet()
    }
    const factory = edgeCorePlugins[PLUGIN_ID]
    if (typeof factory !== 'function') throw new Error('No plugin')
    const plugin = factory(pluginOpts) as EdgeCurrencyPlugin
    const tools = await plugin.makeCurrencyTools()
    const privateKeys = await tools.createPrivateKey('wallet:bitcoin-testnet')
    Object.assign(privateKeys, { coinType: 0, format: 'bip49' })
    const publicKeys = await tools.derivePublicKey({
      type: 'wallet:bitcoin-testnet',
      keys: privateKeys,
      id: WALLET_ID
    })

    const files = makeMemoryDisklet()
    await writeBaselets(files, { addresses: 1, utxos: 0, txs: 0 })
    await files.setText('metadata.json', JSON.stringify(metadataFile))
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    const engineOpts: EdgeCurrencyEngineOptions = {
      callbacks: noCallbacks,
      log,
      legacyDisklet: makeReadOnlyDisklet(files),
      walletLocalEncryptedDisklet: makeMemoryDisklet(),
      txDatabase,
      customTokens: {},
      enabledTokenIds: [],
      userSettings: {},
      walletSettings: {}
    }
    const engine = await plugin.makeCurrencyEngine(
      {
        type: 'wallet:bitcoin-testnet',
        keys: { ...privateKeys, ...publicKeys },
        id: WALLET_ID
      },
      engineOpts
    )
    expect(engine.getBalance({ tokenId: null })).equals('12345')
    expect(await hasMarker(txDatabase)).equals(true)
    expect(lines.filter(line => line.text.includes('baselets'))).deep.equals([
      {
        level: 'info',
        text: 'Imported 1 addresses, 0 UTXOs, 0 transactions from baselets'
      }
    ])
    await engine.killEngine()
  })

  it('fails naming the database when the core gives none', async function () {
    const factory = edgeCorePlugins[PLUGIN_ID]
    if (typeof factory !== 'function') throw new Error('No plugin')
    const plugin = factory({
      initOptions: {},
      infoPayload: {},
      io: makeFakeIo(),
      log: testLog,
      nativeIo: makeFakeNativeIo(),
      pluginDatabase: makeMemoryPluginStore(),
      pluginDisklet: makeMemoryDisklet()
    }) as EdgeCurrencyPlugin
    const tools = await plugin.makeCurrencyTools()
    const keys = await tools.createPrivateKey('wallet:bitcoin-testnet')
    Object.assign(keys, { coinType: 0, format: 'bip49' })
    const publicKeys = await tools.derivePublicKey({
      type: 'wallet:bitcoin-testnet',
      keys,
      id: WALLET_ID
    })
    let error: unknown
    await plugin
      .makeCurrencyEngine(
        {
          type: 'wallet:bitcoin-testnet',
          keys: { ...keys, ...publicKeys },
          id: WALLET_ID
        },
        {
          callbacks: noCallbacks,
          log: testLog,
          legacyDisklet: makeMemoryDisklet(),
          walletLocalEncryptedDisklet: makeMemoryDisklet(),
          customTokens: {},
          enabledTokenIds: [],
          userSettings: {},
          walletSettings: {}
        }
      )
      .catch(e => (error = e))
    expect(String(error)).includes('transaction database')
  })
})

/** The one writer: extended private keys stay out of the database. */
const isNotKeyCache = (path: string): boolean =>
  !/^(src|lib)\/common\/utxobased\/engine\/utils\.(ts|js)$/.test(path)

describe('no plugin file writes', function () {
  it('writes no disklet file but the private key cache', function () {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (/\.(ts|js)$/.test(name)) {
          const text = readFileSync(path, 'utf8')
          if (/\.(setText|setData|setJson)\(/.test(text)) offenders.push(path)
        }
      }
    }
    const root = join(__dirname, '../../../..')
    walk(join(root, 'src'))
    try {
      walk(join(root, 'lib'))
    } catch (error: unknown) {
      // No build yet; `src` is what it is built from.
    }
    expect(
      offenders.map(path => relative(root, path)).filter(isNotKeyCache)
    ).deep.equals([])
  })
})
