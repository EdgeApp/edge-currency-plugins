import { assert } from 'chai'
import {
  EdgeCorePlugin,
  EdgeCorePluginOptions,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeDisplayKeyPart,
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

    describe(`getDisplayPublicKeyParts for Wallet type ${WALLET_TYPE}`, function () {
      this.timeout(10000)
      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      it('Lists each stored xpub as a bare value', async function () {
        const keys = await tools.createPrivateKey(WALLET_TYPE)
        const publicKeys = await tools.derivePublicKey({
          type: WALLET_TYPE,
          keys: { [keyName]: keys[keyName], format: WALLET_FORMAT },
          id: '!'
        })
        const parts = await getParts(tools, WALLET_TYPE, publicKeys)

        const main = parts.find(part => part.name === `${WALLET_FORMAT}Xpub`)
        assert.equal(main?.value, fixture.xpub)

        const names = parts.map(part => part.name)
        assert.equal(new Set(names).size, names.length)
        for (const part of parts) {
          assert.isFalse(part.secret)
          assert.notMatch(part.value, /\s/)
        }
        assert.sameMembers(
          parts.map(part => part.value),
          Object.values<string | undefined>(publicKeys.publicKeys).filter(
            (xpub): xpub is string => xpub != null
          )
        )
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

describe('Bitcoin getDisplayPublicKeyParts', function () {
  this.timeout(10000)

  const walletType = 'wallet:bitcoin'
  const fakeIo = makeFakeIo()
  let tools: EdgeCurrencyTools

  before('Plugin', async function () {
    const factory = edgeCorePlugins.bitcoin
    if (typeof factory !== 'function') throw new TypeError('Bad plugin')
    const corePlugin: EdgeCorePlugin = factory({
      initOptions: {},
      infoPayload: {},
      io: { ...fakeIo, random: size => new Uint8Array(size).fill(1) },
      log: testLog,
      nativeIo: makeFakeNativeIo(),
      pluginDisklet: fakeIo.disklet
    })
    tools = await (corePlugin as EdgeCurrencyPlugin).makeCurrencyTools()
  })

  async function deriveParts(format: string): Promise<EdgeDisplayKeyPart[]> {
    const keys = await tools.createPrivateKey(walletType, { format })
    const publicKeys = await tools.derivePublicKey({
      type: walletType,
      keys,
      id: '!'
    })
    return await getParts(tools, walletType, publicKeys)
  }

  it('Lists the zpub and then the ypub for a segwit wallet', async function () {
    const parts = await deriveParts('bip49')
    assert.deepEqual(
      parts.map(part => [part.name, part.value.slice(0, 4)]),
      [
        ['bip84Xpub', 'zpub'],
        ['bip49Xpub', 'ypub']
      ]
    )
  })

  for (const format of ['bip44', 'bip32']) {
    it(`Lists a single xpub for a ${format} wallet`, async function () {
      const parts = await deriveParts(format)
      assert.deepEqual(
        parts.map(part => [part.name, part.value.slice(0, 4)]),
        [[`${format}Xpub`, 'xpub']]
      )
    })
  }

  it('Lists only the stored formats, newest first', async function () {
    const parts = await getParts(tools, walletType, {
      publicKeys: { bip32: ' ', bip44: 'xpub', bip49: '', bip84: 'zpub' }
    })
    assert.deepEqual(parts, [
      { name: 'bip84Xpub', value: 'zpub', secret: false },
      { name: 'bip44Xpub', value: 'xpub', secret: false }
    ])
  })

  it('Rejects if the wallet has no public keys', async function () {
    for (const publicKeys of [{}, { bip49: '', bip84: ' ' }]) {
      await assert.isRejected(
        getParts(tools, walletType, { publicKeys }),
        'Missing wallet public keys'
      )
    }
  })
})

async function getParts(
  tools: EdgeCurrencyTools,
  type: string,
  keys: JsonObject
): Promise<EdgeDisplayKeyPart[]> {
  if (tools.getDisplayPublicKeyParts == null) {
    throw new Error('No getDisplayPublicKeyParts')
  }
  return await tools.getDisplayPublicKeyParts({ type, keys, id: '!' })
}
