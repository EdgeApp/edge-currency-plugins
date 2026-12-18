import chai, { assert } from 'chai'
import chaiAsPromised from 'chai-as-promised'
import { makeMemoryDisklet } from 'disklet'
import {
  asMaybeInsufficientFundsError,
  EdgeCorePlugin,
  EdgeCorePluginOptions,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  makeFakeIo
} from 'edge-core-js'
import { after, before, describe, it } from 'mocha'

import edgeCorePlugins from '../../../src/index'
import { noOp, testLog } from '../../util/testLog'
import { makeFakeNativeIo } from '../../utils'
import { ExplorerLink } from './CurrencyPlugin.fixtures/common'
import { fixtures } from './CurrencyPlugin.fixtures/index'

chai.use(chaiAsPromised)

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

const assertExplorerLink = (
  template: string,
  value: string,
  expected: ExplorerLink
): void => {
  assert.lengthOf(template.split('%s'), 2, `one %s in ${template}`)
  const url = new URL(template.replace('%s', value))
  assert.equal(url.protocol, 'https:')
  assert.equal(url.host, expected.host)
  assert.equal(url.pathname, expected.path)
  for (const [name, expectedValue] of Object.entries(expected.query ?? {})) {
    assert.equal(url.searchParams.get(name), expectedValue)
  }
}

describe('currencyPlugins.spec', () => {
  for (const fixture of fixtures) {
    const WALLET_TYPE = fixture.WALLET_TYPE
    const WALLET_FORMAT = fixture.WALLET_FORMAT
    const keyName =
      fixture.keyName ?? WALLET_TYPE.split('wallet:')[1].split('-')[0] + 'Key'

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
      throw new TypeError(`No plugin for fixture "${fixture.pluginId}"`)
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

    describe(`Explorer links for Wallet type ${WALLET_TYPE}`, function () {
      const explorers = fixture.explorers

      if (explorers == null) return

      Object.entries(explorers).forEach(([test, links]) => {
        it(test, function () {
          const { addressExplorer, transactionExplorer } = plugin.currencyInfo
          assertExplorerLink(addressExplorer, links.address, links.addressLink)
          assertExplorerLink(
            transactionExplorer,
            links.txid,
            links.transactionLink
          )
        })
      })
    })

    describe(`Rejected URIs for Wallet type ${WALLET_TYPE}`, function () {
      const rejectUris = fixture.rejectUris

      if (rejectUris == null) return

      before('Plugin', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
      })

      Object.entries(rejectUris).forEach(([test, uris]) => {
        it(test, async function () {
          for (const [uri, message] of uris) {
            const error: unknown = await tools.parseUri(uri).then(
              () => undefined,
              error => error
            )
            if (!(error instanceof Error)) {
              throw new Error(`parseUri accepted ${uri}`)
            }
            assert.equal(error.message, message, uri)
          }
        })
      })
    })

    describe(`Empty wallet for Wallet type ${WALLET_TYPE}`, function () {
      const emptyWallet = fixture.emptyWallet

      if (emptyWallet == null) return

      this.timeout(10000)

      const {
        format,
        insufficientFunds = {},
        receiveAddress = {}
      } = emptyWallet
      let engine: EdgeCurrencyEngine | undefined

      // The engine is never started, so it contacts no server
      const getEngine = (): EdgeCurrencyEngine => {
        if (engine == null) throw new Error('No engine')
        return engine
      }

      before('Engine', async function () {
        if (tools == null) {
          tools = await plugin.makeCurrencyTools()
        }
        const privateKeys = await tools.createPrivateKey(WALLET_TYPE, {
          format
        })
        const publicKeys = await tools.derivePublicKey({
          type: WALLET_TYPE,
          keys: privateKeys,
          id: '!'
        })
        engine = await plugin.makeCurrencyEngine(
          {
            type: WALLET_TYPE,
            keys: { ...privateKeys, ...publicKeys },
            id: '!'
          },
          {
            callbacks,
            log: testLog,
            walletLocalDisklet: makeMemoryDisklet(),
            walletLocalEncryptedDisklet: makeMemoryDisklet(),
            customTokens: {},
            enabledTokenIds: [],
            userSettings: plugin.currencyInfo.defaultSettings
          }
        )
      })

      after('Engine', async function () {
        await engine?.killEngine()
      })

      Object.entries(receiveAddress).forEach(([test, expected]) => {
        it(test, async function () {
          const {
            publicAddress,
            segwitAddress,
            legacyAddress
          } = await getEngine().getFreshAddress({ tokenId: null })
          assert.deepEqual(
            { publicAddress, segwitAddress, legacyAddress },
            {
              publicAddress: expected.publicAddress,
              segwitAddress: expected.segwitAddress,
              legacyAddress: expected.legacyAddress
            }
          )
        })
      })

      Object.entries(insufficientFunds).forEach(([test, spendInfo]) => {
        it(test, async function () {
          const error: unknown = await getEngine()
            .makeSpend(spendInfo)
            .then(
              () => undefined,
              error => error
            )
          assert.isDefined(error, 'makeSpend did not reject')
          const fundsError = asMaybeInsufficientFundsError(error)
          assert.isDefined(fundsError, String(error))
          assert.isNull(fundsError?.tokenId)
        })
      })
    })
  }
})
