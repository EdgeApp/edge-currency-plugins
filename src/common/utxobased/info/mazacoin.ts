import { EdgeCurrencyInfo } from 'edge-core-js/types'

import { CoinInfo, EngineInfo, PluginInfo } from '../../plugin/types'
import { maximumFeeRateCalculator } from '../../plugin/util/maximumFeeRateCalculator'
import {
  legacyMemoInfo,
  utxoCustomFeeTemplate,
  utxoMemoOptions
} from './commonInfo'

export const currencyInfo: EdgeCurrencyInfo = {
  assetDisplayName: 'MazaCoin',
  chainDisplayName: 'MazaCoin',
  currencyCode: 'MAZA',
  customFeeTemplate: utxoCustomFeeTemplate,
  memoOptions: utxoMemoOptions,
  pluginId: 'mazacoin',
  walletType: 'wallet:mazacoin',

  // Explorers:
  addressExplorer: 'https://mazaexplorer.samitest.space/address/%s',
  blockExplorer: 'https://mazaexplorer.samitest.space/block/%s',
  transactionExplorer: 'https://mazaexplorer.samitest.space/tx/%s',

  denominations: [{ name: 'MAZA', multiplier: '100000000', symbol: 'M' }],

  // Deprecated:
  ...legacyMemoInfo,
  defaultSettings: {
    customFeeSettings: ['satPerByte'],
    blockbookServers: ['wss://blockbook.mazaexplorer.samitest.space'],
    enableCustomServers: false
  },
  displayName: 'MazaCoin',
  metaTokens: []
}

export const engineInfo: EngineInfo = {
  serverConfigs: [
    {
      type: 'blockbook',
      uris: ['https://blockbook.mazaexplorer.samitest.space']
    }
  ],
  formats: ['bip49', 'bip84', 'bip44', 'bip32'],
  gapLimit: 10,
  feeUpdateInterval: 60000,
  defaultFeeInfo: {
    lowFeeFudgeFactor: undefined,
    standardFeeLowFudgeFactor: undefined,
    standardFeeHighFudgeFactor: undefined,
    highFeeFudgeFactor: undefined,

    highFee: '5',
    lowFee: '1',
    standardFeeLow: '2',
    standardFeeHigh: '3',
    standardFeeLowAmount: '20000000',
    standardFeeHighAmount: '981000000',
    maximumFeeRate: maximumFeeRateCalculator(currencyInfo, 0.0014477)
  }
}

export const coinInfo: CoinInfo = {
  name: 'mazacoin',
  segwit: true,
  coinType: 13,
  prefixes: {
    messagePrefix: ['\x15Maza Signed Message:\n'],
    wif: [0xe0],
    legacyXPriv: [0x0488ade4],
    legacyXPub: [0x0488b21e],
    wrappedSegwitXPriv: [0x049d7878],
    wrappedSegwitXPub: [0x049d7cb2],
    segwitXPriv: [0x04b2430c],
    segwitXPub: [0x04b24746],
    pubkeyHash: [0x32],
    scriptHash: [0x09],
    bech32: ['maza']
  }
}

export const info: PluginInfo = { currencyInfo, engineInfo, coinInfo }
