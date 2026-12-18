import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const dash: WalletCaseFixture = {
  pluginId: 'dash',
  WALLET_TYPE: 'wallet:dash',
  tables,
  blockbook,
  balance: '399965158',
  history: [
    {
      txid: '01c874b8e742d2ed0f284dede1b1721fb515462142c8f60e4a2b1b27ab419d9e',
      nativeAmount: '-100034842',
      networkFee: '34842',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['XwRLkicqTWbisAvV5iSwodeFy39K5b2196']
    },
    {
      txid: '0b2c94f78363beb2aeab9c5457cfb31ff2d12ed84971431c38f55ac38a14f646',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['XqdjYfFb9ZiZXgSeeyNXSVSstBNpKTDm7k']
    },
    {
      txid: 'b407170b695e8464bea7750c526417e4f96f52b75bac469078e878df2594e975',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7']
    }
  ],
  historyCase: '#781046 transaction history',
  resyncCase: '#780900 resync'
}
