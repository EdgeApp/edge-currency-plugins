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
  resyncCase: '#780902 resync'
}
