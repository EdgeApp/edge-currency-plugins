import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const bitcoingold: WalletCaseFixture = {
  pluginId: 'bitcoingold',
  WALLET_TYPE: 'wallet:bitcoingold',
  tables,
  blockbook,
  balance: '399979945',
  history: [
    {
      txid: 'f339996c59b96baad147033d14b8481bcb854c4cf494d57029d063e2f0912ea7',
      nativeAmount: '-100020055',
      networkFee: '20055',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['btg1qfvkkgjvyudy52s5ll0fhw3exvjpntqyeu4wr0l']
    },
    {
      txid: '94bd0e462cb52bc48dc2bed802bec4342ca752a45381efc58b4f077fc553fdc0',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['btg1qa2vxpn9z5ppm6rdn33adxagjd4v7mfpkdf9axg']
    },
    {
      txid: '026bce379b9f2a59f7a5175dc02b178b43e83ea52b6f8bf069fd4254ec4ed838',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['AR85n77ZtT1rr1TWpQbPER3KW4gjTNCisW']
    }
  ],
  historyCase: 'transaction history',
  resyncCase: 'resync',
  send: {
    title: 'send',
    publicAddress: 'GKQAMCcZtsJkfZqmLEkGPmq1psQeHtPeGZ',
    nativeAmount: '300000000',
    // 140 per byte, for 11 + 67.25 (P2WPKH) + 90.25 (wrapped) + 31 + 34 = 233.5
    // bytes, which is how the engine estimates the size. That is 0.75 too few for
    // each input, so this fee, the txid and the signed bytes change once this is
    // fixed: https://github.com/EdgeApp/edge-currency-plugins/issues/481
    networkFee: '32690',
    txid: '8edee8d2ab8ac68a385b088b12135c9c0999313590cc064244ff040bf5aa2b55',
    signedTx:
      '0200000000010238d84eec5442fd69f08b6f2ba53ee8438b172bc05d17a5f7592a9f9b37ce6b020000000017160014272cda9cd4fdb9398e001c4d7dd1df845fae2274ffffffffa72e91f0e263d02970d594f44c4c85cb1b48b8143d0347d1aa6bb9596c9939f30100000000ffffffff02f712f505000000001600146975295725a743a8c4b75793d30f90ba5d67ab6e00a3e111000000001976a914111111111111111111111111111111111111111188ac02483045022100ad2f39e6fb05266ba32559c3736634c084cac2d2f2c1b1f0fac9bc1701ad70ae0220359deb08c00f8ad09af4b8a5ca5ff9d54b34b5608226de222941f7350ad6b7fb412102b60d3e300958bc10368cbe2bbaec6d9c07bccd2ab292f14ccd9259be8cbceab80247304402204c0d87021791dba9689467bcf5d5a7b60f8d56fbf88fef8c10fb9654a7089cdf02204ac7fcad22d838940903447a5cca7cd4bb8fbeff1bcf68e1108856fc93b8d50c412102bc2c1d04e07d52540ced5a63061c69313715645a1e4103af783689dd81dc7ea100000000',
    inputs: [
      '026bce379b9f2a59f7a5175dc02b178b43e83ea52b6f8bf069fd4254ec4ed838:0',
      'f339996c59b96baad147033d14b8481bcb854c4cf494d57029d063e2f0912ea7:1'
    ]
  }
}
