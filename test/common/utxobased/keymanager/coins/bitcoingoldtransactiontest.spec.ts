import { assert } from 'chai'
import { describe, it } from 'mocha'

import { info as bitcoingold } from '../../../../../src/common/utxobased/info/bitcoingold'
import {
  makeTx,
  ScriptTypeEnum,
  signTx
} from '../../../../../src/common/utxobased/keymanager/keymanager'
import { readTransaction, verifyInputs } from '../../../../util/readTransaction'

describe('bitcoingold transaction creation and signing test', function () {
  // The key of the second coin in the "Native P2WPKH" example of
  // https://github.com/bitcoin/bips/blob/master/bip-0143.mediawiki
  const privateKey =
    '619c335025c7f4012e556c2a58b2506e30b8511b53ade95ea316fd8c3286feb9'
  const scriptPubkey = '76a9141d0f172a0ecb48aee1be1f2687d2963ae33f71a188ac'

  // Made for this test: a transaction that pays 100000 to that key
  const previousTx = `020000000101010101010101010101010101010101010101010101010101010101010101010000000000ffffffff01a08601000000000019${scriptPubkey}00000000`
  const previousTxid =
    '16773fb8f89a28776adf697fe3038ccdb4e8f04f0b64b6a38e65c6a76ee11ab1'

  // Pays the hash 11...11
  const outsideAddress = 'GKQAMCcZtsJkfZqmLEkGPmq1psQeHtPeGZ'
  const outsideScript = `76a914${'11'.repeat(20)}88ac`

  // Every coin of a bip44 or bip32 wallet is P2PKH. The wallet of the engine
  // tests is bip49, so it has none. Their digest holds Bitcoin Gold's own fork
  // id, 79, so no other coin's test covers them.
  it('signs a P2PKH input', async function () {
    const { psbtBase64 } = makeTx({
      coin: 'bitcoingold',
      currencyCode: 'BTG',
      enableRbf: false,
      feeRate: 5,
      forceUseUtxo: [],
      freshChangeAddress: outsideAddress,
      memos: [],
      outputSort: 'bip69',
      // Leaves 1000, which is the fee without a change output
      targets: [{ address: outsideAddress, value: 99000 }],
      utxos: [
        {
          blockHeight: 1,
          id: `${previousTxid}_0`,
          script: previousTx,
          scriptPubkey,
          scriptType: ScriptTypeEnum.p2pkh,
          spent: false,
          txid: previousTxid,
          value: '100000',
          vout: 0
        }
      ]
    })
    const { hex } = await signTx({
      coin: 'bitcoingold',
      feeInfo: bitcoingold.engineInfo.defaultFeeInfo,
      privateKeyEncodings: [{ compressed: true, hex: privateKey }],
      psbtBase64
    })

    const tx = readTransaction(hex)
    assert.deepEqual(tx.outputs, [{ script: outsideScript, value: '99000' }])
    const coins = [{ script: scriptPubkey, value: '100000' }]
    assert.deepEqual(verifyInputs(tx, coins, 'bitcoingold'), [true])
  })
})
