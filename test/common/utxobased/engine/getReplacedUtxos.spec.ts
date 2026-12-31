import { expect } from 'chai'

import { DataLayer } from '../../../../src/common/utxobased/db/DataLayer'
import { TransactionData } from '../../../../src/common/utxobased/db/types'
import { findConflictingTxs } from '../../../../src/common/utxobased/engine/util/getReplacedUtxos'

const NO_TXID = '0'.repeat(64)

describe('findConflictingTxs', function () {
  const makeTx = (
    txid: string,
    parent: string,
    blockHeight: number = 0
  ): TransactionData => ({
    txid,
    hex: '',
    blockHeight,
    date: 1,
    fees: '0',
    inputs: [
      {
        amount: '1',
        n: 0,
        outputIndex: 0,
        scriptPubkey: '',
        sequence: 0,
        txId: parent
      }
    ],
    outputs: [],
    ourIns: [],
    ourOuts: [],
    ourAmount: '0'
  })

  const find = async (
    stored: TransactionData[],
    confirmed: TransactionData[]
  ): Promise<string[]> => {
    const fakeDataLayer = {
      async fetchTransactions({
        blockHeight = 0,
        blockHeightMax = blockHeight
      }: {
        blockHeight?: number
        blockHeightMax?: number
      }): Promise<TransactionData[]> {
        return stored.filter(
          tx =>
            tx.blockHeight >= blockHeight && tx.blockHeight <= blockHeightMax
        )
      }
    }
    // The only part it reads:
    const dataLayer = (fakeDataLayer as unknown) as DataLayer
    const { replacedTxs } = await findConflictingTxs(dataLayer, confirmed)
    return replacedTxs.map(tx => tx.txid)
  }

  it('finds those that spend the same coin, and what spends from them', async function () {
    const pending = [
      makeTx('grandchild', 'child'),
      makeTx('child', 'loser'),
      makeTx('loser', 'coin'),
      makeTx('winner', 'coin'),
      makeTx('other', 'another coin')
    ]
    expect(await find(pending, [makeTx('winner', 'coin', 5)])).to.deep.equal([
      'loser',
      'child',
      'grandchild'
    ])
  })

  it('finds what spends from a dropped one, and leaves the rest', async function () {
    const loser = makeTx('loser', 'coin', -1)
    const winner = makeTx('winner', 'coin', 5)
    expect(
      await find([loser, makeTx('child', 'loser')], [winner])
    ).to.deep.equal(['loser', 'child'])
    expect(
      await find([loser, makeTx('child', 'loser', -1)], [winner])
    ).to.deep.equal([])
  })

  it('ignores inputs that name no coin, as in private spends', async function () {
    const confirmed = makeTx('confirmed', NO_TXID, 5)
    expect(await find([makeTx('pending', NO_TXID)], [confirmed])).to.deep.equal(
      []
    )
  })
})
