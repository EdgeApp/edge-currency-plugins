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
  receiveCase: '#780978 receive',
  send: {
    title: '#780977 send',
    publicAddress: 'VbZ4qnT5KpbfesSd95jnPuoybWumkQb1sV',
    nativeAmount: '300000000',
    networkFee: '23350',
    txid: 'd6538e918ed907c918926ac0851357065f1075e14c8c789d9f7da4138d3ec774',
    signedTx:
      '0200000000010270c9d7da340e78a7eed62752403e3d2ec8019fe92a14221e0c05379256fcbf150000000017160014d393b68f9a96426f79e2382953a6cae7d05f4d80ffffffffd558fb99630c6eac49313ffc6070f0090098437e6f3114a22931320a7ab96f4d0100000000ffffffff02d54df505000000001600142ddc50ac304168a72464fb766d0a49bb588368b400a3e111000000001976a914111111111111111111111111111111111111111188ac02483045022100b77c16d9dec30e98dbad608141f19359f50f8324b74643c6598fdde4141a1246022036715a8a84f0e8e5d2096d940fef7eece033d813383113df2044219b6aef1313012103bea80e88a9ac96e5905579b9c3889cfa24a5b227dc12340365a470e6eeb9acd30247304402204e2da5c84b2642b97dfc1574dd15a91ec783e2d99721ed10b12dfcae7355968c02203a96f130a2c7bf28c4843b07c26215d6461fdbc8b6e51df5fc744c2afdb4930a0121034434889f8deae029bfc8a29738ce5b7b6df96cedcbaad5f8c05f7a766078046600000000',
    inputs: [
      '15bffc569237050c1e22142ae99f01c82e3d3e405227d6eea7780e34dad7c970:0',
      '4d6fb97a0a323129a214316f7e43980009f07060fc3f3149ac6e0c6399fb58d5:1'
    ]
  }
}
