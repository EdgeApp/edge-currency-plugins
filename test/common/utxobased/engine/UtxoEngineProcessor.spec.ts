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
        full: true,
        path,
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

  describe('reports the balance', function () {
    /** Has the server list these coins, and saves the answer */
    const answer = async (
      common: CommonParams,
      utxos: UtxoData[]
    ): Promise<void> => {
      common.taskCache.dataLayerUtxoCache[SCRIPT_PUBKEY] = {
        full: true,
        path,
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
