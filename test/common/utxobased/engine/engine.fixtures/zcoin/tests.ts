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
  resyncCase: '#780911 resync',
  send: {
    title: '#781065 send',
    publicAddress: 'a2GhfyjF8ohJedyaQhQHjHodX4k9Z6VA7U',
    nativeAmount: '300000000',
    networkFee: '37400',
    txid: '2d99f735cd59aa778270aeeea85b3e1e99aeb95e12a4827a335a8138efabf1b1',
    signedTx:
      '0200000002dd159db8b121c245113dc685ec5cb6f249ec6ccf4015967223a5d0f1d75ce353000000006b4830450221009fbd9a826f96a9a1844e9a1c97d5fb388ea88b71681a6c7fc1369b5862fa096802205ee14a747e90d827017f631ed4aa97f2a4658b4ae962f56a621381da27b273b3012103c3c5e938f74cbeeb53626604944cf8da4ffa3fdb79c70cba945fcd7aaf3103f8ffffffffa3a923df5ac0e2ac89092b29c438e60dda68df59dc0e65e6efa7007d533b8585010000006b483045022100ef994884d7a4dd40fd39c3743725a71cc1db8b70fe1d689b6156fe296c985f3002206010ffc7a0792a980c21276f23da6442442e0daabf2a82ff11ffc6d249a6ead80121034a9924c792c074d3b3f473c6e7333141074be41cebc37750c1fe0ad64aea44d2ffffffff02a0f6f405000000001976a914207ba24c131633a1d36c2026793ea4fee435bc3c88ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '53e35cd7f1d0a52372961540cf6cec49f2b65cec85c63d1145c221b1b89d15dd:0',
      '85853b537d00a7efe6650edc59df68da0de638c4292b0989ace2c05adf23a9a3:1'
    ]
  }
}
