import { all as plugins } from '../utxobased/info/all'
import { CurrencyFormat, PluginInfo } from './types'

export const getFormatsForNetwork = (coinName: string): string[] => {
  for (const plugin of plugins) {
    if (plugin.coinInfo.name === coinName) return plugin.engineInfo.formats
  }
  return []
}

/**
 * True if another network can read our public keys as they are,
 * which takes the same version prefix for each of the formats.
 */
export const canSharePublicKeys = (
  pluginInfo: PluginInfo,
  coinName: string,
  formats: CurrencyFormat[]
): boolean => {
  const other = plugins.find(plugin => plugin.coinInfo.name === coinName)
  if (other == null) return false
  return formats.every(format => {
    const prefix = getXPubPrefix(pluginInfo, format)
    return prefix != null && prefix === getXPubPrefix(other, format)
  })
}

const getXPubPrefix = (
  pluginInfo: PluginInfo,
  format: CurrencyFormat
): number | undefined => {
  const { prefixes } = pluginInfo.coinInfo
  switch (format) {
    case 'bip32':
    case 'bip44':
      return prefixes.legacyXPub[0]
    case 'bip49':
      return prefixes.wrappedSegwitXPub?.[0]
    case 'bip84':
      return prefixes.segwitXPub?.[0]
  }
}

interface GenericObject<T> {
  [key: string]: T
}

export const removeItem = <T>(obj: GenericObject<T>, key: string): void => {
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
  delete obj[key]
}
