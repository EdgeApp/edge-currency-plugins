import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const litecoin: WalletCaseFixture = {
  pluginId: 'litecoin',
  WALLET_TYPE: 'wallet:litecoin',
  tables,
  blockbook,
  balance: '399977915',
  history: [
    {
      txid: '8b0f1e25ac6b34b118da9b886698ee2e2725fd41d97edf6f78965f662cb82c4a',
      nativeAmount: '-100022085',
      networkFee: '22085',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['ltc1q6vag4et608gxl4m6xn8nrfwl5tml5mhnpjgwy6']
    },
    {
      txid: 'e4076af433640bbd8b54d0f035d1052d0d27195f3bf67a4999bdfa2db5553cf9',
      nativeAmount: '300000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['ltc1qt084vfrgvyen0c56epr8svgn83xy6crdkjz9n9']
    },
    {
      txid: 'a015e2fdaab157d16090b2ec4804d6df596b00cc9e2608e649982bd88aba058f',
      nativeAmount: '200000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['MBApinuqAqZGKwNTtxX34oKAXsU5XT5gY8']
    }
  ],
  historyCase: '#781072 transaction history',
  resyncCase: '#780906 resync',
  incoming: {
    address: 'MKFp4wCag4PcFsrVy29ffqmU1hSqyvZ8ZQ',
    segwitAddress: 'ltc1q4cyxgd9mygtlmuce4v488zmxwnemz2azsqa70d',
    nativeAmount: '500000000'
  },
  nextAddress: 'MQKc8w36HqJwYrA82tkDn3AGnnFVxNAzDF'
}
