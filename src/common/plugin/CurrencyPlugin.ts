import { asMaybe } from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeWalletInfo
} from 'edge-core-js/types'
import { setMemletConfig } from 'memlet'

import { EdgeCurrencyPluginNativeIo } from '../../react-native'
import {
  asUtxoInitOptions,
  asUtxoUserSettings
} from '../utxobased/engine/types'
import { makeUtxoEngine } from '../utxobased/engine/UtxoEngine'
import { makeCurrencyTools } from './CurrencyTools'
import { makeEngineEmitter } from './EngineEmitter'
import { makePluginState } from './PluginState'
import { makePluginStore } from './pluginStore'
import { asInfoPayload, EngineConfig, PluginInfo } from './types'

let hasMemletBeenSet = false

export function makeCurrencyPlugin(
  pluginOptions: EdgeCorePluginOptions,
  pluginInfo: PluginInfo
): EdgeCurrencyPlugin {
  const { currencyInfo } = pluginInfo
  const {
    initOptions,
    io,
    log,
    nativeIo,
    pluginDatabase,
    pluginDisklet
  } = pluginOptions
  const currencyTools = makeCurrencyTools(io, pluginInfo)
  const { defaultSettings, pluginId, currencyCode } = currencyInfo

  const pluginStore = makePluginStore(pluginDatabase, log)
  const pluginState = makePluginState({
    defaultSettings: asUtxoUserSettings(defaultSettings),
    currencyCode,
    infoPayload: asMaybe(asInfoPayload)(pluginOptions.infoPayload),
    io,
    log,
    pluginId,
    pluginStore
  })

  if (!hasMemletBeenSet) {
    const pluginConfig = nativeIo[
      'edge-currency-plugins'
    ] as EdgeCurrencyPluginNativeIo

    const memletConfig = pluginConfig?.memletConfig

    if (memletConfig != null) {
      setMemletConfig(memletConfig)
    } else {
      setMemletConfig({
        maxMemoryUsage: 50 * 1024 * 1024 // 50MB
      })
    }
    hasMemletBeenSet = true
  }

  // Servers and fees live in `pluginDatabase`. The files that held them are
  // not imported, because both are fetched again within minutes, and one can
  // name a custom server with its password:
  const deleteOldFiles = async (): Promise<void> => {
    await pluginDisklet.delete('serverCache.json')
    await pluginDisklet.delete('fees.json')
  }

  const instance: EdgeCurrencyPlugin = {
    currencyInfo,

    async makeCurrencyEngine(
      walletInfo: EdgeWalletInfo,
      engineOptions: EdgeCurrencyEngineOptions
    ): Promise<EdgeCurrencyEngine> {
      const emitter = makeEngineEmitter(engineOptions.callbacks)
      const engineConfig: EngineConfig = {
        walletInfo,
        pluginInfo,
        pluginStore,
        currencyTools,
        initOptions: asUtxoInitOptions(initOptions),
        io,
        emitter,
        engineOptions: {
          ...engineOptions
        },
        pluginState
      }
      const engine: EdgeCurrencyEngine = await makeUtxoEngine(engineConfig)

      return engine
    },

    async makeCurrencyTools(): Promise<EdgeCurrencyTools> {
      pluginState.load().catch((error: unknown) => {
        log.error(`${pluginId} - cannot load the plugin state`, error)
      })
      deleteOldFiles().catch((error: unknown) => {
        log.error(`${pluginId} - cannot delete the old plugin files`, error)
      })
      return currencyTools
    },

    async updateInfoPayload(infoPayload) {
      try {
        pluginState.infoPayload = asInfoPayload(infoPayload)
      } catch (_) {
        log.warn('invalid infoPayload', infoPayload)
      }
    }
  }

  return instance
}
