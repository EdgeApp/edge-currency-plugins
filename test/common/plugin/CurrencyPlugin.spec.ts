import { assert } from 'chai'
import {
  EdgeCorePlugin,
  EdgeCorePluginOptions,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeDisplayKeyPart,
  EdgeWalletInfo,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { before, describe, it } from 'mocha'

import edgeCorePlugins from '../../../src/index'
import { testLog } from '../../util/testLog'
import { makeFakeNativeIo } from '../../utils'
import { fixtures } from './CurrencyPlugin.fixtures/index'

describe('currencyPlugins.spec', () => {
  for (const fixture of fixtures) {
    const WALLET_TYPE = fixture.WALLET_TYPE
    const WALLET_FORMAT = fixture.WALLET_FORMAT
    const keyName = WALLET_TYPE.split('wallet:')[1].split('-')[0] + 'Key'

    let tools: EdgeCurrencyTools

    const fakeIo = makeFakeIo()
    const nativeIo = makeFakeNativeIo()
    const pluginOpts: EdgeCorePluginOptions = {
      initOptions: {},
      infoPayload: {},
      io: {
        ...fakeIo,
        random: () => Uint8Array.from(fixture.key)
      },
      log: testLog,
      nativeIo,
      pluginDisklet: fakeIo.disklet
    }
    const factory = edgeCorePlugins[fixture.pluginId]
    if (typeof factory !== 'function') {
      // Skip this test if the plugin is not available
      break
      // throw new TypeError('Bad plugin')
    }
    const corePlugin: EdgeCorePlugin = factory(pluginOpts)
    const plugin = corePlugin as EdgeCurrencyPlugin

    describe(`Info for Wallet type ${WALLET_TYPE}`, function () {
      before('Plugin', async function () {
        assert.equal(
          plugin.currencyInfo.currencyCode,
          fixture['Test Currency code']
        )
        tools = await plugin.makeCurrencyTools()
      })

      it('Test Currency code', function () {
        assert.equal(
          plugin.currencyInfo.currencyCode,
          fixture['Test Currency code']
        )
      })
    })

    describe(`createPrivateKey for Wallet type ${WALLET_TYPE}`, function () {
      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      it('Test Currency code', function () {
        assert.equal(
          plugin.currencyInfo.currencyCode,
          fixture['Test Currency code']
        )
      })

      it('Create valid key', async function () {
        const keys = await tools.createPrivateKey(WALLET_TYPE)
        assert.isOk(keys)
        assert.equal(typeof keys[keyName], 'string')
        const length = keys[keyName].split(' ').length
        assert.equal(length, 24)
      })
    })

    describe(`importPrivateKey for Wallet type ${WALLET_TYPE}`, function () {
      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      it('Import valid keys', async function () {
        // assert that the function is implemented
        if (tools.importPrivateKey == null) return

        for (const key of fixture.importKey.validKeys) {
          const keys = await tools.importPrivateKey(key)
          assert.isOk(keys)
          assert.equal(keys[keyName], key)
        }
      })
      it('Import invalid keys', async function () {
        // assert that the function is implemented
        if (tools.importPrivateKey == null) return

        for (const key of fixture.importKey.invalidKeys) {
          // Error with a message containing the word 'invalid'
          const promise = tools.importPrivateKey(key)
          await assert.isRejected(promise)
          await promise.catch(err => assert.match(err.message, /invalid/i))
        }
      })
      it('Import unsupported keys', async function () {
        // assert that the function is implemented
        if (tools.importPrivateKey == null) return

        for (const key of fixture.importKey.unsupportedKeys) {
          // Error with a message containing the word 'unsupported'
          const promise = tools.importPrivateKey(key)
          await assert.isRejected(promise)
          await promise.catch(err => assert.match(err.message, /unsupported/i))
        }
      })
    })

    describe(`derivePublicKey for Wallet type ${WALLET_TYPE}`, function () {
      this.timeout(10000)
      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      it('Valid private key', async function () {
        const keys = await tools.createPrivateKey(WALLET_TYPE)
        await tools
          .derivePublicKey({
            type: WALLET_TYPE,
            keys: {
              [keyName]: keys[keyName],
              format: WALLET_FORMAT
            },
            id: '!'
          })
          .then(keys => {
            const publicKey = keys.publicKeys[WALLET_FORMAT]
            assert.deepEqual(publicKey, fixture.xpub)
          })
      })

      it('Invalid key name', async function () {
        await tools.derivePublicKey(fixture['invalid key name']).catch(e => {
          assert.equal(e.message, 'Either a public or private key are required')
        })
      })

      it('Invalid wallet type', async function () {
        await tools.derivePublicKey(fixture['invalid wallet type']).catch(e => {
          assert.equal(e.message, 'Either a public or private key are required')
        })
      })
    })

    describe(`parseUri for Wallet type ${WALLET_TYPE}`, function () {
      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      Object.entries(fixture.parseUri).forEach(([test, [input, output]]) => {
        if (output != null) {
          it(test, async function () {
            const parsedUri = await tools.parseUri(input)
            assert.deepEqual(parsedUri, output)
          })
        } else {
          it(test, async function () {
            await assert.isRejected(tools.parseUri(input))
          })
        }
      })
    })

    describe(`encodeUri for Wallet type ${WALLET_TYPE}`, function () {
      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      Object.entries(fixture.encodeUri).forEach(([test, [input, output]]) => {
        if (output != null) {
          it(test, async function () {
            const encodedUri = await tools.encodeUri(input)
            assert.equal(encodedUri, output)
          })
        } else {
          it(test, async function () {
            await assert.isRejected(tools.encodeUri(input))
          })
        }
      })
    })

    describe(`getSplittableTypes for Wallet type ${WALLET_TYPE}`, function () {
      const getSplittableTypes = fixture.getSplittableTypes

      if (getSplittableTypes == null) return

      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      Object.keys(getSplittableTypes).forEach(format => {
        it(`Test for the wallet type ${format}`, function () {
          if (tools.getSplittableTypes == null) {
            throw new Error('No getSplittableTypes')
          }
          const walletTypes = tools.getSplittableTypes({
            type: WALLET_TYPE,
            keys: { format },
            id: '!'
          })
          assert.deepEqual(walletTypes, getSplittableTypes[format])
        })
      })
    })
  }
})

// A public BIP39 test vector:
const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

const makeBitcoinInfo = (keys: JsonObject): EdgeWalletInfo => ({
  id: 'fakeId',
  type: 'wallet:bitcoin',
  keys
})

// The app hashes the public text to look for exposed keys, so these literals
// must never change:
const displayCases: Array<{
  name: string
  privateKeys: JsonObject
  privateText: string
  publicText: string
  privateParts: EdgeDisplayKeyPart[]
  publicParts: EdgeDisplayKeyPart[]
}> = [
  {
    name: 'a legacy base64 seed',
    privateKeys: {
      bitcoinKey: 'ASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4mrze8=',
      format: 'bip32',
      coinType: 0
    },
    privateText:
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    publicText:
      'xpub68nL1srfAa6BYkvCMtRyPKmLE5MFocKpvYoYKQ7k8RrdZ9auNnaxA2kH9NxKaodVxpWxo53STyP232j7RbQSVPP2ww9UtyS6ePjL6grkG4w',
    privateParts: [
      {
        name: 'legacySeed',
        value:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        secret: true
      },
      { name: 'format', value: 'bip32', secret: false },
      { name: 'coinType', value: '0', secret: false }
    ],
    publicParts: [
      {
        name: 'bip32Xpub',
        value:
          'xpub68nL1srfAa6BYkvCMtRyPKmLE5MFocKpvYoYKQ7k8RrdZ9auNnaxA2kH9NxKaodVxpWxo53STyP232j7RbQSVPP2ww9UtyS6ePjL6grkG4w',
        secret: true
      }
    ]
  },
  {
    name: 'a phrase stored as bip32',
    privateKeys: { bitcoinKey: mnemonic, format: 'bip32', coinType: 0 },
    privateText:
      '69b6a77689da6da9dda2769b6a77689da6da9dda2769b6a77689da6da9dda2769b6a77689da6da9dda2769b6a77689da6da9dda2769b6a77689da6e8ba',
    publicText:
      'xpub68jrRzQfUmwSaf5Y37Yd5uwfnMRxiR14M3HBonDr91GB7GKEh7R9Mvu2UeCtbASfXZ9FdNo9FwFx6a37HNXUDiXVQFXuadXmevRBa3y7rL8',
    privateParts: [
      { name: 'mnemonic', value: mnemonic, secret: true },
      { name: 'format', value: 'bip32', secret: false },
      { name: 'coinType', value: '0', secret: false }
    ],
    publicParts: [
      {
        name: 'bip32Xpub',
        value:
          'xpub68jrRzQfUmwSaf5Y37Yd5uwfnMRxiR14M3HBonDr91GB7GKEh7R9Mvu2UeCtbASfXZ9FdNo9FwFx6a37HNXUDiXVQFXuadXmevRBa3y7rL8',
        secret: true
      }
    ]
  },
  {
    name: 'a bip44 phrase',
    privateKeys: { bitcoinKey: mnemonic, format: 'bip44', coinType: 0 },
    privateText: mnemonic,
    publicText:
      'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj',
    privateParts: [
      { name: 'mnemonic', value: mnemonic, secret: true },
      { name: 'format', value: 'bip44', secret: false },
      { name: 'coinType', value: '0', secret: false }
    ],
    publicParts: [
      {
        name: 'bip44Xpub',
        value:
          'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj',
        secret: true
      }
    ]
  },
  {
    name: 'a bip49 phrase',
    privateKeys: { bitcoinKey: mnemonic, format: 'bip49', coinType: 0 },
    privateText: mnemonic,
    publicText:
      'ypub6Ww3ibxVfGzLrAH1PNcjyAWenMTbbAosGNB6VvmSEgytSER9azLDWCxoJwW7Ke7icmizBMXrzBx9979FfaHxHcrArf3zbeJJJUZPf663zsP\nzpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs',
    privateParts: [
      { name: 'mnemonic', value: mnemonic, secret: true },
      { name: 'format', value: 'bip49', secret: false },
      { name: 'coinType', value: '0', secret: false }
    ],
    publicParts: [
      {
        name: 'bip84Xpub',
        value:
          'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs',
        secret: true
      },
      {
        name: 'bip49Xpub',
        value:
          'ypub6Ww3ibxVfGzLrAH1PNcjyAWenMTbbAosGNB6VvmSEgytSER9azLDWCxoJwW7Ke7icmizBMXrzBx9979FfaHxHcrArf3zbeJJJUZPf663zsP',
        secret: true
      }
    ]
  }
]

async function makeTools(pluginId: string): Promise<EdgeCurrencyTools> {
  const fakeIo = makeFakeIo()
  const factory = edgeCorePlugins[pluginId]
  if (typeof factory !== 'function') {
    throw new Error(`Missing the ${pluginId} plugin factory`)
  }
  const corePlugin = factory({
    initOptions: {},
    infoPayload: {},
    io: fakeIo,
    log: testLog,
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: fakeIo.disklet
  })
  const plugin = corePlugin as EdgeCurrencyPlugin
  return await plugin.makeCurrencyTools()
}

// Imports the phrase with its format and coin type passed as options,
// and derives the public keys:
async function importParts(
  tools: EdgeCurrencyTools,
  type: string,
  parts: EdgeDisplayKeyPart[]
): Promise<JsonObject> {
  const values = new Map(parts.map(part => [part.name, part.value]))
  const keys = await tools.importPrivateKey?.(values.get('mnemonic') ?? '', {
    format: values.get('format'),
    coinType: Number(values.get('coinType'))
  })
  return await tools.derivePublicKey({ id: 'fakeId', type, keys: keys ?? {} })
}

describe('display keys', function () {
  let tools: EdgeCurrencyTools

  before(async function () {
    tools = await makeTools('bitcoin')
  })

  for (const {
    name,
    privateKeys,
    privateText,
    publicText,
    privateParts,
    publicParts
  } of displayCases) {
    it(`shows the private key of ${name}`, async function () {
      const text = await tools.getDisplayPrivateKey?.(
        makeBitcoinInfo(privateKeys)
      )
      assert.equal(text, privateText)
    })

    it(`shows the public key of ${name}`, async function () {
      const publicKeys = await tools.derivePublicKey(
        makeBitcoinInfo(privateKeys)
      )
      const text = await tools.getDisplayPublicKey?.(
        makeBitcoinInfo(publicKeys)
      )
      assert.equal(text, publicText)
    })

    it(`splits the private key of ${name} into parts`, async function () {
      const parts = await tools.getDisplayPrivateKeyParts?.(
        makeBitcoinInfo(privateKeys)
      )
      assert.deepEqual(parts, privateParts)
    })

    it(`splits the public key of ${name} into parts`, async function () {
      const publicKeys = await tools.derivePublicKey(
        makeBitcoinInfo(privateKeys)
      )
      const parts = await tools.getDisplayPublicKeyParts?.(
        makeBitcoinInfo(publicKeys)
      )
      assert.deepEqual(parts, publicParts)
    })

    // Import refuses legacy seeds:
    if (privateParts[0].name !== 'mnemonic') continue

    it(`imports the private parts of ${name}`, async function () {
      assert.deepEqual(
        await importParts(tools, 'wallet:bitcoin', privateParts),
        await tools.derivePublicKey(makeBitcoinInfo(privateKeys))
      )
    })
  }

  it('keeps the coin type of a split wallet', async function () {
    const cashTools = await makeTools('bitcoincash')
    const walletInfo: EdgeWalletInfo = {
      id: 'fakeId',
      type: 'wallet:bitcoincash',
      keys: { bitcoincashKey: mnemonic, format: 'bip44', coinType: 0 }
    }
    const parts =
      (await cashTools.getDisplayPrivateKeyParts?.(walletInfo)) ?? []
    assert.deepEqual(parts, [
      { name: 'mnemonic', value: mnemonic, secret: true },
      { name: 'format', value: 'bip44', secret: false },
      { name: 'coinType', value: '0', secret: false }
    ])
    assert.deepEqual(
      await importParts(cashTools, walletInfo.type, parts),
      await cashTools.derivePublicKey(walletInfo)
    )
  })

  it('joins the xpubs in one order, however they are stored', async function () {
    const text = await tools.getDisplayPublicKey?.(
      makeBitcoinInfo({ publicKeys: { bip84: 'zpub', bip49: 'ypub' } })
    )
    assert.equal(text, 'ypub\nzpub')
  })

  it('lists every xpub part newest format first', async function () {
    const parts = await tools.getDisplayPublicKeyParts?.(
      makeBitcoinInfo({
        publicKeys: { bip32: 'a', bip44: 'b', bip49: 'c', bip84: 'd' }
      })
    )
    assert.deepEqual(parts, [
      { name: 'bip84Xpub', value: 'd', secret: true },
      { name: 'bip49Xpub', value: 'c', secret: true },
      { name: 'bip44Xpub', value: 'b', secret: true },
      { name: 'bip32Xpub', value: 'a', secret: true }
    ])
  })
})
