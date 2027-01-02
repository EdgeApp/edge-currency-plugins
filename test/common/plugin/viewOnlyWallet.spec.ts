import { expect } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import edgeCorePlugins from '../../../src/index'
import { testLog } from '../../util/testLog'
import { makeFakeNativeIo } from '../../utils'

async function makeTools(pluginId: string): Promise<EdgeCurrencyTools> {
  const io = makeFakeIo()
  const opts: EdgeCorePluginOptions = {
    initOptions: {},
    infoPayload: {},
    io,
    log: testLog,
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: io.disklet
  }
  const factory = edgeCorePlugins[pluginId]
  if (typeof factory !== 'function') throw new TypeError('Bad plugin')
  const plugin = factory(opts) as EdgeCurrencyPlugin
  return await plugin.makeCurrencyTools()
}

interface SplitCase {
  pluginId: string
  format: string
  publicFormats: string[]
  splits: string[]

  /** The splits without the private key, if those are different. */
  viewOnlySplits?: string[]
}

const cases: SplitCase[] = [
  {
    pluginId: 'bitcoin',
    format: 'bip32',
    publicFormats: ['bip32'],
    splits: [
      'wallet:bitcoincash',
      'wallet:bitcoingold',
      'wallet:ecashbitcoin',
      'wallet:ecashbitcoinbetanet'
    ]
  },
  {
    pluginId: 'bitcoin',
    format: 'bip44',
    publicFormats: ['bip44'],
    splits: [
      'wallet:bitcoincash',
      'wallet:bitcoingold',
      'wallet:ecashbitcoin',
      'wallet:ecashbitcoinbetanet'
    ]
  },
  {
    // A bip49 wallet has a bip84 public key too:
    pluginId: 'bitcoin',
    format: 'bip49',
    publicFormats: ['bip49', 'bip84'],
    splits: [
      'wallet:bitcoingold',
      'wallet:ecashbitcoin',
      'wallet:ecashbitcoinbetanet'
    ]
  },
  {
    pluginId: 'bitcoincash',
    format: 'bip32',
    publicFormats: ['bip32'],
    splits: ['wallet:ecash']
  },
  {
    pluginId: 'bitcoincash',
    format: 'bip44',
    publicFormats: ['bip44'],
    splits: ['wallet:ecash']
  },
  {
    pluginId: 'litecoin',
    format: 'bip44',
    publicFormats: ['bip44'],
    splits: ['wallet:bitcoin']
  },
  {
    // The two networks write their bip49 public keys differently:
    pluginId: 'litecoin',
    format: 'bip49',
    publicFormats: ['bip49', 'bip84'],
    splits: ['wallet:bitcoin'],
    viewOnlySplits: []
  }
]

describe('view-only wallets', function () {
  for (const splitCase of cases) {
    const { pluginId, format, publicFormats, splits } = splitCase
    const { viewOnlySplits = splits } = splitCase
    it(`split like the full wallet: ${pluginId} ${format}`, async function () {
      const tools = await makeTools(pluginId)
      const type = `wallet:${pluginId}`
      const getSplits = async (
        keys: JsonObject
      ): Promise<string[] | undefined> =>
        await tools.getSplittableTypes?.({ id: 'id', type, keys })

      const privateKeys = await tools.createPrivateKey(type, { format })
      const publicKey = await tools.derivePublicKey({
        id: 'id',
        type,
        keys: privateKeys
      })
      expect(
        Object.entries(publicKey.publicKeys)
          .filter(([, xpub]) => xpub != null)
          .map(([name]) => name)
      ).has.members(publicFormats)

      // This is how the core stores the keys of a view-only share:
      const viewOnlyKeys = {
        syncKey: 'sync',
        dataKey: 'data',
        publicKeys: publicKey
      }
      expect(await getSplits(privateKeys)).deep.equals(splits)
      expect(await getSplits({ ...viewOnlyKeys, format })).deep.equals(
        viewOnlySplits
      )
      expect(await getSplits(viewOnlyKeys)).deep.equals(viewOnlySplits)

      // The core adds this format to Bitcoin and Litecoin keys without one:
      expect(await getSplits({ ...viewOnlyKeys, format: 'bip32' })).deep.equals(
        viewOnlySplits
      )

      // The public wallet info has the same key without the nesting:
      expect(await getSplits(publicKey)).deep.equals(viewOnlySplits)
    })
  }

  it('count as bip32 without any usable key', async function () {
    const tools = await makeTools('bitcoin')
    const splits = await tools.getSplittableTypes?.({
      id: 'id',
      type: 'wallet:bitcoin',
      keys: { syncKey: 'sync', dataKey: 'data', publicKeys: { publicKeys: {} } }
    })
    expect(splits).deep.equals(cases[0].splits)
  })
})
