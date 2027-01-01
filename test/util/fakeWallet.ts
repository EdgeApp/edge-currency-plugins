import { Disklet, makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeIo,
  EdgeLog,
  JsonObject
} from 'edge-core-js/types'

import edgeCorePlugins from '../../src/index'
import { makeFakeIo, makeFakeNativeIo } from '../utils'
import { noOp, testLog } from './testLog'

const WALLET_TYPE = 'wallet:bitcoin'
export const WALLET_ID = '!'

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

export interface FakeWallet {
  privateKeys: JsonObject
  publicKeys: JsonObject
  makeEngine: (disklet: Disklet, log?: EdgeLog) => Promise<EdgeCurrencyEngine>
}

/** The bitcoin plugin, running on the given `io` and `log`. */
export const makeFakePlugin = (
  io: EdgeIo = makeFakeIo(),
  log: EdgeLog = testLog
): EdgeCurrencyPlugin => {
  const factory = edgeCorePlugins.bitcoin
  if (typeof factory !== 'function') {
    throw new Error('Missing the bitcoin plugin factory')
  }
  // The plugin factory returns the generic core plugin type:
  return factory({
    initOptions: {},
    io,
    log,
    infoPayload: {},
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: makeMemoryDisklet()
  }) as EdgeCurrencyPlugin
}

/** A new bitcoin wallet, whose engines run on the disklets they are given. */
export const makeFakeWallet = async (io?: EdgeIo): Promise<FakeWallet> => {
  const plugin = makeFakePlugin(io)
  const tools = await plugin.makeCurrencyTools()
  const privateKeys = await tools.createPrivateKey(WALLET_TYPE)
  const publicKeys = await tools.derivePublicKey({
    type: WALLET_TYPE,
    keys: privateKeys,
    id: WALLET_ID
  })

  return {
    privateKeys,
    publicKeys,
    makeEngine: async (disklet, log = testLog) =>
      await plugin.makeCurrencyEngine(
        {
          type: WALLET_TYPE,
          keys: { ...privateKeys, ...publicKeys },
          id: WALLET_ID
        },
        {
          callbacks,
          log,
          walletLocalDisklet: disklet,
          walletLocalEncryptedDisklet: disklet,
          customTokens: {},
          enabledTokenIds: [],
          userSettings: {}
        }
      )
  }
}
