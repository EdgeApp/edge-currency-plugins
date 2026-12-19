import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const feathercoin: WalletCaseFixture = {
  pluginId: 'feathercoin',
  WALLET_TYPE: 'wallet:feathercoin',
  tables,
  blockbook,
  balance: '39999911664',
  history: [
    {
      txid: 'ff3f39f7f0c610ee1abc74abac14c8d1619fcbe7fa69390ddb509586705d3c24',
      nativeAmount: '-10000088336',
      networkFee: '88336',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['fc1qhguewe5tnn5pny7gdh873f622ah2sn0xpwzm2e']
    },
    {
      txid: '174e4bcfb1e1036a88f88820c684d39adb28f31a1883f67951dfa94c3547909f',
      nativeAmount: '30000000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['fc1qtpyffynqh9rh7d485tf069dkw4vpy0see76z2e']
    },
    {
      txid: '89ce8e3a30f136398d4f3fdd57e5cc23f2c30d7c1efbe9ec28bec59ee04e973b',
      nativeAmount: '20000000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['3Dkw7WvopW8QZ9WaWnv6hXr3xvb8UY14tz']
    }
  ],
  historyCase: '#780960 transaction history',
  resyncCase: '#780904 resync',
  incoming: {
    address: '3Bc2aYa1cjKyoxTSPGrKwNtSmGHBQB4iqs',
    segwitAddress: 'fc1qpy78c3ye43z2fzjt2sy0upryatfhp0uueplz5d',
    nativeAmount: '50000000000'
  },
  receiveCase: '#780959 receive'
}
