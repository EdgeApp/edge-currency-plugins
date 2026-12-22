import { Transaction } from 'altcoin-js'
import { assert } from 'chai'
import { Disklet, makeMemoryDisklet } from 'disklet'
import {
  asMaybeInsufficientFundsError,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js'
import { before, describe, it } from 'mocha'

import { makeDataLayer } from '../../../../src/common/utxobased/db/DataLayer'
import { UtxoTxOtherParams } from '../../../../src/common/utxobased/engine/types'
import { processAddressForTransactions } from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import {
  makeUtxoWalletTools,
  UtxoWalletTools
} from '../../../../src/common/utxobased/engine/UtxoWalletTools'
import { info } from '../../../../src/common/utxobased/info/mazacoin'
import { asPublicKey } from '../../../../src/common/utxobased/keymanager/cleaners'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import edgeCorePlugins from '../../../../src/index'
import { noOp, testLog } from '../../../util/testLog'
import { makeFakeIo, makeFakeNativeIo } from '../../../utils'

const walletType = 'wallet:mazacoin'
const walletId = 'maza-offline-fixture'
// Synthetic P2SH script hash 00..13 and MAZA version 9, not a real recipient.
const recipient = '4d3T51GDiyDMgsKLHTiHxZ6VmE41H6tz7M'
const receivePath = {
  format: 'bip84' as const,
  changeIndex: 0,
  addressIndex: 0
}
const changePath = { ...receivePath, changeIndex: 1 }
const value = 100000
const sendValue = 40000

const callbacks: EdgeCurrencyEngineCallbacks = {
  onAddressChanged: noOp,
  onAddressesChecked: noOp,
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

// Disklet cache flushes asynchronously. No networking or broadcasting.
const flush = async (): Promise<void> =>
  await new Promise(resolve => setTimeout(resolve, 500))

describe('MAZA offline wallet acceptance', function () {
  this.timeout(20000)

  let plugin: EdgeCurrencyPlugin
  let keys: JsonObject
  let wallet: UtxoWalletTools

  before(async () => {
    const factory = edgeCorePlugins.mazacoin
    if (typeof factory !== 'function') {
      throw new Error('Missing MAZA plugin')
    }
    plugin = factory({
      initOptions: {},
      infoPayload: {},
      io: makeFakeIo(),
      log: testLog,
      nativeIo: makeFakeNativeIo(),
      pluginDisklet: makeMemoryDisklet()
    }) as EdgeCurrencyPlugin
    const tools = await plugin.makeCurrencyTools()
    const privateKeys = await tools.createPrivateKey(walletType)
    const publicKeys = await tools.derivePublicKey({
      id: walletId,
      type: walletType,
      keys: { ...privateKeys, format: 'bip49' }
    })
    keys = { ...privateKeys, format: 'bip49', ...publicKeys }
    wallet = makeUtxoWalletTools({
      pluginInfo: info,
      publicKey: asPublicKey(publicKeys)
    })
  })

  const makeEngine = async (
    walletLocalDisklet: Disklet
  ): Promise<EdgeCurrencyEngine> =>
    await plugin.makeCurrencyEngine(
      { type: walletType, keys, id: walletId },
      {
        callbacks,
        log: testLog,
        walletLocalDisklet,
        walletLocalEncryptedDisklet: walletLocalDisklet,
        customTokens: {},
        enabledTokenIds: [],
        userSettings: {}
      }
    )

  const initialize = async (disklet: Disklet): Promise<EdgeCurrencyEngine> => {
    const engine = await makeEngine(disklet)
    await engine.addGapLimitAddresses([])
    await flush()
    return engine
  }

  const assertInsufficient = async (
    engine: EdgeCurrencyEngine,
    amount: string
  ): Promise<void> => {
    await engine
      .makeSpend({
        tokenId: null,
        spendTargets: [{ publicAddress: recipient, nativeAmount: amount }]
      })
      .then(
        () => assert.fail('Expected insufficient funds'),
        error => assert.isOk(asMaybeInsufficientFundsError(error))
      )
  }

  it('has empty history and balance before any network sync', async () => {
    const engine = await initialize(makeMemoryDisklet())
    const fresh = await engine.getFreshAddress({ tokenId: null })
    assert.equal(fresh.segwitAddress, wallet.getAddress(receivePath).address)
    assert.equal(engine.getBalance({ tokenId: null }), '0')
    assert.equal(engine.getNumTransactions({ tokenId: null }), 0)
    assert.deepEqual(await engine.getTransactions({ tokenId: null }), [])
    await assertInsufficient(engine, '1')
  })

  it('imports history, constructs and saves a synthetic offline spend', async () => {
    const disklet = makeMemoryDisklet()
    await initialize(disklet)
    const dataLayer = await makeDataLayer({ disklet })
    const receiveAddress = wallet.getAddress(receivePath).address
    const receiveScript = wallet.getScriptPubkey(receivePath).scriptPubkey
    const previousId = '11'.repeat(32)
    const funding = new Transaction()
    funding.addInput(Buffer.from(previousId, 'hex'), 0)
    funding.addOutput(Buffer.from(receiveScript, 'hex'), value)
    const txid = funding.getId()

    // Exercise the real history processor with one synthetic Blockbook page.
    // A two-page response stops before the live lookahead/progress machinery.
    type Common = Parameters<typeof processAddressForTransactions>[0]
    const common = ({
      dataLayer,
      emitter: { emit: noOp },
      log: testLog,
      maxSeenTxBlockHeight: 0,
      pluginInfo: info,
      seenTxCheckpoint: () => undefined,
      serverStates: {
        addressQueryTask: async function* () {
          return {
            txs: 1,
            unconfirmedTxs: 0,
            totalPages: 2,
            transactions: [
              {
                txid,
                hex: funding.toHex(),
                blockHeight: 100,
                confirmations: 1,
                blockTime: 1700000000,
                fees: '1000',
                vin: [
                  {
                    addresses: [recipient],
                    n: 0,
                    sequence: 0xffffffff,
                    txid: previousId,
                    value: '101000',
                    vout: 0
                  }
                ],
                vout: [
                  {
                    n: 0,
                    value: String(value),
                    addresses: [receiveAddress],
                    hex: receiveScript
                  }
                ]
              }
            ]
          }
        }
      },
      taskCache: { addressForTransactionsCache: {} },
      updateSeenTxCheckpoint: noOp,
      walletInfo: { id: walletId },
      walletTools: wallet
    } as unknown) as Common
    const args = {
      address: receiveAddress,
      cacheItem: { processing: true, path: receivePath, blockHeight: 100 },
      serverState: { blockHeight: 100, addresses: new Set<string>() },
      serverUri: 'wss://blockbook.example.invalid/websocket'
    }
    const task = processAddressForTransactions(
      common,
      (args as unknown) as Parameters<typeof processAddressForTransactions>[1]
    )
    let step = await task.next()
    while (step.done !== true) step = await task.next()
    assert.equal(step.value, true)

    // Seed only synthetic UTXO data, not a purported live wallet balance.
    await dataLayer.saveUtxo({
      id: `${txid}_0`,
      txid,
      vout: 0,
      value: String(value),
      scriptPubkey: receiveScript,
      script: receiveScript,
      scriptType: ScriptTypeEnum.p2wpkh,
      blockHeight: 100,
      spent: false
    })
    await flush()

    const engine = await makeEngine(disklet)
    const history = await engine.getTransactions({ tokenId: null })
    assert.lengthOf(history, 1)
    assert.equal(history[0].txid, txid)
    assert.equal(history[0].currencyCode, 'MAZA')
    assert.equal(history[0].nativeAmount, String(value))
    assert.isFalse(history[0].isSend)

    const spend = async (
      networkFeeOption: 'low' | 'high'
    ): Promise<EdgeTransaction> =>
      await engine.makeSpend({
        tokenId: null,
        networkFeeOption,
        spendTargets: [
          { publicAddress: recipient, nativeAmount: String(sendValue) }
        ]
      })

    const low = await spend('low')
    const high = await spend('high')
    assert.equal(low.feeRateUsed?.satPerVByte, 1)
    assert.equal(high.feeRateUsed?.satPerVByte, 5)
    assert.isAbove(Number(high.networkFee), Number(low.networkFee))
    for (const tx of [low, high]) {
      assert.equal(tx.currencyCode, 'MAZA')
      assert.equal(tx.signedTx, '')
      assert.equal(tx.txid, '')
      const { unsignedTx, psbt } = tx.otherParams as UtxoTxOtherParams
      assert.isString(psbt?.base64)
      const raw = Transaction.fromHex(unsignedTx)
      assert.lengthOf(raw.ins, 1)
      assert.lengthOf(raw.outs, 2)
      assert.equal(Buffer.from(raw.ins[0].hash).reverse().toString('hex'), txid)
      const outputs = raw.outs.map(out => ({
        script: out.script.toString('hex'),
        value: out.value
      }))
      assert.deepInclude(outputs, {
        script: wallet.addressToScriptPubkey(recipient),
        value: sendValue
      })
      assert.deepInclude(outputs, {
        script: wallet.getScriptPubkey(changePath).scriptPubkey,
        value: value - sendValue - Number(tx.networkFee)
      })
      assert.equal(tx.nativeAmount, String(-sendValue - Number(tx.networkFee)))
    }
    await assertInsufficient(engine, String(value + 1))

    // Fake IO uses deterministic fixture entropy. The previous transaction
    // spends a fabricated outpoint, so this signed spend is not broadcastable.
    // Never call broadcastTx or expose keys or signatures in logs.
    await engine.signTx(low, {}).then(
      () => assert.fail('A read-only wallet must not sign'),
      error => assert.include(String(error), 'read-only wallet')
    )
    const signed = await engine.signTx(low, keys)
    const rawSigned = Transaction.fromHex(signed.signedTx)
    assert.equal(signed.txid, rawSigned.getId())
    assert.equal(rawSigned.ins[0].witness.length, 2)
    assert.equal(rawSigned.outs.length, 2)
    assert.equal(
      rawSigned.outs.reduce((sum, out) => sum + out.value, 0),
      value - Number(signed.networkFee)
    )

    // Save locally and reopen the wallet from the same memory disklet. This
    // exercises pending outgoing history but simulates no network acceptance.
    await engine.saveTx(signed)
    await flush()
    const reopened = await makeEngine(disklet)
    const savedHistory = await reopened.getTransactions({ tokenId: null })
    assert.lengthOf(savedHistory, 2)
    const savedSend = savedHistory.find(tx => tx.txid === signed.txid)
    assert.isDefined(savedSend)
    assert.isTrue(savedSend?.isSend)
    assert.equal(savedSend?.nativeAmount, signed.nativeAmount)
    assert.equal(savedSend?.blockHeight, 0)
  })
})
