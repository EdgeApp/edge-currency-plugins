import { expect } from 'chai'

import { EngineEvent } from '../../../../src/common/plugin/EngineEmitter'
import {
  AddressData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import { pickNextTask } from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import { testLog } from '../../../util/testLog'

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

describe('pickNextTask with a new balance for an address', function () {
  const scriptPubkey = '0014' + '11'.repeat(20)
  const utxo: UtxoData = {
    id: 'aa_0',
    txid: 'aa',
    vout: 0,
    value: '100000',
    scriptPubkey,
    script: scriptPubkey,
    scriptType: ScriptTypeEnum.p2wpkh,
    blockHeight: 1,
    spent: false
  }

  // Processes the UTXO, and returns what that changed, in order:
  const processUtxo = async (dataLayer: {
    fetchAddress: () => Promise<Partial<AddressData> | undefined>
    saveAddress: () => Promise<void>
  }): Promise<{ changes: unknown[]; error: unknown }> => {
    const changes: unknown[] = []
    const fakeCommon = {
      addressesLoaded: true,
      dataLayer: {
        fetchAddress: dataLayer.fetchAddress,
        fetchUtxos: async () => [],
        removeUtxos: async () => {
          changes.push('removeUtxos')
        },
        saveAddress: async () => {
          changes.push('saveAddress')
          await dataLayer.saveAddress()
        },
        saveUtxo: async () => {
          changes.push('saveUtxo')
        }
      },
      electrumHistoryAddresses: new Set(),
      emitter: {
        emit: (event: EngineEvent, _currencyCode: string, value: unknown) => {
          changes.push({ event, value })
        }
      },
      log: testLog,
      pluginInfo: { currencyInfo: { currencyCode: 'BTC' } },
      serverStates: {
        getServerState: () => ({ blockSubscriptionStatus: 'subscribed' })
      },
      taskCache: {
        ...makeTaskCache(),
        dataLayerUtxoCache: {
          [scriptPubkey]: {
            processing: false,
            full: true,
            utxos: [utxo],
            path: { format: 'bip84', changeIndex: 0 }
          }
        }
      }
    }
    // Only the parts pickNextTask reads to save the UTXOs of an address:
    const common = (fakeCommon as unknown) as CommonParams
    const error = await pickNextTask(
      common,
      'wss://blockbook.example.com/websocket'
    )
      .next()
      .then(
        () => undefined,
        (error: unknown) => error
      )
    return { changes, error }
  }

  it('changes nothing when the address is missing', async function () {
    const { changes, error } = await processUtxo({
      fetchAddress: async () => undefined,
      saveAddress: async () => undefined
    })

    expect(String(error)).to.include('address not found')
    expect(changes).to.deep.equal([])
  })

  it('reports the balance even if the address fails to save', async function () {
    const { changes, error } = await processUtxo({
      fetchAddress: async () => ({ scriptPubkey }),
      saveAddress: async () => {
        throw new Error('disk full')
      }
    })

    expect(String(error)).to.include('disk full')
    expect(changes).to.deep.equal([
      'removeUtxos',
      'saveUtxo',
      'saveAddress',
      {
        event: EngineEvent.ADDRESS_BALANCE_CHANGED,
        value: [{ scriptPubkey, balance: '100000' }]
      }
    ])
  })
})
