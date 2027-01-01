import { assert } from 'chai'
import { describe, it } from 'mocha'

import { readTransaction, SpentCoin, verifyInputs } from './readTransaction'

// The "Native P2WPKH" example of
// https://github.com/bitcoin/bips/blob/master/bip-0143.mediawiki
// Its first coin is P2PK, which the reader does not know.
const P2WPKH_TX =
  '01000000000102fff7f7881a8099afa6940d42d1e7f6362bec38171ea3edf433541db4e4ad969f00000000494830450221008b9d1dc26ba6a9cb62127b02742fa9d754cd3bebf337f7a55d114c8e5cdd30be022040529b194ba3f9281a99f2b1c0a19c0489bc22ede944ccf4ecbab4cc618ef3ed01eeffffffef51e1b804cc89d182d279655c3aa89e815b1b309fe287d9b2b55d57b90ec68a0100000000ffffffff02202cb206000000001976a9148280b37df378db99f66f85c95a783a76ac7a6d5988ac9093510d000000001976a9143bde42dbee7e4dbe6a21b2d50ce2f0167faa815988ac000247304402203609e17b84f6a7d30c80bfa610b5b4542f32a8a0d5447a12fb1366d7f01cc44a0220573a954c4518331561406f90300e8f3358f51928d43c212a8caed02de67eebee0121025476c2e83188368da1ff3e292e7acafcdb3566bb0ad253f62fc70f07aeee635711000000'
const P2WPKH_COINS: SpentCoin[] = [
  {
    script:
      '2103c9f4836b9a4f77fc0d81f7bcb01b7f1b35916864b9476c241ce9fc198bd25432ac',
    value: '625000000'
  },
  {
    script: '00141d0f172a0ecb48aee1be1f2687d2963ae33f71a1',
    value: '600000000'
  }
]

// The "P2SH-P2WPKH" example of the same document
const WRAPPED_TX =
  '01000000000101db6b1b20aa0fd7b23880be2ecbd4a98130974cf4748fb66092ac4d3ceb1a5477010000001716001479091972186c449eb1ded22b78e40d009bdf0089feffffff02b8b4eb0b000000001976a914a457b684d7f0d539a46a45bbc043f35b59d0d96388ac0008af2f000000001976a914fd270b1ee6abcaea97fea7ad0402e8bd8ad6d77c88ac02473044022047ac8e878352d3ebbde1c94ce3a10d057c24175747116f8288e5d794d12d482f0220217f36a485cae903c713331d877c1f64677e3622ad4010726870540656fe9dcb012103ad1d8e89212f0b92c74d23bb710c00662ad1470198ac48c43f7d6f93a2a2687392040000'
const WRAPPED_COINS: SpentCoin[] = [
  {
    script: 'a9144733f37cf4db86fbc2efed2500b4f4e49f31202387',
    value: '1000000000'
  }
]

// The Bitcoin transaction of test_one_one_fee in
// https://github.com/trezor/trezor-firmware/blob/main/tests/device_tests/bitcoin/test_signtx.py
const LEGACY_TX =
  '0100000001b5f59e2273c85b93aa9deff9bba5d7deace78610d3b0fb892a7ba6d86f36ac0d000000006b483045022100dd4dd136a70371bc9884c3c51fd52f4aed9ab8ee98f3ac7367bb19e6538096e702200c56be09c4359fc7eb494b4bdf8f2b72706b0575c4021373345b593e9661c7b6012103d7f3a07085bee09697cf03125d5c8760dfed65403dba787f1d1d8b1251af2cbeffffffff0148c40000000000001976a91419140511436e947448be994ab7fda9f98623e68e88ac00000000'
const LEGACY_COINS: SpentCoin[] = [
  {
    script: '76a914afbbf5e4c1315ec9f5e96428986660130dbee7b888ac',
    value: '63988'
  }
]

// Made for this test with a script that uses only Python's standard library.
// Both spend the same made-up P2PKH coin of the key in the P2WPKH example, and
// each is signed over the BIP143 digest for its hash type.
const GOLD_TX =
  '02000000010101010101010101010101010101010101010101010101010101010101010101000000006b4830450221009240535776292aeb6e519db521447888fd40e9f1a596a3514d09adc7037a4ea50220309a2d72b40a2178ab21eb303257064704c1ad0b5eed4eb10b8fb6c59a7396104121025476c2e83188368da1ff3e292e7acafcdb3566bb0ad253f62fc70f07aeee6357ffffffff01905f0100000000001976a914111111111111111111111111111111111111111188ac00000000'
const GOLD_TX_WITHOUT_FORK_ID =
  '02000000010101010101010101010101010101010101010101010101010101010101010101000000006a4730440220181a9b93c0d2b2f243e99d84eb9a9705ab8711eed13df2b5c72f11405e48c3730220681a3ae3b3280ddb62e680bdd1a9080f1b4b9d184846f48285e43f5e550fc2a00121025476c2e83188368da1ff3e292e7acafcdb3566bb0ad253f62fc70f07aeee6357ffffffff01905f0100000000001976a914111111111111111111111111111111111111111188ac00000000'
const GOLD_COINS: SpentCoin[] = [
  {
    script: '76a9141d0f172a0ecb48aee1be1f2687d2963ae33f71a188ac',
    value: '100000'
  }
]

/** Replaces text that must be there exactly once */
const replaceOnce = (hex: string, from: string, to: string): string => {
  assert.lengthOf(hex.split(from), 2, `Copies of ${from}`)
  return hex.replace(from, to)
}

const verifyHex = (
  hex: string,
  coins: SpentCoin[],
  pluginId: string
): boolean[] => verifyInputs(readTransaction(hex), coins, pluginId)

describe('readTransaction', function () {
  it('reads a segwit transaction', function () {
    assert.deepEqual(readTransaction(P2WPKH_TX), {
      version: 1,
      inputs: [
        {
          txid:
            '9f96ade4b41d5433f4eda31e1738ec2b36f6e7d1420d94a6af99801a88f7f7ff',
          vout: 0,
          scriptSig:
            '4830450221008b9d1dc26ba6a9cb62127b02742fa9d754cd3bebf337f7a55d114c8e5cdd30be022040529b194ba3f9281a99f2b1c0a19c0489bc22ede944ccf4ecbab4cc618ef3ed01',
          sequence: 0xffffffee,
          witness: []
        },
        {
          txid:
            '8ac60eb9575db5b2d987e29f301b5b819ea83a5c6579d282d189cc04b8e151ef',
          vout: 1,
          scriptSig: '',
          sequence: 0xffffffff,
          witness: [
            '304402203609e17b84f6a7d30c80bfa610b5b4542f32a8a0d5447a12fb1366d7f01cc44a0220573a954c4518331561406f90300e8f3358f51928d43c212a8caed02de67eebee01',
            '025476c2e83188368da1ff3e292e7acafcdb3566bb0ad253f62fc70f07aeee6357'
          ]
        }
      ],
      outputs: [
        {
          value: '112340000',
          script: '76a9148280b37df378db99f66f85c95a783a76ac7a6d5988ac'
        },
        {
          value: '223450000',
          script: '76a9143bde42dbee7e4dbe6a21b2d50ce2f0167faa815988ac'
        }
      ],
      lockTime: 17,
      // 343 bytes: 2 of marker and flag, 108 of witnesses, and 233 others.
      // (233 × 4 + 110) ÷ 4 = 260.5
      virtualSize: 261
    })
  })

  it('reads a legacy transaction', function () {
    const tx = readTransaction(LEGACY_TX)
    assert.equal(tx.version, 1)
    assert.equal(tx.lockTime, 0)
    assert.lengthOf(tx.inputs, 1)
    assert.equal(
      tx.inputs[0].txid,
      '0dac366fd8a67b2a89fbb0d31086e7acded7a5bbf9ef9daa935bc873229ef5b5'
    )
    assert.isEmpty(tx.inputs[0].witness)
    assert.deepEqual(tx.outputs, [
      {
        value: '50248',
        script: '76a91419140511436e947448be994ab7fda9f98623e68e88ac'
      }
    ])
    // Without a witness, it is the count of bytes
    assert.equal(tx.virtualSize, LEGACY_TX.length / 2)
  })

  it('refuses missing and extra bytes', function () {
    assert.throws(() => readTransaction(LEGACY_TX.slice(0, -2)), 'cut short')
    assert.throws(() => readTransaction(LEGACY_TX + '00'), 'Bytes follow')
    assert.throws(() => readTransaction(LEGACY_TX + '0'), 'Invalid padding')
    assert.throws(() => readTransaction(LEGACY_TX + 'zz'), 'Invalid character')
  })

  it('refuses an unknown segwit flag', function () {
    const hex = replaceOnce(P2WPKH_TX, '01000000000102', '01000000000202')
    assert.throws(() => readTransaction(hex), 'Unknown segwit flag')
  })
})

describe('verifyInputs', function () {
  it('accepts the published signatures', function () {
    assert.deepEqual(verifyHex(LEGACY_TX, LEGACY_COINS, 'bitcoin'), [true])
    assert.deepEqual(verifyHex(WRAPPED_TX, WRAPPED_COINS, 'bitcoin'), [true])
    assert.deepEqual(verifyHex(P2WPKH_TX, P2WPKH_COINS, 'bitcoin'), [
      false,
      true
    ])
  })

  it('refuses a changed output', function () {
    // The lowest byte of an output's value
    const legacy = replaceOnce(
      LEGACY_TX,
      '48c4000000000000',
      '49c4000000000000'
    )
    assert.deepEqual(verifyHex(legacy, LEGACY_COINS, 'bitcoin'), [false])
    const segwit = replaceOnce(
      WRAPPED_TX,
      'b8b4eb0b00000000',
      'b9b4eb0b00000000'
    )
    assert.deepEqual(verifyHex(segwit, WRAPPED_COINS, 'bitcoin'), [false])
  })

  it('refuses a changed signature', function () {
    const legacy = replaceOnce(LEGACY_TX, '61c7b601', '61c7b701')
    assert.deepEqual(verifyHex(legacy, LEGACY_COINS, 'bitcoin'), [false])
  })

  it('refuses a signature with a high S', function () {
    // The order of the curve less S, which is right by the math alone. It starts
    // with a bit of 1, so it takes a zero byte more.
    const highS = [
      ['6b483045022100dd4d', '6c493046022100dd4d'],
      [
        '02200c56be09c4359fc7eb494b4bdf8f2b72706b0575c4021373345b593e9661c7b6',
        '022100f3a941f63bca603814b6b4b42070d48c4a43d770eb468cc88b77054e39d4798b'
      ]
    ].reduce((hex, [from, to]) => replaceOnce(hex, from, to), LEGACY_TX)
    assert.deepEqual(verifyHex(highS, LEGACY_COINS, 'bitcoin'), [false])
  })

  it('refuses a public key that is not compressed', function () {
    // The other form of the same key, in a coin that pays the hash of that form
    const hex = [
      ['6b483045', '8b483045'],
      [
        '2103d7f3a07085bee09697cf03125d5c8760dfed65403dba787f1d1d8b1251af2cbe',
        '4104d7f3a07085bee09697cf03125d5c8760dfed65403dba787f1d1d8b1251af2cbec51d3f30de8363d09c8fc21ef42ce4dfede39b3a9fb8e331a47a86e991cc4639'
      ]
    ].reduce((hex, [from, to]) => replaceOnce(hex, from, to), LEGACY_TX)
    const script = '76a91495530dde28a2d5ad22deec4832700a44449d460e88ac'
    const coins = [{ ...LEGACY_COINS[0], script }]
    assert.deepEqual(verifyHex(hex, coins, 'bitcoin'), [false])
  })

  // None of these parts is in what the signature covers, so it stays right
  it('refuses parts that the coin does not take', function () {
    // A push in the empty scriptSig of the P2WPKH input
    const withScriptSig = replaceOnce(
      P2WPKH_TX,
      '8a0100000000ffffffff',
      '8a01000000020100ffffffff'
    )
    assert.deepEqual(verifyHex(withScriptSig, P2WPKH_COINS, 'bitcoin'), [
      false,
      false
    ])

    // A push after the redeem script of the P2SH-P2WPKH input
    const redeemScript = '16001479091972186c449eb1ded22b78e40d009bdf0089'
    const withSecondPush = replaceOnce(
      WRAPPED_TX,
      `17${redeemScript}`,
      `19${redeemScript}0100`
    )
    assert.deepEqual(verifyHex(withSecondPush, WRAPPED_COINS, 'bitcoin'), [
      false
    ])

    // The marker and the flag, and a witness of one item before the lock time
    const withWitness = `010000000001${LEGACY_TX.slice(8, -8)}01010000000000`
    assert.lengthOf(readTransaction(withWitness).inputs[0].witness, 1)
    assert.deepEqual(verifyHex(withWitness, LEGACY_COINS, 'bitcoin'), [false])

    // A third item in the witness
    const withThirdItem =
      replaceOnce(WRAPPED_TX, '88ac0247', '88ac0347').slice(0, -8) +
      '010092040000'
    assert.deepEqual(verifyHex(withThirdItem, WRAPPED_COINS, 'bitcoin'), [
      false
    ])
  })

  it('refuses a segwit coin of another value', function () {
    const coins = [{ ...WRAPPED_COINS[0], value: '1000000001' }]
    assert.deepEqual(verifyHex(WRAPPED_TX, coins, 'bitcoin'), [false])
  })

  it('refuses a coin that pays another key', function () {
    const otherHash = '11'.repeat(20)
    for (const [hex, script] of [
      [LEGACY_TX, `76a914${otherHash}88ac`],
      [WRAPPED_TX, `a914${otherHash}87`]
    ]) {
      const coins = [{ script, value: '1000000000' }]
      assert.deepEqual(verifyHex(hex, coins, 'bitcoin'), [false])
    }
    const coins = [
      P2WPKH_COINS[0],
      { ...P2WPKH_COINS[1], script: `0014${otherHash}` }
    ]
    assert.deepEqual(verifyHex(P2WPKH_TX, coins, 'bitcoin'), [false, false])

    // Each of those fails another check too. Here the signature is right for the
    // key in the input, and only the coin's hash is not. The key was recovered
    // from the signature and what it covers when the coin pays the other hash.
    const withRecoveredKey = replaceOnce(
      LEGACY_TX,
      '03d7f3a07085bee09697cf03125d5c8760dfed65403dba787f1d1d8b1251af2cbe',
      '031d5c08a2b5955b5fd172ca76b27be856e1022def670f17dc8d55e313651741a1'
    )
    const otherCoins = [
      { ...LEGACY_COINS[0], script: `76a914${otherHash}88ac` }
    ]
    assert.deepEqual(verifyHex(withRecoveredKey, otherCoins, 'bitcoin'), [
      false
    ])
  })

  it('needs the fork id on Bitcoin Gold', function () {
    assert.deepEqual(verifyHex(GOLD_TX, GOLD_COINS, 'bitcoingold'), [true])
    assert.deepEqual(verifyHex(GOLD_TX, GOLD_COINS, 'bitcoin'), [false])

    // The usual hash type, first over its own digest and then beside a
    // signature that is right
    const relabeled = replaceOnce(GOLD_TX, '739610412102', '739610012102')
    for (const hex of [GOLD_TX_WITHOUT_FORK_ID, relabeled]) {
      assert.deepEqual(verifyHex(hex, GOLD_COINS, 'bitcoingold'), [false])
    }
    assert.deepEqual(verifyHex(WRAPPED_TX, WRAPPED_COINS, 'bitcoingold'), [
      false
    ])
  })

  it('refuses to judge what it has no rules or coins for', function () {
    assert.throws(
      () => verifyHex(LEGACY_TX, LEGACY_COINS, 'groestlcoin'),
      'No signing rules'
    )
    assert.throws(() => verifyHex(LEGACY_TX, [], 'bitcoin'), '0 coins')
  })
})
