import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const ufo: WalletCaseFixture = {
  pluginId: 'ufo',
  WALLET_TYPE: 'wallet:ufo',
  tables,
  blockbook,
  balance: '3999999999818332',
  history: [
    {
      txid: 'b8d3bc6ae8ff47f6003c4a8989d82304478da8ddf761b58fa41319155807ab01',
      nativeAmount: '-1000000000181668',
      networkFee: '181668',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['uf1qwm0kfkvgytlp7t04v2hrwezd86w8zk97pxwus3']
    },
    {
      txid: 'eab6544956544cdeb342e4c6838ca471433663056b0cf3177897f93b571d80ae',
      nativeAmount: '3000000000000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['uf1q8qls2m5s0y5tegc0tuynxaahq0ewc5tu468ffc']
    },
    {
      txid: '301169c2bbe6005594fdc11ce132f392935957967852d593aeeb9a1226762ce7',
      nativeAmount: '2000000000000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['US68XtuAZCR4mSRAueP9rrN368y5SAjcxu']
    }
  ],
  historyCase: '#780975 transaction history',
  resyncCase: '#780909 resync',
  incoming: {
    address: 'UTQkTDDGhZbPYhcW9gNcLmhTai35RhP5uv',
    segwitAddress: 'uf1qydmzra4lrgyr2m06akpvqfacx6g88zd3yzfuqx',
    nativeAmount: '5000000000000000'
  },
  receiveCase: '#780974 receive',
  send: {
    title: '#780973 send',
    publicAddress: 'BtgXX1LQ5tD7foJp4d5m4PqMuKaGPLqsUW',
    nativeAmount: '3000000000000000',
    networkFee: '378908',
    txid: '093e4c04421fa94fe4fcb4deb9db1dea397a1e96bef78e925d0fed50c53d67da',
    signedTx:
      '02000000000102e72c7626129aebae93d552789657599392f332e11cc1fd945500e6bbc2691130000000001716001439bdd4e08973c821352077f8e3228bb1aebf418effffffff01ab0758151913a48fb561f7dda88d470423d889894a3c00f647ffe86abcd3b80100000000ffffffff0240f2bda47e8d03001600142aa5d2837ed96f1e655ce1114beb416f79babd7e008053ee7ba80a001976a914111111111111111111111111111111111111111188ac02483045022100d0136ecab996aa54a521a71417312bb21a30a1694db72954b78d8ccc2cd4b956022052e4962cf0aa732633697105c14564c147438bf80df514160d1e17cb478f7bfe0121037fc72e1b9d6d52d7f75c8c9580cf51b1433173e23f731efb42f5d9c22fc7fd0802483045022100bc49a369b5eaba9838a78030d35c34963a85ac74e4e35241136c4bdfa83f66ad02206af04e70eada0757d3fa93e933b7117d22e4f07a6221da1df4700a581dc6ac9b0121033d27891abbdc6a40b4f5f716856e87d97421349f9ad62346b1e72d922f42294200000000',
    inputs: [
      '301169c2bbe6005594fdc11ce132f392935957967852d593aeeb9a1226762ce7:0',
      'b8d3bc6ae8ff47f6003c4a8989d82304478da8ddf761b58fa41319155807ab01:1'
    ]
  }
}
