import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const dogecoin: WalletCaseFixture = {
  pluginId: 'dogecoin',
  WALLET_TYPE: 'wallet:dogecoin',
  tables,
  blockbook,
  balance: '399881052584',
  history: [
    {
      txid: '11385453c5a5c7b40e28c5c4a3afe0f3fbc4a41aa5440bfc8517fa7403c279a2',
      nativeAmount: '-100118947416',
      networkFee: '118947416',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['DU7Ev8qcEPrJtA7LSZtpTwEDUNLa6REnUK']
    },
    {
      txid: 'b4aedcc8e4d82a88e7ac194ae4ae3b68372b2c6767131aa82f6e1deaf5409b51',
      nativeAmount: '300000000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['DPEX45wKkAsJ9vqp6diD7rPSsTKg32PDYM']
    },
    {
      txid: 'fa858cde9d1f29b167116ce0175a858182a991fb40beb5a16d07bb361a41ad06',
      nativeAmount: '200000000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS']
    }
  ],
  historyCase: '#780956 transaction history',
  resyncCase: '#780902 resync',
  send: {
    title: '#780954 send',
    publicAddress: 'D6hLULEGDRbk86j58t5iWmeinqM6acA16V',
    nativeAmount: '300000000000',
    // 526316 per byte, for 10 + 2 × 148 + 2 × 34 = 374 bytes
    networkFee: '196842184',
    txid: '97e0d894de3f6a3e4c9ce0a39c47152d9cbdd5337468634cf874d2c0da0a8cb8',
    signedTx:
      '0200000002a279c20374fa1785fc0b44a51aa4c4fbf3e0afa3c4c5280eb4c7a5c553543811010000006b483045022100a829b2c23f7984ca9d4741e3e9eaa07561687c260f1671db9e412d8c41d58bf60220795f455782c0a6666e9d5a0c2dddfcca313e0de27245d0edaf6fd41080e04bdd0121031f4355cf82291e8a82a18eb4f9aae441cf1e4fa3b1fb4a445e41e64ac7a70bf6ffffffff06ad411a36bb076da1b5be40fb91a98281855a17e06c1167b1291f9dde8c85fa000000006b4830450221009c9608b43168cccac7056b6e02b9a724f1c8888941321ad198047fe22c73c24b022078bb3fada1d7c9b9600e05e7fd9826d146ddbce6a82fe5b7996211e1317da87f0121028c01d712fa18abbc1dc078ff9239345062560c4c3ebd3eb95715704a5f975912ffffffff02e056a435170000001976a91478f04fdbc007ad0097a13f06dc7a635cc831a30388ac00b864d9450000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '11385453c5a5c7b40e28c5c4a3afe0f3fbc4a41aa5440bfc8517fa7403c279a2:1',
      'fa858cde9d1f29b167116ce0175a858182a991fb40beb5a16d07bb361a41ad06:0'
    ]
  }
}
