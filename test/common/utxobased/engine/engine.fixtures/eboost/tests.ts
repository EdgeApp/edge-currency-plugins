import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const eboost: WalletCaseFixture = {
  pluginId: 'eboost',
  WALLET_TYPE: 'wallet:eboost',
  tables,
  blockbook,
  balance: '399965159',
  history: [
    {
      txid: 'ebc664a557168a0de5787178f376ef25430ff182e2fcf798b59ad64c3ef9f7fb',
      nativeAmount: '-100034841',
      networkFee: '34841',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['eEM4ezFTsL5n4wJ1mEC631YEFiJX6sGg5Q']
    },
    {
      txid: '866d4e004361c697d22bb5bad440aab5de98668ffa9e67a4db724463f76b0423',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['e5fD6vtTkRKqPfpNwcyHkF7bRuGw42mHax']
    },
    {
      txid: '4046b8e40679580513089354ac0b72b894d9eb13e21849d01ea274d0640b5d88',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['eHYYHGu8Ma4yhPeCFjPoQq6iQTukLFhnjE']
    }
  ],
  historyCase: 'transaction history',
  resyncCase: 'resync',
  send: {
    title: 'send',
    publicAddress: 'e3ejX4i8EcL4pyNSetjUaYXVp7KagBrRv5',
    nativeAmount: '300000000',
    // 164.568 per byte: the rate goes from 150 at 20000000 to 200 at 981000000.
    // 10 + 2 × 148 + 34 = 340 bytes cost 55954, and the 34 of the change 5596.
    // Each is rounded up.
    networkFee: '61550',
    txid: 'b0a052ae28d1ca7300e4a50c1a8108290d325e4b72409f373529b33c6e3acbe3',
    signedTx:
      '0200000002885d0b64d074a21ed04918e213ebd994b8720bac5493081305587906e4b84640000000006b483045022100cc5eaad16ad40e26f5407a4ff5bd0082c3650ab188b3ba7deab0f9dce71b87bd0220742c56cc021cefa49ead32dfb324a173df08ed2637d9d561deafb31de36873ba012102511277fc91922bd92d47d1a52d60b02adde006024dd028eb7ce74f84c9776a7cfffffffffbf7f93e4cd69ab598f7fce282f10f4325ef76f3787178e50d8a1657a564c6eb010000006a473044022025b3f20d9aa35854146fe843d0991719ffc527269d50e35078058e09465cdeb902202616a9506cb818d24c9b04b949c12e202639248374b59f561eed6b1fffdd5ab70121022cdf20ba5af894f3dbead7adfa7ceac33dfb159cb0fdad01aba108aa25a19f0fffffffff027968f405000000001976a914003861d8c226c415754002c60c716130ca3b1c2a88ac00a3e111000000001976a914111111111111111111111111111111111111111188ac00000000',
    inputs: [
      '4046b8e40679580513089354ac0b72b894d9eb13e21849d01ea274d0640b5d88:0',
      'ebc664a557168a0de5787178f376ef25430ff182e2fcf798b59ad64c3ef9f7fb:1'
    ]
  }
}
