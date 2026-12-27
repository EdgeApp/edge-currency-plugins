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
  receiveCase: '#780232 receive',
  send: {
    title: '#780165 send',
    publicAddress: 'D6hLULEGDRbk86j58t5iWmeinqM6acA16V',
    nativeAmount: '300000000',
    networkFee: '56100',
    txid: 'd857ebfce849a2f4cc1c3d628a4cacc0ac75f6a76aa1e2760aa81a22590041ac',
    signedTx:
      '020000000288b9eea283f780f5de6a0a1ecc493a51f1d64fc98206b7c5f2c56276773288cb000000006a47304402203dc3254b93a16a9fd2e6394d5e7f7a0025d5aa1375814696079adeb5a4e8381002207f3f04611eeb844e34840e247e5eb6a9e0bbe2f121ebfb0566b4ef70c36db1120121031fe3f0d9203732f18b12097e47b5f2de5b99ae16c72a5f373a67c5f213b829c4ffffffff1c1a4f44c23a08b4658c6dde510177f5de4d4d4c69c0cb36d7b68433e6f812de010000006a473044022034b3d3a91386e6f8c94ae5813bdfeabad51f358ba85254ae65b29d5b97f804770220442a445c20fec0297187dbefb51cd757726586c0b12ed664d2820e94604f33a30121029680572c7ee7d7dac33264f67b883137d8a7d541262090ac3260143c04755f0dffffffff027081f405000000001976a9145da9da0cbf4efc57ed5e793263b77694dd0a063688ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      'cb8832777662c5f2c5b70682c94fd6f1513a49cc1e0a6adef580f783a2eeb988:0',
      'de12f8e63384b6d736cbc0694c4d4ddef5770151de6d8c65b4083ac2444f1a1c:1'
    ]
  }
}
