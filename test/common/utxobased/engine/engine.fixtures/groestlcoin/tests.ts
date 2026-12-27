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
  receiveCase: '#780963 receive',
  send: {
    title: '#780962 send',
    publicAddress: 'FWixNz1zUWP12hZbHQ5dRXHSZrtkoLJWpq',
    nativeAmount: '300000000',
    networkFee: '23350',
    txid: '69c3f43962562bfc03cc73febe3d685af67a3094c55a8669bce1081ce53ca04c',
    signedTx:
      '020000000001029e35872986c174d69d50edc9c9bbf8d74a7a7e43b4ccd772ce50f385b8b9e38900000000171600141903d744167ce09795864e291ae61c9450ff3710ffffffff962f4b0f5054735abf9d3b5485d003d48df5b3582f4ee2aa185f32e891e5c2bf0100000000ffffffff02d54df505000000001600145f92a1f253a6ced1417ed300df86cc477340e21100a3e111000000001976a914111111111111111111111111111111111111111188ac024830450221009c58def644b77527868f6b4dd286e570a72fa5ca9b35d21a7b8d61f3e6d5b1cb0220218fab37f62b498e5f6c7dcafa05bd122379f0da05ed6ba53cb1d93160314f2f0121031bba619117afd3f1045f428e425e6a0b49f005e2b4af632ad21aa68239436df6024830450221008541fdbb866ab7ef65202167474fc37caafdcc8bc73bbcf51840479aa7df666f02201442b94d8d6531b1d2bdd730a65ef499a4167b3749b5a6857e2632faba2550ee012103d2ac498353dbb1bc9bb4c55d31a1868df5eac1190e786d2e371d77db0810c19200000000',
    inputs: [
      '89e3b9b885f350ce72d7ccb4437e7a4ad7f8bbc9c9ed509dd674c1862987359e:0',
      'bfc2e591e8325f18aae24e2f58b3f58dd403d085543b9dbf5a7354500f4b2f96:1'
    ]
  }
}
