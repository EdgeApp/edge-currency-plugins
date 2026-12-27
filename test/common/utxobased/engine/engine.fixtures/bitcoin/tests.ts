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
  resyncCase: '#780151 resync',
  incoming: {
    address: '36sXsM9MLxYsfe6VJt3DLJo4Y7sjfVPKnQ',
    segwitAddress: 'bc1q8pxmdv9t2wuz33pyy7ynnn24wdzh6dy78hgp9h',
    nativeAmount: '5000000'
  },
  nextAddress: '37NkEx83LNVmivMjA7zJFxZcHRR4U3YoXG',
  unconfirmedBalanceCase: '#780138 unconfirmed funds in the balance',
  unconfirmedSpend: {
    title: '#780137 spend unconfirmed funds',
    publicAddress: '12ZEw5Hcv1hTb6YUQJ69y1V7uhcoDz92PH',
    nativeAmount: '6000000',
    networkFee: '27289',
    txid: '35454a416d067ac942305be2bdc9d681e7a1541ed910b981ed04141484279cec',
    signedTx:
      '02000000000103636972dd6e74b418bc133ab24d847af4ee80c2e9a562591cfa11b39e96d47e590000000017160014fe19258369c5f2fc23205075e343be0953fab38ffdffffff2a9887e07ecac1267ea75905465667126b36989163c2ec4626632a259ff0826c0100000000fdffffff76d232cad2cd554f6a37270646ee5e25dde0b25aedb906da92f2d055200882ad00000000171600143825dda06b736a302f2b5fbefb464ffa1100c8f0fdffffff02733d2d0000000000160014dfafe3e457adb7b0677d4c4ffcac9c4110af2b5f808d5b00000000001976a914111111111111111111111111111111111111111188ac024730440220711e18c0e93d2bdb2cef0d89bdf2d87fb3984b8aa7bb99fd49f7f2e496795c67022015514393628b23876c21565b51a699948cd1cd4d955e9e41ee9b113fea1a376501210354465fdd17106203b1ab35ed0fd04f383ef7fd38ca28d8d7da2bc4c889d0f91702483045022100918478c7ce8469e8be661b8f4e94ddfd72f41c2959ac3f14bcdaf92162b85a12022055d239b5adbfc3ca037de222a138399907f6fc5bbe0371bfead45f4902564ec401210205c8fb1b0800e7fab6d1db348d8716774abc265d3823eb6a1312c0ffd4e74b2a0247304402206974bde0c3bc0a0431ceadaede6cdc4a258bdcfd1648adc71b3245da9b5a150b022060aa8e0f3108f65f1f6aabfa3aa4b3ae024634c6c9e51fcf52e863d2b1a86e2801210340117bc2cc9a38e179d9e5759fe3c64ef25c1a33db8c9daadfbfb2c40c7f303700000000',
    inputs: [
      '597ed4969eb311fa1c5962a5e9c280eef47a844db23a13bc18b4746edd726963:0',
      '6c82f09f252a632646ecc2639198366b126756460559a77e26c1ca7ee087982a:1',
      'ad82082055d0f292da06b9ed5ab2e0dd255eee460627376a4f55cdd2ca32d276:0'
    ]
  }
}
