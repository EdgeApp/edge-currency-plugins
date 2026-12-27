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
  receiveCase: '#780967 receive',
  send: {
    title: '#780966 send',
    publicAddress: 'QNAE3NaL6UaH2EdVpdQe6HGkQxZWWDoUK7',
    nativeAmount: '300000000',
    networkFee: '195543',
    txid: 'cabfe91d0af12f5ebd7eb49a73911765e00906f32c8f3b7ef8cad76b52151431',
    signedTx:
      '0200000002f9fb41a19db60dd77c0256491a12833498da2f6bc5ed059499191fe4bd187579010000006a47304402200b3a37d2cd3f18a77dff2f7a1d63dbc3547243f45e8a95dc3c0eebbb5251dc80022060ca6eb67522facbf0ca9dff6f96303efb5e2828c322f2cf8e84b1281679eeba0121025a8d8d4186769a9950d7a32c311f7b8798ccc0f4b16b087773d8debfa3224dd5ffffffff80808fa68086ce66913839c2c3db6a19caa391aca0d96e041baec4cc9ff7fc9d000000006b483045022100fea6d4bf2e63b1244e51459b66dd0abbaa8c64d171558ba21088590bc07fef0202202410ce02697972d49d28ae86e36a88475e4bf38d60f768383bd44515f9405ea80121032c9cba158bc3dd1c2230b465d733563b585d7af7beefd3cd683139044d2cef99ffffffff028545f105000000001976a91452625530133444bebb97bb6458c3ff4339a5857988ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '797518bde41f19999405edc56b2fda983483121a4956027cd70db69da141fbf9:1',
      '9dfcf79fccc4ae1b046ed9a0ac91a3ca196adbc3c239389166ce8680a68f8080:0'
    ]
  }
}
