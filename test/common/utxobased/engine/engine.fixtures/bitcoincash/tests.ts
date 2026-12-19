import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const bitcoincash: WalletCaseFixture = {
  pluginId: 'bitcoincash',
  WALLET_TYPE: 'wallet:bitcoincash',
  tables,
  blockbook,
  balance: '399997740',
  history: [
    {
      txid: '3e96a6f00590a01344806d0c32b6f0ed8fc1bdcd10006121a6be8a6ba05a2506',
      nativeAmount: '-100002260',
      networkFee: '2260',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['qpuzytcx66ezye6mx02xrxef5sd299k9j5ld3qdxxe']
    },
    {
      txid: 'dee47e3cc005f290e73a80d37f913badd26a6d72d2b5aca5f5c9c3486e258e0d',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['qqy3qnun890g0myd4upx09wgd06c8ndwugrtw8yuqw']
    },
    {
      txid: '6d2d9c886aa17d16f6814ba8f49a8ebe365538269e517070107980d3f81a2038',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['qzg4jlrxnlka4ne9qn6n7nt0dc32fwww0y49f3u4gf']
    }
  ],
  historyCase: '#780897 transaction history',
  resyncCase: '#780899 resync',
  incoming: {
    address: 'qz6px0msm9twhrw2j43azdzm2ns20phc3s387vq78f',
    nativeAmount: '500000000'
  },
  receiveCase: '#780896 receive',
  nextAddress: 'qp7wcfddzyx3wctpwe5mke9jvc4qqz6dcurwsz3y8c'
}
