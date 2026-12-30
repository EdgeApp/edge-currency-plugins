import { NativeModules } from 'react-native'

const { EdgeCurrencyPluginsModule } = NativeModules
const { sourceUri } = EdgeCurrencyPluginsModule.getConstants()

export const pluginUri = sourceUri
export const debugUri = 'http://localhost:8084/edge-currency-plugins.js'

export interface EdgeCurrencyPluginIoOptions {
  /** @deprecated This has no effect. */
  readonly memletConfig?: { maxMemoryUsage?: number }
}

/** This plugin needs no native code of its own. */
export function makePluginIo(_options?: EdgeCurrencyPluginIoOptions): object {
  return {}
}
