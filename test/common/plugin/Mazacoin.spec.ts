import { assert } from 'chai'
import { EdgeCurrencyPlugin, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { makeUtxoWalletTools } from '../../../src/common/utxobased/engine/UtxoWalletTools'
import { info } from '../../../src/common/utxobased/info/mazacoin'
import { asPublicKey } from '../../../src/common/utxobased/keymanager/cleaners'
import edgeCorePlugins from '../../../src/index'
import { testLog } from '../../util/testLog'
import { makeFakeNativeIo } from '../../utils'

// Public BIP39 example only. Expected addresses independently derived using
// PBKDF2-HMAC-SHA512, BIP32/secp256k1, coin type 13, and native address encoding.
const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('MAZA package-entry and address interoperability', function () {
  this.timeout(10000)

  const vectors = [
    ['bip44', 'MLhJ8cs5sG8YY6YcMs5rmqCV6hZjqF7LEE'],
    ['bip49', '4tZQG9RwL7neKn64vb4348L9VaAxCXLAio'],
    ['bip84', 'maza1qwdjj0736p6z9j5tct3ydwxgyjy3e7085de6aae']
  ] as const

  it('loads registered currency tools and derives all native receive formats', async () => {
    const io = makeFakeIo()
    const factory = edgeCorePlugins.mazacoin
    if (typeof factory !== 'function') {
      throw new TypeError('MAZA plugin factory is missing')
    }
    const plugin = factory({
      initOptions: {},
      infoPayload: {},
      io,
      log: testLog,
      nativeIo: makeFakeNativeIo(),
      pluginDisklet: io.disklet
    }) as EdgeCurrencyPlugin
    assert.equal(plugin.currencyInfo.currencyCode, 'MAZA')
    const tools = await plugin.makeCurrencyTools()

    for (const [format, address] of vectors) {
      const publicKey = asPublicKey(
        await tools.derivePublicKey({
          id: 'public-fixture',
          type: 'wallet:mazacoin',
          keys: {
            mazacoinKey: mnemonic,
            format: format === 'bip84' ? 'bip49' : format
          }
        })
      )
      const wallet = makeUtxoWalletTools({ pluginInfo: info, publicKey })
      assert.equal(
        wallet.getAddress({ format, changeIndex: 0, addressIndex: 0 }).address,
        address
      )

      const parsed = await tools.parseUri(
        `mazacoin:${address}?amount=0.00000001`
      )
      assert.equal(parsed.publicAddress, address)
      assert.equal(parsed.nativeAmount, '1')
      assert.equal(parsed.currencyCode, 'MAZA')
    }
    await assert.isRejected(
      tools.parseUri('bitcoin:1BoatSLRHtKNngkdXEeobR76b53LETtpyT')
    )
    await assert.isRejected(
      tools.parseUri('1BoatSLRHtKNngkdXEeobR76b53LETtpyT')
    )
  })
})
