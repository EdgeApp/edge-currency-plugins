import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const groestlcoin: WalletCaseFixture = {
  pluginId: 'groestlcoin',
  WALLET_TYPE: 'wallet:groestlcoin',
  tables,
  blockbook,
  balance: '399985675',
  history: [
    {
      txid: 'bfc2e591e8325f18aae24e2f58b3f58dd403d085543b9dbf5a7354500f4b2f96',
      nativeAmount: '-100014325',
      networkFee: '14325',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['grs1qpewssn59rpw2x7v729z03dyz5ykdax6fmx9gsh']
    },
    {
      txid: '9a3847a836336c7eae9bdceb16e0c86289764c5cd2d7c9a422655506547434af',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['grs1q0s9eu8wnnlar7c3c8j0cy59v6jy4w8p7exv2l7']
    },
    {
      txid: '89e3b9b885f350ce72d7ccb4437e7a4ad7f8bbc9c9ed509dd674c1862987359e',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['3LFXTjKpPNp4SsfsmB5jjNDNRM5jtZ6APy']
    }
  ],
  historyCase: '#780964 transaction history',
  resyncCase: '#780905 resync',
  incoming: {
    address: '39AS3YJxavuGaSZYLUrGoRH8RMiML75PvG',
    segwitAddress: 'grs1qvkwlkvz7u2rcr5gpyujt4svu9ws3972v6gep7c',
    nativeAmount: '500000000'
  },
  receiveCase: '#780963 receive'
}
