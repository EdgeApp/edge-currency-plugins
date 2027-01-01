import { add, sub } from 'biggystring'
import { assert } from 'chai'
import {
  asMaybeInsufficientFundsError,
  EdgeCurrencyEngine,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'
import { before, describe, it } from 'mocha'
import { base16 } from 'rfc4648'

import { UtxoData } from '../../../../src/common/utxobased/db/types'
import {
  ReadOutput,
  ReadTransaction,
  readTransaction,
  verifyInputs
} from '../../../util/readTransaction'
import {
  makeKeys,
  makeStoredEngine,
  OUTSIDE_SCRIPT
} from '../../../util/storedWallet'
import { WalletCaseFixture } from './engine.fixtures/common'
import { fixtures } from './engine.fixtures/spendLimits'

/**
 * These have segwit coins. The engine counts 0.75 bytes too few for each segwit
 * input, so their fee can be just below the rate.
 * https://github.com/EdgeApp/edge-currency-plugins/issues/481
 */
const LOW_FEE_PLUGINS = ['bitcoingold', 'ufo', 'vertcoin']

interface SignedSpend {
  signed: EdgeTransaction
  tx: ReadTransaction
}

const isCoinTable = (path: string): boolean =>
  /^tables\/utxoById\/[0-9a-f]{2}\.json$/.test(path)

/** Gets the error of a spend that must be refused */
const getRefusal = async (
  engine: EdgeCurrencyEngine,
  spendInfo: EdgeSpendInfo
): Promise<unknown> => {
  const refusal = await engine.makeSpend(spendInfo).then(
    () => undefined,
    (error: unknown) => ({ error })
  )
  if (refusal == null) assert.fail('The spend was not refused')
  return refusal.error
}

/** The wallet's coins, the most valuable first, as the engine picks them */
const getCoins = (tables: WalletCaseFixture['tables']): UtxoData[] =>
  Object.keys(tables)
    .filter(isCoinTable)
    .flatMap(path => Object.values(tables[path] as { [id: string]: UtxoData }))
    .sort((a, b) => Number(BigInt(b.value) - BigInt(a.value)))

const sumValues = (list: Array<{ value: string }>): string =>
  list.reduce((sum, { value }) => add(sum, value), '0')

describe('spendLimits.spec', function () {
  this.timeout(10000)

  for (const fixture of fixtures) {
    const {
      changeAddress,
      changeScript,
      dustLimit,
      max,
      satPerByte,
      wallet
    } = fixture
    const { balance, pluginId, tables, WALLET_TYPE } = wallet
    if (wallet.send == null) throw new Error(`No send for "${pluginId}"`)
    const { publicAddress } = wallet.send
    const storedCoins = getCoins(tables)
    const [firstCoin, secondCoin] = storedCoins

    // The fee for a change output: 8 bytes of value, 1 of script length, and the
    // script. The engine takes this fee from the change first, and then keeps
    // the output only if more than the same amount again is left.
    const getChangeCost = (rate: number): number =>
      rate * (9 + changeScript.length / 2)

    // At this rate, the cost is below the dust limit, so the limit decides
    const dustRate =
      getChangeCost(satPerByte) < dustLimit ? satPerByte : satPerByte / 2
    assert.isBelow(getChangeCost(dustRate), dustLimit)

    describe(`Wallet type ${WALLET_TYPE}`, function () {
      let keys: JsonObject

      before('Keys', async function () {
        keys = await makeKeys(wallet)
      })

      const makeSpendInfo = (
        nativeAmount: string,
        rate: number = satPerByte,
        memos: EdgeMemo[] = []
      ): EdgeSpendInfo => ({
        tokenId: null,
        spendTargets: [{ publicAddress, nativeAmount }],
        networkFeeOption: 'custom',
        customNetworkFee: { satPerByte: String(rate) },
        memos
      })

      /**
       * Builds and signs a spend. Each input must be signed with the key of the
       * coin it spends. What the app shows of the spend must match what was
       * signed, where the fee is what the inputs hold beyond the outputs.
       */
      const signSpend = async (
        engine: EdgeCurrencyEngine,
        spendInfo: EdgeSpendInfo
      ): Promise<SignedSpend> => {
        const unsigned = await engine.makeSpend(spendInfo)
        const signed = await engine.signTx(unsigned, keys)
        const tx = readTransaction(signed.signedTx)
        const coins = tx.inputs.map(({ txid, vout }) => {
          const coin = storedCoins.find(
            coin => coin.txid === txid && coin.vout === vout
          )
          if (coin == null) throw new Error(`No coin ${txid}:${vout}`)
          return { script: coin.scriptPubkey, value: coin.value }
        })
        assert.deepEqual(
          verifyInputs(tx, coins, pluginId),
          coins.map(() => true)
        )
        const fee = sub(sumValues(coins), sumValues(tx.outputs))
        const [{ nativeAmount: sentAmount = '0' }] = spendInfo.spendTargets
        assert.deepInclude(signed, {
          blockHeight: 0,
          isSend: true,
          memos: spendInfo.memos,
          nativeAmount: sub('0', add(sentAmount, fee)),
          networkFee: fee,
          networkFees: [{ tokenId: null, nativeAmount: fee }]
        })
        // The app would show this one instead of the fee
        assert.isUndefined(signed.parentNetworkFee)
        return { signed, tx }
      }

      /**
       * The amount that leaves this much of the first coin, once a fee for no
       * change output is paid
       */
      const getAmountLeaving = async (
        engine: EdgeCurrencyEngine,
        rest: number,
        rate: number
      ): Promise<string> => {
        const { networkFee } = await engine.makeSpend(
          makeSpendInfo(oneCoinAmount, rate)
        )
        const feeWithoutChange = sub(networkFee, String(getChangeCost(rate)))
        return sub(sub(firstCoin.value, feeWithoutChange), String(rest))
      }

      // The first coin covers one, and only both cover the other
      const oneCoinAmount = String(BigInt(firstCoin.value) / BigInt(2))
      const twoCoinAmount = add(firstCoin.value, oneCoinAmount)

      it('change output', async function () {
        const engine = await makeStoredEngine(wallet, keys)
        const { signed, tx } = await signSpend(
          engine,
          makeSpendInfo(oneCoinAmount)
        )
        assert.lengthOf(tx.inputs, 1)
        const change = sub(
          sub(firstCoin.value, oneCoinAmount),
          signed.networkFee
        )
        assert.sameDeepMembers(tx.outputs, [
          { value: oneCoinAmount, script: OUTSIDE_SCRIPT },
          { value: change, script: changeScript }
        ])
        assert.deepEqual(signed.ourReceiveAddresses, [changeAddress])
      })

      it('fee matches the size and the rate', async function () {
        const engine = await makeStoredEngine(wallet, keys)
        for (const [amount, inputCount] of [
          [oneCoinAmount, 1],
          [twoCoinAmount, 2]
        ] as const) {
          const { signed, tx } = await signSpend(engine, makeSpendInfo(amount))
          assert.lengthOf(tx.inputs, inputCount)
          assert.approximately(
            Number(signed.networkFee) / satPerByte,
            tx.virtualSize,
            inputCount + 1
          )
        }
      })

      // Skipped where it fails: see LOW_FEE_PLUGINS
      const rateIt = LOW_FEE_PLUGINS.includes(pluginId) ? it.skip : it

      rateIt('fee is not below the rate', async function () {
        const engine = await makeStoredEngine(wallet, keys)
        for (const amount of [oneCoinAmount, twoCoinAmount]) {
          const { signed, tx } = await signSpend(engine, makeSpendInfo(amount))
          assert.isAtLeast(
            Number(signed.networkFee),
            satPerByte * tx.virtualSize
          )
        }
      })

      it('change above its cost and the dust limit is kept', async function () {
        const engine = await makeStoredEngine(wallet, keys)
        // On some coins, the cost is the higher of the two at the first rate
        for (const rate of new Set([satPerByte, dustRate])) {
          const changeCost = getChangeCost(rate)
          const change = Math.max(changeCost, dustLimit) + 1
          const amount = await getAmountLeaving(
            engine,
            changeCost + change,
            rate
          )
          const { tx } = await signSpend(engine, makeSpendInfo(amount, rate))
          assert.lengthOf(tx.inputs, 1)
          assert.sameDeepMembers(tx.outputs, [
            { value: amount, script: OUTSIDE_SCRIPT },
            { value: String(change), script: changeScript }
          ])
        }
      })

      /** Checks that change of this much, after its own fee, is not kept */
      const assertNoChange = async (
        change: number,
        rate: number
      ): Promise<void> => {
        const engine = await makeStoredEngine(wallet, keys)
        const amount = await getAmountLeaving(
          engine,
          getChangeCost(rate) + change,
          rate
        )
        const { signed, tx } = await signSpend(
          engine,
          makeSpendInfo(amount, rate)
        )
        assert.lengthOf(tx.inputs, 1)
        assert.deepEqual(tx.outputs, [
          { value: amount, script: OUTSIDE_SCRIPT }
        ])
        assert.equal(signed.networkFee, sub(firstCoin.value, amount))
        assert.isEmpty(signed.ourReceiveAddresses)
      }

      it('change worth no more than its cost goes to the fee', async function () {
        await assertNoChange(getChangeCost(satPerByte), satPerByte)
      })

      // The engine knows only the cost of the output, so it keeps change that
      // the chain's nodes refuse.
      // https://github.com/EdgeApp/edge-currency-plugins/issues/484
      it.skip('change below the dust limit goes to the fee', async function () {
        await assertNoChange(dustLimit - 1, dustRate)
      })

      const assertMax = async (engine: EdgeCurrencyEngine): Promise<void> => {
        const { signed, tx } = await signSpend(engine, makeSpendInfo(max))
        assert.sameMembers(
          tx.inputs.map(({ txid }) => txid),
          [firstCoin.txid, secondCoin.txid]
        )
        assert.deepEqual(tx.outputs, [{ value: max, script: OUTSIDE_SCRIPT }])
        assert.equal(add(max, signed.networkFee), balance)

        const error = await getRefusal(engine, makeSpendInfo(add(max, '1')))
        const insufficientFunds = asMaybeInsufficientFundsError(error)
        if (insufficientFunds == null) throw error
        assert.equal(insufficientFunds.networkFee, signed.networkFee)
      }

      // The core finds the maximum by trying amounts with makeSpend
      const maxCase = pluginId === 'dogecoin' ? '#780222 maximum' : 'maximum'
      it(maxCase, async function () {
        await assertMax(await makeStoredEngine(wallet, keys))
      })

      /**
       * Adds a third coin that is worth less than the fee for its input. The
       * engine counts 67.25 bytes for the smallest input here, P2WPKH. The coin
       * pays for more than the 41 that an input has before its signature, so the
       * signature must count too. The second coin gets the height given, where 0
       * makes it unconfirmed.
       */
      const addWorthlessCoin = (
        secondCoinHeight: number
      ): WalletCaseFixture['tables'] => {
        const txid = `ab${'0'.repeat(62)}`
        const id = `${txid}_0`
        const path = 'tables/utxoById/ab.json'
        assert.notProperty(tables, path)
        const out: WalletCaseFixture['tables'] = {
          ...tables,
          [path]: {
            [id]: {
              ...firstCoin,
              id,
              txid,
              vout: 0,
              value: String(satPerByte * 60)
            }
          }
        }
        const secondPath = `tables/utxoById/${secondCoin.txid.slice(0, 2)}.json`
        out[secondPath] = {
          [secondCoin.id]: { ...secondCoin, blockHeight: secondCoinHeight }
        }
        return out
      }

      it('maximum with a worthless coin last', async function () {
        const tables = addWorthlessCoin(secondCoin.blockHeight)
        await assertMax(await makeStoredEngine(wallet, keys, { tables }))
      })

      it('maximum with a worthless coin between the others', async function () {
        // The engine picks unconfirmed coins last
        const tables = addWorthlessCoin(0)
        await assertMax(await makeStoredEngine(wallet, keys, { tables }))
      })

      /** A memo whose bytes all differ, so one that moves or changes shows */
      const makeMemo = (length: number): EdgeMemo => {
        const bytes = Uint8Array.from({ length }, (_, i) => 255 - i)
        return { type: 'hex', value: base16.stringify(bytes).toLowerCase() }
      }

      it('memo', async function () {
        const engine = await makeStoredEngine(wallet, keys)
        const plain = await signSpend(engine, makeSpendInfo(oneCoinAmount))
        const memo = makeMemo(80)
        const { signed, tx } = await signSpend(
          engine,
          makeSpendInfo(oneCoinAmount, satPerByte, [memo])
        )

        // 8 bytes of value, 1 of script length, and 83 of script
        const memoCost = String(92 * satPerByte)
        assert.equal(signed.networkFee, add(plain.signed.networkFee, memoCost))

        const expected: ReadOutput[] = plain.tx.outputs.map(output =>
          output.script === changeScript
            ? { ...output, value: sub(output.value, memoCost) }
            : output
        )
        // OP_RETURN, then a push of 80 bytes
        expected.push({ value: '0', script: `6a4c50${memo.value}` })
        assert.sameDeepMembers(tx.outputs, expected)

        const error = await getRefusal(
          engine,
          makeSpendInfo(oneCoinAmount, satPerByte, [makeMemo(81)])
        )
        assert.include(String(error), 'cannot be longer than 80 bytes')
      })

      if (pluginId === 'dogecoin') {
        // https://github.com/dogecoin/dogecoin/blob/master/doc/fee-recommendation.md
        const LOWEST_RATE = 1000

        it('lowest fee rate', async function () {
          const engine = await makeStoredEngine(wallet, keys)
          const { signed, tx } = await signSpend(
            engine,
            makeSpendInfo(oneCoinAmount, 1)
          )
          assert.isAtLeast(
            Number(signed.networkFee),
            LOWEST_RATE * tx.virtualSize
          )
          assert.approximately(
            Number(signed.networkFee) / LOWEST_RATE,
            tx.virtualSize,
            tx.inputs.length + 1
          )
        })

        // The result gives the rate that was asked for, not the one it paid.
        // https://github.com/EdgeApp/edge-currency-plugins/issues/482
        it.skip('reports the fee rate it raised', async function () {
          const engine = await makeStoredEngine(wallet, keys)
          const { feeRateUsed } = await engine.makeSpend(
            makeSpendInfo(oneCoinAmount, 1)
          )
          assert.equal(feeRateUsed?.satPerVByte, LOWEST_RATE)
        })

        // The message has the text "{memoName}" in place of the name, on every
        // coin.
        // https://github.com/EdgeApp/edge-currency-plugins/issues/485
        it.skip('names the memo that is too long', async function () {
          const engine = await makeStoredEngine(wallet, keys)
          const error = await getRefusal(
            engine,
            makeSpendInfo(oneCoinAmount, satPerByte, [makeMemo(81)])
          )
          assert.equal(
            String(error),
            'Error: Dogecoin OP_RETURN: cannot be longer than 80 bytes'
          )
        })
      }
    })
  }
})
