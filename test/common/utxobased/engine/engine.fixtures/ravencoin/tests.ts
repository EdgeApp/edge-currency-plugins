import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const ravencoin: WalletCaseFixture = {
  pluginId: 'ravencoin',
  WALLET_TYPE: 'wallet:ravencoin',
  tables,
  blockbook,
  balance: '399977400',
  history: [
    {
      txid: '64c0b49f65cd61613d19293141fd83c2cca68dc8fcec56efa61ac493dd131cbf',
      nativeAmount: '-100022600',
      networkFee: '22600',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['RNY3GCDLG4zh5qMvpC4PJ9DpTZ1mDYpZ4D']
    },
    {
      txid: 'dc62ec520d00b36015172544b4f5904ca12eefc15a0909dd9a54cd22eb31fd77',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['RYJPUKqSaBzgKtL27oHzNs6HXWktYuQc3c']
    },
    {
      txid: '1ab931c57f76e3ac0385788c7f6e60d1fb46f4b5ba9269850dba05f3120f635b',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['RTRDrDSJarK55BokzQVhScj9R77i9h1MJH']
    }
  ],
  historyCase: '#780971 transaction history',
  resyncCase: '#780908 resync',
  incoming: {
    address: 'RWeoVaWxUWx8dPic8gJPgehNVzw4jbbGeB',
    nativeAmount: '500000000'
  },
  receiveCase: '#780970 receive'
}
