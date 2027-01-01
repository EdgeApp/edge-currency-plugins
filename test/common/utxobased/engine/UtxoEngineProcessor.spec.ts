import { Mutex } from 'async-mutex'
import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'

import {
  EngineEmitter,
  EngineEvent
} from '../../../../src/common/plugin/EngineEmitter'
import { makeDataLayer } from '../../../../src/common/utxobased/db/DataLayer'
import {
  makeAddressData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import AwaitLock from '../../../../src/common/utxobased/engine/await-lock'
import {
  makeUtxoEngineProcessor,
  pickNextTask,
  UtxoEngineProcessor,
  UtxoEngineProcessorConfig
} from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import { testLog } from '../../../util/testLog'
import { makeFakeIo, makeFakePluginInfo } from '../../../utils'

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

describe('pickNextTask with server answers', function () {
  const ADDRESS = 'address-1'
  const SCRIPT_PUBKEY = 'script-1'
  const OTHER_ADDRESS = 'address-2'
  const OTHER_SCRIPT_PUBKEY = 'script-2'
  const SERVER = 'wss://example.com'
  const path = { format: 'bip84' as const, changeIndex: 0 as const }

  const makeCommon = async (): Promise<CommonParams> => {
    const dataLayer = await makeDataLayer({ disklet: makeMemoryDisklet() })
    await dataLayer.saveAddress(
      makeAddressData({
        scriptPubkey: SCRIPT_PUBKEY,
        path: { ...path, addressIndex: 0 }
      })
    )
    const fakeCommon = {
      dataLayer,
      electrumHistoryAddresses: new Set(),
      emitter: new EngineEmitter(),
      lock: new AwaitLock(),
      log: testLog,
      pendingTimeouts: new Set(),
      utxoRetries: new Map(),
      utxoQueryCount: 0,
      answeredUtxoQueries: new Map(),
      pluginInfo: bitcoin,
      serverStates: {
        getServerState: () => ({ blockSubscriptionStatus: 'subscribed' })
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
      utxoLock: new Mutex(),
      walletFormats: [],
      walletTools: {
        scriptPubkeyToAddress: () => ({ address: ADDRESS })
      }
    }
    // Only the parts pickNextTask reads to save an answer:
    return (fakeCommon as unknown) as CommonParams
  }

  const pickTask = async (
    common: CommonParams
  ): Promise<IteratorResult<unknown, boolean>> =>
    await pickNextTask(common, SERVER).next()

  describe('asks again later when it cannot save an answer', function () {
    const timers: Array<{ callback: () => void; delay?: number }> = []

    beforeEach(function () {
      timers.length = 0
    })

    /** Saves an empty answer, or fails to */
    const answer = async (
      common: CommonParams,
      fails: boolean
    ): Promise<IteratorResult<unknown, boolean>> => {
      common.dataLayer.fetchUtxos = async () => {
        if (fails) throw new Error('disk failure')
        return []
      }
      common.taskCache.dataLayerUtxoCache[SCRIPT_PUBKEY] = {
        path,
        requiredCount: 0,
        txHexes: new Map(),
        utxos: []
      }

      const { setTimeout } = global
      const fakeSetTimeout = (callback: () => void, delay?: number): number =>
        timers.push({ callback, delay })
      global.setTimeout = (fakeSetTimeout as unknown) as typeof setTimeout
      try {
        return await pickTask(common)
      } finally {
        global.setTimeout = setTimeout
      }
    }

    it('leaves the server free until then', async function () {
      const common = await makeCommon()
      const { taskCache } = common

      expect(await answer(common, true)).to.deep.equal({
        done: true,
        value: true
      })
      expect(taskCache.dataLayerUtxoCache).to.deep.equal({})
      expect(taskCache.addressForUtxosCache).to.deep.equal({})
      expect(common.utxoLock.isLocked()).to.equal(false)
      expect(timers.map(timer => timer.delay)).to.deep.equal([10000])

      timers[0].callback()
      expect(taskCache.addressForUtxosCache).to.deep.equal({
        [ADDRESS]: { processing: false, path }
      })
    })

    it('waits twice as long after each failure, up to 10 minutes', async function () {
      const common = await makeCommon()
      for (let i = 0; i < 8; ++i) {
        await answer(common, true)
        timers[i].callback()
      }
      expect(timers.map(timer => timer.delay)).to.deep.equal([
        10000,
        20000,
        40000,
        80000,
        160000,
        320000,
        600000,
        600000
      ])
    })

    it('has one timer for two failed answers', async function () {
      const common = await makeCommon()
      await answer(common, true)
      await answer(common, true)
      expect(timers.length).to.equal(1)
    })

    it('starts over once an answer is saved', async function () {
      const common = await makeCommon()
      const { taskCache } = common
      await answer(common, true)
      timers[0].callback()
      const query = taskCache.addressForUtxosCache[ADDRESS]
      query.processing = true
      await answer(common, true)
      await answer(common, false)

      // The timer of the last failure has nothing left to ask:
      timers[1].callback()
      expect(taskCache.addressForUtxosCache[ADDRESS]).to.equal(query)

      await answer(common, true)
      expect(timers.map(timer => timer.delay)).to.deep.equal([
        10000,
        20000,
        10000
      ])
    })
  })

  describe('gathers the coins of a legacy address', function () {
    const legacyPath = { format: 'bip44' as const, changeIndex: 0 as const }
    const [txidA, txidB, txidC] = ['aa', 'bb', 'cc'].map(hex => hex.repeat(32))

    /** A wallet whose open requests yield what they ask for */
    const makeLegacyCommon = async (): Promise<CommonParams> => {
      const common = await makeCommon()
      await common.dataLayer.saveAddress(
        makeAddressData({
          scriptPubkey: SCRIPT_PUBKEY,
          path: { ...legacyPath, addressIndex: 0 }
        })
      )
      const request = function* (_serverUri: string, subject: string): any {
        return yield subject
      }
      Object.assign(common.serverStates, {
        getServerState: () => ({
          addresses: new Set(),
          blockSubscriptionStatus: 'subscribed'
        }),
        serverCanGetAddress: () => true,
        serverCanGetTx: () => true,
        transactionQueryTask: request,
        utxoListQueryTask: request
      })
      Object.assign(common.walletTools, {
        addressToScriptPubkey: () => SCRIPT_PUBKEY
      })
      return common
    }

    const askForCoins = (common: CommonParams): void => {
      common.taskCache.addressForUtxosCache[ADDRESS] = {
        path: legacyPath,
        processing: false
      }
    }
    // The server's replies, in the type that an open task takes:
    const coins = (...txids: string[]): never =>
      (txids.map(txid => ({ txid, vout: 0, value: '100' })) as unknown) as never
    const tx = (txid: string): never =>
      (({
        txid,
        hex: txid.slice(0, 4),
        blockHeight: 1,
        vin: [],
        vout: []
      } as unknown) as never)

    /** Has the server answer with these coins, while none is waiting */
    const answerCoins = async (
      common: CommonParams,
      ...txids: string[]
    ): Promise<void> => {
      askForCoins(common)
      const task = pickNextTask(common, SERVER)
      expect((await task.next()).value).to.equal(ADDRESS)
      await task.next(coins(...txids))
    }

    /** Runs a task whose requests should be for these transactions, in order */
    const fetchTxs = async (
      common: CommonParams,
      ...txids: string[]
    ): Promise<void> => {
      const task = pickNextTask(common, SERVER)
      let result = await task.next()
      for (const txid of txids) {
        expect(result.value).to.equal(txid)
        result = await task.next(tx(txid))
      }
      expect(result.done).to.equal(true)
    }

    const expectGathered = (common: CommonParams, ...txids: string[]): void => {
      const { blockbookUtxoCache, dataLayerUtxoCache } = common.taskCache
      expect(blockbookUtxoCache).to.deep.equal({})
      const { requiredCount, utxos } = dataLayerUtxoCache[SCRIPT_PUBKEY]
      expect(requiredCount).to.equal(txids.length)
      expect(
        utxos.map(({ txid, script }) => ({ txid, script }))
      ).to.have.deep.members(
        txids.map(txid => ({ txid, script: txid.slice(0, 4) }))
      )
    }

    it('from a newer answer, without fetching a transaction again', async function () {
      const common = await makeLegacyCommon()
      await answerCoins(common, txidA, txidB)
      const first = pickNextTask(common, SERVER)
      expect((await first.next()).value).to.equal(txidA)

      // This task gets the other coin, and then the newer answer:
      askForCoins(common)
      const second = pickNextTask(common, SERVER)
      expect((await second.next()).value).to.equal(txidB)
      expect((await second.next(tx(txidB))).value).to.equal(ADDRESS)
      await second.next(coins(txidA, txidB, txidC))

      // The transaction of the older answer's other coin comes after it:
      await first.next(tx(txidA))
      await fetchTxs(common, txidC)
      expectGathered(common, txidA, txidB, txidC)
    })

    it('without those of an older answer', async function () {
      const common = await makeLegacyCommon()
      await answerCoins(common, txidA)
      const older = pickNextTask(common, SERVER)
      expect((await older.next()).value).to.equal(txidA)
      await answerCoins(common, txidB, txidC)
      await older.next(tx(txidA))

      await fetchTxs(common, txidB, txidC)
      expectGathered(common, txidB, txidC)
    })

    it('that a newer answer no longer lists', async function () {
      const common = await makeLegacyCommon()
      askForCoins(common)
      const firstQuery = pickNextTask(common, SERVER)
      await firstQuery.next()
      askForCoins(common)
      const secondQuery = pickNextTask(common, SERVER)
      await secondQuery.next()

      // The second answer arrives while a coin of the first still waits:
      await firstQuery.next(coins(txidA, txidB))
      const older = pickNextTask(common, SERVER)
      expect((await older.next()).value).to.equal(txidA)
      await secondQuery.next(coins(txidC))
      await older.next(tx(txidA))

      await fetchTxs(common, txidC)
      expectGathered(common, txidC)
    })

    it('that a newer answer lists too', async function () {
      const common = await makeLegacyCommon()
      askForCoins(common)
      const firstQuery = pickNextTask(common, SERVER)
      await firstQuery.next()
      askForCoins(common)
      const secondQuery = pickNextTask(common, SERVER)
      await secondQuery.next()

      // A task waits for one coin of the older answer. Once it has that, it
      // must leave the other one to the newer answer:
      await firstQuery.next(coins(txidA, txidB))
      const older = pickNextTask(common, SERVER)
      expect((await older.next()).value).to.equal(txidA)
      await secondQuery.next(coins(txidB, txidC))
      expect((await older.next(tx(txidA))).done).to.equal(true)

      await fetchTxs(common, txidB, txidC)
      expectGathered(common, txidB, txidC)
    })

    it('for each address, whichever is answered first', async function () {
      const common = await makeLegacyCommon()
      const { taskCache } = common
      await common.dataLayer.saveAddress(
        makeAddressData({
          scriptPubkey: OTHER_SCRIPT_PUBKEY,
          path: { ...legacyPath, addressIndex: 1 }
        })
      )
      Object.assign(common.walletTools, {
        addressToScriptPubkey: (address: string) =>
          address === ADDRESS ? SCRIPT_PUBKEY : OTHER_SCRIPT_PUBKEY
      })
      askForCoins(common)
      const first = pickNextTask(common, SERVER)
      expect((await first.next()).value).to.equal(ADDRESS)
      taskCache.addressForUtxosCache[OTHER_ADDRESS] = {
        path: legacyPath,
        processing: false
      }
      const second = pickNextTask(common, SERVER)
      expect((await second.next()).value).to.equal(OTHER_ADDRESS)

      await second.next(coins(txidB))
      await first.next(coins(txidA))
      expect(taskCache.dataLayerUtxoCache).to.have.all.keys(
        SCRIPT_PUBKEY,
        OTHER_SCRIPT_PUBKEY
      )
    })

    it('from a second server that answers later', async function () {
      const common = await makeLegacyCommon()
      askForCoins(common)
      const slow = pickNextTask(common, SERVER)
      await slow.next()
      askForCoins(common)
      const behind = pickNextTask(common, 'wss://other.example.com')
      await behind.next()

      // The server that was asked last is behind, and answers first:
      await behind.next(coins(txidA))
      await slow.next(coins(txidA, txidB))
      await fetchTxs(common, txidA, txidB)
      expectGathered(common, txidA, txidB)
    })

    it('that an answer lists twice', async function () {
      const common = await makeLegacyCommon()
      await answerCoins(common, txidA, txidA)
      await fetchTxs(common, txidA)
      expectGathered(common, txidA)
    })

    it('again after a request fails', async function () {
      const common = await makeLegacyCommon()
      await answerCoins(common, txidA)
      const task = pickNextTask(common, SERVER)
      expect((await task.next()).value).to.equal(txidA)
      await task.throw(new Error('Timeout'))

      await fetchTxs(common, txidA)
      expectGathered(common, txidA)
    })

    it('and still subscribes to an address that has none', async function () {
      const common = await makeLegacyCommon()
      const serverState = {
        addresses: new Set<string>(),
        blockSubscriptionStatus: 'subscribed'
      }
      Object.assign(common.serverStates, { getServerState: () => serverState })
      await answerCoins(common)
      expect([...serverState.addresses]).to.deep.equal([])
      // Saves that answer:
      await fetchTxs(common)
      await answerCoins(common, txidA)
      expect([...serverState.addresses]).to.deep.equal([ADDRESS])
    })

    /** Makes the next read of a stored transaction fail */
    const failNextRead = (common: CommonParams): void => {
      const { fetchTransactions } = common.dataLayer
      common.dataLayer.fetchTransactions = async () => {
        common.dataLayer.fetchTransactions = fetchTransactions
        throw new Error('Failed read')
      }
    }

    /** Runs a task, and returns the callbacks of the retries it starts */
    const collectRetries = async (
      task: () => Promise<unknown>
    ): Promise<Array<() => void>> => {
      const { setTimeout } = global
      const out: Array<() => void> = []
      const fakeSetTimeout = (callback: () => void, delay?: number): unknown =>
        delay === 10000 ? out.push(callback) : setTimeout(callback, delay)
      global.setTimeout = (fakeSetTimeout as unknown) as typeof setTimeout
      try {
        await task()
      } finally {
        global.setTimeout = setTimeout
      }
      return out
    }

    it('from another answer after a failed read', async function () {
      const common = await makeLegacyCommon()
      const { taskCache } = common
      await answerCoins(common, txidA, txidB)
      failNextRead(common)
      await fetchTxs(common)
      const retries = await collectRetries(async () => await pickTask(common))
      expect(retries.length).to.equal(1)
      expect(taskCache.dataLayerUtxoCache).to.deep.equal({})
      // The other coin is not fetched for an answer that is gone:
      await fetchTxs(common)
      expect(taskCache.blockbookUtxoCache).to.deep.equal({})

      retries[0]()
      const task = pickNextTask(common, SERVER)
      expect((await task.next()).value).to.equal(ADDRESS)
      await task.next(coins(txidA, txidB))
      await fetchTxs(common, txidA, txidB)
      expectGathered(common, txidA, txidB)
    })

    it('from a newer answer when a read of the older one fails', async function () {
      const common = await makeLegacyCommon()
      const { dataLayer } = common
      const { fetchTransactions } = dataLayer
      await answerCoins(common, txidA)
      let failRead = (_error: Error): void => undefined
      dataLayer.fetchTransactions = async () => {
        dataLayer.fetchTransactions = fetchTransactions
        return await new Promise((resolve, reject) => {
          failRead = reject
        })
      }
      // This runs up to the read:
      const older = pickTask(common)
      expect(dataLayer.fetchTransactions).to.equal(fetchTransactions)

      await answerCoins(common, txidB)
      failRead(new Error('Failed read'))
      await older
      expect(common.pendingTimeouts.size).to.equal(0)
      await fetchTxs(common, txidB)
      expectGathered(common, txidB)
      expect(common.pendingTimeouts.size).to.equal(0)
    })

    it('again when a read fails while an older answer is saved', async function () {
      const common = await makeLegacyCommon()
      const { taskCache } = common
      await answerCoins(common, txidA)
      await fetchTxs(common, txidA)
      const release = await common.utxoLock.acquire()
      const older = pickTask(common)

      await answerCoins(common, txidB)
      failNextRead(common)
      await fetchTxs(common)
      const retries = await collectRetries(async () => {
        const newer = pickTask(common)
        release()
        await Promise.all([older, newer])
      })
      expect(retries.length).to.equal(1)
      retries[0]()
      expect(taskCache.addressForUtxosCache).to.have.all.keys(ADDRESS)
    })

    it('from a newer answer when a request of the older one fails', async function () {
      const common = await makeLegacyCommon()
      await answerCoins(common, txidA)
      const older = pickNextTask(common, SERVER)
      expect((await older.next()).value).to.equal(txidA)
      await answerCoins(common, txidA, txidB)
      await older.throw(new Error('Timeout'))

      await fetchTxs(common, txidA, txidB)
      expectGathered(common, txidA, txidB)
    })
  })

  describe('reports the balance', function () {
    /** Has the server list these coins, and saves the answer */
    const answer = async (
      common: CommonParams,
      utxos: UtxoData[]
    ): Promise<void> => {
      common.taskCache.dataLayerUtxoCache[SCRIPT_PUBKEY] = {
        path,
        requiredCount: utxos.length,
        txHexes: new Map(),
        utxos
      }
      await pickTask(common)
    }

    const makeCoin = (id: number): UtxoData => ({
      id: `${String(id).repeat(64)}_0`,
      txid: String(id).repeat(64),
      vout: 0,
      value: '100',
      scriptPubkey: SCRIPT_PUBKEY,
      script: SCRIPT_PUBKEY,
      scriptType: ScriptTypeEnum.p2wpkh,
      blockHeight: 1,
      spent: false
    })

    const watchBalance = (common: CommonParams): string[] => {
      const out: string[] = []
      common.emitter.on(
        EngineEvent.ADDRESS_BALANCE_CHANGED,
        async (_currencyCode, changes) => {
          out.push(...changes.map(change => change.balance))
        }
      )
      return out
    }

    it('when an address with no saved balance is emptied', async function () {
      const common = await makeCommon()
      const balances = watchBalance(common)
      await common.dataLayer.saveUtxo(makeCoin(1))

      await answer(common, [])

      expect(balances).to.deep.equal(['0'])
    })

    it('later when the emptied address is missing', async function () {
      const common = await makeCommon()
      const { dataLayer, pendingTimeouts } = common
      const balances = watchBalance(common)
      await dataLayer.saveUtxo(makeCoin(1))
      dataLayer.fetchAddress = async () => undefined

      await answer(common, [])

      expect(balances).to.deep.equal([])
      expect(pendingTimeouts.size).to.equal(1)
      pendingTimeouts.forEach(timeout => clearTimeout(timeout))
    })

    it('once it is saved', async function () {
      const common = await makeCommon()
      const { dataLayer, pendingTimeouts } = common
      const balances = watchBalance(common)
      await answer(common, [makeCoin(1)])
      expect(balances).to.deep.equal(['100'])

      // The save after a payment fails, so nothing is reported:
      const { saveAddress } = dataLayer
      dataLayer.saveAddress = async () => {
        throw new Error('disk failure')
      }
      await answer(common, [makeCoin(1), makeCoin(2)])
      dataLayer.saveAddress = saveAddress
      pendingTimeouts.forEach(timeout => clearTimeout(timeout))
      expect(balances).to.deep.equal(['100'])

      // The next answer is the same, and does report it:
      await answer(common, [makeCoin(1), makeCoin(2)])
      expect(balances).to.deep.equal(['100', '200'])

      // Nothing changed, so nothing is reported:
      await answer(common, [makeCoin(1), makeCoin(2)])
      expect(balances).to.deep.equal(['100', '200'])
    })
  })
})

describe('processUtxos', function () {
  const makeProcessor = async (): Promise<UtxoEngineProcessor> => {
    const fakeConfig = {
      dataLayer: await makeDataLayer({ disklet: makeMemoryDisklet() }),
      emitter: new EngineEmitter(),
      engineOptions: { log: testLog },
      initOptions: {},
      io: makeFakeIo(),
      pluginInfo: makeFakePluginInfo(),
      pluginState: {},
      seenTxCheckpoint: () => undefined,
      walletInfo: { id: '!', keys: { walletFormats: [] } },
      walletTools: {}
    }
    // Only the parts a processor with no servers reads:
    return makeUtxoEngineProcessor(
      (fakeConfig as unknown) as UtxoEngineProcessorConfig
    )
  }

  it('reads the coins of one save after the save before it', async function () {
    const processor = await makeProcessor()
    const events: string[] = []
    let finishFirst = (): void => undefined

    const first = processor.processUtxos(async () => {
      events.push('first reads')
      await new Promise<void>(resolve => {
        finishFirst = resolve
      })
      events.push('first is done')
      return []
    })
    const second = processor.processUtxos(async () => {
      events.push('second reads')
      return []
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(events).to.deep.equal(['first reads'])

    finishFirst()
    await Promise.all([first, second])
    expect(events).to.deep.equal([
      'first reads',
      'first is done',
      'second reads'
    ])
  })

  it('saves the next send after one fails', async function () {
    const processor = await makeProcessor()
    let failure: unknown
    let reads = 0

    const failing = processor
      .processUtxos(async () => {
        throw new Error('disk failure')
      })
      .catch((error: unknown) => {
        failure = error
      })
    const next = processor.processUtxos(async () => {
      ++reads
      return []
    })
    await Promise.all([failing, next])

    expect(String(failure)).to.equal('Error: disk failure')
    expect(reads).to.equal(1)
  })
})
