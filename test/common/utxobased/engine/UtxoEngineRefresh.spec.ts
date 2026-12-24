import { expect } from 'chai'
import { Disklet, makeMemoryDisklet, navigateDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeLog,
  EdgeTransaction,
  EdgeTransactionEvent,
  JsonObject
} from 'edge-core-js/types'
import { makeMemlet } from 'memlet'

import {
  EngineEmitter,
  EngineEvent
} from '../../../../src/common/plugin/EngineEmitter'
import { makeMetadata } from '../../../../src/common/plugin/Metadata'
import { makePluginState } from '../../../../src/common/plugin/PluginState'
import { AddressPath, PluginInfo } from '../../../../src/common/plugin/types'
import { makeBaselets } from '../../../../src/common/utxobased/db/Baselets'
import {
  DataLayer,
  makeDataLayer
} from '../../../../src/common/utxobased/db/DataLayer'
import {
  makeAddressData,
  TransactionData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import { getOwnUtxosFromTx } from '../../../../src/common/utxobased/engine/util/getOwnUtxosFromTx'
import {
  contradictsRecentSends,
  LAGGING_SERVER_SECONDS,
  readRecentSends
} from '../../../../src/common/utxobased/engine/util/recentSends'
import {
  AddressForUtxosCache,
  AddressSubscribeCache,
  makeUtxoEngineProcessor,
  UtxoEngineProcessor
} from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { makeUtxoRefresher } from '../../../../src/common/utxobased/engine/UtxoRefresher'
import {
  makeUtxoWalletTools,
  UtxoWalletTools
} from '../../../../src/common/utxobased/engine/UtxoWalletTools'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'
import { asSafeWalletInfo } from '../../../../src/common/utxobased/keymanager/cleaners'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import {
  BlockbookAccountUtxo,
  BlockbookTransaction
} from '../../../../src/common/utxobased/network/blockbookApi'
import edgeCorePlugins from '../../../../src/index'
import { delay } from '../../../../src/util/delay'
import { unixTime } from '../../../../src/util/unixTime'
import { FakeBlockbook, makeFakeBlockbook } from '../../../util/fakeBlockbook'
import { fakeEngineCallbacks } from '../../../util/fakeEngineCallbacks'
import { noOp, testLog } from '../../../util/testLog'
import { makeFakeIo, makeFakeNativeIo } from '../../../utils'

const WALLET_TYPE = 'wallet:bitcoin'
const WALLET_ID = '!'

// The socket's timer adds 500 ms of slack, so this wakes it every 50 ms:
const WAKE_UP_MS = -450

// An address no test wallet controls:
const FOREIGN_SCRIPT = `0014${'11'.repeat(20)}`

interface BalanceChange {
  scriptPubkey: string
  balance: string
}

/**
 * Collects the errors that nothing catches while the task runs. The socket
 * reports a failed task that way.
 */
const collectRejections = async (
  task: () => Promise<void>
): Promise<unknown[]> => {
  const rejections: unknown[] = []
  const listeners = process.listeners('unhandledRejection')
  process.removeAllListeners('unhandledRejection')
  process.on('unhandledRejection', error => {
    rejections.push(error)
  })
  try {
    await task()
    return rejections
  } finally {
    process.removeAllListeners('unhandledRejection')
    for (const listener of listeners) process.on('unhandledRejection', listener)
  }
}

// The DataLayer groups rows by the start of the txid, so vary that part:
const makeTxid = (n: number): string => {
  const digits = n.toString(16).padStart(8, '0').split('')
  return digits.reverse().join('').padEnd(64, '0')
}

const makeServerUtxo = (
  n: number,
  value: number,
  vout: number = 0
): BlockbookAccountUtxo => ({
  txid: makeTxid(n),
  vout,
  value: String(value),
  height: 100
})

const makeUtxo = (
  n: number,
  scriptPubkey: string,
  opts: Partial<UtxoData> = {}
): UtxoData => ({
  id: `${makeTxid(n)}_0`,
  txid: makeTxid(n),
  vout: 0,
  value: '1000',
  scriptPubkey,
  script: scriptPubkey,
  redeemScript: undefined,
  scriptType: ScriptTypeEnum.p2wpkh,
  blockHeight: 100,
  spent: false,
  ...opts
})

/** A transaction that spends UTXO `spends` and pays each script 700 */
const makeTx = (
  n: number,
  spends: number,
  scripts: string[],
  opts: Partial<TransactionData> = {}
): TransactionData => ({
  txid: makeTxid(n),
  hex: '',
  blockHeight: 0,
  date: unixTime(),
  fees: '300',
  inputs: [
    {
      amount: '1000',
      n: 0,
      outputIndex: 0,
      scriptPubkey: FOREIGN_SCRIPT,
      sequence: 0xffffffff,
      txId: makeTxid(spends)
    }
  ],
  outputs: scripts.map((scriptPubkey, n) => ({
    amount: '700',
    n,
    scriptPubkey
  })),
  ourIns: [],
  ourOuts: [],
  ourAmount: '0',
  ...opts
})

const makeServerTx = (n: number): BlockbookTransaction => ({
  txid: makeTxid(n),
  hex: 'c0ffee',
  blockHeight: 100,
  confirmations: 1,
  blockTime: 1600000000,
  fees: '0',
  vin: [],
  vout: []
})

/** An unconfirmed transaction that spends UTXO `spends` and pays 1000 */
const makeServerPayment = (
  n: number,
  spends: number,
  toScript: string,
  fromAddress?: string,
  blockTime: number = unixTime()
): BlockbookTransaction => ({
  ...makeServerTx(n),
  blockHeight: -1,
  confirmations: 0,
  blockTime,
  vin: [
    {
      txid: makeTxid(spends),
      vout: 0,
      n: 0,
      sequence: 0xffffffff,
      addresses: fromAddress == null ? [] : [fromAddress],
      value: '1300'
    }
  ],
  vout: [{ n: 0, value: '1000', addresses: [], hex: toScript }]
})

/** What a server lists while the UTXO is unconfirmed */
const makeUnconfirmedServerUtxo = (
  n: number,
  value: number
): BlockbookAccountUtxo => {
  const { height, ...utxo } = makeServerUtxo(n, value)
  return utxo
}

const makeBitcoinPlugin = (
  uri: string = 'ws://localhost:1'
): EdgeCurrencyPlugin => {
  const factory = edgeCorePlugins.bitcoin
  if (typeof factory !== 'function') {
    throw new Error('Missing the bitcoin plugin factory')
  }
  const corePlugin = factory({
    initOptions: {},
    io: makeFakeIo(),
    log: testLog,
    infoPayload: { blockbookServers: { [uri]: true } },
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: makeMemoryDisklet()
  })
  // The plugin factory returns the generic core plugin type:
  return corePlugin as EdgeCurrencyPlugin
}

interface TestWallet {
  dataLayer: DataLayer
  /** The number of calls that reached the DataLayer */
  counts: { recentReads: number; utxoSaves: number }
  emitter: EngineEmitter
  events: BalanceChange[][]
  metadataWrites: () => number
  processor: UtxoEngineProcessor
  ratios: number[]
  refreshLogs: () => string[]
  notAppliedLogs: () => string[]
  walletTools: UtxoWalletTools
  /** Every address the wallet has subscribed to */
  addresses: () => string[]
  scriptOf: (address: string) => string
  /** Does what the engine's saveTx does */
  saveSend: (tx: TransactionData) => Promise<void>
  /** Stores a transaction as an address's history does, with its UTXOs */
  saveHistoryTx: (tx: TransactionData) => Promise<void>
  sync: () => Promise<void>
  /** The addresses of the UTXO queries since the last `clearRequests` */
  asked: () => string[]
  /** The same for the history queries */
  askedHistory: () => string[]
  clearRequests: () => void
}

describe('UTXO refresh', function () {
  this.timeout(20000)

  let server: FakeBlockbook
  let tools: EdgeCurrencyTools
  const processors: UtxoEngineProcessor[] = []

  before(async function () {
    tools = await makeBitcoinPlugin().makeCurrencyTools()
  })

  beforeEach(async function () {
    server = await makeFakeBlockbook()
  })

  afterEach(async function () {
    for (const processor of processors.splice(0)) await processor.stop()
    await server.close()
  })

  const waitFor = async (
    condition: () => boolean,
    timeoutMs: number = 15000
  ): Promise<void> => {
    const giveUpTime = Date.now() + timeoutMs
    while (!condition()) {
      if (Date.now() > giveUpTime) {
        const requests = server.requests
          .map(({ method, key }) => `${method} ${key}`)
          .join('\n')
        throw new Error(
          `Timed out waiting for ${String(condition)}\nRequests:\n${requests}`
        )
      }
      await delay(5)
    }
  }

  const makeWallet = async (
    opts: {
      cooldownMs?: number
      deadlineMs?: number
      /** The one format whose addresses the wallet derives */
      format?: 'bip44' | 'bip84'
      gapLimit?: number
      /** Servers to connect to besides `server` */
      otherServers?: FakeBlockbook[]
      /** Writes the wallet's tables before the DataLayer opens them */
      populate?: (
        disklet: Disklet,
        walletTools: UtxoWalletTools
      ) => Promise<void>
      /** The socket's own timer, which picks tasks without a message */
      wakeUpMs?: number
    } = {}
  ): Promise<TestWallet> => {
    const {
      cooldownMs,
      deadlineMs,
      format = 'bip84',
      gapLimit = 2,
      otherServers = [],
      populate,
      wakeUpMs = WAKE_UP_MS
    } = opts
    const pluginInfo: PluginInfo = {
      ...bitcoin,
      engineInfo: { ...bitcoin.engineInfo, gapLimit, serverConfigs: [] }
    }
    // A bip49 key covers the bip84 addresses too:
    const keys = await tools.createPrivateKey(WALLET_TYPE, {
      format: format === 'bip84' ? 'bip49' : format
    })
    const walletInfo = asSafeWalletInfo(pluginInfo)({
      id: WALLET_ID,
      type: WALLET_TYPE,
      keys
    })
    walletInfo.keys.walletFormats = [format]
    const walletTools = makeUtxoWalletTools({
      pluginInfo,
      publicKey: walletInfo.keys.publicKey
    })

    const events: BalanceChange[][] = []
    const ratios: number[] = []
    const lines: string[] = []
    const emitter = new EngineEmitter()
    let walletBalanceCount = 0
    emitter.on(
      EngineEvent.ADDRESS_BALANCE_CHANGED,
      (_currencyCode: string, changes: BalanceChange[]) => {
        events.push(changes)
      }
    )
    emitter.on(EngineEvent.ADDRESSES_CHECKED, (ratio: number) => {
      ratios.push(ratio)
    })
    // Metadata emits this once for each time it writes a balance:
    emitter.on(EngineEvent.WALLET_BALANCE_CHANGED, () => {
      walletBalanceCount++
    })
    const log: EdgeLog = Object.assign(
      (...args: unknown[]): void => {
        lines.push(args.map(String).join(' '))
      },
      { breadcrumb: noOp, crash: noOp, error: noOp, warn: noOp }
    )
    await makeMetadata({ disklet: makeMemoryDisklet(), emitter, log })

    const disklet = makeMemoryDisklet()
    if (populate != null) await populate(disklet, walletTools)
    const realDataLayer = await makeDataLayer({ disklet })
    const counts = { recentReads: 0, utxoSaves: 0 }
    const dataLayer: DataLayer = {
      ...realDataLayer,
      async fetchTransactions(args) {
        if (args.options?.startDate != null) counts.recentReads++
        return await realDataLayer.fetchTransactions(args)
      },
      async saveUtxo(utxo) {
        counts.utxoSaves++
        await realDataLayer.saveUtxo(utxo)
      }
    }
    const io = makeFakeIo()
    const pluginDisklet = makeMemoryDisklet()
    const pluginState = makePluginState({
      currencyCode: 'BTC',
      defaultSettings: { blockbookServers: [], enableCustomServers: false },
      infoPayload: {
        blockbookServers: Object.fromEntries(
          [server, ...otherServers].map(({ uri }) => [uri, true])
        )
      },
      io,
      log: testLog,
      pluginDisklet,
      pluginId: 'bitcoin'
    })
    await pluginState.refreshServers()

    const walletLocalDisklet = makeMemoryDisklet()
    const processor = makeUtxoEngineProcessor({
      currencyTools: tools,
      dataLayer,
      emitter,
      engineOptions: {
        callbacks: fakeEngineCallbacks,
        customTokens: {},
        enabledTokenIds: [],
        log,
        userSettings: {},
        walletLocalDisklet,
        walletLocalEncryptedDisklet: walletLocalDisklet,
        walletSettings: {}
      },
      initOptions: {},
      io,
      pluginDisklet,
      pluginInfo,
      pluginState,
      refreshCooldownMs: cooldownMs,
      refreshDeadlineMs: deadlineMs,
      seenTxCheckpoint: () => undefined,
      wakeUpMs,
      walletInfo,
      walletTools
    })
    processors.push(processor)

    const wallet: TestWallet = {
      dataLayer,
      counts,
      emitter,
      events,
      metadataWrites: () => walletBalanceCount,
      processor,
      ratios,
      refreshLogs: () => lines.filter(line => line.startsWith('refresh ')),
      notAppliedLogs: () =>
        lines.filter(line => line.startsWith('address list not applied')),
      walletTools,
      addresses: () => addresses,
      scriptOf: address => walletTools.addressToScriptPubkey(address),
      async saveSend(tx) {
        // The engine names every input, whether or not it is the wallet's:
        const scriptPubkeys = tx.inputs.map(input => input.scriptPubkey)
        await dataLayer.saveTransaction({ tx, scriptPubkeys })
        await wallet.saveHistoryTx(tx)
      },
      async saveHistoryTx(tx) {
        await dataLayer.saveTransaction({ tx })
        const utxos = await getOwnUtxosFromTx(
          pluginInfo.engineInfo,
          dataLayer,
          tx
        )
        await processor.processUtxos(utxos)
      },
      async sync() {
        await processor.start()
        await waitFor(() => ratios.includes(1))
        // Let the last queries of the sync drain:
        await delay(100)
        addresses = [...new Set(wallet.asked())]
        wallet.clearRequests()
      },
      asked: () =>
        server.requests
          .filter(({ method }) => method === 'getAccountUtxo')
          .map(({ key }) => key),
      askedHistory: () =>
        server.requests
          .filter(({ method }) => method === 'getAccountInfo')
          .map(({ key }) => key),
      clearRequests() {
        server.requests.length = 0
        events.length = 0
        ratios.length = 0
        counts.recentReads = 0
        counts.utxoSaves = 0
        walletBalanceCount = 0
      }
    }
    let addresses: string[] = []
    return wallet
  }

  /** The methods the server was asked for, without the keepalive's ping */
  const methods = (): string[] => [
    ...new Set(
      server.requests
        .map(({ method }) => method)
        .filter(method => method !== 'ping')
    )
  ]

  const receiveAddress = (
    walletTools: UtxoWalletTools,
    format: 'bip44' | 'bip84',
    addressIndex: number
  ): string => {
    const path: AddressPath = { format, changeIndex: 0, addressIndex }
    const { scriptPubkey } = walletTools.getScriptPubkey(path)
    return walletTools.scriptPubkeyToAddress({ changePath: path, scriptPubkey })
      .address
  }

  const readUtxo = async (
    wallet: TestWallet,
    n: number
  ): Promise<UtxoData | undefined> => {
    const utxoIds = [`${makeTxid(n)}_0`]
    const [utxo] = await wallet.dataLayer.fetchUtxos({ utxoIds })
    return utxo
  }

  const wasAskedFor = (key: string, times: number = 1): boolean =>
    server.requests.filter(request => request.key === key).length >= times

  /** Has the server report a send as mined at height 1001 */
  const confirmTx = (wallet: TestWallet, tx: TransactionData): void => {
    server.txs.set(tx.txid, {
      ...makeServerTx(0),
      txid: tx.txid,
      blockHeight: 1001,
      vin: tx.inputs.map(input => ({
        txid: input.txId,
        vout: input.outputIndex,
        n: input.n,
        sequence: input.sequence,
        addresses: [],
        value: input.amount
      })),
      vout: tx.outputs.map(output => ({
        n: output.n,
        value: output.amount,
        addresses: [],
        hex: output.scriptPubkey
      }))
    })
    wallet.emitter.emit(EngineEvent.BLOCK_HEIGHT_CHANGED, server.uri, 1001)
  }

  const balancesOf = (changes: BalanceChange[]): { [key: string]: string } =>
    Object.fromEntries(
      changes.map(({ scriptPubkey, balance }) => [scriptPubkey, balance])
    )

  describe('processor refresh', function () {
    it('asks once for each address and reports one event', async function () {
      const wallet = await makeWallet()
      const first = receiveAddress(wallet.walletTools, 'bip84', 0)
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      await wallet.sync()
      const addresses = wallet.addresses()
      // Two ahead on the change branch, and two past the used address:
      expect(addresses).to.have.lengthOf(5)

      server.utxos.set(first, [makeServerUtxo(1, 1000), makeServerUtxo(2, 500)])
      await wallet.processor.refresh()

      expect(wallet.asked()).to.have.members(addresses)
      expect(wallet.ratios).to.deep.equal([])
      expect(wallet.events).to.have.lengthOf(1)
      expect(balancesOf(wallet.events[0])).to.deep.equal(
        Object.fromEntries(
          addresses.map(address => [
            wallet.scriptOf(address),
            address === first ? '1500' : '0'
          ])
        )
      )
      expect(wallet.refreshLogs()).to.have.lengthOf(1)
      expect(wallet.refreshLogs()[0]).to.match(
        /^refresh finished in \d+ ms: 5 addresses, 0 not reached, 0 not applied$/
      )
    })

    it('marks an address used once its balance changed', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses()

      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      await wallet.processor.refresh()

      const [used, unused] = await Promise.all(
        [first, second].map(
          async address =>
            await wallet.dataLayer.fetchAddress(wallet.scriptOf(address))
        )
      )
      expect(used?.used).to.equal(true)
      expect(used?.balance).to.equal('1000')
      expect(unused?.used).to.equal(false)
    })

    it('reports every address and saves nothing when nothing changed', async function () {
      const wallet = await makeWallet()
      const first = receiveAddress(wallet.walletTools, 'bip84', 0)
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.history.set(first, [makeServerTx(1)])
      await wallet.sync()

      await wallet.processor.refresh()

      await delay(200)
      expect(methods()).to.deep.equal(['getAccountUtxo'])
      expect(wallet.counts.utxoSaves).to.equal(0)
      expect(wallet.events).to.have.lengthOf(1)
      expect(wallet.events[0]).to.have.lengthOf(wallet.addresses().length)
      expect(balancesOf(wallet.events[0])[wallet.scriptOf(first)]).to.equal(
        '1000'
      )
    })

    it('fetches the transaction of a new legacy UTXO', async function () {
      const wallet = await makeWallet({ format: 'bip44' })
      await wallet.sync()
      const [first] = wallet.addresses()

      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.txs.set(makeTxid(1), makeServerTx(1))
      server.history.set(first, [makeServerTx(1)])
      await wallet.processor.refresh()
      // That reply only gives the script. The history stores the transaction:
      await waitFor(() => wallet.askedHistory().includes(first))
      await delay(200)
      const known = wallet.addresses()
      expect(
        wallet.askedHistory().filter(address => known.includes(address))
      ).to.deep.equal([first])
      const [tx] = await wallet.dataLayer.fetchTransactions({
        txId: makeTxid(1)
      })
      expect(tx?.txid).to.equal(makeTxid(1))

      expect(
        server.requests.filter(({ method }) => method === 'getTransaction')
      ).to.deep.equal([{ method: 'getTransaction', key: makeTxid(1) }])
      const [utxo] = await wallet.dataLayer.fetchUtxos({
        utxoIds: [`${makeTxid(1)}_0`]
      })
      expect(utxo?.script).to.equal('c0ffee')
      expect(balancesOf(wallet.events[0])[wallet.scriptOf(first)]).to.equal(
        '1000'
      )
    })

    it('asks for the history of each address with a new coin', async function () {
      const wallet = await makeWallet({ gapLimit: 4 })
      const [paid, idle, failing] = [0, 1, 2].map(index =>
        receiveAddress(wallet.walletTools, 'bip84', index)
      )
      server.utxos.set(idle, [makeServerUtxo(1, 1000)])
      server.history.set(idle, [makeServerTx(1)])
      await wallet.sync()
      const known = wallet.addresses()

      server.utxos.set(paid, [makeServerUtxo(2, 500), makeServerUtxo(3, 500)])
      server.utxos.set(failing, [makeServerUtxo(4, 700)])
      server.history.set(paid, [makeServerTx(2), makeServerTx(3)])
      server.history.set(failing, [makeServerTx(4)])
      server.historyFailures.set(failing, 3)
      const txids: string[] = []
      wallet.emitter.on(
        EngineEvent.TRANSACTIONS,
        (events: EdgeTransactionEvent[]) => {
          txids.push(...events.map(({ transaction }) => transaction.txid))
        }
      )

      // It does not wait for the history, which fails three times:
      await wallet.processor.refresh()
      expect(wallet.events).to.have.lengthOf(1)
      expect(txids).to.not.include(makeTxid(4))

      await waitFor(() => txids.length === 3)
      await delay(200)
      expect(txids).to.have.members([2, 3, 4].map(makeTxid))
      expect(
        wallet.askedHistory().filter(address => known.includes(address))
      ).to.have.members([paid, failing, failing, failing, failing])
      expect(wallet.ratios).to.deep.equal([])
    })

    it('asks for no history when the transaction is stored', async function () {
      const wallet = await makeWallet()
      const first = receiveAddress(wallet.walletTools, 'bip84', 0)
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.history.set(first, [makeServerTx(1)])
      await wallet.sync()
      const tx = makeTx(2, 9, [wallet.scriptOf(first)], { blockHeight: 100 })
      await wallet.dataLayer.saveTransaction({ tx })

      server.utxos.set(first, [makeServerUtxo(1, 1000), makeServerUtxo(2, 700)])
      await wallet.processor.refresh()
      await delay(200)

      expect(balancesOf(wallet.events[0])[wallet.scriptOf(first)]).to.equal(
        '1700'
      )
      expect(methods()).to.deep.equal(['getAccountUtxo'])
    })

    it('asks for the history when only one of two coins lacks its transaction', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const tx = makeTx(1, 9, [wallet.scriptOf(first)], { blockHeight: 100 })
      await wallet.dataLayer.saveTransaction({ tx })

      server.utxos.set(first, [makeServerUtxo(1, 700), makeServerUtxo(2, 500)])
      await wallet.processor.refresh()

      await waitFor(() => wallet.askedHistory().includes(first))
    })

    for (const format of ['bip84', 'bip44'] as const) {
      it(`asks for the history on each pull until it has the transaction of a ${format} coin`, async function () {
        const wallet = await makeWallet({ cooldownMs: 0, format })
        const first = receiveAddress(wallet.walletTools, format, 0)
        await wallet.sync()
        const readTx = async (): Promise<TransactionData | undefined> => {
          const txId = makeTxid(1)
          const [tx] = await wallet.dataLayer.fetchTransactions({ txId })
          return tx
        }
        const historyCount = (): number =>
          wallet.askedHistory().filter(address => address === first).length
        server.utxos.set(first, [makeServerUtxo(1, 1000)])
        server.txs.set(makeTxid(1), makeServerTx(1))

        // The server that answers has not indexed the transaction yet:
        for (let i = 0; i < 2; i++) {
          wallet.clearRequests()
          await wallet.processor.refresh()
          await delay(200)
          expect(historyCount()).to.equal(1)
          expect(await readTx()).to.equal(undefined)
        }

        server.history.set(first, [makeServerTx(1)])
        wallet.clearRequests()
        await wallet.processor.refresh()
        await delay(200)
        expect(historyCount()).to.equal(1)
        expect((await readTx())?.txid).to.equal(makeTxid(1))

        wallet.clearRequests()
        await wallet.processor.refresh()
        await delay(200)
        expect(methods()).to.deep.equal(['getAccountUtxo'])
        expect(wallet.ratios).to.deep.equal([])
      })
    }

    it('stores nothing when it cannot look for the transactions', async function () {
      const wallet = await makeWallet({ deadlineMs: 300 })
      await wallet.sync()
      const [first] = wallet.addresses()
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      const { fetchTransactions } = wallet.dataLayer
      let isFailing = true
      wallet.dataLayer.fetchTransactions = async args => {
        if (isFailing && args.txIds?.includes(makeTxid(1)) === true) {
          throw new Error('Disk read failed')
        }
        return await fetchTransactions(args)
      }

      const rejections = await collectRejections(async () => {
        await wallet.processor.refresh()
      })
      expect(rejections).to.have.lengthOf(1)
      expect(await readUtxo(wallet, 1)).to.equal(undefined)

      // The next pull asks about this address again:
      isFailing = false
      await wallet.processor.refresh()
      expect((await readUtxo(wallet, 1))?.value).to.equal('1000')
      await waitFor(() => wallet.askedHistory().includes(first))
    })

    it('asks for no history once the engine has stopped', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      const { saveAddress } = wallet.dataLayer
      let release: (() => void) | undefined
      wallet.dataLayer.saveAddress = async address => {
        await saveAddress(address)
        if (release == null && address.scriptPubkey === script) {
          await new Promise<void>(resolve => {
            release = resolve
          })
        }
      }

      const promise = wallet.processor.refresh()
      await waitFor(() => release != null)
      await wallet.processor.stop()
      release?.()
      await promise

      // It still finishes what it was saving:
      await waitFor(() => wallet.events.length > 0)
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: script, balance: '1000' }]
      ])
      expect(wallet.askedHistory()).to.not.include(first)
    })

    it('does nothing during the initial sync or after stop', async function () {
      const wallet = await makeWallet()
      await wallet.processor.refresh()
      server.replyDelayMs = 50
      await wallet.processor.start()
      await wallet.processor.refresh()
      expect(wallet.refreshLogs()).to.deep.equal([])

      await waitFor(() => wallet.ratios.includes(1))
      await wallet.processor.stop()
      await wallet.processor.refresh()
      expect(wallet.refreshLogs()).to.deep.equal([])
    })

    it('shares a running refresh and then waits for the cooldown', async function () {
      const wallet = await makeWallet()
      await wallet.sync()

      await Promise.all([
        wallet.processor.refresh(),
        wallet.processor.refresh()
      ])
      await wallet.processor.refresh()

      expect(wallet.asked()).to.have.lengthOf(wallet.addresses().length)
      expect(wallet.events).to.have.lengthOf(1)
      expect(wallet.refreshLogs()).to.have.lengthOf(1)
    })

    it('reports a send at once and keeps its balance in the final event', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses()
      const firstScript = wallet.scriptOf(first)
      server.held.add(second)

      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      const promise = wallet.processor.refresh()
      await waitFor(() => wallet.counts.utxoSaves > 0)
      // The refresh holds the first address's new balance back:
      expect(wallet.events).to.deep.equal([])

      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: firstScript, balance: '0' }]
      ])

      server.release()
      await promise
      expect(wallet.events).to.have.lengthOf(2)
      expect(balancesOf(wallet.events[1])[firstScript]).to.equal('0')
    })

    it('reports what it has at the deadline, and a late reply by itself', async function () {
      const wallet = await makeWallet({ cooldownMs: 0, deadlineMs: 300 })
      await wallet.sync()
      const addresses = wallet.addresses()
      const last = addresses[addresses.length - 1]
      const lastScript = wallet.scriptOf(last)
      server.held.add(last)
      server.utxos.set(last, [makeServerUtxo(1, 1000)])

      await wallet.processor.refresh()
      expect(wallet.events).to.have.lengthOf(1)
      expect(wallet.events[0]).to.have.lengthOf(addresses.length - 1)
      expect(balancesOf(wallet.events[0])).to.not.have.property(lastScript)
      expect(wallet.refreshLogs()[0]).to.match(
        /4 addresses, 1 not reached, 0 not applied$/
      )

      // The next one starts with the address this one did not reach:
      wallet.clearRequests()
      await wallet.processor.refresh()
      expect(wallet.asked()[0]).to.equal(last)

      wallet.clearRequests()
      server.release()
      await waitFor(() => wallet.events.length > 0)
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: lastScript, balance: '1000' }]
      ])
      await waitFor(() => wallet.askedHistory().includes(last))
    })

    it('settles without an event when the engine stops', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      server.held.add(first)

      const promise = wallet.processor.refresh()
      await waitFor(() => wallet.asked().length === 4)
      await wallet.processor.stop()
      await promise

      expect(wallet.events).to.deep.equal([])
      expect(wallet.refreshLogs()).to.have.lengthOf(1)
    })

    it('asks again when a query fails while it runs', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const addresses = wallet.addresses()

      for (const address of addresses) server.failures.set(address, 2)
      await wallet.processor.refresh()

      expect(wallet.asked()).to.have.lengthOf(3 * addresses.length)
      expect(wallet.events[0]).to.have.lengthOf(addresses.length)
      expect(wallet.refreshLogs()[0]).to.match(
        /4 addresses, 0 not reached, 0 not applied$/
      )
    })

    it('gives up on a failing server, and asks again once it recovers', async function () {
      // The production deadline and cooldown:
      const wallet = await makeWallet({ gapLimit: 25 })
      await wallet.sync()
      const addresses = wallet.addresses()
      expect(addresses).to.have.lengthOf(50)
      server.replyDelayMs = 50

      server.isFailing = true
      const startTime = Date.now()
      await wallet.processor.refresh()
      expect(Date.now() - startTime).to.be.lessThan(10000)
      expect(wallet.asked()).to.have.members([
        ...addresses,
        ...addresses,
        ...addresses
      ])
      expect(wallet.events).to.deep.equal([])
      expect(wallet.refreshLogs()[0]).to.match(
        /50 addresses, 50 not reached, 0 not applied$/
      )

      // Nothing keeps asking after it:
      await delay(200)
      expect(wallet.asked()).to.have.lengthOf(150)

      server.isFailing = false
      wallet.clearRequests()
      await wallet.processor.refresh()
      expect(wallet.asked()).to.have.members(addresses)
      expect(wallet.events).to.have.lengthOf(1)
      expect(wallet.events[0]).to.have.lengthOf(50)
      expect(wallet.refreshLogs()[1]).to.match(
        /50 addresses, 0 not reached, 0 not applied$/
      )

      // Every address has its reply now:
      wallet.clearRequests()
      await wallet.processor.refresh()
      expect(wallet.asked()).to.deep.equal([])
      expect(wallet.refreshLogs()).to.have.lengthOf(2)
    })

    it('asks only about the unreached addresses during the cooldown', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const addresses = wallet.addresses()
      const [first] = addresses
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.failures.set(first, 3)

      await wallet.processor.refresh()
      expect(wallet.events[0]).to.have.lengthOf(addresses.length - 1)
      expect(wallet.refreshLogs()[0]).to.match(
        /4 addresses, 1 not reached, 0 not applied$/
      )

      wallet.clearRequests()
      await wallet.processor.refresh()
      expect(
        wallet.asked().filter(key => addresses.includes(key))
      ).to.deep.equal([first])
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: wallet.scriptOf(first), balance: '1000' }]
      ])
      expect(wallet.refreshLogs()[1]).to.match(
        /1 addresses, 0 not reached, 0 not applied$/
      )
    })

    it('loses one reply to a failed transaction read', async function () {
      const wallet = await makeWallet({ deadlineMs: 300 })
      await wallet.sync()
      const addresses = wallet.addresses()
      const { fetchTransactions } = wallet.dataLayer
      let isFailing = true
      wallet.dataLayer.fetchTransactions = async args => {
        if (isFailing && args.options?.startDate != null) {
          isFailing = false
          throw new Error('Disk read failed')
        }
        return await fetchTransactions(args)
      }

      const rejections = await collectRejections(async () => {
        await wallet.processor.refresh()
      })
      expect(rejections).to.have.lengthOf(1)
      expect(wallet.events[0]).to.have.lengthOf(addresses.length - 1)
      expect(wallet.refreshLogs()[0]).to.match(
        /4 addresses, 1 not reached, 0 not applied$/
      )

      // A payment to the address without a reply still arrives:
      const reached = balancesOf(wallet.events[0])
      const [missed] = addresses.filter(
        address => reached[wallet.scriptOf(address)] == null
      )
      wallet.clearRequests()
      server.utxos.set(missed, [makeServerUtxo(1, 1000)])
      server.notify(missed, makeServerTx(1))
      await waitFor(() => wallet.events.length > 0)
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: wallet.scriptOf(missed), balance: '1000' }]
      ])
    })

    it('asks every address again after a restart', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      await wallet.processor.refresh()

      await wallet.processor.stop()
      wallet.clearRequests()
      await wallet.processor.start()
      await waitFor(() => wallet.asked().length === 4)
      await delay(100)
      wallet.clearRequests()
      await wallet.processor.refresh()

      expect(wallet.asked()).to.have.members(wallet.addresses())
    })

    it('leaves a query alone that a notification queued', async function () {
      // As many addresses as a socket has requests at once, so that the
      // notification's query has to wait for a reply:
      const wallet = await makeWallet({ gapLimit: 25 })
      await wallet.sync()
      const addresses = wallet.addresses()
      for (const address of addresses) server.held.add(address)
      const promise = wallet.processor.refresh()
      await waitFor(() => wallet.asked().length === addresses.length)

      // The first reply fails, and so do all the attempts of a refresh:
      const [first] = wallet.asked()
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.failures.set(first, 4)
      server.notify(first, makeServerTx(1))
      await delay(50)
      expect(wallet.asked()).to.have.lengthOf(addresses.length)
      server.release()
      await promise

      const script = wallet.scriptOf(first)
      await waitFor(() =>
        wallet.events.some(changes => balancesOf(changes)[script] === '1000')
      )
    })

    it('asks nothing during the cooldown after a late reply', async function () {
      const wallet = await makeWallet({ deadlineMs: 300 })
      await wallet.sync()
      const [first] = wallet.addresses()
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.held.add(first)
      await wallet.processor.refresh()
      expect(wallet.refreshLogs()[0]).to.match(
        /4 addresses, 1 not reached, 0 not applied$/
      )

      wallet.clearRequests()
      server.release()
      await waitFor(() => wallet.events.length > 0)
      await wallet.processor.refresh()

      expect(wallet.asked()).to.not.include(first)
      expect(wallet.refreshLogs()).to.have.lengthOf(1)
    })

    it('asks another server when one fails', async function () {
      const otherServer = await makeFakeBlockbook()
      try {
        const wallet = await makeWallet({
          gapLimit: 25,
          otherServers: [otherServer]
        })
        await wallet.sync()
        const isWatched = ({ requests }: FakeBlockbook): boolean =>
          requests.some(({ method }) => method === 'subscribeAddresses')
        await waitFor(() => isWatched(otherServer))
        otherServer.requests.length = 0

        // The one that fails is also the faster one:
        server.isFailing = true
        otherServer.replyDelayMs = 50
        await wallet.processor.refresh()

        expect(wallet.refreshLogs()[0]).to.match(
          /50 addresses, 0 not reached, 0 not applied$/
        )
        expect(wallet.asked().length).to.be.at.most(50)
      } finally {
        for (const processor of processors.splice(0)) await processor.stop()
        await otherServer.close()
      }
    })

    it('goes on after a lost connection', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const addresses = wallet.addresses()
      for (const address of addresses) server.held.add(address)

      const promise = wallet.processor.refresh()
      await waitFor(() => wallet.asked().length === addresses.length)
      server.held.clear()
      // The wallet connects again after 5 seconds:
      server.dropClients()
      await promise

      expect(wallet.refreshLogs()[0]).to.match(
        /4 addresses, 0 not reached, 0 not applied$/
      )
      expect(wallet.events[0]).to.have.lengthOf(addresses.length)
    })
  })

  describe('refresh queue', function () {
    const path = { format: 'bip84', changeIndex: 0 } as const

    const makeRefresher = (
      addresses: string[],
      deadlineMs: number,
      cooldownMs: number = 0,
      // Most of these tests read no transactions:
      dataLayer: DataLayer = ({} as unknown) as DataLayer
    ): {
      queue: AddressForUtxosCache
      refresher: ReturnType<typeof makeUtxoRefresher>
      events: BalanceChange[][]
    } => {
      const addressSubscribeCache: AddressSubscribeCache = {}
      for (const address of addresses) {
        addressSubscribeCache[address] = { processing: true, path }
      }
      const queue: AddressForUtxosCache = {}
      const emitter = new EngineEmitter()
      const events: BalanceChange[][] = []
      emitter.on(
        EngineEvent.ADDRESS_BALANCE_CHANGED,
        (_currencyCode: string, changes: BalanceChange[]) => {
          events.push(changes)
        }
      )
      const refresher = makeUtxoRefresher({
        addressForUtxosCache: queue,
        addressSubscribeCache,
        addressToScriptPubkey: address => `script-${address}`,
        currencyCode: 'BTC',
        dataLayer,
        emitter,
        log: testLog,
        cooldownMs,
        deadlineMs
      })
      return { queue, refresher, events }
    }

    it('keeps the entries that something else queued', async function () {
      const { queue, refresher, events } = makeRefresher(['a', 'b', 'c'], 20)
      // Queued before the refresh:
      queue.a = { processing: false, path }

      const promise = refresher.refresh()
      expect(Object.keys(queue)).to.deep.equal(['a', 'b', 'c'])
      expect(queue.a.refreshId).to.equal(undefined)
      // A notification arrives during the refresh:
      queue.b = { processing: false, path }
      await promise

      expect(Object.keys(queue)).to.deep.equal(['a', 'b'])
      // It has nothing to report:
      expect(events).to.deep.equal([])
    })

    it('starts with the addresses it did not reach before', async function () {
      const { queue, refresher, events } = makeRefresher(['a', 'b', 'c'], 20)
      const promise = refresher.refresh()
      expect(refresher.recordBalance('script-a', '1', true)).to.equal(true)
      await promise
      expect(events).to.deep.equal([
        [{ scriptPubkey: 'script-a', balance: '1' }]
      ])

      // One of the two misses arrives late:
      expect(refresher.recordBalance('script-b', '2', true)).to.equal(false)

      const next = refresher.refresh()
      expect(Object.keys(queue)).to.deep.equal(['c', 'a', 'b'])
      refresher.stop()
      await next
    })

    it('counts the failures of other tasks, but not of a past refresh', async function () {
      const { refresher } = makeRefresher(['a', 'b'], 20)
      await refresher.refresh()

      const promise = refresher.refresh()
      for (let i = 0; i < 5; i++) {
        expect(refresher.recordFailure('script-a', 0)).to.equal(false)
      }
      // The past refresh's failures left all the attempts:
      expect(refresher.recordFailure('script-a', 1)).to.equal(true)
      expect(refresher.recordFailure('script-a')).to.equal(true)
      expect(refresher.recordFailure('script-a', 1)).to.equal(false)

      // It gave up on this one, so a late reply is reported at once:
      expect(refresher.recordBalance('script-a', '1', true)).to.equal(false)
      expect(refresher.recordBalance('script-b', '1', true)).to.equal(true)
      await promise
    })

    it('reads the recent sends again for a much later reply', async function () {
      const wallet = await makeWallet()
      let readCount = 0
      const { refresher } = makeRefresher(['a'], 20, 0, {
        ...wallet.dataLayer,
        async fetchTransactions(args) {
          readCount++
          return await wallet.dataLayer.fetchTransactions(args)
        }
      })
      await refresher.getRecentSends()
      await refresher.getRecentSends()
      expect(readCount).to.equal(1)
      await delay(30)
      await refresher.getRecentSends()
      expect(readCount).to.equal(2)
    })

    describe('cooldown', function () {
      const { now } = Date
      let time = 0

      beforeEach(function () {
        time = now()
        Date.now = () => time
      })

      afterEach(function () {
        Date.now = now
      })

      const COOLDOWN_MS = 60000

      it('does not restart when only some addresses are asked', async function () {
        const { queue, refresher } = makeRefresher(['a', 'b'], 20, COOLDOWN_MS)
        const first = refresher.refresh()
        refresher.recordBalance('script-a', '1', true)
        await first

        time += 40000
        const second = refresher.refresh()
        expect(Object.keys(queue)).to.deep.equal(['b'])
        refresher.recordBalance('script-b', '1', true)
        await second
        await refresher.refresh()
        expect(queue).to.deep.equal({})

        // 60 seconds after the first refresh, and 20 after the second:
        time += 20000
        const third = refresher.refresh()
        expect(Object.keys(queue)).to.deep.equal(['a', 'b'])
        refresher.stop()
        await third
      })

      it('does not keep back an address whose reply was not applied', async function () {
        const { queue, refresher } = makeRefresher(['a', 'b'], 20, COOLDOWN_MS)
        const first = refresher.refresh()
        refresher.recordBalance('script-a', '1', true)
        refresher.recordBalance('script-b', '1', true, true)
        await first

        const second = refresher.refresh()
        expect(Object.keys(queue)).to.deep.equal(['b'])
        refresher.recordBalance('script-b', '1', true, true)
        await second

        // A notification's reply, which was applied:
        refresher.recordBalance('script-b', '2', true)

        const third = refresher.refresh()
        expect(queue).to.deep.equal({})
        await third
      })

      it('asks again after a late reply that was not applied', async function () {
        const { queue, refresher } = makeRefresher(['a', 'b'], 20, COOLDOWN_MS)
        const first = refresher.refresh()
        refresher.recordBalance('script-a', '1', true)
        await first

        // The refresh gave up on this one at its deadline:
        refresher.recordBalance('script-b', '1', true, true)

        const second = refresher.refresh()
        expect(Object.keys(queue)).to.deep.equal(['b'])
        refresher.stop()
        await second
      })

      it('asks again when only the wallet has changed the address since', async function () {
        const { queue, refresher } = makeRefresher(['a', 'b'], 20, COOLDOWN_MS)
        const first = refresher.refresh()
        refresher.recordBalance('script-a', '1', true)
        refresher.recordBalance('script-b', '1', true, true)
        await first

        // A send saved by the wallet is not a server's reply:
        refresher.recordBalance('script-b', '2', false)

        const second = refresher.refresh()
        expect(Object.keys(queue)).to.deep.equal(['b'])
        refresher.stop()
        await second
      })

      it('restarts when every address is asked again', async function () {
        const { queue, refresher } = makeRefresher(['a', 'b'], 20, COOLDOWN_MS)
        await refresher.refresh()

        time += 40000
        const second = refresher.refresh()
        expect(Object.keys(queue)).to.deep.equal(['a', 'b'])
        refresher.recordBalance('script-a', '1', true)
        refresher.recordBalance('script-b', '1', true)
        await second

        time += 20000
        await refresher.refresh()
        expect(queue).to.deep.equal({})
      })
    })
  })

  describe('large wallet', function () {
    // Writing 1,000 addresses takes most of this. A test that times out during
    // its setup goes on to use the next test's server, and fails that one too:
    this.timeout(120000)

    const ADDRESSES_PER_BRANCH = 500
    const UTXOS_PER_ADDRESS = 20

    const makeLargeWallet = async (deadlineMs?: number): Promise<TestWallet> =>
      await makeWallet({
        deadlineMs,
        // Every address is used, so the wallet derives no more:
        gapLimit: 0,
        async populate(disklet, walletTools) {
          const dataLayer = await makeDataLayer({ disklet })
          const memlet = makeMemlet(navigateDisklet(disklet, 'tables'))
          const baselets = await makeBaselets({ storage: memlet })
          let n = 1
          for (const changeIndex of [0, 1]) {
            for (let i = 0; i < ADDRESSES_PER_BRANCH; i++) {
              const path = {
                format: 'bip84',
                changeIndex,
                addressIndex: i
              } as const
              const { scriptPubkey } = walletTools.getScriptPubkey(path)
              const { address } = walletTools.scriptPubkeyToAddress({
                changePath: path,
                scriptPubkey
              })
              await dataLayer.saveAddress(
                makeAddressData({
                  scriptPubkey,
                  path,
                  used: true,
                  balance: String(1000 * UTXOS_PER_ADDRESS)
                })
              )
              // One index write per address, where saveUtxo has one per UTXO:
              const utxos: UtxoData[] = []
              for (let vout = 0; vout < UTXOS_PER_ADDRESS; vout++) {
                const id = `${makeTxid(n)}_${vout}`
                utxos.push(makeUtxo(n, scriptPubkey, { id, vout }))
              }
              // Without it, a refresh asks for the address's history:
              const tx = makeTx(n, n + 1000, [], { blockHeight: 100 })
              await baselets.tx(async tables => {
                await tables.txById.insert('', tx.txid, tx)
              })
              await baselets.utxo(async tables => {
                await tables.utxoIdsByScriptPubkey.insert(
                  '',
                  scriptPubkey,
                  utxos.map(({ id }) => id)
                )
                for (const utxo of utxos) {
                  await tables.utxoById.insert('', utxo.id, utxo)
                }
              })
              server.utxos.set(
                address,
                utxos.map(({ vout }) => makeServerUtxo(n, 1000, vout))
              )
              n++
            }
          }
          await memlet.onFlush.next().value
        }
      })

    it('refreshes 1,000 addresses with 20 UTXOs each', async function () {
      const wallet = await makeLargeWallet()
      await wallet.sync()
      expect(wallet.addresses()).to.have.lengthOf(1000)
      server.replyDelayMs = 5

      const startTime = Date.now()
      await wallet.processor.refresh()
      const duration = Date.now() - startTime

      expect(wallet.asked()).to.have.lengthOf(1000)
      expect(methods()).to.deep.equal(['getAccountUtxo'])
      expect(wallet.counts).to.deep.equal({ recentReads: 1, utxoSaves: 0 })
      expect(wallet.events).to.have.lengthOf(1)
      expect(wallet.events[0]).to.have.lengthOf(1000)
      // No balance changed:
      await delay(100)
      expect(wallet.metadataWrites()).to.equal(0)
      expect(duration).to.be.lessThan(30000)
      expect(wallet.refreshLogs()[0]).to.match(
        /1000 addresses, 0 not reached, 0 not applied$/
      )
    })

    it('asks nothing after the deadline, also when a query fails', async function () {
      const wallet = await makeLargeWallet(200)
      await wallet.sync()
      server.replyDelayMs = 50

      await wallet.processor.refresh()
      // The queries in flight now fail:
      server.isFailing = true
      const { length } = wallet.asked()
      expect(length).to.be.greaterThan(0)
      expect(length).to.be.lessThan(1000)

      // Requests already on the wire may still arrive. Several picks at once can
      // take a socket somewhat past its 50 requests:
      await delay(20)
      const { length: sent } = wallet.asked()
      expect(sent - length).to.be.at.most(100)
      await delay(300)
      expect(wallet.asked()).to.have.lengthOf(sent)

      // The replies that made it are reported:
      expect(wallet.events).to.have.lengthOf(1)
      expect(wallet.events[0].length).to.be.greaterThan(0)
      expect(wallet.events[0].length).to.be.lessThan(1000)
    })
  })

  describe('recent sends', function () {
    const script = 'script'
    const now = unixTime()

    const storeTxs = async (txs: TransactionData[]): Promise<DataLayer> => {
      const dataLayer = await makeDataLayer({ disklet: makeMemoryDisklet() })
      for (const tx of txs) await dataLayer.saveTransaction({ tx })
      return dataLayer
    }
    /** One that this device made */
    const makeSend = (
      n: number,
      spends: number,
      ageMinutes: number,
      blockHeight: number = 0
    ): TransactionData =>
      makeTx(n, spends, [script], {
        blockHeight,
        date: now - ageMinutes * 60,
        ourIns: ['0']
      })
    const makePending = (n: number, spent: boolean = false): UtxoData =>
      makeUtxo(n, script, { blockHeight: 0, spent })

    /** The rows an address has after a refresh that got this list */
    const refreshAddress = async (
      txs: TransactionData[],
      serverUtxos: UtxoData[],
      storedUtxos: UtxoData[]
    ): Promise<UtxoData[]> => {
      const dataLayer = await storeTxs(txs)
      const isContradiction = await contradictsRecentSends(
        dataLayer,
        await readRecentSends(dataLayer, now),
        serverUtxos,
        storedUtxos
      )
      return isContradiction ? storedUtxos : serverUtxos
    }

    it('reads no further back than the first confirmed transaction', async function () {
      const dataLayer = await storeTxs([
        makeSend(1, 0, 90, 100),
        makeSend(2, 1, 80, 100),
        makeSend(3, 2, 70),
        makeSend(4, 3, 1)
      ])
      const { txids, spentUtxoIds } = await readRecentSends(dataLayer, now)
      expect([...txids]).to.deep.equal([4, 3, 2].map(makeTxid))
      expect([...spentUtxoIds]).to.deep.equal(
        [3, 2, 1].map(n => `${makeTxid(n)}_0`)
      )
    })

    it('covers the last 10 minutes, and a clock that is ahead', async function () {
      const dataLayer = await storeTxs([
        makeSend(2, 1, 11),
        makeSend(3, 1, 9),
        makeSend(4, 1, -5),
        makeSend(5, 1, 1, 100),
        makeSend(6, 1, 1, -1)
      ])
      const { txids } = await readRecentSends(dataLayer, now)
      expect([...txids]).to.have.members([3, 4].map(makeTxid))
    })

    it('follows a list that it has nothing against', async function () {
      const stored = [makePending(2)]
      const confirmed = makeUtxo(2, script)
      const received = makeUtxo(9, script)
      const rows = await refreshAddress(
        [makeSend(2, 1, 1)],
        [confirmed, received],
        stored
      )
      expect(rows).to.deep.equal([confirmed, received])
    })

    it('follows a list with a replaced send that has confirmed', async function () {
      const txs = [makeSend(2, 1, 5, -1), makeSend(3, 1, 1)]
      const list = [makeUtxo(2, script)]
      expect(await refreshAddress(txs, list, [])).to.deep.equal(list)
      expect(await refreshAddress(txs, [makePending(2)], [])).to.deep.equal([])
    })

    // Send 2 was replaced by 4. Send 5 spent its change, and send 3 that of 5.
    // Send 5 can be recent, so that its row is read for its own sake too:
    for (const age of [5, 60, 1440]) {
      describe(`with a send of ${age} minutes ago between a replaced send and a recent one`, function () {
        const txs = [
          makeSend(2, 1, 1450, -1),
          makeSend(5, 2, age),
          makeSend(3, 5, 1),
          makeSend(4, 1, 0)
        ]
        const spentRows = [makePending(2, true), makePending(5, true)]

        it('takes the list of a server that has the replacement', async function () {
          const list = [makePending(4)]
          const stored = [...spentRows, makePending(3), makePending(4)]
          expect(await refreshAddress(txs, list, stored)).to.deep.equal(list)
        })

        it('does not take the dead change back from a lagging server', async function () {
          const rows = await refreshAddress(txs, [makePending(3)], [])
          expect(rows).to.deep.equal([])
        })
      })
    }

    // Send 11 spent coin 10, paid the wallet 300 and left 700, which send 12
    // spent. The server has seen neither:
    for (const { height, age } of [
      { height: 100, age: 12 },
      { height: 0, age: 12 },
      { height: 0, age: 5 }
    ]) {
      it(`keeps both outputs of a parent at height ${height}, ${age} minutes old`, async function () {
        const parent = makeSend(11, 10, age, height)
        const child = makeSend(12, 11, 1)
        child.inputs[0].outputIndex = 1
        const txs = [parent, child]
        const coin = makeUtxo(10, script)
        const spentCoin = { ...coin, spent: true }
        const received = makeUtxo(11, script, { value: '300' })
        const spentChange = {
          ...makeUtxo(11, script, { value: '700', spent: true }),
          id: `${makeTxid(11)}_1`,
          vout: 1
        }
        const change = makePending(12)
        // The address of coin 10, then the ones of the two outputs:
        expect(await refreshAddress(txs, [coin], [spentCoin])).to.deep.equal([
          spentCoin
        ])
        expect(await refreshAddress(txs, [], [received])).to.deep.equal([
          received
        ])
        const changeRows = [spentChange, change]
        expect(await refreshAddress(txs, [], changeRows)).to.deep.equal(
          changeRows
        )
      })
    }
  })

  describe('lagging server', function () {
    it('keeps a recent send that the server has not seen', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses()
      const [firstScript, secondScript] = [first, second].map(wallet.scriptOf)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, firstScript))
      await wallet.saveSend(makeTx(2, 1, [secondScript]))
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(wallet.counts.recentReads).to.equal(1)
      const balances = balancesOf(wallet.events[0])
      expect(balances[firstScript]).to.equal('0')
      expect(balances[secondScript]).to.equal('700')
    })

    it('takes a reply that no refresh asked for as it is', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const firstScript = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, firstScript))
      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      wallet.clearRequests()

      server.notify(first, makeServerTx(1))

      await waitFor(() => wallet.events.length > 0)
      expect(balancesOf(wallet.events[0])[firstScript]).to.equal('1000')
    })

    it('does not read an old unconfirmed transaction', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const firstScript = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, firstScript))
      const date = unixTime() - LAGGING_SERVER_SECONDS - 60
      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT], { date }))
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[firstScript]).to.equal('1000')
    })

    it('considers a send saved during the refresh', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses()
      const firstScript = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, firstScript))
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.held.add(first)
      wallet.clearRequests()

      const promise = wallet.processor.refresh()
      // Wait for the replies that read the transactions the first time:
      await waitFor(() => wallet.counts.recentReads === 1)
      await wallet.saveSend(makeTx(2, 1, [wallet.scriptOf(second)]))
      server.release()
      await promise

      expect(wallet.counts.recentReads).to.equal(2)
      const finalEvent = wallet.events[wallet.events.length - 1]
      expect(balancesOf(finalEvent)[firstScript]).to.equal('0')
      expect(balancesOf(finalEvent)[wallet.scriptOf(second)]).to.equal('700')
    })
  })

  describe('list that is not applied', function () {
    /** The server lists a coin that send 2 spent, beside a new payment */
    const makeSkippedWallet = async (): Promise<{
      wallet: TestWallet
      first: string
      script: string
    }> => {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))
      server.utxos.set(first, [makeServerUtxo(1, 1000), makeServerUtxo(7, 50)])
      wallet.clearRequests()
      await wallet.processor.refresh()
      await delay(100)
      return { wallet, first, script }
    }

    it('counts as the reply, and changes nothing', async function () {
      const { wallet, first, script } = await makeSkippedWallet()
      expect(wallet.refreshLogs()[0]).to.match(/ 0 not reached, 1 not applied$/)
      expect(wallet.notAppliedLogs()).to.have.lengthOf(1)
      expect(balancesOf(wallet.events[0])[script]).to.equal('0')
      expect(wallet.counts.utxoSaves).to.equal(0)
      expect(wallet.askedHistory()).to.not.include(first)
    })

    it('is asked for again during the cooldown', async function () {
      const { wallet, first, script } = await makeSkippedWallet()
      server.utxos.set(first, [makeServerUtxo(7, 50)])
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(wallet.asked()).to.deep.equal([first])
      expect(balancesOf(wallet.events[0])[script]).to.equal('50')
    })

    it('is judged by the sends of its own time', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      const send = makeTx(2, 1, [script])
      await wallet.saveSend(send)
      wallet.clearRequests()
      await wallet.processor.refresh()
      expect(balancesOf(wallet.events[0])[script]).to.equal('700')

      // The send confirms, and another device spends its change:
      await wallet.dataLayer.saveTransaction({
        tx: { ...send, blockHeight: 100 }
      })
      wallet.clearRequests()
      await wallet.processor.refresh()

      expect(wallet.asked()).to.deep.equal([first])
      expect(balancesOf(wallet.events[0])[script]).to.equal('0')
    })

    it('is replaced on the next start, as every address is asked', async function () {
      const { wallet, first, script } = await makeSkippedWallet()
      const storedUtxos = await wallet.dataLayer.fetchUtxos({
        scriptPubkey: script
      })
      expect(storedUtxos).to.deep.equal([])
      await wallet.processor.stop()
      const others = wallet.addresses().filter(address => address !== first)
      server.utxos.set(first, [makeServerUtxo(7, 50)])
      for (const [i, address] of others.entries()) {
        server.utxos.set(address, [makeServerUtxo(20 + i, 60)])
      }
      const known = wallet.addresses()
      wallet.clearRequests()

      await wallet.processor.start()
      await waitFor(() => wallet.ratios.includes(1))

      const values: string[] = []
      for (const address of known) {
        const utxos = await wallet.dataLayer.fetchUtxos({
          scriptPubkey: wallet.scriptOf(address)
        })
        values.push(utxos.map(utxo => utxo?.value).join())
      }
      expect(values).to.deep.equal(
        known.map(key => (key === first ? '50' : '60'))
      )
    })
  })

  describe('own unconfirmed send', function () {
    it('causes no history query for the coin it spent', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, script))
      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))
      // The coin's own transaction is not stored:
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      wallet.clearRequests()

      await wallet.processor.refresh()
      await delay(200)

      expect((await readUtxo(wallet, 1))?.spent).to.equal(true)
      expect(wallet.askedHistory()).to.not.include(first)
    })

    it('counts its change once when the server lists it too', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, script))
      await wallet.saveSend(makeTx(2, 1, [script]))
      server.utxos.set(first, [makeUnconfirmedServerUtxo(2, 700)])
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[script]).to.equal('700')
      expect((await readUtxo(wallet, 2))?.spent).to.equal(false)
    })

    it('loses spent change that a lagging notification brought back', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      await wallet.saveSend(makeTx(2, 1, [script]))
      await wallet.saveSend(makeTx(3, 2, [FOREIGN_SCRIPT]))
      wallet.clearRequests()
      server.utxos.set(first, [makeUnconfirmedServerUtxo(2, 700)])
      server.notify(first, makeServerTx(2))
      await waitFor(() => wallet.events.length > 0)
      expect(balancesOf(wallet.events[0])[script]).to.equal('700')
      wallet.clearRequests()

      server.utxos.set(first, [])
      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[script]).to.equal('0')
      expect(await readUtxo(wallet, 2)).to.equal(undefined)
    })

    it('is known by any one input that pays from the wallet', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses().map(wallet.scriptOf)
      // The wallet no longer holds the coins it spent:
      const tx = makeTx(2, 8, [first])
      tx.inputs.push({
        ...tx.inputs[0],
        n: 1,
        scriptPubkey: second,
        txId: makeTxid(9)
      })
      await wallet.saveHistoryTx(tx)
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[first]).to.equal('700')
    })

    it('is known when it sweeps a private key', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses().map(wallet.scriptOf)
      // None of its inputs are the wallet's:
      await wallet.saveSend(makeTx(2, 1, [first]))
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[first]).to.equal('700')
    })

    it('is gone once the send it descends from was replaced', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses()
      const script = wallet.scriptOf(second)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, wallet.scriptOf(first)))
      const date = unixTime() - 24 * 3600
      const replaced = makeTx(2, 1, [script], { date })
      await wallet.saveSend(replaced)
      await wallet.saveSend(makeTx(5, 2, [script], { date: unixTime() - 3600 }))
      await wallet.saveSend(makeTx(3, 5, [script]))
      await wallet.dataLayer.saveTransaction({
        tx: { ...replaced, blockHeight: -1 }
      })
      await wallet.saveSend(makeTx(4, 1, [script]))
      server.utxos.set(second, [makeUnconfirmedServerUtxo(4, 700)])
      wallet.clearRequests()

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[script]).to.equal('700')
      expect(await readUtxo(wallet, 3)).to.equal(undefined)
      expect(wallet.counts.recentReads).to.equal(1)
    })

    describe('from another device', function () {
      /** A notification told the wallet about its own send 2, with change */
      const makeSharedWallet = async (
        age: number = 60
      ): Promise<{
        wallet: TestWallet
        first: string
        balance: () => string
      }> => {
        const wallet = await makeWallet({ cooldownMs: 0 })
        await wallet.sync()
        const [first, second] = wallet.addresses()
        const script = wallet.scriptOf(first)
        server.utxos.set(first, [makeUnconfirmedServerUtxo(2, 1000)])
        server.history.set(first, [
          makeServerPayment(2, 1, script, second, unixTime() - age)
        ])
        server.notify(first, makeServerTx(2))
        await waitFor(() => wallet.events.length > 0)
        await delay(200)
        wallet.clearRequests()
        return {
          wallet,
          first,
          balance: () => balancesOf(wallet.events[0])[script]
        }
      }

      it('keeps the change on a server that has not seen it', async function () {
        const { wallet, first, balance } = await makeSharedWallet()
        server.utxos.set(first, [])

        await wallet.processor.refresh()

        expect(balance()).to.equal('1000')
      })

      // Both are stored as pending, and nothing says which one is live:
      for (const { age, isKept } of [
        { age: 60, isKept: true },
        { age: 700, isKept: false }
      ]) {
        const result = isKept ? 'keeps' : 'drops'
        it(`${result} a replaced one that is ${age} seconds old`, async function () {
          const { wallet, first, balance } = await makeSharedWallet(age)
          server.utxos.set(first, [makeUnconfirmedServerUtxo(3, 900)])

          await wallet.processor.refresh()

          expect(balance()).to.equal(isKept ? '1000' : '900')
          expect((await readUtxo(wallet, 2)) != null).to.equal(isKept)
        })
      }
    })
  })

  describe('received payment', function () {
    /** A wallet that a notification told about unconfirmed payment 2 */
    const makePaidWallet = async (): Promise<{
      wallet: TestWallet
      first: string
      script: string
    }> => {
      const wallet = await makeWallet({ cooldownMs: 0, deadlineMs: 300 })
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      server.utxos.set(first, [makeUnconfirmedServerUtxo(2, 1000)])
      server.history.set(first, [makeServerPayment(2, 1, script)])
      server.notify(first, makeServerTx(2))
      await waitFor(() => wallet.events.length > 0)
      await delay(200)
      expect(balancesOf(wallet.events[0])[script]).to.equal('1000')
      wallet.clearRequests()
      return { wallet, first, script }
    }

    it('is counted once after its sender replaced it', async function () {
      const { wallet, first, script } = await makePaidWallet()
      server.utxos.set(first, [makeUnconfirmedServerUtxo(3, 1000)])

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[script]).to.equal('1000')
      expect(await readUtxo(wallet, 2)).to.equal(undefined)
    })

    it('is counted once when the refresh did not reach its address', async function () {
      const { wallet, first, script } = await makePaidWallet()
      server.failures.set(first, 3)
      await wallet.processor.refresh()
      expect(wallet.refreshLogs()[0]).to.match(/ 1 not reached, 0 not applied$/)
      wallet.clearRequests()

      server.utxos.set(first, [makeUnconfirmedServerUtxo(3, 1000)])
      server.notify(first, makeServerTx(3))
      await waitFor(() => wallet.asked().includes(first))
      await delay(200)

      const address = await wallet.dataLayer.fetchAddress(script)
      expect(address?.balance).to.equal('1000')
      expect(await readUtxo(wallet, 2)).to.equal(undefined)
    })

    it('is removed once another device has spent it', async function () {
      const { wallet, first, script } = await makePaidWallet()
      server.utxos.set(first, [])

      await wallet.processor.refresh()

      expect(balancesOf(wallet.events[0])[script]).to.equal('0')
    })
  })

  describe('replies to other queries', function () {
    it("takes a notification's lagging reply that ends the wait as it is", async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, script))
      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))
      server.held.add(first)
      server.notify(first, makeServerTx(2))
      await waitFor(() => wallet.asked().includes(first))
      wallet.clearRequests()
      const promise = wallet.processor.refresh()
      await waitFor(() => wallet.asked().includes(first))

      // The notification's reply comes from a server that lags behind:
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.release(1)
      await promise

      // The same as without a pull:
      expect(balancesOf(wallet.events[0])[script]).to.equal('1000')
      expect((await readUtxo(wallet, 1))?.spent).to.equal(false)
      expect(wallet.notAppliedLogs()).to.deep.equal([])
    })

    for (const pull of ['no', 'a failed', 'a waiting'] as const) {
      it(`takes every notification's list as it is, with ${pull} pull`, async function () {
        const wallet = await makeWallet({
          cooldownMs: 0,
          // Leaves the notification time to arrive before the pull asks:
          wakeUpMs: pull === 'a waiting' ? 0 : WAKE_UP_MS
        })
        await wallet.sync()
        const [first] = wallet.addresses()
        const script = wallet.scriptOf(first)
        // Send 3 replaced send 2:
        const replaced = makeTx(2, 1, [script])
        await wallet.saveSend(replaced)
        await wallet.dataLayer.saveTransaction({
          tx: { ...replaced, blockHeight: -1 }
        })
        await wallet.saveSend(makeTx(3, 1, [script]))
        const coins = [
          makeServerUtxo(1, 1000),
          makeUnconfirmedServerUtxo(2, 700),
          makeUnconfirmedServerUtxo(3, 700),
          makeServerUtxo(9, 50)
        ]

        // Every list that the four coins can make:
        for (let bits = 0; bits < 2 ** coins.length; bits++) {
          const list = coins.filter((_, i) => (bits & (1 << i)) !== 0)
          if (pull === 'a failed') {
            server.failures.set(first, 3)
            await wallet.processor.refresh()
          }
          server.utxos.set(first, list)
          const promise =
            pull === 'a waiting' ? wallet.processor.refresh() : undefined
          server.notify(first, makeServerTx(2))

          const byName = (a: string, b: string): number => a.localeCompare(b)
          const expected = list.map(({ txid }) => txid).sort(byName)
          let stored: string[] | undefined
          const giveUpTime = Date.now() + 5000
          while (
            stored?.join() !== expected.join() &&
            Date.now() < giveUpTime
          ) {
            await delay(5)
            const utxos = await wallet.dataLayer.fetchUtxos({
              scriptPubkey: script
            })
            stored = utxos
              .map(utxo => (utxo?.spent === false ? utxo.txid : 'spent'))
              .sort(byName)
          }
          expect(stored).to.deep.equal(expected)
          await promise
        }
      })
    }

    for (const isSettled of [false, true]) {
      const when = isSettled ? 'after' : 'during'
      it(`does not take a refresh's lagging second reply ${when} the refresh`, async function () {
        const wallet = await makeWallet({ deadlineMs: isSettled ? 300 : 30000 })
        await wallet.sync()
        const [first] = wallet.addresses()
        const script = wallet.scriptOf(first)
        await wallet.dataLayer.saveUtxo(makeUtxo(1, script))
        await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))

        // The notification's query is in flight when the user pulls:
        server.held.add(first)
        server.notify(first, makeServerTx(2))
        await waitFor(() => wallet.asked().includes(first))
        wallet.clearRequests()
        const promise = wallet.processor.refresh()
        await waitFor(() => wallet.asked().includes(first))
        if (isSettled) await promise

        // The first reply is up to date:
        server.release(1)
        await delay(200)
        expect(await readUtxo(wallet, 1)).to.equal(undefined)
        // The second reply comes from a server that lags behind:
        server.utxos.set(first, [makeServerUtxo(1, 1000)])
        server.release()
        await promise
        await delay(300)

        expect(await readUtxo(wallet, 1)).to.equal(undefined)
        const address = await wallet.dataLayer.fetchAddress(script)
        expect(address?.balance ?? '0').to.equal('0')
      })
    }
  })

  describe('replaced send', function () {
    /** Saves a send of a day ago and the one that replaces it now */
    const makeReplacedWallet = async (): Promise<{
      wallet: TestWallet
      change: string
      balance: () => Promise<string | undefined>
    }> => {
      const wallet = await makeWallet({ cooldownMs: 0 })
      await wallet.sync()
      const [first, change] = wallet.addresses()
      const script = wallet.scriptOf(change)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, wallet.scriptOf(first)))
      const date = unixTime() - 24 * 3600
      const replaced = makeTx(2, 1, [script], { date })
      await wallet.saveSend(replaced)
      await wallet.dataLayer.saveTransaction({
        tx: { ...replaced, blockHeight: -1 }
      })
      await wallet.saveSend(makeTx(3, 1, [script]))
      wallet.clearRequests()
      return {
        wallet,
        change,
        async balance() {
          return (await wallet.dataLayer.fetchAddress(script))?.balance
        }
      }
    }

    it('counts the change once from the first server that has the replacement', async function () {
      const { wallet, change, balance } = await makeReplacedWallet()
      // Saving a replacement leaves the replaced send's change in place:
      expect(await balance()).to.equal('1400')
      server.utxos.set(change, [makeUnconfirmedServerUtxo(2, 700)])
      await wallet.processor.refresh()
      expect(await balance()).to.equal('1400')

      server.utxos.set(change, [makeUnconfirmedServerUtxo(3, 700)])
      await wallet.processor.refresh()
      expect(await balance()).to.equal('700')
      expect(await readUtxo(wallet, 2)).to.equal(undefined)

      // Then one without it cannot bring the old change back:
      server.utxos.set(change, [makeUnconfirmedServerUtxo(2, 700)])
      await wallet.processor.refresh()
      expect(await balance()).to.equal('700')
      expect(await readUtxo(wallet, 2)).to.equal(undefined)
    })

    it('frees a coin that the replacement leaves out, whatever that pays', async function () {
      const wallet = await makeWallet({ cooldownMs: 0 })
      await wallet.sync()
      const [first, change] = wallet.addresses()
      const script = wallet.scriptOf(change)
      for (const n of [1, 5, 6]) {
        await wallet.dataLayer.saveUtxo(makeUtxo(n, wallet.scriptOf(first)))
      }
      // The replacement spends coins 1 and 6, and pays less in total:
      const replaced = makeTx(2, 1, [script], { fees: '750' })
      replaced.inputs.push({ ...replaced.inputs[0], n: 1, txId: makeTxid(5) })
      await wallet.saveSend(replaced)
      await wallet.dataLayer.saveTransaction({
        tx: { ...replaced, blockHeight: -1 }
      })
      const replacement = makeTx(3, 1, [script], { fees: '420' })
      replacement.inputs.push({
        ...replacement.inputs[0],
        n: 1,
        txId: makeTxid(6)
      })
      await wallet.saveSend(replacement)

      const refreshBalances = async (): Promise<Array<string | undefined>> => {
        wallet.clearRequests()
        await wallet.processor.refresh()
        const balances = balancesOf(wallet.events[0])
        return [first, change].map(
          address => balances[wallet.scriptOf(address)]
        )
      }

      // A server without the replacement gives no coin back:
      server.utxos.set(first, [makeServerUtxo(6, 1000)])
      server.utxos.set(change, [makeUnconfirmedServerUtxo(2, 700)])
      expect(await refreshBalances()).to.deep.equal(['0', '1400'])

      server.utxos.set(first, [makeServerUtxo(5, 1000)])
      server.utxos.set(change, [makeUnconfirmedServerUtxo(3, 700)])
      expect(await refreshBalances()).to.deep.equal(['1000', '700'])
    })

    for (const isReached of [true, false]) {
      const when = isReached
        ? 'before the pull asks'
        : 'after a pull that did not reach its address'
      it(`takes the list of a notification ${when}`, async function () {
        const { wallet, change, balance } = await makeReplacedWallet()
        if (!isReached) {
          server.failures.set(change, 3)
          await wallet.processor.refresh()
          expect(wallet.refreshLogs()[0]).to.match(/ 1 not reached, /)
        }
        // The replaced send was mined after all, and there is a new payment:
        server.utxos.set(change, [
          makeServerUtxo(2, 700),
          makeServerUtxo(9, 50)
        ])
        const promise = isReached ? wallet.processor.refresh() : undefined
        server.notify(change, makeServerTx(2))
        await promise
        await delay(300)

        expect(await balance()).to.equal('750')
      })
    }

    it('leaves one that was mined after all to the notification', async function () {
      const { wallet, change, balance } = await makeReplacedWallet()
      server.utxos.set(change, [makeServerUtxo(2, 700)])

      // The list lacks the replacement's change, which is still pending here:
      await wallet.processor.refresh()
      expect(await balance()).to.equal('1400')

      wallet.clearRequests()
      server.notify(change, makeServerTx(2))
      await waitFor(() => wallet.events.length > 0)
      expect(await balance()).to.equal('700')
      expect((await readUtxo(wallet, 2))?.blockHeight).to.equal(100)
    })
  })

  describe('saving a send', function () {
    it('counts two sends saved at once to the same address', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const script = wallet.scriptOf(wallet.addresses()[0])
      // Leaves time for the second send to read the rows the first replaces:
      const { fetchUtxos } = wallet.dataLayer
      wallet.dataLayer.fetchUtxos = async args => {
        const utxos = await fetchUtxos(args)
        await delay(20)
        return utxos
      }

      await Promise.all([
        wallet.saveSend(makeTx(2, 1, [script])),
        wallet.saveSend(makeTx(4, 3, [script]))
      ])

      const address = await wallet.dataLayer.fetchAddress(script)
      expect(address?.balance).to.equal('1400')
      const lastEvent = wallet.events[wallet.events.length - 1]
      expect(balancesOf(lastEvent)[script]).to.equal('1400')
    })

    it('goes on after a failed read', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const script = wallet.scriptOf(wallet.addresses()[0])
      const { fetchUtxos } = wallet.dataLayer
      let isFailing = true
      wallet.dataLayer.fetchUtxos = async args => {
        if (isFailing && args.scriptPubkey != null) {
          isFailing = false
          throw new Error('Disk read failed')
        }
        return await fetchUtxos(args)
      }

      let caught: unknown
      await wallet.saveSend(makeTx(2, 1, [script])).catch((error: unknown) => {
        caught = error
      })
      expect(String(caught)).to.equal('Error: Disk read failed')
      await wallet.saveSend(makeTx(4, 3, [script]))
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: script, balance: '700' }]
      ])
    })

    it('stores a spent UTXO as spent', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const script = wallet.scriptOf(wallet.addresses()[0])
      await wallet.dataLayer.saveUtxo(makeUtxo(1, script))

      await wallet.saveSend(makeTx(2, 1, [FOREIGN_SCRIPT]))

      expect((await readUtxo(wallet, 1))?.spent).to.equal(true)
    })

    it('stays spent when its own transaction confirms meanwhile', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const { dataLayer } = wallet
      const script = wallet.scriptOf(wallet.addresses()[0])
      const tx = makeTx(2, 1, [script])
      await wallet.saveSend(tx)
      // Leaves time for a send between the confirmation's read and its write:
      const { fetchUtxos } = dataLayer
      let isRead = false
      dataLayer.fetchUtxos = async args => {
        const utxos = await fetchUtxos(args)
        if (!isRead && args.utxoIds?.[0] === `${makeTxid(2)}_0`) {
          isRead = true
          const copies = utxos.map(utxo =>
            utxo == null ? undefined : { ...utxo }
          )
          await delay(50)
          return copies
        }
        return utxos
      }

      confirmTx(wallet, tx)
      await waitFor(() => isRead)
      await wallet.saveSend(makeTx(3, 2, [FOREIGN_SCRIPT]))
      await delay(100)

      expect((await readUtxo(wallet, 2))?.spent).to.equal(true)
    })

    it('settles the UTXOs of a send that confirms', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first, second] = wallet.addresses().map(wallet.scriptOf)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, first))
      const tx = makeTx(2, 1, [second])
      await wallet.saveSend(tx)
      expect((await readUtxo(wallet, 1))?.spent).to.equal(true)

      confirmTx(wallet, tx)
      await waitFor(() => wasAskedFor(tx.txid))
      await delay(100)

      expect(await readUtxo(wallet, 1)).to.equal(undefined)
      expect((await readUtxo(wallet, 2))?.blockHeight).to.equal(1001)
    })

    it('goes on after a failed read of a confirmed send', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const { dataLayer } = wallet
      const script = wallet.scriptOf(wallet.addresses()[0])
      const tx = makeTx(2, 1, [script])
      await wallet.saveSend(tx)
      const { fetchUtxos } = dataLayer
      let hasFailed = false
      dataLayer.fetchUtxos = async args => {
        if (!hasFailed && args.utxoIds?.[0] === `${makeTxid(2)}_0`) {
          hasFailed = true
          throw new Error('Disk read failed')
        }
        return await fetchUtxos(args)
      }

      confirmTx(wallet, tx)
      await waitFor(() => hasFailed)
      await wallet.saveSend(makeTx(4, 3, [script]))

      const lastEvent = wallet.events[wallet.events.length - 1]
      expect(balancesOf(lastEvent)[script]).to.equal('1400')
    })

    it('saves the address before it reports the balance', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const { dataLayer, events } = wallet
      const script = wallet.scriptOf(wallet.addresses()[0])
      const { saveAddress } = dataLayer
      const eventsAtSave: number[] = []
      dataLayer.saveAddress = async args => {
        await saveAddress(args)
        eventsAtSave.push(events.length)
      }

      await wallet.saveSend(makeTx(2, 1, [script]))

      expect(eventsAtSave[0]).to.equal(0)
      expect(events).to.deep.equal([[{ scriptPubkey: script, balance: '700' }]])
    })
  })

  describe('stored UTXOs', function () {
    it('updates the height of a UTXO that has confirmed', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      await wallet.dataLayer.saveUtxo(makeUtxo(1, script, { blockHeight: 0 }))
      server.utxos.set(first, [makeServerUtxo(1, 1000)])

      await wallet.processor.refresh()

      expect((await readUtxo(wallet, 1))?.blockHeight).to.equal(100)
    })
  })

  describe('stale stored balance', function () {
    /**
     * Another device's spend of the wallet's only coin confirms. That removes
     * the UTXO, and leaves the balance on the address.
     */
    const makeStaleWallet = async (): Promise<{
      wallet: TestWallet
      first: string
      script: string
    }> => {
      const wallet = await makeWallet()
      const first = receiveAddress(wallet.walletTools, 'bip84', 0)
      const script = wallet.scriptOf(first)
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      await wallet.sync()
      const tx = makeTx(2, 1, [FOREIGN_SCRIPT])
      await wallet.dataLayer.saveTransaction({ tx })
      confirmTx(wallet, tx)
      await waitFor(() => wasAskedFor(tx.txid))
      await delay(100)
      expect(await readUtxo(wallet, 1)).to.equal(undefined)
      const address = await wallet.dataLayer.fetchAddress(script)
      expect(address?.balance).to.equal('1000')
      server.utxos.set(first, [])
      wallet.clearRequests()
      return { wallet, first, script }
    }

    it('stays corrected after a restart', async function () {
      const { wallet, script } = await makeStaleWallet()

      await wallet.processor.refresh()
      expect(balancesOf(wallet.events[0])[script]).to.equal('0')

      await wallet.processor.stop()
      wallet.clearRequests()
      await wallet.processor.start()
      expect(balancesOf(wallet.events[0])[script]).to.equal('0')
    })

    it('is corrected by a reply that no refresh asked for', async function () {
      const { wallet, first, script } = await makeStaleWallet()

      server.notify(first, makeServerTx(3))

      await waitFor(() => wallet.events.length > 0)
      expect(wallet.events).to.deep.equal([
        [{ scriptPubkey: script, balance: '0' }]
      ])
    })

    it('does not mark an address used', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const script = wallet.scriptOf(wallet.addresses()[0])
      const address = await wallet.dataLayer.fetchAddress(script)
      if (address == null) throw new Error('Missing address')
      await wallet.dataLayer.saveAddress({ ...address, balance: '1000' })

      await wallet.processor.refresh()

      const saved = await wallet.dataLayer.fetchAddress(script)
      expect(saved?.balance).to.equal('0')
      expect(saved?.used).to.equal(false)
    })
  })

  describe('initial sync', function () {
    it('asks again after a failed query', async function () {
      const wallet = await makeWallet()
      const first = receiveAddress(wallet.walletTools, 'bip84', 0)
      server.failures.set(first, 1)
      await wallet.processor.start()
      await waitFor(() => wallet.ratios.includes(1), 3000)
      expect(wallet.asked().filter(key => key === first)).to.have.lengthOf(2)
    })
  })

  describe('overlapping queries', function () {
    it('keeps a reply that arrives while another is being saved', async function () {
      const wallet = await makeWallet()
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      const { fetchUtxos } = wallet.dataLayer
      let release: (() => void) | undefined
      wallet.dataLayer.fetchUtxos = async args => {
        if (release == null && args.scriptPubkey === script) {
          await new Promise<void>(resolve => {
            release = resolve
          })
        }
        return await fetchUtxos(args)
      }

      const promise = wallet.processor.refresh()
      await waitFor(() => release != null)
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      wallet.clearRequests()
      server.notify(first, makeServerTx(1))
      await waitFor(() => wallet.asked().includes(first))
      await delay(100)
      release?.()
      await promise

      await waitFor(() =>
        wallet.events.some(changes => balancesOf(changes)[script] === '1000')
      )
    })

    it('does not count a duplicate UTXO twice', async function () {
      const wallet = await makeWallet({ format: 'bip44' })
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      // The second UTXO's transaction is slow, so the set stays incomplete:
      server.held.add(makeTxid(2))
      server.txs.set(makeTxid(2), makeServerTx(2))
      server.utxos.set(first, [makeServerUtxo(1, 1000), makeServerUtxo(2, 500)])
      server.txs.set(makeTxid(1), makeServerTx(1))

      const promise = wallet.processor.refresh()
      await waitFor(() => wasAskedFor(makeTxid(1)))

      // A subscription update asks about the same address meanwhile:
      server.notify(first, makeServerTx(1))
      await waitFor(() => wasAskedFor(makeTxid(1), 2))
      await delay(100)
      expect(
        await wallet.dataLayer.fetchUtxos({ scriptPubkey: script })
      ).to.deep.equal([])

      server.release()
      await promise
      const [event] = wallet.events
      expect(balancesOf(event)[script]).to.equal('1500')
    })

    /**
     * A synced legacy wallet that has transaction 1 and must fetch any other.
     * The server holds its answer about transaction 2.
     */
    const makeLegacyWallet = async (): Promise<{
      wallet: TestWallet
      first: string
      script: string
      storedIds: () => Promise<string[]>
    }> => {
      const wallet = await makeWallet({ format: 'bip44' })
      await wallet.sync()
      const [first] = wallet.addresses()
      const script = wallet.scriptOf(first)
      const tx = makeTx(1, 9, [script], { blockHeight: 100 })
      await wallet.dataLayer.saveTransaction({ tx })
      server.txs.set(makeTxid(2), makeServerTx(2))
      server.held.add(makeTxid(2))
      return {
        wallet,
        first,
        script,
        async storedIds() {
          const utxos = await wallet.dataLayer.fetchUtxos({
            scriptPubkey: script
          })
          return utxos.map(utxo => utxo?.txid ?? '')
        }
      }
    }

    it('fetches a transaction again after a failure', async function () {
      const { wallet, first, script } = await makeLegacyWallet()
      server.held.clear()
      server.txs.clear()
      server.utxos.set(first, [makeServerUtxo(2, 500)])

      const promise = wallet.processor.refresh()
      await waitFor(() => wasAskedFor(makeTxid(2)))
      server.txs.set(makeTxid(2), makeServerTx(2))
      await promise

      expect(balancesOf(wallet.events[0])[script]).to.equal('500')
    })

    it('leaves nothing of an older reply for the next one', async function () {
      const { wallet, first, script, storedIds } = await makeLegacyWallet()
      server.utxos.set(first, [makeServerUtxo(1, 1000), makeServerUtxo(2, 500)])

      // Both replies fetch the new payment's transaction:
      const promise = wallet.processor.refresh()
      await waitFor(() => wasAskedFor(makeTxid(2)))
      server.notify(first, makeServerTx(2))
      await waitFor(() => wasAskedFor(makeTxid(2), 2))
      server.release(1)
      await delay(100)
      server.release()
      await promise
      expect(balancesOf(wallet.events[0])[script]).to.equal('1500')
      await delay(100)

      server.utxos.set(first, [])
      wallet.clearRequests()
      server.notify(first, makeServerTx(3))
      await waitFor(() => wallet.events.length > 0)

      expect(balancesOf(wallet.events[0])[script]).to.equal('0')
      expect(await storedIds()).to.deep.equal([])
    })

    it('drops a UTXO of an older reply that arrives last', async function () {
      const { wallet, first, script, storedIds } = await makeLegacyWallet()
      server.utxos.set(first, [makeServerUtxo(2, 500)])

      const promise = wallet.processor.refresh()
      await waitFor(() => wasAskedFor(makeTxid(2)))
      // The payment is spent before the newer reply:
      server.utxos.set(first, [makeServerUtxo(1, 1000)])
      server.notify(first, makeServerTx(3))
      await promise
      server.release()
      await delay(100)

      expect(balancesOf(wallet.events[0])[script]).to.equal('1000')
      expect(wallet.events).to.have.lengthOf(1)
      expect(await storedIds()).to.deep.equal([makeTxid(1)])
    })

    it('does not fetch again for an older reply', async function () {
      const { wallet, first } = await makeLegacyWallet()
      server.utxos.set(first, [makeServerUtxo(2, 500)])

      const promise = wallet.processor.refresh()
      await waitFor(() => wasAskedFor(makeTxid(2)))
      server.utxos.set(first, [])
      server.notify(first, makeServerTx(3))
      await promise
      // The held query now fails:
      server.txs.clear()
      server.release()
      await delay(200)

      expect(wasAskedFor(makeTxid(2), 2)).to.equal(false)
    })
  })

  describe('two servers', function () {
    it('processes a finished address before one that waits for the other server', async function () {
      const otherServer = await makeFakeBlockbook()
      try {
        const wallet = await makeWallet({
          format: 'bip44',
          otherServers: [otherServer],
          // Only messages wake the sockets:
          wakeUpMs: 60000
        })
        await wallet.sync()
        const [first, second] = [0, 1].map(index =>
          receiveAddress(wallet.walletTools, 'bip44', index)
        )
        const script = wallet.scriptOf(first)
        const tx = makeTx(1, 9, [script], { blockHeight: 100 })
        await wallet.dataLayer.saveTransaction({ tx })
        await waitFor(() =>
          otherServer.requests.some(
            ({ method }) => method === 'subscribeAddresses'
          )
        )

        // Only `server` is known to have transaction 2:
        wallet.emitter.emit(EngineEvent.NEW_ADDRESS_TRANSACTION, server.uri, {
          address: FOREIGN_SCRIPT,
          tx: makeServerTx(2)
        })

        // Queues the UTXOs of both replies at once, the first address's first:
        const { fetchAddress } = wallet.dataLayer
        let isHolding = true
        let release = (): void => {}
        const released = new Promise<void>(resolve => {
          release = resolve
        })
        wallet.dataLayer.fetchAddress = async args => {
          const address = await fetchAddress(args)
          if (isHolding) await released
          return address
        }
        otherServer.utxos.set(first, [makeServerUtxo(1, 1000)])
        otherServer.utxos.set(second, [makeServerUtxo(2, 500)])
        otherServer.notify(first, makeServerTx(1))
        otherServer.notify(second, makeServerTx(1))
        await waitFor(() =>
          [first, second].every(address =>
            otherServer.requests.some(({ key }) => key === address)
          )
        )
        await delay(100)
        wallet.events.length = 0
        isHolding = false
        release()
        await waitFor(() => wallet.events.length > 0, 1000)

        expect(balancesOf(wallet.events[0])[script]).to.equal('1000')
      } finally {
        for (const processor of processors.splice(0)) await processor.stop()
        await otherServer.close()
      }
    })
  })

  describe('engine refresh', function () {
    // The engine runs with the socket's own 5 second timer:
    this.timeout(90000)

    interface SyncedEngine {
      engine: EdgeCurrencyEngine
      privateKeys: JsonObject
      /** Every address the engine asked about while it synced */
      known: string[]
      balances: string[]
      ratios: number[]
      syncStatuses: unknown[]
      transactions: EdgeTransaction[]
      metadataWrites: () => number
    }

    let engine: EdgeCurrencyEngine | undefined

    afterEach(async function () {
      await engine?.killEngine()
      engine = undefined
    })

    /** A synced engine. The lists hold only what its callbacks report later. */
    const makeSyncedEngine = async (): Promise<SyncedEngine> => {
      const plugin = makeBitcoinPlugin(server.uri)
      // This also loads the plugin's server list, as in the core:
      const pluginTools = await plugin.makeCurrencyTools()
      const privateKeys = await pluginTools.createPrivateKey(WALLET_TYPE)
      const balances: string[] = []
      const ratios: number[] = []
      const syncStatuses: unknown[] = []
      const transactions: EdgeTransaction[] = []

      // Counts what reaches the disk:
      let metadataWrites = 0
      const memoryDisklet = makeMemoryDisklet()
      const disklet: Disklet = {
        ...memoryDisklet,
        async setText(path, text) {
          if (path === 'metadata.json') metadataWrites++
          await memoryDisklet.setText(path, text)
        }
      }
      const newEngine = await plugin.makeCurrencyEngine(
        { type: WALLET_TYPE, keys: privateKeys, id: WALLET_ID },
        {
          callbacks: {
            ...fakeEngineCallbacks,
            onAddressesChecked: ratio => {
              ratios.push(ratio)
            },
            onBalanceChanged: (_currencyCode, balance) => {
              balances.push(balance)
            },
            onSyncStatusChanged: status => {
              syncStatuses.push(status)
            },
            onTransactions: events => {
              transactions.push(...events.map(event => event.transaction))
            }
          },
          customTokens: {},
          enabledTokenIds: [],
          log: testLog,
          userSettings: {},
          walletLocalDisklet: disklet,
          walletLocalEncryptedDisklet: makeMemoryDisklet(),
          walletSettings: {}
        }
      )
      engine = newEngine
      await newEngine.startEngine()
      await waitFor(() => ratios.includes(1), 60000)
      // Let the sync's last writes reach the disk:
      await delay(500)
      const known = server.requests
        .filter(({ method }) => method === 'getAccountUtxo')
        .map(({ key }) => key)
      server.requests.length = 0
      balances.length = 0
      ratios.length = 0
      syncStatuses.length = 0
      transactions.length = 0
      metadataWrites = 0
      return {
        engine: newEngine,
        privateKeys,
        known,
        balances,
        ratios,
        syncStatuses,
        transactions,
        metadataWrites: () => metadataWrites
      }
    }

    it('reports a new balance from a local Blockbook server', async function () {
      const synced = await makeSyncedEngine()
      const { balances, engine, known, ratios, syncStatuses } = synced

      // The address with the UTXO answers last:
      server.utxos.set(known[0], [makeServerUtxo(1, 1000)])
      server.held.add(known[0])
      const startTime = Date.now()
      const promise = engine.refresh?.()
      await waitFor(() =>
        known.every(address =>
          server.requests.some(({ key }) => key === address)
        )
      )
      await delay(100)
      const releaseTime = Date.now()
      server.release()
      await promise
      const lastReplyDuration = Date.now() - releaseTime
      const duration = Date.now() - startTime
      await waitFor(() => balances.length > 0)
      await delay(500)

      const asked = server.requests
        .filter(({ method }) => method === 'getAccountUtxo')
        .map(({ key }) => key)
      const txRequests = server.requests.filter(
        ({ method }) => method === 'getTransaction'
      )
      const knownSet = new Set(known)
      const historyAsked = server.requests
        .filter(({ method, key }) => {
          return method === 'getAccountInfo' && knownSet.has(key)
        })
        .map(({ key }) => key)
      console.log(
        `      ${known.length} known addresses, ` +
          `${asked.length} UTXO requests, ` +
          `${txRequests.length} transaction requests, ` +
          `${historyAsked.length} history requests for a known address, ` +
          `balance ${balances.join()}, ` +
          `${ratios.length + syncStatuses.length} sync status changes, ` +
          `${synced.metadataWrites()} metadata.json writes, ${duration} ms, ` +
          `${lastReplyDuration} ms after the last reply`
      )
      expect(balances).to.deep.equal(['1000'])
      expect(engine.getBalance({ tokenId: null })).to.equal('1000')
      expect(ratios).to.deep.equal([])
      expect(syncStatuses).to.deep.equal([])
      // The used address extends the lookahead by one new address:
      expect(asked.filter(key => knownSet.has(key))).to.have.members([
        ...knownSet
      ])
      expect(txRequests).to.deep.equal([])
      expect(synced.metadataWrites()).to.equal(1)
      // Only the paid address has history to ask for:
      expect(historyAsked).to.deep.equal([known[0]])
      // The socket took up to 5 seconds to wake, and does not at the end:
      expect(lastReplyDuration).to.be.lessThan(1000)
    })

    it('can spend a coin that a refresh found', async function () {
      const synced = await makeSyncedEngine()
      const { engine, known, privateKeys, ratios, transactions } = synced
      const [paid, other] = known
      server.utxos.set(paid, [makeServerUtxo(1, 100000)])
      server.history.set(paid, [
        {
          ...makeServerTx(1),
          vout: [{ n: 0, value: '100000', addresses: [paid] }]
        }
      ])

      await engine.refresh?.()
      await waitFor(() => transactions.length > 0)
      expect(transactions.map(({ txid }) => txid)).to.deep.equal([makeTxid(1)])
      expect(transactions[0].nativeAmount).to.equal('100000')

      const unsignedTx = await engine.makeSpend({
        tokenId: null,
        spendTargets: [{ publicAddress: other, nativeAmount: '10000' }],
        networkFeeOption: 'custom',
        customNetworkFee: { satPerByte: '2' }
      })
      const signedTx = await engine.signTx(unsignedTx, privateKeys)
      expect(signedTx.signedTx).to.not.equal('')
      expect(ratios).to.deep.equal([])
    })

    it('keeps a swept private key that the server has not seen', async function () {
      const synced = await makeSyncedEngine()
      const { engine, privateKeys } = synced
      // The key 1, and its bip84 address:
      const wif = 'KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn'
      const sweptAddress = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
      server.utxos.set(sweptAddress, [makeServerUtxo(1, 100000)])

      const unsignedTx = await engine.sweepPrivateKeys?.({
        tokenId: null,
        privateKeys: [wif],
        spendTargets: [],
        networkFeeOption: 'custom',
        customNetworkFee: { satPerByte: '2' }
      })
      if (unsignedTx == null) throw new Error('Missing sweepPrivateKeys')
      await engine.saveTx(await engine.signTx(unsignedTx, privateKeys))
      const getBalance = (): string => engine.getBalance({ tokenId: null })
      await waitFor(() => getBalance() !== '0')
      const balance = getBalance()
      server.requests.length = 0

      await engine.refresh?.()

      const asked = server.requests.map(({ key }) => key)
      expect(asked).to.include.members(synced.known)
      expect(Number(balance)).to.be.within(90000, 100000)
      expect(getBalance()).to.equal(balance)
    })
  })
})
