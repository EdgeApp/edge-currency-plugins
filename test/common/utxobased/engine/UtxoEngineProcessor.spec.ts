import { expect } from 'chai'

import {
  EngineEmitter,
  EngineEvent
} from '../../../../src/common/plugin/EngineEmitter'
import {
  BlockRange,
  makeDataLayer
} from '../../../../src/common/utxobased/db/DataLayer'
import { UtxoData } from '../../../../src/common/utxobased/db/types'
import AwaitLock from '../../../../src/common/utxobased/engine/await-lock'
import { makeSendLog } from '../../../../src/common/utxobased/engine/util/sendLog'
import {
  makeUtxoEngineProcessor,
  pickNextTask,
  UtxoEngineProcessor,
  UtxoEngineProcessorConfig
} from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import { ServerRefusalError } from '../../../../src/common/utxobased/network/ServerRefusalError'
import { makeFailureReporter } from '../../../../src/util/failureReporter'
import { testLog } from '../../../util/testLog'
import { makeFakeIo, makeRecordingLog, makeWalletTables } from '../../../utils'

type RecordedLine = ReturnType<typeof makeRecordingLog>['lines'][number]
type CommonParams = Parameters<typeof pickNextTask>[0]

describe('pickNextTask with addresses Electrum answered', function () {
  const makeCommon = (): {
    common: CommonParams
    reopened: string[][]
  } => {
    const reopened: string[][] = []
    const fakeCommon = {
      electrumHistoryAddresses: new Set(['address-1', 'address-2']),
      log: () => undefined,
      reopenAddresses: (addresses: Iterable<string>): number => {
        reopened.push([...addresses])
        return reopened[reopened.length - 1].length
      },
      serverStates: {
        getServerState: () => ({ blockSubscriptionStatus: 'unsubscribed' }),
        watchBlocks: () => undefined
      },
      taskCache: {
        addressForTransactionsCache: {},
        addressForUtxosCache: {},
        addressSubscribeCache: {},
        blockbookUtxoCache: {},
        dataLayerUtxoCache: {},
        transactionSpecificUpdateCache: {},
        transactionUpdateCache: {}
      }
    }
    // Only the parts pickNextTask reads before it subscribes to blocks:
    return { common: (fakeCommon as unknown) as CommonParams, reopened }
  }

  it('leaves them alone while an Electrum server picks tasks', async function () {
    const { common, reopened } = makeCommon()

    await pickNextTask(common, 'electrumws://localhost:50001').next()

    expect(reopened).to.deep.equal([])
    expect([...common.electrumHistoryAddresses]).to.deep.equal([
      'address-1',
      'address-2'
    ])
  })

  it('re-queues them once a Blockbook server picks a task', async function () {
    const { common, reopened } = makeCommon()

    await pickNextTask(common, 'wss://blockbook.example.com/websocket').next()

    expect(reopened).to.deep.equal([['address-1', 'address-2']])
    expect(common.electrumHistoryAddresses.size).to.equal(0)
  })
})

describe('pickNextTask with UTXOs to save', function () {
  const SERVER = 'wss://blockbook.example.com/websocket'
  const { setTimeout: realSetTimeout } = global

  afterEach(function () {
    global.setTimeout = realSetTimeout
  })

  const makeCommon = (
    updateUtxos: () => Promise<unknown[]>
  ): { common: CommonParams; lines: RecordedLine[] } => {
    const { log, lines } = makeRecordingLog()
    const fakeCommon = {
      dataLayer: {
        fetchAddress: async () => ({ balance: '0', scriptPubkey: 'script' }),
        fetchUtxos: async () => [],
        updateUtxos
      },
      electrumHistoryAddresses: new Set(),
      lock: new AwaitLock(),
      log,
      pendingTimeouts: new Set(),
      reportFailure: makeFailureReporter(log),
      serverStates: {
        getServerState: () => ({ blockSubscriptionStatus: 'subscribed' })
      },
      taskCache: {
        addressForTransactionsCache: {},
        addressForUtxosCache: {},
        addressSubscribeCache: {},
        blockbookUtxoCache: {},
        dataLayerUtxoCache: {
          script: { full: true, processing: false, utxos: [] }
        },
        transactionSpecificUpdateCache: {},
        transactionUpdateCache: {}
      },
      updateProgressRatio: async () => undefined,
      sendLog: makeSendLog(),
      txLock: new AwaitLock(),
      uncheckedPages: new Set(),
      utxoLock: new AwaitLock(),
      walletFormats: []
    }
    // Only the parts pickNextTask reads while it saves UTXOs:
    return { common: (fakeCommon as unknown) as CommonParams, lines }
  }

  it('saves them later after a failure', async function () {
    let failures = 1
    const { common, lines } = makeCommon(async () => {
      if (failures-- > 0) throw new Error('disk full')
      return []
    })
    const timers: Array<() => void> = []
    // The retry waits ten seconds, so the test holds the timer itself:
    const holdTimer: unknown = (callback: () => void) => {
      timers.push(callback)
      return timers.length
    }
    global.setTimeout = holdTimer as typeof setTimeout

    const first = await pickNextTask(common, SERVER).next()
    expect(first.value).to.equal(false)
    expect(lines.map(line => line.level)).to.deep.equal(['error'])
    expect(lines[0].text).to.include(
      "Processor: cannot save an address's UTXOs"
    )
    expect(timers.length).to.equal(1)

    timers[0]()
    const second = await pickNextTask(common, SERVER).next()
    expect(second.value).to.equal(true)
    expect(common.taskCache.dataLayerUtxoCache).to.deep.equal({})
  })

  it('waits for another save of the same coins', async function () {
    let writes = 0
    const { common } = makeCommon(async () => {
      ++writes
      return []
    })
    await common.utxoLock.acquireAsync()
    const task = pickNextTask(common, SERVER).next()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(writes).to.equal(0)

    common.utxoLock.release()
    await task
    expect(writes).to.equal(1)
  })
})

describe('pickNextTask with an answer from the server', function () {
  const SERVER = 'wss://blockbook.example.com/websocket'
  const PATH = { format: 'bip84', changeIndex: 0 }
  const { setTimeout: realSetTimeout } = global

  afterEach(function () {
    global.setTimeout = realSetTimeout
  })

  /** Holds every timer, so a test runs them when it chooses. */
  const holdTimers = (): Array<{ callback: () => void; ms: number }> => {
    const timers: Array<{ callback: () => void; ms: number }> = []
    const holdTimer: unknown = (callback: () => void, ms: number) => {
      timers.push({ callback, ms })
      return timers.length
    }
    global.setTimeout = holdTimer as typeof setTimeout
    return timers
  }

  /** A task that asks the server once and returns what it says. */
  async function* queryTask(): AsyncGenerator<unknown, unknown, unknown> {
    return yield 'request'
  }

  const makeCommon = (
    dataLayer: object = {}
  ): {
    common: CommonParams
    lines: RecordedLine[]
    saves: Array<{ remove: string[]; save: Array<{ id: string }> }>
  } => {
    const { log, lines } = makeRecordingLog()
    const saves: Array<{ remove: string[]; save: Array<{ id: string }> }> = []
    const fakeCommon = {
      dataLayer: {
        fetchAddress: async () => ({
          balance: '0',
          path: { ...PATH, addressIndex: 0 },
          scriptPubkey: 'script'
        }),
        fetchTransactions: async () => [],
        fetchUtxos: async () => [],
        fetchAddresses: async (scripts: string[]) =>
          scripts.map(() => undefined),
        mergeTransaction: async ({ tx }: { tx: object }) => tx,
        saveAddress: async () => undefined,
        saveTransactionWithUtxos: async (args: {
          removeUtxoIds: string[]
          tx: object
          utxos: Array<{ id: string }>
        }) => {
          saves.push({ remove: args.removeUtxoIds, save: args.utxos })
          return { balanceChanges: [], tx: args.tx }
        },
        updateUtxos: async (update: typeof saves[number]) => {
          saves.push(update)
          return []
        },
        ...dataLayer
      },
      electrumHistoryAddresses: new Set(),
      emitter: { emit: () => true },
      lock: new AwaitLock(),
      log,
      pendingTimeouts: new Set(),
      pluginInfo: bitcoin,
      reportFailure: makeFailureReporter(log),
      serverStates: {
        getServerState: () => ({
          addresses: new Set(),
          blockSubscriptionStatus: 'subscribed',
          txids: new Set()
        }),
        serverCanGetAddress: () => true,
        serverCanGetTx: () => true,
        transactionQueryTask: queryTask,
        transactionSpecialQueryTask: queryTask,
        utxoListQueryTask: queryTask
      },
      taskCache: {
        addressForTransactionsCache: {},
        addressForUtxosCache: {},
        addressSubscribeCache: {},
        blockbookUtxoCache: {},
        dataLayerUtxoCache: {},
        transactionSpecificUpdateCache: {},
        transactionUpdateCache: {}
      },
      updateProgressRatio: async () => undefined,
      sendLog: makeSendLog(),
      txLock: new AwaitLock(),
      uncheckedPages: new Set(),
      utxoLock: new AwaitLock(),
      walletFormats: [],
      walletInfo: { id: 'wallet' },
      walletTools: { addressToScriptPubkey: () => 'script' }
    }
    // Only the parts these tasks read:
    return {
      common: (fakeCommon as unknown) as CommonParams,
      lines,
      saves
    }
  }

  const coin = (txid: string): object => ({
    txid,
    vout: 0,
    value: '1000',
    height: 5
  })

  /** Runs one address query, and gives it the coins as the answer. */
  const answerAddress = async (
    common: CommonParams,
    coins: object[]
  ): Promise<void> => {
    common.taskCache.addressForUtxosCache.address = {
      processing: false,
      path: { format: 'bip84', changeIndex: 0 }
    }
    const task = pickNextTask(common, SERVER)
    while (true) {
      const step = await task.next()
      if (step.done === true) throw new Error('The query never ran')
      // The request itself, rather than a coin handled on the way:
      if (String(step.value) === 'request') break
    }
    await task.next((coins as unknown) as never)
  }

  /** Picks more tasks than any of these tests queues. */
  const drain = async (common: CommonParams): Promise<void> => {
    for (let picks = 0; picks < 6; ++picks) {
      await pickNextTask(common, SERVER).next()
    }
  }

  it('saves only the newest answer for an address', async function () {
    const { common, saves } = makeCommon()
    // Neither coin of the first answer is handled before the second arrives,
    // in which one is spent:
    await answerAddress(common, [coin('spent'), coin('kept')])
    const { blockbookUtxoCache } = common.taskCache
    const stale = blockbookUtxoCache.spent_0
    delete blockbookUtxoCache.spent_0
    delete blockbookUtxoCache.kept_0
    await answerAddress(common, [coin('kept')])
    blockbookUtxoCache.spent_0 = stale

    await drain(common)
    expect(saves.map(({ save }) => save.map(({ id }) => id))).to.deep.equal([
      ['kept_0']
    ])
    expect(common.taskCache.blockbookUtxoCache).to.deep.equal({})
    expect(common.taskCache.dataLayerUtxoCache).to.deep.equal({})
  })

  it('keeps an answer that arrives while the last one is saved', async function () {
    let newer: Promise<void> | undefined
    const { common, saves } = makeCommon({
      updateUtxos: async (update: typeof saves[number]) => {
        saves.push(update)
        newer = newer ?? answerAddress(common, [coin('second')])
        await newer
        return []
      }
    })
    await answerAddress(common, [])
    await drain(common)
    expect(saves.map(({ save }) => save.map(({ id }) => id))).to.deep.equal([
      [],
      ['second_0']
    ])
  })

  it('waits before it repeats a query whose answer cannot be saved', async function () {
    const timers = holdTimers()
    const { common, lines } = makeCommon({
      fetchAddress: async () => {
        throw new Error('disk full')
      }
    })
    const { addressForUtxosCache } = common.taskCache
    for (let failures = 0; failures < 3; ++failures) {
      await answerAddress(common, [])
      expect(addressForUtxosCache).to.deep.equal({})
      expect(timers[failures].ms).to.equal(10000)
      timers[failures].callback()
      expect(Object.keys(addressForUtxosCache)).to.deep.equal(['address'])
    }
    // The same failure is reported once, not on every attempt:
    expect(lines.length).to.equal(1)
    expect(lines[0].level).to.equal('error')
    expect(lines[0].text).to.include('disk full')
  })

  it('keeps a newer query for the address over a failed one', async function () {
    const timers = holdTimers()
    const { common } = makeCommon({
      saveTransaction: async () => {
        throw new Error('disk full')
      },
      fetchTransactions: async () => {
        throw new Error('disk full')
      }
    })
    common.txLock = new AwaitLock()
    Object.assign(common.serverStates, {
      addressQueryTask: queryTask,
      serverCanGetAddressHistory: () => true
    })
    const { addressForTransactionsCache } = common.taskCache
    const path = { format: 'bip84' as const, changeIndex: 0 as const }
    addressForTransactionsCache.address = {
      processing: false,
      path,
      page: 1,
      blockHeight: 0
    }
    const task = pickNextTask(common, SERVER)
    await task.next()
    const answer = {
      transactions: [{ txid: 'txid', vin: [], vout: [], blockHeight: 0 }],
      txs: 1,
      unconfirmedTxs: 1,
      totalPages: 1
    }
    await task.next((answer as unknown) as never)
    expect(addressForTransactionsCache).to.deep.equal({})
    expect(timers.map(({ ms }) => ms)).to.deep.equal([10000])

    const newer = { processing: true, path, page: 1, blockHeight: 9 }
    addressForTransactionsCache.address = newer
    timers[0].callback()
    expect(addressForTransactionsCache.address).to.equal(newer)
  })

  describe('when the database cannot be read before the query', function () {
    const legacyPath = { format: 'bip44', changeIndex: 0 }
    const readError = new Error('disk full')
    const fail = async (): Promise<never> => {
      throw readError
    }

    it('keeps a coin in the queue', async function () {
      const timers = holdTimers()
      const { common, lines } = makeCommon({ fetchTransactions: fail })
      const errors: unknown[] = []
      common.onSaveError = error => errors.push(error)
      await answerAddress(common, [coin('txid')])
      const { blockbookUtxoCache } = common.taskCache
      Object.assign(blockbookUtxoCache.txid_0, { path: legacyPath })

      await pickNextTask(common, SERVER).next()
      expect(blockbookUtxoCache).to.deep.equal({})
      expect(errors).to.deep.equal([readError])
      expect(lines.length).to.equal(1)
      expect(timers.map(({ ms }) => ms)).to.deep.equal([10000])
      timers[0].callback()
      expect(Object.keys(blockbookUtxoCache)).to.deep.equal(['txid_0'])
      expect(blockbookUtxoCache.txid_0.processing).to.equal(false)
    })

    it('keeps an address in the queue', async function () {
      const timers = holdTimers()
      const { common, lines } = makeCommon({ fetchAddress: fail })
      const errors: unknown[] = []
      common.onSaveError = error => errors.push(error)
      Object.assign(common.serverStates, {
        serverCanGetAddressHistory: () => true
      })
      const { addressForTransactionsCache } = common.taskCache
      addressForTransactionsCache.address = {
        processing: false,
        path: { format: 'bip84', changeIndex: 0 },
        page: 1,
        blockHeight: 0
      }

      await pickNextTask(common, SERVER).next()
      expect(addressForTransactionsCache).to.deep.equal({})
      expect(errors).to.deep.equal([readError])
      expect(lines.length).to.equal(1)
      expect(timers.map(({ ms }) => ms)).to.deep.equal([10000])
      timers[0].callback()
      expect(addressForTransactionsCache.address.processing).to.equal(false)
    })

    it('keeps an address waiting for its subscription', async function () {
      const { common, lines } = makeCommon({ fetchAddress: fail })
      const errors: unknown[] = []
      common.onSaveError = error => errors.push(error)
      Object.assign(common.serverStates, {
        getBlockHeight: () => 0,
        serverIsAwareOfAddress: () => false
      })
      const { addressSubscribeCache } = common.taskCache
      addressSubscribeCache.address = {
        processing: false,
        path: { format: 'bip84', changeIndex: 0 }
      }

      const step = await pickNextTask(common, SERVER).next()
      expect(step.value).to.equal(false)
      expect(addressSubscribeCache.address.processing).to.equal(false)
      expect(errors).to.deep.equal([readError])
      expect(lines.length).to.equal(1)
    })
  })

  describe('about a legacy coin whose transaction is not stored', function () {
    /** Queues the coin, and picks tasks until the server is asked for it. */
    const askForTransaction = async (
      common: CommonParams
    ): Promise<ReturnType<typeof pickNextTask>> => {
      common.dataLayer.fetchTransactions = async () => [undefined]
      await answerAddress(common, [coin('txid')])
      Object.assign(common.taskCache.blockbookUtxoCache.txid_0, {
        path: { format: 'bip44', changeIndex: 0 }
      })
      const task = pickNextTask(common, SERVER)
      expect((await task.next()).value).to.equal('request')
      return task
    }

    it("uses the server's transaction as its script", async function () {
      const { common, saves } = makeCommon()
      const task = await askForTransaction(common)
      const response: unknown = {
        txid: 'txid',
        hex: 'c0ffee',
        blockHeight: 5,
        blockTime: 1700000000,
        fees: '10',
        vin: [],
        vout: []
      }
      await task.next(response as never)
      await drain(common)
      expect(saves.length).to.equal(1)
      expect(saves[0].save).to.deep.equal([
        {
          id: 'txid_0',
          txid: 'txid',
          vout: 0,
          value: '1000',
          scriptPubkey: 'script',
          script: 'c0ffee',
          redeemScript: undefined,
          scriptType: 'p2pkh',
          blockHeight: 5,
          spent: false
        }
      ])
    })

    it('asks again when the server does not answer', async function () {
      const timers = holdTimers()
      const { common, saves } = makeCommon()
      const task = await askForTransaction(common)
      await task.throw(new Error('timeout'))
      const { blockbookUtxoCache } = common.taskCache
      expect(blockbookUtxoCache.txid_0.processing).to.equal(false)
      expect(timers.length).to.equal(0)
      expect(saves).to.deep.equal([])

      const retry = await pickNextTask(common, SERVER).next()
      expect(retry.value).to.equal('request')
    })

    it('forgets it when a newer answer has come for the address', async function () {
      const { common, saves } = makeCommon()
      const task = await askForTransaction(common)
      // The coin is spent by the time the server is asked again:
      await answerAddress(common, [])
      await task.throw(new Error('timeout'))
      expect(common.taskCache.blockbookUtxoCache).to.deep.equal({})
      await drain(common)
      expect(saves.map(({ save }) => save)).to.deep.equal([[]])
    })
  })

  it('repeats a query at once when the server does not answer', async function () {
    const timers = holdTimers()
    const { common } = makeCommon()
    const { addressForUtxosCache } = common.taskCache
    addressForUtxosCache.address = {
      processing: false,
      path: { format: 'bip84', changeIndex: 0 }
    }
    const task = pickNextTask(common, SERVER)
    await task.next()
    await task.throw(new Error('timeout'))
    expect(timers.length).to.equal(0)
    expect(addressForUtxosCache.address.processing).to.equal(false)
  })

  it('waits before it repeats a transaction update that cannot be saved', async function () {
    const timers = holdTimers()
    const { common } = makeCommon({
      fetchTransactions: async () => {
        throw new Error('disk full')
      }
    })
    const { transactionSpecificUpdateCache } = common.taskCache
    transactionSpecificUpdateCache.txid = { processing: false }
    const task = pickNextTask(common, SERVER)
    await task.next()
    await task.next(({} as unknown) as never)
    expect(transactionSpecificUpdateCache).to.deep.equal({})
    expect(timers.map(({ ms }) => ms)).to.deep.equal([10000])
  })

  describe('keeps private data out of the log', function () {
    /** Everything the processor logs, objects and errors included */
    const recordLog = (common: CommonParams): string[] => {
      const out: string[] = []
      const record = (...args: unknown[]): void => {
        for (const arg of args) {
          out.push(arg instanceof Error ? String(arg) : JSON.stringify(arg))
        }
      }
      common.log = Object.assign(record, {
        breadcrumb: record,
        crash: record,
        error: record,
        warn: record
      })
      common.reportFailure = makeFailureReporter(common.log)
      return out
    }

    it('when a balance changes', async function () {
      const { common } = makeCommon({
        updateUtxos: async () => [{ balance: '31337', scriptPubkey: 'script' }]
      })
      const lines = recordLog(common)
      await answerAddress(common, [{ ...coin('a'), value: '31337' }])
      await drain(common)
      expect(lines.length).to.equal(1)
      expect(lines[0]).to.include('balance')
      expect(lines[0]).to.not.include('script')
      expect(lines[0]).to.not.include('31337')
    })

    it('when an address is missing', async function () {
      const { common } = makeCommon({ fetchAddress: async () => undefined })
      const lines = recordLog(common)
      holdTimers()
      common.serverStates.serverCanGetAddress = () => false
      common.serverStates.serverCanGetAddressHistory = () => true
      common.taskCache.addressForTransactionsCache.address = {
        processing: false,
        path: { format: 'bip84', changeIndex: 0 },
        page: 1,
        blockHeight: 5
      }
      await pickNextTask(common, SERVER).next()
      const text = lines.join(' ')
      expect(text).to.include('could not find an address')
      expect(text).to.not.include('pubkey')
    })

    it("when an input's address has no script", async function () {
      const { common } = makeCommon({
        saveTransactionWithUtxos: async () => {
          throw new Error('stop here')
        }
      })
      const lines = recordLog(common)
      holdTimers()
      common.taskCache.transactionUpdateCache.txid = { processing: false }
      const task = pickNextTask(common, SERVER)
      await task.next()
      const response: unknown = {
        txid: 'txid',
        hex: '',
        blockHeight: 5,
        blockTime: 1,
        fees: '0',
        vin: [{ n: 0, txid: 'a', vout: 0, value: '1', addresses: ['bad1own'] }],
        vout: []
      }
      await task.next(response as never)
      const text = lines.join(' ')
      expect(text).to.include('input 0')
      expect(text).to.not.include('bad1own')
    })
  })

  it('waits for another save before it updates a transaction', async function () {
    let reads = 0
    const { common } = makeCommon({
      fetchTransactions: async () => {
        ++reads
        return []
      }
    })
    const { transactionSpecificUpdateCache } = common.taskCache
    transactionSpecificUpdateCache.txid = { processing: false }
    const task = pickNextTask(common, SERVER)
    await task.next()

    // Reading any earlier could write an old height back:
    await common.txLock.acquireAsync()
    const update = task.next(({} as unknown) as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(reads).to.equal(0)
    common.txLock.release()
    await update
    expect(reads).to.equal(1)
  })

  describe('about an unconfirmed transaction', function () {
    const confirm = async (
      blockHeight: number,
      isStored: boolean = true
    ): Promise<typeof saves> => {
      const { common, saves } = makeCommon({
        fetchTransactions: async ({ txId }: { txId?: string }) =>
          txId == null || !isStored
            ? []
            : [{ txid: txId, blockHeight: 0, inputs: [], outputs: [] }],
        fetchUtxos: async ({ utxoIds }: { utxoIds: string[] }) =>
          // Only the second output is the wallet's:
          utxoIds.map(id =>
            id === 'txid_1' ? { id, value: '1000', blockHeight: 0 } : undefined
          )
      })
      holdTimers()
      common.taskCache.transactionUpdateCache.txid = { processing: false }
      const task = pickNextTask(common, SERVER)
      await task.next()
      const response: unknown = {
        txid: 'txid',
        hex: '',
        blockHeight,
        confirmations: blockHeight < 1 ? 0 : 1,
        blockTime: 1700000000,
        fees: '10',
        vin: [
          {
            n: 0,
            txid: 'parent',
            vout: 3,
            hex: '',
            value: '2010',
            addresses: []
          },
          { n: 1, txid: 'parent', vout: 7, hex: '', value: '10', addresses: [] }
        ],
        vout: [
          { n: 0, value: '1010', hex: 'aa', addresses: [] },
          { n: 1, value: '1000', hex: 'bb', addresses: [] }
        ]
      }
      await task.next(response as never)
      return saves
    }

    it('drops the coins it spent and dates the ones it made', async function () {
      const saves = await confirm(800000)
      expect(saves).to.deep.equal([
        {
          remove: ['parent_3', 'parent_7'],
          save: [{ id: 'txid_1', value: '1000', blockHeight: 800000 }]
        }
      ])
    })

    it('saves nothing when a resync has deleted it', async function () {
      expect(await confirm(800000, false)).to.deep.equal([])
    })

    it('changes no other coin when it makes none', async function () {
      const walletId = Buffer.alloc(32, 0x55).toString('base64')
      const dataLayer = await makeDataLayer({
        txDatabase: await makeWalletTables({ walletId, pluginId: 'bitcoin' }),
        log: testLog,
        walletId,
        pluginId: 'bitcoin'
      })
      const stored = (id: string): UtxoData => ({
        id: `${id}_0`,
        txid: id,
        vout: 0,
        value: '1000',
        scriptPubkey: 'script',
        script: 'script',
        scriptType: ScriptTypeEnum.p2wpkh,
        blockHeight: 5,
        spent: false
      })
      await dataLayer.updateUtxos({
        remove: [],
        save: [stored('parent'), stored('other')]
      })
      await dataLayer.saveTransaction({
        tx: {
          txid: 'txid',
          hex: '',
          blockHeight: 0,
          date: 1,
          fees: '10',
          inputs: [],
          outputs: [],
          ourIns: [],
          ourOuts: [],
          ourAmount: '0'
        }
      })
      const { common } = makeCommon({
        ...dataLayer
      })
      holdTimers()
      common.taskCache.transactionUpdateCache.txid = { processing: false }
      const task = pickNextTask(common, SERVER)
      await task.next()
      const response: unknown = {
        txid: 'txid',
        hex: '',
        blockHeight: 800000,
        blockTime: 1700000000,
        fees: '10',
        vin: [{ n: 0, txid: 'parent', vout: 0, value: '1000', addresses: [] }],
        vout: []
      }
      await task.next(response as never)
      expect(await dataLayer.fetchUtxos({})).to.deep.equal([stored('other')])
    })

    describe('that is stored as dropped', function () {
      const makeDropped = (): ReturnType<typeof makeCommon> & {
        ask: () => Promise<ReturnType<typeof pickNextTask>>
        timers: ReturnType<typeof holdTimers>
      } => {
        const out = makeCommon({
          fetchTransactions: async ({ txId }: { txId?: string }) =>
            txId == null
              ? []
              : [{ txid: txId, blockHeight: -1, inputs: [], outputs: [] }],
          saveTransactionWithUtxos: async () => {
            throw new Error('disk full')
          }
        })
        const timers = holdTimers()
        const { transactionUpdateCache } = out.common.taskCache
        return {
          ...out,
          timers,
          async ask() {
            // Queued as any other, and maybe dropped only after that:
            transactionUpdateCache.txid = { processing: false }
            const task = pickNextTask(out.common, SERVER)
            await task.next()
            return task
          }
        }
      }

      it('asks once when the server lacks it', async function () {
        const { ask, common, lines, timers } = makeDropped()
        let isKnownDropped: boolean | undefined
        const query: unknown = (
          _uri: string,
          _txid: string,
          isDropped?: boolean
        ) => {
          isKnownDropped = isDropped
          return queryTask()
        }
        common.serverStates.transactionQueryTask = query as typeof common.serverStates.transactionQueryTask
        const refused = await ask()
        await refused.throw(new ServerRefusalError('Transaction not found'))
        // This spares the score of the server:
        expect(isKnownDropped).to.equal(true)
        // Most servers do not know it, which is no failure:
        expect(timers).to.deep.equal([])
        expect(lines).to.deep.equal([])
      })

      it('asks again when the request fails', async function () {
        const { ask, common, timers } = makeDropped()
        const failed = await ask()
        await failed.throw(new Error('Timeout for request getTransaction'))
        expect(timers.map(({ ms }) => ms)).to.deep.equal([10000])
        timers[0].callback()
        expect(common.taskCache.transactionUpdateCache).to.deep.equal({
          txid: { processing: false }
        })
      })

      it('asks again when the answer cannot be saved', async function () {
        const { ask, lines, timers } = makeDropped()
        const answered = await ask()
        const response: unknown = {
          txid: 'txid',
          hex: '',
          blockHeight: 800000,
          blockTime: 1700000000,
          fees: '10',
          vin: [],
          vout: []
        }
        await answered.next(response as never)
        expect(lines.length).to.equal(1)
        expect(lines[0].text).to.include('disk full')
        expect(timers.map(({ ms }) => ms)).to.deep.equal([10000])
      })
    })

    it('changes nothing until it confirms', async function () {
      expect(await confirm(0)).to.deep.equal([])
      expect(await confirm(-1)).to.deep.equal([])
    })
  })
})

describe('makeUtxoEngineProcessor', function () {
  const makeProcessor = (
    dataLayer: object = {}
  ): {
    emitter: EngineEmitter
    lines: RecordedLine[]
    processor: UtxoEngineProcessor
    serverRequests: number[]
  } => {
    const { log, lines } = makeRecordingLog()
    const emitter = new EngineEmitter()
    const serverRequests: number[] = []
    // Only the parts these tests reach:
    const config: unknown = {
      dataLayer,
      emitter,
      engineOptions: { log },
      initOptions: {},
      io: makeFakeIo(),
      pluginInfo: bitcoin,
      pluginState: {
        getLocalServers: (count: number) => {
          serverRequests.push(count)
          return []
        },
        hasQuarantinedServers: () => false
      },
      seenTxCheckpoint: () => undefined,
      walletInfo: { id: 'wallet', keys: { walletFormats: [] } },
      walletTools: {}
    }
    return {
      emitter,
      lines,
      processor: makeUtxoEngineProcessor(config as UtxoEngineProcessorConfig),
      serverRequests
    }
  }

  const settle = async (): Promise<void> =>
    await new Promise(resolve => setTimeout(resolve, 10))

  it('looks for no server until it has started', async function () {
    const { processor, serverRequests } = makeProcessor()
    processor.refillServers()
    expect(serverRequests.length).to.equal(0)
    await processor.start()
    expect(serverRequests.length).to.equal(1)
    processor.refillServers()
    expect(serverRequests.length).to.equal(2)
    await processor.stop()
    processor.refillServers()
    expect(serverRequests.length).to.equal(2)
  })

  it('logs a failure to read the unconfirmed transactions', async function () {
    const { emitter, lines } = makeProcessor({
      fetchTransactions: async () => {
        throw new Error('disk full')
      }
    })
    const rejections: unknown[] = []
    const onRejection = (error: unknown): void => {
      rejections.push(error)
    }
    process.on('unhandledRejection', onRejection)
    try {
      emitter.emit(EngineEvent.BLOCK_HEIGHT_CHANGED, 'uri', 5)
      await settle()
    } finally {
      process.off('unhandledRejection', onRejection)
    }
    expect(rejections).to.deep.equal([])
    const errors = lines.filter(({ level }) => level === 'error')
    expect(errors.length).to.equal(1)
    expect(errors[0].text).to.include('cannot read unconfirmed transactions')
    expect(errors[0].text).to.include('disk full')
  })

  describe('with an unconfirmed transaction', function () {
    /** Counts how often the processor queues the transaction. */
    const checkQueued = async (stop: boolean): Promise<number> => {
      let queued = 0
      const tx = {
        blockHeight: 0,
        inputs: [],
        get txid() {
          ++queued
          return 'txid'
        }
      }
      let finishRead: () => void = () => {}
      const { emitter, processor } = makeProcessor({
        fetchTransactions: async (args: { blockRanges: BlockRange[] }) => {
          // Nothing has confirmed:
          if (args.blockRanges[0].min !== -1) return []
          await new Promise<void>(resolve => (finishRead = resolve))
          return [tx]
        }
      })
      emitter.emit(EngineEvent.BLOCK_HEIGHT_CHANGED, 'uri', 5)
      await settle()
      let isStopped = false
      const stopping = stop
        ? processor.stop().then(() => (isStopped = true))
        : undefined
      await settle()
      // The stop waits for the read:
      expect(isStopped).to.equal(false)
      finishRead()
      await stopping
      await settle()
      return queued
    }

    it('queues it on a new block', async function () {
      expect(await checkQueued(false)).to.equal(1)
    })

    it('queues nothing when it stops during the read', async function () {
      expect(await checkQueued(true)).to.equal(0)
    })
  })
})
