import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const qtum: WalletCaseFixture = {
  pluginId: 'qtum',
  WALLET_TYPE: 'wallet:qtum',
  tables,
  blockbook,
  balance: '399893596',
  history: [
    {
      txid: '797518bde41f19999405edc56b2fda983483121a4956027cd70db69da141fbf9',
      nativeAmount: '-100106404',
      networkFee: '106404',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['QcgwHoHLRjt4hqYnb18tRK1BDJWauYgJU2']
    },
    {
      txid: 'a396f557a25c5e03985e1abc3a2b27d20f33f0d90bdeee338e6461284e81c920',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['QTD9UXWpVx6GBRggMQgty5d84WejPiTkmc']
    },
    {
      txid: '9dfcf79fccc4ae1b046ed9a0ac91a3ca196adbc3c239389166ce8680a68f8080',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm']
    }
  ],
  historyCase: '#780968 transaction history',
  resyncCase: '#779607 resync',
  incoming: {
    address: 'QXbZL7Vf8JvNXsbyHvzG9zeBBEKhiFV91q',
    nativeAmount: '500000000'
  },
  receiveCase: '#780967 receive'
}
