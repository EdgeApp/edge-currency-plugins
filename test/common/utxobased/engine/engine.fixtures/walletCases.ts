import { bitcoin } from './bitcoin/tests'
import { bitcoincash } from './bitcoincash/tests'
import { bitcoingold } from './bitcoingold/tests'
import { WalletCaseFixture } from './common'
import { dash } from './dash/tests'
import { digibyte } from './digibyte/tests'
import { dogecoin } from './dogecoin/tests'
import { eboost } from './eboost/tests'
import { ecash } from './ecash/tests'
import { feathercoin } from './feathercoin/tests'
import { groestlcoin } from './groestlcoin/tests'
import { litecoin } from './litecoin/tests'
import { pivx } from './pivx/tests'
import { qtum } from './qtum/tests'
import { ravencoin } from './ravencoin/tests'
import { ufo } from './ufo/tests'
import { vertcoin } from './vertcoin/tests'
import { zcoin } from './zcoin/tests'

export const fixtures: WalletCaseFixture[] = [
  bitcoin,
  bitcoincash,
  bitcoingold,
  dash,
  digibyte,
  dogecoin,
  eboost,
  ecash,
  feathercoin,
  groestlcoin,
  litecoin,
  pivx,
  qtum,
  ravencoin,
  ufo,
  vertcoin,
  zcoin
]
