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
  nextAddress: 'qp7wcfddzyx3wctpwe5mke9jvc4qqz6dcurwsz3y8c',
  send: {
    title: '#780895 send',
    publicAddress: 'qqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zye3kwllue',
    nativeAmount: '300000000',
    networkFee: '3740',
    txid: '23644682d31dfab4dfa4a35b7f3e9dd0d19e2d3a1758ad2197e41404f746051f',
    signedTx:
      '020000000206255aa06b8abea621610010cdbdc18fedf0b6320c6d804413a09005f0a6963e010000006a47304402204d40168b785be3b6520d24c9d800261d11bf694fef95670103b8b92bf069ed7f022074ad6dce61e75c6b262f08a033906e6c5e36501bd38ac852b4d9e4d8d171ac78412103406152d44bbfe0d4f0398f3d4eb6548f92a7f026b905d604d294fbe590daa602ffffffff38201af8d38079107070519e26385536be8e9af4a84b81f6167da16a889c2d6d000000006a47304402202b7743cc82c3dbd6d5f5092b282c1bcb948f2bc439e072e91ca20df54de48b2b02205500048e5afa115d1d958ab2c20cf305f9269354529c4f45482de703c4fe496d412103fc60e16e3f79dade8eaca74de3bb9df8cb9b5259cafb546651ec6ad21e6e1374ffffffff0290c9f505000000001976a91412e2b3bb40072aac23fc79d375470b145607c83a88ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '3e96a6f00590a01344806d0c32b6f0ed8fc1bdcd10006121a6be8a6ba05a2506:1',
      '6d2d9c886aa17d16f6814ba8f49a8ebe365538269e517070107980d3f81a2038:0'
    ]
  }
}
