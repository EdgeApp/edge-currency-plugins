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
  resyncCase: '#780900 resync',
  send: {
    title: '#781045 send',
    publicAddress: 'XcF5mKwWsiv3k394GBQNpYAuk3CVJ48Xnp',
    nativeAmount: '300000000',
    networkFee: '61550',
    txid: '956f1f988b495479c5c2749a0e95d2f52c4c798bc2c1c80f704814441a25aa24',
    signedTx:
      '02000000029e9d41ab271b2b4a0ef6c842214615b51f72b1e1ed4d280fedd242e7b874c801010000006b483045022100b7fec4e24261686963b5f22b91afe75bc1f1a3eb6d878dcb6a395fd7dd3dd095022078f29d068a62022682562a8c38b8ccd4e53de6a5ac586d0a52674f2a74c7674d012103112cfed3176c3e7a34606e65b14de192847f119ca6ad48edda690db93f5f844effffffff75e99425df78e8789046ac5bb7526ff9e41764520c75a7be64845e690b1707b4000000006b483045022100f02c84f5911088ef677cf10006b5234c173fc21d6057bc6ef9abea48a7c37fe402205a3cb5ef8fbc150a6dcfdf742bca9624500a8d164aefde52b79037a975f8977d012102a5ee97473603c8b144844070f16b00845756ca3ca3c025c9b184517967b95997ffffffff027868f405000000001976a9141b8cc994f53f7c1f1bfcf76904cda3ea0374d6a088ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '01c874b8e742d2ed0f284dede1b1721fb515462142c8f60e4a2b1b27ab419d9e:1',
      'b407170b695e8464bea7750c526417e4f96f52b75bac469078e878df2594e975:0'
    ]
  }
}
