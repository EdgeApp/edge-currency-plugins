import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const vertcoin: WalletCaseFixture = {
  pluginId: 'vertcoin',
  WALLET_TYPE: 'wallet:vertcoin',
  tables,
  blockbook,
  balance: '399985675',
  history: [
    {
      txid: '4d6fb97a0a323129a214316f7e43980009f07060fc3f3149ac6e0c6399fb58d5',
      nativeAmount: '-100014325',
      networkFee: '14325',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['vtc1q3f9hlh4y9t6v4jf55xpj47avw3h5znrlvrpq4u']
    },
    {
      txid: 'd9d7ab6c9636ce810c9301bb896ad6bb47e3acb0543824bcb0285939e1e81896',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['vtc1qnc69ewrhhy9cpytpjdrflswchqarqtf7syjgj8']
    },
    {
      txid: '15bffc569237050c1e22142ae99f01c82e3d3e405227d6eea7780e34dad7c970',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N']
    }
  ],
  historyCase: '#780979 transaction history',
  resyncCase: '#780910 resync',
  incoming: {
    address: '3NZAg2muAYn3tfEzD2VDzsvWYvUUw4cXqZ',
    segwitAddress: 'vtc1q59kp0uv7y4shceyly6wjf7esj8uzsshxx6hr76',
    nativeAmount: '500000000'
  },
  receiveCase: '#780978 receive'
}
