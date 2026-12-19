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
  receiveCase: '#780974 receive'
}
