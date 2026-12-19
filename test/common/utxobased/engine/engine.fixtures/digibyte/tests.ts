import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const digibyte: WalletCaseFixture = {
  pluginId: 'digibyte',
  WALLET_TYPE: 'wallet:digibyte',
  tables,
  blockbook,
  balance: '399985675',
  history: [
    {
      txid: 'ef2e823828785b874c4e0f26b80fc9fe7716486c65c2c490a8d10c428c7c1b52',
      nativeAmount: '-100014325',
      networkFee: '14325',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['dgb1q0c4827rn4qtsevqltw6969g8wtp6m5683gcetf']
    },
    {
      txid: '6d3adc6da8bfe1abc87cd639519f06b51df89fede92ad4c7efbb6f4404247cb1',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['dgb1qp8lpdw0cd7jd856y7l89m3z7f5z846jyh22fpn']
    },
    {
      txid: 'acd8d63aa17c0cf0dd64f95ba1a30635008e80f6c58401fa3e72357d8d6269c7',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['SfMxvajWSq3ak4kcBAnPnNXp2bCsaddP27']
    }
  ],
  historyCase: '#780952 transaction history',
  resyncCase: '#780901 resync',
  incoming: {
    address: 'SV46XcqAPbapXgfKAu4bx713vC6LTvMHma',
    segwitAddress: 'dgb1qxgjg8hc83ytfrrdj6jdf2uejf428yhqe53j054',
    nativeAmount: '500000000'
  },
  receiveCase: '#780951 receive',
  send: {
    title: '#780950 send',
    publicAddress: 'D6hLULEGDRbk86j58t5iWmeinqM6acA16V',
    nativeAmount: '300000000',
    networkFee: '23350',
    txid: '6c9ef1015e209c2aad2cede7b281205cc37dc582950e9bce1b54e41d0a11418b',
    signedTx:
      '02000000000102c769628d7d35723efa0184c5f6808e003506a3a15bf964ddf00c7ca13ad6d8ac0000000017160014a7538c018918784786e7b5a8046d6b35cba4a467ffffffff521b7c8c420cd1a890c4c2656c481677fec90fb8260f4e4c875b782838822eef0100000000ffffffff02d54df5050000000016001465f759e32d72701a24c17111523ea773102fb9e900a3e111000000001976a914111111111111111111111111111111111111111188ac02483045022100e2b3d9ad9feea988f04c2aebe3863dddabf3cf86ce66cf1eeede8974f6cac6960220201f3a15b79a2fd18ec86e51ab37503b63aeb0657a849db7ab9b0d802d1f6419012103c1a6aecedac2162eec1f3a4f2411d2bf0599ed3f8db17a69ff76d7fdb9d3f16b02473044022069a887f5d3026a5667fe572fb8f477218bbd4662663e6d4e8502b22ca078fe2102204a9254205b9d2dce6c8e7a8369b2474cf71545115dcc4cb2d0b0d01cef73f79c012103cd4888b6104c0c05b8400cf3f979591a53ea966924e3b5896aa183f5a136f65c00000000',
    inputs: [
      'acd8d63aa17c0cf0dd64f95ba1a30635008e80f6c58401fa3e72357d8d6269c7:0',
      'ef2e823828785b874c4e0f26b80fc9fe7716486c65c2c490a8d10c428c7c1b52:1'
    ]
  }
}
