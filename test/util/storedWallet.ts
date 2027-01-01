import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'

import edgeCorePlugins from '../../src/index'
import { key } from '../common/plugin/CurrencyPlugin.fixtures/common'
import { WalletCaseFixture } from '../common/utxobased/engine/engine.fixtures/common'
import { makeFakeNativeIo } from '../utils'
import { noOpCallbacks, testLog } from './testLog'

const WALLET_ID = '!'

/** Pays the hash 11…11, which is the outside address on every chain */
export const OUTSIDE_SCRIPT = `76a914${'11'.repeat(20)}88ac`

const makePlugin = ({ pluginId }: WalletCaseFixture): EdgeCurrencyPlugin => {
  const factory = edgeCorePlugins[pluginId]
  if (typeof factory !== 'function') {
    throw new TypeError(`No plugin for fixture "${pluginId}"`)
  }
  // This io rejects each fetch, so the fees are the chain's defaults. It does
  // not cover the engine's websockets: see makeStoredEngine.
  const corePlugin = factory({
    initOptions: {},
    infoPayload: {},
    io: { ...makeFakeIo(), random: () => Uint8Array.from(key) },
    log: testLog,
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: makeMemoryDisklet()
  })
  return corePlugin as EdgeCurrencyPlugin
}

/** Makes the private and public keys of the fixture's wallet */
export const makeKeys = async (
  fixture: WalletCaseFixture
): Promise<JsonObject> => {
  const { WALLET_TYPE } = fixture
  const tools = await makePlugin(fixture).makeCurrencyTools()
  const privateKeys = await tools.createPrivateKey(WALLET_TYPE)
  const publicKeys = await tools.derivePublicKey({
    type: WALLET_TYPE,
    keys: privateKeys,
    id: WALLET_ID
  })
  return { ...privateKeys, ...publicKeys }
}

export interface StoredEngineOptions {
  callbacks?: Partial<EdgeCurrencyEngineCallbacks>

  // Replaces the fixture's own tables
  tables?: WalletCaseFixture['tables']

  userSettings?: JsonObject
}

/**
 * Makes an engine on a copy of the fixture's tables, without starting it. Until
 * it is started, it opens no socket. Once started, it connects to the chain's
 * real servers, unless the custom server setting names another one.
 */
export const makeStoredEngine = async (
  fixture: WalletCaseFixture,
  keys: JsonObject,
  opts: StoredEngineOptions = {}
): Promise<EdgeCurrencyEngine> => {
  const { callbacks = {}, tables = fixture.tables, userSettings = {} } = opts
  const walletLocalDisklet = makeMemoryDisklet()
  for (const [path, table] of Object.entries(tables)) {
    await walletLocalDisklet.setText(path, JSON.stringify(table))
  }
  return await makePlugin(fixture).makeCurrencyEngine(
    { type: fixture.WALLET_TYPE, keys, id: WALLET_ID },
    {
      callbacks: { ...noOpCallbacks, ...callbacks },
      log: testLog,
      walletLocalDisklet,
      walletLocalEncryptedDisklet: makeMemoryDisklet(),
      customTokens: {},
      enabledTokenIds: [],
      // Without a checkpoint, the engine reports no transaction as new
      seenTxCheckpoint: String(fixture.blockbook.blockHeight),
      userSettings
    }
  )
}
