import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const ecash: WalletCaseFixture = {
  pluginId: 'ecash',
  WALLET_TYPE: 'wallet:ecash',
  tables,
  blockbook,
  balance: '39999995480',
  history: [
    {
      txid: '2dffd95fc3ee2175ca8edab5b45127455bce6ed14b3d1fe06f2de5fe27350dfc',
      nativeAmount: '-10000004520',
      networkFee: '4520',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['ecash:qruqc8hl7ds8vwh28ysa286mzxdwerj2eqef8v9pwt']
    },
    {
      txid: '3e5ea29b8b606053d7990876340417b0c663051e0384774d47ab74fbae534248',
      nativeAmount: '30000000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['ecash:qpujxs24lny6f5wgcha9y2h6nkgsnplywvrcf6m5y0']
    },
    {
      txid: '6750319a999954c6be7900bae0d0c552d2e900661d6c60d44d2976d0ba8bbe8c',
      nativeAmount: '20000000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['ecash:qrph96rzyx9gy9ugrnvsepffzwte0zqx3vgvadt65y']
    }
  ],
  historyCase: '#780126 transaction history',
  resyncCase: '#780903 resync',
  incoming: {
    address: 'ecash:qq32l7ncyy6nktmxdjucjupq75nekzar9yyerrzfwm',
    nativeAmount: '50000000000'
  },
  receiveCase: '#780231 receive'
}
