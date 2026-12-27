import { expect } from 'chai'

import {
  EngineEmitter,
  EngineEvent
} from '../../../../src/common/plugin/EngineEmitter'
import { UtxoData } from '../../../../src/common/utxobased/db/types'
import {
  makeUtxoEngineProcessor,
  pickNextTask,
  UtxoEngineProcessor,
  UtxoEngineProcessorConfig
} from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import { delay } from '../../../../src/util/delay'
import { makeFakeIo, makeFakeLog, makeFakePluginInfo } from '../../../utils'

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

describe('pickNextTask on a replaced connection', function () {
  // A legacy address, whose UTXOs need their whole transactions fetched:
  const waiting = {
    processing: false,
    blockHeight: 0,
    path: { format: 'bip44', changeIndex: 0 },
    address: { scriptPubkey: 'script' },
    blockbookUtxo: { txid: 'txid', vout: 0, value: '1' }
  }

  /** Queues two items, and replaces the connection during the first. */
  const replaceDuringFirst = async (
    cacheName: string
  ): Promise<{ left: string[]; value: unknown }> => {
    const taskCache: { [name: string]: object } = {
      addressForTransactionsCache: {},
      addressForUtxosCache: {},
      addressSubscribeCache: {},
      blockbookUtxoCache: {},
      dataLayerUtxoCache: {},
      transactionSpecificUpdateCache: {},
      transactionUpdateCache: {}
    }
    taskCache[cacheName] = { first: { ...waiting }, second: { ...waiting } }
    const oldConnection = {
      addresses: new Set(),
      blockSubscriptionStatus: 'subscribed',
      blockHeight: 1,
      txids: new Set()
    }
    let connection = oldConnection
    let isStopped = false
    // A settings change restarts the engine while the first item waits:
    const restart = (): void => {
      isStopped = true
      connection = { ...oldConnection }
    }
    const query = async function* (): AsyncGenerator<never, unknown> {
      restart()
      return {}
    }
    const fakeCommon = {
      dataLayer: {
        fetchAddress: async () => {
          if (cacheName === 'addressSubscribeCache') restart()
          return { lastQueriedBlockHeight: 0, used: false }
        },
        fetchTransactions: async () => []
      },
      electrumHistoryAddresses: new Set(),
      log: () => undefined,
      makeStaleCheck: () => () => isStopped,
      pluginInfo: makeFakePluginInfo(),
      serverStates: {
        addressQueryTask: query,
        getBlockHeight: () => 0,
        getServerState: () => connection,
        serverCanGetAddress: () => true,
        serverCanGetAddressHistory: () => true,
        serverCanGetTx: () => true,
        serverIsAwareOfAddress: () => true,
        transactionQueryTask: query,
        transactionSpecialQueryTask: query,
        utxoListQueryTask: query
      },
      taskCache,
      walletTools: { addressToScriptPubkey: (address: string) => address }
    }
    // Only the parts pickNextTask reads for one item:
    const common = (fakeCommon as unknown) as CommonParams

    const { value } = await pickNextTask(common, 'wss://a.test').next()
    expect(isStopped).to.equal(true)
    const left = Object.entries(taskCache[cacheName])
      .filter(([, item]) => item.processing === false)
      .map(([name]) => name)
    return { left, value }
  }

  for (const cacheName of [
    'addressForTransactionsCache',
    'addressForUtxosCache',
    'blockbookUtxoCache',
    'transactionSpecificUpdateCache',
    'transactionUpdateCache'
  ]) {
    it(`leaves the rest of ${cacheName} to the new one`, async function () {
      const { left, value } = await replaceDuringFirst(cacheName)
      expect(value).to.equal(false)
      expect(left).to.deep.equal(['second'])
    })
  }

  it('leaves the addresses to subscribe to the new one', async function () {
    const { left, value } = await replaceDuringFirst('addressSubscribeCache')
    expect(value).to.equal(false)
    // The first address was not subscribed yet either:
    expect(left).to.deep.equal(['first', 'second'])
  })
})

describe('store writes when the engine stops', function () {
  const TXID = 'aa'.repeat(32)
  const path = { format: 'bip44', changeIndex: 0, addressIndex: 0 }
  const waiting = { processing: false, path }
  const makeUtxo = (vout: number): UtxoData => ({
    id: `${TXID}_${vout}`,
    txid: TXID,
    vout,
    value: '10',
    scriptPubkey: 'script',
    script: '',
    scriptType: ScriptTypeEnum.p2wpkh,
    blockHeight: 1,
    spent: false
  })
  const txResponse = {
    txid: TXID,
    hex: '',
    blockHeight: 1,
    blockTime: 0,
    fees: '0',
    vin: [
      { addresses: [''], n: 0, sequence: 0, txid: TXID, value: '1', vout: 7 },
      { addresses: [''], n: 1, sequence: 0, txid: TXID, value: '1', vout: 8 }
    ],
    vout: [0, 1].map(n => ({ n, value: '10', addresses: [''], hex: 'script' }))
  }
  // One queued item for each task that writes to the store:
  const queues: { [cacheName: string]: object } = {
    addressForTransactionsCache: { address: { ...waiting, blockHeight: 1 } },
    dataLayerUtxoCache: {
      script: { ...waiting, full: true, utxos: [makeUtxo(0), makeUtxo(1)] }
    },
    transactionSpecificUpdateCache: { [TXID]: { processing: false } },
    transactionUpdateCache: { [TXID]: { processing: false } }
  }

  interface FakeStore {
    address: { [field: string]: unknown }
    calls: string[]
    utxos: Map<string, UtxoData>
    /** Runs one queued item, stopping at the given store call. */
    run: (cacheName: string, stopAtCall?: number) => Promise<void>
  }

  const makeFakeStore = (): FakeStore => {
    const address: FakeStore['address'] = {
      path,
      scriptPubkey: 'script',
      balance: '5',
      lastQueriedBlockHeight: 0,
      used: true
    }
    // An output that has since been spent:
    const utxos = new Map([['old', { ...makeUtxo(5), id: 'old', value: '5' }]])
    const calls: string[] = []

    const run = async (
      cacheName: string,
      stopAtCall?: number
    ): Promise<void> => {
      calls.length = 0
      let isStopped = false
      // The stop lands while the store works on the given call:
      const track = <Args extends unknown[], T>(
        name: string,
        action: (...args: Args) => T
      ) => async (...args: Args): Promise<T> => {
        calls.push(name)
        if (calls.length === stopAtCall) isStopped = true
        return action(...args)
      }
      const query = async function* (): AsyncGenerator<never, unknown> {
        return cacheName === 'addressForTransactionsCache'
          ? {
              transactions: [txResponse, { ...txResponse, txid: 'bb' }],
              txs: 2,
              unconfirmedTxs: 0,
              totalPages: 1
            }
          : txResponse
      }
      const taskCache: { [name: string]: object } = {
        addressForUtxosCache: {},
        addressSubscribeCache: {},
        blockbookUtxoCache: {}
      }
      for (const name of Object.keys(queues)) taskCache[name] = {}
      taskCache[cacheName] = JSON.parse(JSON.stringify(queues[cacheName]))
      const fakeCommon = {
        dataLayer: {
          fetchAddress: track('fetchAddress', () => ({ ...address })),
          fetchTransactions: track('fetchTransactions', () => [
            { ...txResponse, ourOuts: [], outputs: [], ourAmount: '0' }
          ]),
          fetchUtxos: track('fetchUtxos', () => [...utxos.values()]),
          removeUtxos: track('removeUtxos', (ids: string[]) => {
            for (const id of ids) utxos.delete(id)
          }),
          saveAddress: track('saveAddress', (data: object) => {
            Object.assign(address, data)
          }),
          saveTransaction: track('saveTransaction', ({ tx }) => tx),
          saveUtxo: track('saveUtxo', (utxo: UtxoData) => {
            utxos.set(utxo.id, utxo)
          })
        },
        electrumHistoryAddresses: new Set(),
        emitter: { emit: () => true },
        lock: { acquireAsync: async () => {}, release: () => {} },
        log: makeFakeLog(),
        makeStaleCheck: () => () => isStopped,
        maxSeenTxBlockHeight: 0,
        pendingTimeouts: new Set(),
        pluginInfo: makeFakePluginInfo(),
        seenTxCheckpoint: () => undefined,
        serverStates: {
          addressQueryTask: query,
          getServerState: () => ({
            addresses: new Set(),
            blockHeight: 1,
            blockSubscriptionStatus: 'subscribed',
            txids: new Set()
          }),
          serverCanGetAddressHistory: () => true,
          serverCanGetTx: () => true,
          transactionQueryTask: query,
          transactionSpecialQueryTask: query
        },
        taskCache,
        updateProgressRatio: async () => {},
        updateSeenTxCheckpoint: () => {},
        walletFormats: [],
        walletInfo: { id: 'fake-wallet-id' },
        walletTools: { addressToScriptPubkey: () => 'script' }
      }
      const common = (fakeCommon as unknown) as CommonParams
      await pickNextTask(common, 'wss://a.test').next()
    }
    return { address, calls, run, utxos }
  }

  for (const cacheName of Object.keys(queues)) {
    it(`ends the writes for ${cacheName}`, async function () {
      const complete = makeFakeStore()
      await complete.run(cacheName)
      expect(complete.calls.join()).to.include('save')

      for (let call = 1; call <= complete.calls.length; ++call) {
        const store = makeFakeStore()
        await store.run(cacheName, call)
        const late = store.calls
          .slice(call)
          .filter(name => !name.startsWith('fetch'))
        expect(late, `after ${complete.calls[call - 1]} #${call}`).to.eql([])
      }
    })
  }

  it('corrects a balance that a stop left behind', async function () {
    const complete = makeFakeStore()
    await complete.run('dataLayerUtxoCache')
    expect(complete.address.balance).to.equal('20')

    for (let call = 1; call <= complete.calls.length; ++call) {
      const store = makeFakeStore()
      await store.run('dataLayerUtxoCache', call)
      // The next start queries the address again:
      await store.run('dataLayerUtxoCache')
      expect(store.address.balance, `after call #${call}`).to.equal('20')
      expect([...store.utxos.keys()]).to.eql([`${TXID}_0`, `${TXID}_1`])
    }
  })
})

describe('pickNextTask when the engine stops during a query', function () {
  const TXID = 'aa'.repeat(32)
  const address = { path: { format: 'bip44', changeIndex: 0 } }
  const waiting = { processing: false, path: address.path }
  // One queued item for each kind of server query:
  const queues: { [cacheName: string]: object } = {
    addressForTransactionsCache: { address: { ...waiting, blockHeight: 0 } },
    addressForUtxosCache: { address: { ...waiting } },
    blockbookUtxoCache: {
      [`${TXID}_0`]: {
        ...waiting,
        address,
        blockbookUtxo: { txid: TXID, vout: 0, value: '1' },
        requiredCount: 1
      }
    },
    transactionSpecificUpdateCache: { [TXID]: { processing: false } },
    transactionUpdateCache: { [TXID]: { processing: false } }
  }

  const stopDuringQuery = async (
    cacheName: string,
    reply: () => unknown
  ): Promise<{ caches: object; result: unknown; writes: string[] }> => {
    const taskCache: { [name: string]: object } = {
      addressSubscribeCache: {},
      dataLayerUtxoCache: {}
    }
    for (const name of Object.keys(queues)) taskCache[name] = {}
    taskCache[cacheName] = JSON.parse(JSON.stringify(queues[cacheName]))

    const writes: string[] = []
    let isStopped = false
    const query = async function* (): AsyncGenerator<never, unknown> {
      isStopped = true
      return reply()
    }
    const save = (name: string) => async () => {
      writes.push(name)
    }
    const fakeCommon = {
      dataLayer: {
        fetchAddress: async () => ({ ...address, lastQueriedBlockHeight: 0 }),
        fetchTransactions: async ({ txId }: { txId?: string }) =>
          cacheName === 'blockbookUtxoCache' ? [] : [{ txid: txId }],
        saveAddress: save('saveAddress'),
        saveTransaction: save('saveTransaction')
      },
      electrumHistoryAddresses: new Set(),
      emitter: { emit: (name: string) => writes.push(name) },
      log: () => undefined,
      makeStaleCheck: () => () => isStopped,
      pluginInfo: makeFakePluginInfo(),
      serverStates: {
        addressQueryTask: query,
        getServerState: () => ({
          addresses: new Set(),
          blockHeight: 1,
          blockSubscriptionStatus: 'subscribed',
          txids: new Set()
        }),
        serverCanGetAddress: () => true,
        serverCanGetAddressHistory: () => true,
        serverCanGetTx: () => true,
        transactionQueryTask: query,
        transactionSpecialQueryTask: query,
        utxoListQueryTask: query
      },
      taskCache,
      walletTools: { addressToScriptPubkey: (value: string) => value }
    }
    const common = (fakeCommon as unknown) as CommonParams
    const { value } = await pickNextTask(common, 'wss://a.test').next()
    expect(isStopped).to.equal(true)
    return { caches: taskCache, result: value, writes }
  }

  for (const cacheName of Object.keys(queues)) {
    it(`drops the reply for ${cacheName}`, async function () {
      const { caches, result, writes } = await stopDuringQuery(cacheName, () =>
        cacheName === 'addressForUtxosCache'
          ? [{ txid: TXID, vout: 0, value: '1' }]
          : { blockHeight: 1, totalPages: 1, txs: 1, unconfirmedTxs: 0 }
      )
      expect(result).to.equal(false)
      expect(writes).to.deep.equal([])
      for (const cache of Object.values(caches)) expect(cache).to.eql({})
    })

    it(`does not queue a failed ${cacheName} item again`, async function () {
      const { caches, result, writes } = await stopDuringQuery(
        cacheName,
        () => {
          throw new Error('disconnected')
        }
      )
      expect(result).to.equal(false)
      expect(writes).to.deep.equal([])
      for (const cache of Object.values(caches)) expect(cache).to.eql({})
    })
  }
})

describe('UtxoEngineProcessor start and stop', function () {
  let balanceEvents: number
  let refills: number
  let releaseAddresses: () => void
  let fetchAddress: () => Promise<unknown>
  let processor: UtxoEngineProcessor

  beforeEach(() => {
    balanceEvents = 0
    refills = 0
    releaseAddresses = () => {}
    const addressesReleased = new Promise<void>(resolve => {
      releaseAddresses = resolve
    })
    fetchAddress = async () => {
      await addressesReleased
      return { scriptPubkey: 'script', balance: '1' }
    }
    const emitter = new EngineEmitter()
    emitter.on(EngineEvent.ADDRESS_BALANCE_CHANGED, () => {
      balanceEvents++
    })
    // Only the parts a start reads, with the stored addresses held back until
    // the test releases them:
    const config = {
      dataLayer: {
        fetchAddress: async () => await fetchAddress(),
        lastUsedIndexByFormatPath: async () => -1,
        numAddressesByFormatPath: () => 1
      },
      emitter,
      engineOptions: { log: makeFakeLog() },
      initOptions: {},
      io: makeFakeIo(),
      pluginInfo: makeFakePluginInfo(),
      pluginState: {
        getLocalServers: () => {
          refills++
          return []
        },
        hasQuarantinedServers: () => false
      },
      seenTxCheckpoint: () => undefined,
      walletInfo: {
        id: 'fake-wallet-id',
        type: 'wallet:bitcoin',
        keys: { privateKeyFormat: 'bip44', walletFormats: ['bip44'] }
      },
      walletTools: {
        scriptPubkeyToAddress: () => ({ address: 'address' })
      }
    }
    processor = makeUtxoEngineProcessor(
      (config as unknown) as UtxoEngineProcessorConfig
    )
  })

  afterEach(async () => {
    await processor.stop()
  })

  it('refills its servers once the addresses load', async () => {
    const started = processor.start()
    expect(refills).to.equal(0)
    releaseAddresses()
    await started
    await delay(50)

    expect(balanceEvents).to.equal(1)
    expect(refills).to.equal(1)
  })

  it('drops the address load a stop interrupts', async () => {
    const started = processor.start()
    await processor.stop()
    releaseAddresses()
    await started
    await delay(50)

    expect(balanceEvents).to.equal(0)
    expect(refills).to.equal(0)
  })

  it('joins a second start to the one still loading', async () => {
    const first = processor.start()
    const second = processor.start()
    await delay(50)
    expect(refills).to.equal(0)
    releaseAddresses()
    await Promise.all([first, second])
    await delay(50)

    expect(balanceEvents).to.equal(1)
    expect(refills).to.equal(1)
  })

  it('refills again after a stop and a new start', async () => {
    releaseAddresses()
    await processor.start()
    await processor.stop()
    await processor.start()
    await delay(50)

    expect(refills).to.equal(2)
  })

  it('leaves the refill to the new start when a stop interrupts', async () => {
    const releases: Array<() => void> = []
    fetchAddress = async () => {
      await new Promise<void>(resolve => releases.push(resolve))
      return { scriptPubkey: 'script', balance: '1' }
    }
    const first = processor.start()
    await processor.stop()
    const second = processor.start()
    expect(releases).to.have.lengthOf(2)

    // Only the interrupted load answers:
    releases[0]()
    await first
    await delay(50)
    expect(balanceEvents).to.equal(0)
    expect(refills).to.equal(0)

    // The new load reads one address per branch:
    releases[1]()
    await delay(20)
    expect(releases).to.have.lengthOf(3)
    releases[2]()
    await second
    await delay(50)
    expect(balanceEvents).to.equal(1)
    expect(refills).to.equal(1)
  })

  it('starts again after its addresses fail to load', async () => {
    const loadAddress = fetchAddress
    fetchAddress = async () => {
      throw new Error('disk error')
    }
    const failure = await processor.start().catch((error: unknown) => error)
    expect(String(failure)).to.include('disk error')
    expect(refills).to.equal(0)

    fetchAddress = loadAddress
    releaseAddresses()
    await processor.start()
    await delay(50)

    expect(balanceEvents).to.equal(1)
    expect(refills).to.equal(1)
  })

  it('waits for an address load that a gap limit call began', async () => {
    const loaded = processor.addGapLimitAddresses([])
    await delay(20)
    const started = processor.start()
    await delay(20)
    expect(refills).to.equal(0)

    releaseAddresses()
    await Promise.all([loaded, started])
    await delay(50)
    expect(balanceEvents).to.equal(1)
    expect(refills).to.equal(1)
  })

  it('ignores a server refresh until its addresses load', async () => {
    const started = processor.start()
    processor.refillServers()
    await delay(50)
    expect(refills).to.equal(0)

    releaseAddresses()
    await started
    await delay(50)
    expect(refills).to.equal(1)
  })
})
