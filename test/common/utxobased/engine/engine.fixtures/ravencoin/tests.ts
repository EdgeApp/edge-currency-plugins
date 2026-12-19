import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const ravencoin: WalletCaseFixture = {
  pluginId: 'ravencoin',
  WALLET_TYPE: 'wallet:ravencoin',
  tables,
  blockbook,
  balance: '399977400',
  history: [
    {
      txid: '64c0b49f65cd61613d19293141fd83c2cca68dc8fcec56efa61ac493dd131cbf',
      nativeAmount: '-100022600',
      networkFee: '22600',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['RNY3GCDLG4zh5qMvpC4PJ9DpTZ1mDYpZ4D']
    },
    {
      txid: 'dc62ec520d00b36015172544b4f5904ca12eefc15a0909dd9a54cd22eb31fd77',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['RYJPUKqSaBzgKtL27oHzNs6HXWktYuQc3c']
    },
    {
      txid: '1ab931c57f76e3ac0385788c7f6e60d1fb46f4b5ba9269850dba05f3120f635b',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['RTRDrDSJarK55BokzQVhScj9R77i9h1MJH']
    }
  ],
  historyCase: '#780971 transaction history',
  resyncCase: '#780908 resync',
  incoming: {
    address: 'RWeoVaWxUWx8dPic8gJPgehNVzw4jbbGeB',
    nativeAmount: '500000000'
  },
  receiveCase: '#780970 receive',
  send: {
    title: '#780969 send',
    publicAddress: 'RAqS1bAuWqW2f6ufsU5H4XpKfy5Pqj2oHz',
    nativeAmount: '300000000',
    networkFee: '37400',
    txid: '4ecdbc0a3213e23875a7817c1a01a8aa3bed88af674122de30b17649ca0ef485',
    signedTx:
      '02000000025b630f12f305ba0d856992bab5f446fbd1606e7f8c788503ace3767fc531b91a000000006a47304402201d8a42dc476d0bd98264c097dcad226bb4b46cadb182bbc26789341323252834022035832126cd3a327ad02a201849b11d2469daabf4ad1c32994cc03534c6bf9dbb012102536b21093e08de1e979fa89b28d4dd000605802b4aa9e032449afdc2a467444effffffffbf1c13dd93c41aa6ef56ecfcc88da6ccc283fd413129193d6161cd659fb4c064010000006b483045022100c3a0c6a3725175d950685d873caae701b882585beaf9ba2b63207d49dc93bea00220418af6a61785132bee1ac7c17d525a2929eab9314e4cc130449bfd60dc161e97012102f96ea8293d3c8e6298b99f21c69fd727777c36877fa471a032e650e129ed03e8ffffffff02a0f6f405000000001976a914aa92b9176405528b0730c74e1092f6489770ac2688ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '1ab931c57f76e3ac0385788c7f6e60d1fb46f4b5ba9269850dba05f3120f635b:0',
      '64c0b49f65cd61613d19293141fd83c2cca68dc8fcec56efa61ac493dd131cbf:1'
    ]
  }
}
