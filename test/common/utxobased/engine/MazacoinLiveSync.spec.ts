import { assert } from 'chai'
import { asBoolean, asNumber, asObject, asString } from 'cleaners'
import { randomBytes } from 'crypto'
import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeFetchFunction
} from 'edge-core-js'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { info } from '../../../../src/common/utxobased/info/mazacoin'
import edgeCorePlugins from '../../../../src/index'
import { noOp } from '../../../util/testLog'
import { makeFakeIo, makeFakeLog, makeFakeNativeIo } from '../../../utils'

// Opt-in only, so ordinary CI stays deterministic and network independent.
const liveDescribe =
  process.env.MAZA_LIVE_SYNC === '1' ? describe : describe.skip

liveDescribe('MAZA read-only live fresh wallet sync', function () {
  this.timeout(150000)

  it('syncs an ephemeral watch-only wallet with empty history', async () => {
    const factory = edgeCorePlugins.mazacoin
    if (typeof factory !== 'function') {
      throw new Error('MAZA plugin missing')
    }
    const endpoint = info.engineInfo.serverConfigs?.[0].uris[0]
    if (endpoint == null) throw new Error('MAZA Blockbook endpoint missing')
    const asStatus = asObject({
      blockbook: asObject({
        coin: asString,
        bestHeight: asNumber,
        inSync: asBoolean
      }),
      backend: asObject({ chain: asString, blocks: asNumber })
    })
    const fetchTip = async (): Promise<number> => {
      const response = await fetch(`${endpoint}/api/v2`, { timeout: 15000 })
      assert.isTrue(response.ok, 'Blockbook status unavailable')
      const { blockbook, backend } = asStatus(await response.json())
      assert.include(
        ['maza', 'mazacoin'],
        blockbook.coin.toLowerCase().replace(/ /g, '')
      )
      assert.equal(backend.chain, 'main')
      assert.isTrue(blockbook.inSync)
      assert.isAtMost(Math.abs(blockbook.bestHeight - backend.blocks), 2)
      return blockbook.bestHeight
    }
    const initialTip = await fetchTip()
    const fakeIo = makeFakeIo()
    const liveFetch = (fetch as unknown) as EdgeFetchFunction
    const log = makeFakeLog()
    const plugin = factory({
      initOptions: {},
      infoPayload: {},
      io: {
        ...fakeIo,
        random: size => Uint8Array.from(randomBytes(size)),
        fetch: async (uri, opts) =>
          new URL(uri).origin === endpoint
            ? await liveFetch(uri, opts)
            : await fakeIo.fetch(uri, opts)
      },
      log,
      nativeIo: makeFakeNativeIo(),
      pluginDisklet: makeMemoryDisklet()
    }) as EdgeCurrencyPlugin
    const tools = await plugin.makeCurrencyTools()
    const id = 'maza-ephemeral-sync-fixture'
    const type = 'wallet:mazacoin'
    // Generate new random keys on the runner, retain only public keys for
    // synchronization, and never persist or log any private material.
    const publicKeys = await tools.derivePublicKey({
      id,
      type,
      keys: await tools.createPrivateKey(type)
    })
    let progress = 0
    const callbacks: EdgeCurrencyEngineCallbacks = {
      onAddressChanged: noOp,
      onAddressesChecked: ratio => {
        progress = ratio
      },
      onBalanceChanged: noOp,
      onBlockHeightChanged: noOp,
      onNewTokens: noOp,
      onSeenTxCheckpoint: noOp,
      onStakingStatusChanged: noOp,
      onTokenBalanceChanged: noOp,
      onTransactions: noOp,
      onTransactionsChanged: noOp,
      onTxidsChanged: noOp,
      onUnactivatedTokenIdsChanged: noOp,
      onWcNewContractCall: noOp
    }
    const disklet = makeMemoryDisklet()
    const engine = await plugin.makeCurrencyEngine(
      { id, type, keys: publicKeys },
      {
        callbacks,
        log,
        walletLocalDisklet: disklet,
        walletLocalEncryptedDisklet: disklet,
        customTokens: {},
        enabledTokenIds: [],
        userSettings: {}
      }
    )
    try {
      await engine.addGapLimitAddresses([])
      await engine.startEngine()
      const deadline = Date.now() + 120000
      while (Date.now() < deadline) {
        if (progress === 1 && engine.getBlockHeight() >= initialTip - 2) break
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      assert.equal(progress, 1, 'address synchronization incomplete')
      const currentTip = await fetchTip()
      assert.isAtMost(
        Math.abs(engine.getBlockHeight() - currentTip),
        2,
        'wallet height differs from the current Blockbook tip'
      )
      assert.equal(engine.getBalance({ tokenId: null }), '0')
      assert.equal(engine.getNumTransactions({ tokenId: null }), 0)
      assert.deepEqual(await engine.getTransactions({ tokenId: null }), [])
      const address = await engine.getFreshAddress({ tokenId: null })
      assert.isString(address.publicAddress)
      assert.isFalse(await engine.isAddressUsed(address.publicAddress))
      // No makeSpend, signTx, broadcastTx, or saveTx call in this live test.
    } finally {
      await engine.killEngine()
    }
  })
})
