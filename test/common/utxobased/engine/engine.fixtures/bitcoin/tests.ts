import { WalletCaseFixture } from '../common'
import blockbook from './blockbook.json'
import tables from './tables.json'

export const bitcoin: WalletCaseFixture = {
  pluginId: 'bitcoin',
  WALLET_TYPE: 'wallet:bitcoin',
  tables,
  blockbook,
  balance: '3992140',
  history: [
    {
      txid: '6c82f09f252a632646ecc2639198366b126756460559a77e26c1ca7ee087982a',
      nativeAmount: '-1007860',
      networkFee: '7860',
      blockHeight: 1002,
      date: 1700601200,
      isSend: true,
      ourReceiveAddresses: ['bc1qftyjhyavahzfemsa7s5lnghx58avexppdx54le']
    },
    {
      txid: '816105762ec59e3f259bba67af2209260562e540d83a0008ae200c4c60364f60',
      nativeAmount: '3000000',
      networkFee: '1000',
      blockHeight: 1001,
      date: 1700600600,
      isSend: false,
      ourReceiveAddresses: ['bc1q7av4j4a83zfqvcpyzz4lqq3l0amvwv9d3fg7r7']
    },
    {
      txid: 'ad82082055d0f292da06b9ed5ab2e0dd255eee460627376a4f55cdd2ca32d276',
      nativeAmount: '2000000',
      networkFee: '1000',
      blockHeight: 1000,
      date: 1700600000,
      isSend: false,
      ourReceiveAddresses: ['35naxwmH34xLcRz4c8zzqeeAwCHVdahxKX']
    }
  ],
  historyCase: '#781038 transaction history',
  resyncCase: '#780151 resync'
}
