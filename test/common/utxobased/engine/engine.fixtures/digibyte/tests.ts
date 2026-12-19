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
  receiveCase: '#780951 receive'
}
