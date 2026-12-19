import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const pivx: WalletCaseFixture = {
  pluginId: 'pivx',
  WALLET_TYPE: 'wallet:pivx',
  tables,
  blockbook,
  balance: '399966100',
  history: [
    {
      txid: 'de12f8e63384b6d736cbc0694c4d4ddef5770151de6d8c65b4083ac2444f1a1c',
      nativeAmount: '-100033900',
      networkFee: '33900',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['DKqDWgWLhNLZF7XPwi8oHU5cEPyqp4m7Ex']
    },
    {
      txid: 'dc8412545d06505f74d4afce72b5438b2a4975b07fc9d18c542f7ed97d7f2e18',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['DK2JLfiKNSRtw3amD9NR5FQ8KxksMGcZ8i']
    },
    {
      txid: 'cb8832777662c5f2c5b70682c94fd6f1513a49cc1e0a6adef580f783a2eeb988',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A']
    }
  ],
  historyCase: '#780127 transaction history',
  resyncCase: '#780907 resync',
  incoming: {
    address: 'DKtucjdbp68BPXY61crFoqeA76oZnpA8qv',
    nativeAmount: '500000000'
  },
  receiveCase: '#780232 receive'
}
