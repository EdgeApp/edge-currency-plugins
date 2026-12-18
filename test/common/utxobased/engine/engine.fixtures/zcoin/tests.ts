import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const zcoin: WalletCaseFixture = {
  pluginId: 'zcoin',
  WALLET_TYPE: 'wallet:zcoin',
  tables,
  blockbook,
  balance: '399977400',
  history: [
    {
      txid: '85853b537d00a7efe6650edc59df68da0de638c4292b0989ace2c05adf23a9a3',
      nativeAmount: '-100022600',
      networkFee: '22600',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['aK8wxBCiXRQFHhKq9BN3pxX2bEzYCeu8zH']
    },
    {
      txid: 'ac61984ab979af2cbbbf94194bdb8f1fddfd9b0294878d2fefc1f7e5a1b0006a',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['aAAJsuQKWfwVaskh3Gph5jGT2HDXBRZrbS']
    },
    {
      txid: '53e35cd7f1d0a52372961540cf6cec49f2b65cec85c63d1145c221b1b89d15dd',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['a3riVFFPikGNt2jL8URcFTRJrLG6eMiA75']
    }
  ],
  historyCase: '#781066 transaction history',
  resyncCase: '#780911 resync'
}
