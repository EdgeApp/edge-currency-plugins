import { expect } from 'chai'

import { pickNextTask } from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'

type CommonParams = Parameters<typeof pickNextTask>[0]

const makeTaskCache = (): CommonParams['taskCache'] => ({
  addressForTransactionsCache: {},
  addressForUtxosCache: {},
  addressSubscribeCache: {},
  blockbookUtxoCache: {},
  dataLayerUtxoCache: {},
  transactionSpecificUpdateCache: {},
  transactionUpdateCache: {}
})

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
      taskCache: makeTaskCache()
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

describe('pickNextTask while the engine loads its addresses', function () {
  it('only subscribes to blocks until every address is loaded', async function () {
    const picked: string[] = []
    const serverState = { blockSubscriptionStatus: 'unsubscribed' }
    const path = { format: 'bip84', changeIndex: 1 }
    const fakeCommon = {
      addressesLoaded: false,
      dataLayer: { fetchAddress: async () => undefined },
      electrumHistoryAddresses: new Set(),
      serverStates: {
        getBlockHeight: () => 0,
        getServerState: () => serverState,
        serverCanGetAddress: () => true,
        serverIsAwareOfAddress: () => false,
        utxoListQueryTask: function* (_uri: string, address: string) {
          picked.push(`query ${address}`)
          yield { method: 'getAccountUtxo', params: {} }
        },
        watchAddresses: (_uri: string, addresses: string[]) => {
          picked.push(`watch ${addresses.join()}`)
        },
        watchBlocks: () => {
          picked.push('watch blocks')
          serverState.blockSubscriptionStatus = 'subscribed'
        }
      },
      taskCache: {
        ...makeTaskCache(),
        // A query that a stop interrupted:
        addressForUtxosCache: { 'address-1': { path, processing: false } },
        // An address that a saved transaction added:
        addressSubscribeCache: { 'address-2': { path, processing: false } }
      },
      walletTools: { addressToScriptPubkey: (address: string) => address }
    }
    // Only the parts pickNextTask reads to pick these tasks:
    const common = (fakeCommon as unknown) as CommonParams
    const pickTwice = async (): Promise<void> => {
      for (let i = 0; i < 2; i++) {
        await pickNextTask(common, 'wss://blockbook.example.com').next()
      }
    }

    await pickTwice()
    expect(picked).to.deep.equal(['watch blocks'])

    common.addressesLoaded = true
    await pickTwice()
    expect(picked).to.deep.equal([
      'watch blocks',
      'query address-1',
      'watch address-2'
    ])
  })
})
