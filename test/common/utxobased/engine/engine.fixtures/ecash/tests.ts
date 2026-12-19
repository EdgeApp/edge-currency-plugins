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
  receiveCase: '#780231 receive',
  send: {
    title: '#780164 send',
    publicAddress: 'ecash:qqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyquz9y96w',
    nativeAmount: '30000000000',
    networkFee: '7480',
    txid: '1c5c5029984901a57794e357b9233322346d7747548d4739dd5e49d4bcb446bb',
    signedTx:
      '0200000002fc0d3527fee52d6fe01f3d4bd16ece5b452751b4b5da8eca7521eec35fd9ff2d010000006a473044022015360fa2bf1edc324a23ff076a4f69d7e3354e51ac8390b8c5bf80250c4ef48a02202958d4c37b368708def7e8599b311062a949a0bacece618cdf098099087f6e844121025d1c721432f548d749f0d323dc14a689ea4bffb89cce82cc4fa964a48a5efbfbffffffff8cbe8bbad076294dd4606c1d6600e9d252c5d0e0ba0079bec65499999a315067000000006a47304402201959fff012042316ad2ecc6715a52d677b3bc064329ebab809f5ebddcbbf2cb302203168674c6e08cf53f9ccb383d9325da72748e0ab972d51f06156a21bed8071e3412103e50831330ee4119b39e56bf6017df24d8f428c0301e216f446e93d6923b3b5cbffffffff0220b50b54020000001976a91433e1e21b9b82cee68a90ac03f714dba28355a6c088ac00ac23fc060000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '2dffd95fc3ee2175ca8edab5b45127455bce6ed14b3d1fe06f2de5fe27350dfc:1',
      '6750319a999954c6be7900bae0d0c552d2e900661d6c60d44d2976d0ba8bbe8c:0'
    ]
  }
}
