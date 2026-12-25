import { expect } from 'chai'

import { removeItem } from '../../../../src/common/plugin/utils'
import { pickNextTask } from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'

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

describe('pickNextTask with overlapping replies', function () {
  const PATH = { format: 'bip44', changeIndex: 0 } as const
  const UTXOS = ['tx-1', 'tx-2'].map(txid => ({ txid, vout: 0, value: '1' }))

  /** A legacy wallet with one address, which has none of its transactions. */
  const makeCommon = (): CommonParams => {
    const fakeCommon = {
      dataLayer: {
        fetchAddress: async (scriptPubkey: string) => ({
          path: { ...PATH, addressIndex: 0 },
          scriptPubkey
        }),
        fetchTransactions: async () => [undefined]
      },
      electrumHistoryAddresses: new Set(),
      log: () => undefined,
      pluginInfo: bitcoin,
      serverStates: {
        getServerState: () => ({ addresses: new Set() }),
        serverCanGetAddress: () => true,
        serverCanGetTx: () => true,
        *transactionQueryTask(_uri: string, txid: string) {
          return yield { method: 'getTransaction', params: txid }
        },
        *utxoListQueryTask(_uri: string, address: string) {
          return yield { method: 'getAccountUtxo', params: address }
        }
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
      walletTools: { addressToScriptPubkey: () => 'script' }
    }
    // Only the parts pickNextTask reads to gather an address's UTXOs:
    return (fakeCommon as unknown) as CommonParams
  }

  const pick = (common: CommonParams): ReturnType<typeof pickNextTask> =>
    pickNextTask(common, 'wss://blockbook.example.com/websocket')

  /** Queries the address, and leaves its UTXOs in the queue. */
  const takeReply = async (common: CommonParams): Promise<void> => {
    // Without the queued UTXOs, the next pick asks about the address:
    const { addressForUtxosCache, blockbookUtxoCache } = common.taskCache
    const queued = { ...blockbookUtxoCache }
    for (const id of Object.keys(queued)) removeItem(blockbookUtxoCache, id)
    addressForUtxosCache.address = { processing: false, path: PATH }
    const query = pick(common)
    await query.next()
    Object.assign(blockbookUtxoCache, queued)
    await query.next(UTXOS as any)
  }

  it('keeps the queued UTXO when an older fetch fails', async function () {
    const common = makeCommon()
    const { blockbookUtxoCache } = common.taskCache
    await takeReply(common)
    const olderFetch = pick(common)
    expect((await olderFetch.next()).value).to.deep.equal({
      method: 'getTransaction',
      params: 'tx-1'
    })

    await takeReply(common)
    const queued = blockbookUtxoCache['tx-1_0']
    await olderFetch.throw(new Error('Not found'))

    expect(blockbookUtxoCache['tx-1_0']).to.equal(queued)
  })

  it('leaves the queue of a newer reply to the next pick', async function () {
    const common = makeCommon()
    const { blockbookUtxoCache } = common.taskCache
    await takeReply(common)
    const olderFetch = pick(common)
    await olderFetch.next()

    await takeReply(common)
    const queued = { ...blockbookUtxoCache }
    const tx = { txid: 'tx-1', hex: '', blockHeight: 1, vin: [], vout: [] }
    const { done } = await olderFetch.next(tx as any)

    expect(done).to.equal(true)
    expect(queued).to.have.all.keys('tx-1_0', 'tx-2_0')
    expect(blockbookUtxoCache).to.deep.equal(queued)
  })
})
