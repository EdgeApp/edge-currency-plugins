import { bitcoingold } from './bitcoingold/tests'
import { WalletCaseFixture } from './common'
import { dash } from './dash/tests'
import { dogecoin } from './dogecoin/tests'
import { eboost } from './eboost/tests'
import { pivx } from './pivx/tests'
import { qtum } from './qtum/tests'
import { ravencoin } from './ravencoin/tests'
import { ufo } from './ufo/tests'
import { vertcoin } from './vertcoin/tests'

/** What a send at a known fee rate must come to, for one wallet */
export interface SpendLimitFixture {
  // The wallet that sends. Two of its coins are unspent.
  wallet: WalletCaseFixture

  // The custom fee rate of the sends, unless a case names another. Where a
  // change output costs dustLimit or more at this rate, the cases at that limit
  // use half of the rate, and the cost must then be below the limit.
  satPerByte: number

  // The first unused change address, at index 1 of the change branch, and the
  // script that pays it. Both are made from the fixture key by a BIP32 script in
  // Python's standard library.
  changeAddress: string
  changeScript: string

  // The least that an output to changeScript may hold on this chain. Nodes
  // refuse or do not relay a transaction with a smaller one, so the value comes
  // from the source of the chain's node. That is the fee for the output and for
  // the input that spends it, 34 + 148 bytes for P2PKH and 31 + 67 for P2WPKH,
  // at the node's own dust rate. The exceptions are eboost, which takes three
  // times that fee, and dogecoin, which has fixed limits.
  dustLimit: number

  // The most the wallet can send: its balance, less the fee for both coins and
  // one output. That is 10 + 2 × 148 + 34 = 340 bytes for P2PKH coins. A bip49
  // wallet holds one P2SH-P2WPKH and one P2WPKH coin, which the engine counts as
  // 11 + 90.25 + 67.25 + 34 = 202.5 bytes. That is 0.75 too few for each of the
  // two, so these maximums get lower once this is fixed:
  // https://github.com/EdgeApp/edge-currency-plugins/issues/481
  max: string
}

export const fixtures: SpendLimitFixture[] = [
  {
    wallet: bitcoingold,
    satPerByte: 10,
    changeAddress: 'btg1qd96jj4e95ap6339h27faxrushfwk02mw5hwqun',
    changeScript: '00146975295725a743a8c4b75793d30f90ba5d67ab6e',
    // 98 bytes at 3 per byte
    // https://github.com/BTCGPU/BTCGPU/blob/v0.17.3/src/policy/policy.h#L48
    dustLimit: 294,
    // 399979945 − 2025
    max: '399977920'
  },
  {
    wallet: dash,
    satPerByte: 10,
    changeAddress: 'XdCWjWpZ4ykVA5Gaqneg7ZCkkRGGHNf7vy',
    changeScript: '76a9141b8cc994f53f7c1f1bfcf76904cda3ea0374d6a088ac',
    // 182 bytes at 3 per byte
    // https://github.com/dashpay/dash/blob/v24.0.7/src/policy/policy.h#L47
    dustLimit: 546,
    // 399965158 − 3400
    max: '399961758'
  },
  {
    wallet: dogecoin,
    // The engine never pays less than 1000
    satPerByte: 2000,
    changeAddress: 'DGAZWSkpy7jZDjZHDBrrbqjw3DrPb4A4am',
    changeScript: '76a91478f04fdbc007ad0097a13f06dc7a635cc831a30388ac',
    // A smaller output needs 1000000 more of fee to be relayed, and one below a
    // tenth of this is refused
    // https://github.com/dogecoin/dogecoin/blob/v1.14.9/src/policy/policy.h#L65-L81
    dustLimit: 1000000,
    // 399881052584 − 680000
    max: '399880372584'
  },
  {
    wallet: eboost,
    satPerByte: 10,
    changeAddress: 'e27f8VhwzHWoy7Jf6wKy9BbwRCMjaFcXfG',
    changeScript: '76a914003861d8c226c415754002c60c716130ca3b1c2a88ac',
    // 3 times 182 bytes at 100 per byte
    // https://github.com/EBoost-dev/EBoost/blob/v2.0.1/src/policy/policy.h#L48
    // https://github.com/EBoost-dev/EBoost/blob/v2.0.1/src/primitives/transaction.h#L164
    dustLimit: 54600,
    // 399965159 − 3400
    max: '399961759'
  },
  {
    wallet: pivx,
    satPerByte: 10,
    changeAddress: 'DDgLrc5dF1G13o1wsyrEPdDinYVc17L5su',
    changeScript: '76a9145da9da0cbf4efc57ed5e793263b77694dd0a063688ac',
    // 182 bytes at 30 per byte
    // https://github.com/PIVX-Project/PIVX/blob/v5.6.1/src/policy/policy.h#L34
    dustLimit: 5460,
    // 399966100 − 3400
    max: '399962700'
  },
  {
    wallet: qtum,
    satPerByte: 10,
    changeAddress: 'QU7bKJtbqhDe2Twn3CWkPobRwgGZTLxjAy',
    changeScript: '76a91452625530133444bebb97bb6458c3ff4339a5857988ac',
    // 182 bytes at 400 per byte
    // https://github.com/qtumproject/qtum/blob/v30.3/src/policy/policy.h#L64
    dustLimit: 72800,
    // 399893596 − 3400
    max: '399890196'
  },
  {
    wallet: ravencoin,
    satPerByte: 10,
    changeAddress: 'RQq6icxzbV1mkXNnPKeyLRGFyPitkNoLh4',
    changeScript: '76a914aa92b9176405528b0730c74e1092f6489770ac2688ac',
    // 182 bytes at 3 per byte
    // https://github.com/RavenProject/Ravencoin/blob/v4.8.0/src/policy/policy.h#L48
    dustLimit: 546,
    // 399977400 − 3400
    max: '399974000'
  },
  {
    wallet: ufo,
    satPerByte: 10,
    changeAddress: 'uf1q92ja9qm7m9h3ue2uuyg5h66pdaum40t77a8rl3',
    changeScript: '00142aa5d2837ed96f1e655ce1114beb416f79babd7e',
    // 98 bytes at 3 per byte
    // https://github.com/fiscalobject/ufo/blob/v0.18.1/src/policy/policy.h#L48
    dustLimit: 294,
    // 3999999999818332 − 2025
    max: '3999999999816307'
  },
  {
    wallet: vertcoin,
    satPerByte: 10,
    changeAddress: 'vtc1q9hw9ptpsg952wfryldmx6zjfhdvgx6957ku37k',
    changeScript: '00142ddc50ac304168a72464fb766d0a49bb588368b4',
    // 98 bytes at 3 per byte
    // https://github.com/vertcoin-project/vertcoin-core/blob/v23.2/src/policy/policy.h#L54
    dustLimit: 294,
    // 399985675 − 2025
    max: '399983650'
  }
]
