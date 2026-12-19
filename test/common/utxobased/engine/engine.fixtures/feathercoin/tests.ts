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
  receiveCase: '#780959 receive',
  send: {
    title: '#780958 send',
    publicAddress: '6fHgibTerYBj3AVgkAkckmJ8imE1Ej9ygY',
    nativeAmount: '30000000000',
    networkFee: '153708',
    txid: '920804bac3dad83db7ec507427631b60898d8db838a5f464ddb1efe856aa565e',
    signedTx:
      '020000000001023b974ee09ec5be28ece9fb1e7c0dc3f223cce557dd3f4f8d3936f1303a8ece890000000017160014d98282fc29005b6a00e81caf20e643b53ea41324ffffffff243c5d70869550db0d3969fae7cb9f61d1c814acab74bc1aee10c6f0f7393fff0100000000ffffffff0284320854020000001600149753cec8e6bea467afcbf1b52518d206ae74f74d00ac23fc060000001976a914111111111111111111111111111111111111111188ac024830450221009a00843404265c783312226a8addaba6ab5a51ebbe153c4a83847cd0cfd2f30b02205ca5d06e8f2c766961a49240897a1f70ceefd805f6d0ef89588936a102bbfbb3012103e988607052ac7b021934a078d890239d411c7fb0080c55e5b2a508fba4282cbe02483045022100ab0dceb58533b01f67f7ac67782fd74462d9e57f9058e3fa3758a985f091cc880220396ee4275dd29956c38f567ab964fd3ba040d70194dde6208625dc719e891c52012103e8abc9e849d2937510fd0e5e8c229580bb3e3a3257bbb8fff087a006008051a800000000',
    inputs: [
      '89ce8e3a30f136398d4f3fdd57e5cc23f2c30d7c1efbe9ec28bec59ee04e973b:0',
      'ff3f39f7f0c610ee1abc74abac14c8d1619fcbe7fa69390ddb509586705d3c24:1'
    ]
  }
}
