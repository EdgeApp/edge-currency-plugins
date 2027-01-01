import { expect } from 'chai'
import { EdgeTxDatabase } from 'edge-core-js/types'

import {
  DataLayer,
  makeDataLayer
} from '../../../../src/common/utxobased/db/DataLayer'
import {
  TransactionData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import { NO_TXID } from '../../../../src/common/utxobased/db/util/utxoId'
import {
  findConflictingTxs,
  findPageConflicts,
  findReplacedTxs,
  findRulingOutTxs,
  findStoredRivals,
  findUnusableTxids,
  getReplacedUtxos
} from '../../../../src/common/utxobased/engine/util/conflictingTxs'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import { testLog } from '../../../util/testLog'
import { makeWalletTables } from '../../../utils'

const WALLET_ID = Buffer.alloc(32, 0x11).toString('base64')

/** Makes a transaction with one output, which spends the first of each parent */
const makeTx = (
  txid: string,
  parents: string[],
  blockHeight: number = 0
): TransactionData => ({
  txid,
  hex: '',
  blockHeight,
  date: 1,
  fees: '0',
  inputs: parents.map((txId, n) => ({
    amount: '1',
    n,
    outputIndex: 0,
    scriptPubkey: `script ${txId}`,
    sequence: 0,
    txId
  })),
  outputs: [{ amount: '1', n: 0, scriptPubkey: `script ${txid}` }],
  ourIns: [],
  ourOuts: [],
  ourAmount: '0'
})

const makeCoin = (txid: string, spent: boolean): UtxoData => ({
  id: `${txid}_0`,
  txid,
  vout: 0,
  value: '1',
  scriptPubkey: `script ${txid}`,
  script: '',
  scriptType: ScriptTypeEnum.p2wpkh,
  blockHeight: 0,
  spent
})

const getTxids = (txs: TransactionData[]): string[] => txs.map(tx => tx.txid)

describe('conflicting transactions', function () {
  let dataLayer: DataLayer
  let txDatabase: EdgeTxDatabase

  const store = async (
    txs: TransactionData[],
    coins: UtxoData[] = []
  ): Promise<void> => {
    txDatabase = await makeWalletTables({
      walletId: WALLET_ID,
      pluginId: 'bitcoin'
    })
    dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId: WALLET_ID,
      pluginId: 'bitcoin'
    })
    for (const tx of txs) await dataLayer.saveTransaction({ tx })
    await dataLayer.updateUtxos({ remove: [], save: coins })
  }

  describe('findConflictingTxs', function () {
    const find = async (
      stored: TransactionData[],
      confirmed: TransactionData[]
    ): Promise<{ otherTxids: string[]; replacedTxids: string[] }> => {
      await store(stored)
      const found = await findConflictingTxs(dataLayer, confirmed)
      return {
        otherTxids: getTxids(found.otherTxs),
        replacedTxids: getTxids(found.replacedTxs)
      }
    }

    it('finds those that spend the same coin, and what spends from them', async function () {
      const { otherTxids, replacedTxids } = await find(
        [
          makeTx('grandchild', ['child']),
          makeTx('child', ['loser']),
          makeTx('loser', ['coin']),
          makeTx('winner', ['coin']),
          makeTx('other', ['another coin'])
        ],
        [makeTx('winner', ['coin'], 5)]
      )
      expect(replacedTxids).to.deep.equal(['loser', 'child', 'grandchild'])
      expect(otherTxids).to.deep.equal(['other'])
    })

    it('finds what spends from a dropped one, and leaves the rest', async function () {
      const loser = makeTx('loser', ['coin'], -1)
      const winner = makeTx('winner', ['coin'], 5)
      const { replacedTxids } = await find(
        [loser, makeTx('child', ['loser'])],
        [winner]
      )
      expect(replacedTxids).to.deep.equal(['loser', 'child'])
      const dropped = await find(
        [loser, makeTx('child', ['loser'], -1)],
        [winner]
      )
      expect(dropped.replacedTxids).to.deep.equal([])
    })

    it('leaves dropped ones out of those that keep their coins', async function () {
      const { otherTxids } = await find(
        [
          makeTx('loser', ['coin']),
          makeTx('dropped', ['another coin'], -1),
          makeTx('pending', ['third coin'])
        ],
        [makeTx('winner', ['coin'], 5)]
      )
      expect(otherTxids).to.deep.equal(['pending'])
    })

    it('ignores inputs that name no coin, as in private spends', async function () {
      const { replacedTxids } = await find(
        [makeTx('pending', [NO_TXID])],
        [makeTx('confirmed', [NO_TXID], 5)]
      )
      expect(replacedTxids).to.deep.equal([])
    })

    it('looks around every height of a page', async function () {
      const page = [
        makeTx('winner', ['coin'], 101),
        makeTx('near', ['near coin'], 110),
        makeTx('far', ['far coin'], 5000)
      ]
      const stored = [
        ...page,
        makeTx('loser', ['coin'], 100),
        makeTx('between', ['third coin'], 107),
        makeTx('unrelated', ['fourth coin'], 2000)
      ]
      // A server lists the newest first:
      for (const confirmed of [page, [...page].reverse()]) {
        const { otherTxids, replacedTxids } = await find(stored, confirmed)
        expect(replacedTxids).to.deep.equal(['loser'])
        // Once, although two of the page are close to it:
        expect(otherTxids).to.deep.equal(['between'])
      }
    })

    it('finds a loser that is in a higher block', async function () {
      const winner = makeTx('winner', ['coin'], 101)
      const { replacedTxids } = await find(
        [winner, makeTx('loser', ['coin'], 103)],
        [winner]
      )
      expect(replacedTxids).to.deep.equal(['loser'])
    })

    it('reads a full page of far heights at once', async function () {
      this.timeout(15000)
      const page: TransactionData[] = []
      for (let i = 0; i < 100; ++i) {
        page.push(makeTx(`tx${i}`, [`coin${i}`], 1000 + 100 * i))
      }
      await store([...page, makeTx('near', ['other coin'], 5001)])

      let calls = 0
      const detailTxids: string[] = []
      const { getRows, runSql } = txDatabase
      const countingSql: typeof runSql = async (...args) => {
        ++calls
        return (await runSql(...args)) as any
      }
      txDatabase.runSql = countingSql
      txDatabase.getRows = async requests => {
        ++calls
        for (const { keys } of requests) detailTxids.push(...keys)
        return await getRows(requests)
      }
      const { replacedTxs } = await findConflictingTxs(dataLayer, page)
      expect(replacedTxs).to.deep.equal([])
      // The page's own details stay unread:
      expect(detailTxids).to.deep.equal(['near'])
      expect(calls).to.equal(2)
    })

    it('reads only what can conflict in a long history', async function () {
      this.timeout(15000)
      const history: TransactionData[] = []
      for (let i = 0; i < 200; ++i) {
        history.push(makeTx(`tx${i}`, [`coin${i}`], 1000 + 100 * i))
      }
      await store([...history, makeTx('loser', ['coin150'])])

      let rowsRead = 0
      const { getRows, runSql } = txDatabase
      const countingSql: typeof runSql = async (...args) => {
        const rows = await runSql(...args)
        rowsRead += rows.length
        return rows as any
      }
      txDatabase.runSql = countingSql
      txDatabase.getRows = async requests => {
        const out = await getRows(requests)
        for (const { rows } of out) rowsRead += rows.length
        return out
      }
      txDatabase.getTxs = async () => {
        throw new Error('This would read the whole history')
      }

      // One page for each transaction, as for a wallet that uses each address
      // once:
      const found: string[] = []
      for (const tx of history) {
        const { replacedTxs } = await findConflictingTxs(dataLayer, [tx])
        found.push(...getTxids(replacedTxs))
      }
      expect(found).to.deep.equal(['loser'])
      // The page itself and the pending one, each with its details:
      expect(rowsRead).to.be.lessThan(5 * history.length)
    })
  })

  describe('findPageConflicts', function () {
    const check = async (
      page: TransactionData[],
      laterTxs: TransactionData[]
    ): Promise<{ replacedTxids: string[]; winnerTxids: string[] }> => {
      const found = await findPageConflicts(dataLayer, page, laterTxs)
      return {
        replacedTxids: getTxids(found.replaced.replacedTxs),
        winnerTxids: getTxids(found.winners)
      }
    }

    it('lets no transaction win that was dropped since', async function () {
      await store([
        makeTx('first', ['coin'], -1),
        makeTx('second', ['coin'], 102),
        makeTx('kept', ['other coin'], 101),
        makeTx('loser', ['other coin'])
      ])
      const page = [
        makeTx('first', ['coin'], 101),
        makeTx('kept', ['other coin'], 101)
      ]
      expect(await check(page, [])).to.deep.equal({
        replacedTxids: ['loser'],
        winnerTxids: ['kept']
      })
    })

    it('lets the page that was answered later win', async function () {
      // Both answers list one of them:
      const shared = makeTx('shared', ['third coin'], 101)
      const earlier = [makeTx('first', ['coin'], 101), shared]
      const later = [makeTx('second', ['coin'], 102), shared]
      await store([...earlier, later[0], makeTx('loser', ['third coin'])])

      const earlierCheck = await check(earlier, later)
      expect(earlierCheck.replacedTxids).to.deep.equal(['loser'])
      const laterCheck = await check(later, [])
      expect(laterCheck.replacedTxids).to.have.members(['first', 'loser'])
      expect(laterCheck.winnerTxids).to.have.members(['second', 'shared'])
    })
  })

  describe('findStoredRivals', function () {
    it('finds a confirmed rival of a dropped parent', async function () {
      const child = makeTx('child', ['loser'], -1)
      await store([
        makeTx('loser', ['coin'], -1),
        child,
        makeTx('winner', ['coin'], 5)
      ])
      const { confirmedRivals, hasPending } = await findStoredRivals(
        dataLayer,
        child
      )
      expect(getTxids(confirmedRivals)).to.deep.equal(['winner'])
      expect(hasPending).to.equal(false)
    })

    it('ignores a pending rival of a dropped parent', async function () {
      const loser = makeTx('loser', ['coin'], -1)
      const child = makeTx('child', ['loser'], -1)
      await store([loser, child, makeTx('winner', ['coin'])])
      expect(await findStoredRivals(dataLayer, child)).to.deep.equal({
        confirmedRivals: [],
        hasPending: false
      })
      expect((await findStoredRivals(dataLayer, loser)).hasPending).to.equal(
        true
      )
    })
  })

  describe('findRulingOutTxs', function () {
    const send = makeTx('send', ['coin'])
    const pending = { replacedTx: undefined, storedTx: send }

    it('rules out a pending send whose coin a block has spent', async function () {
      await store([send, makeTx('winner', ['coin'], 5)])
      const found = await findRulingOutTxs(dataLayer, send, pending)
      expect(getTxids(found ?? [])).to.deep.equal(['winner'])
    })

    it('rules out a replacement of a send deep in the chain', async function () {
      const replacedTx = makeTx('replaced', ['coin'], 5)
      await store([send, replacedTx, makeTx('newer', ['other'], 5000)])
      const found = await findRulingOutTxs(dataLayer, send, {
        replacedTx,
        storedTx: send
      })
      expect(getTxids(found ?? [])).to.deep.equal(['replaced'])
    })

    it('looks at a dropped parent only for a send that is new', async function () {
      await store([makeTx('coin', [], -1), send])
      expect(await findRulingOutTxs(dataLayer, send, pending)).to.equal(
        undefined
      )
      expect(
        await findRulingOutTxs(dataLayer, send, {
          replacedTx: undefined,
          storedTx: undefined
        })
      ).to.deep.equal([])
    })

    it('ignores the coins that the send it replaces spent', async function () {
      // A server listed the coin of a dropped parent again, and the first send
      // has spent it:
      const replacedTx = makeTx('replaced', ['coin'])
      const stored = { replacedTx, storedTx: undefined }
      await store(
        [
          makeTx('coin', [], -1),
          makeTx('other', [], -1),
          replacedTx,
          makeTx('later', ['other'])
        ],
        [makeCoin('coin', true), makeCoin('other', true)]
      )
      expect(await findRulingOutTxs(dataLayer, send, stored)).to.equal(
        undefined
      )
      // The coins that it adds still count:
      const larger = makeTx('send', ['coin', 'other'])
      expect(await findRulingOutTxs(dataLayer, larger, stored)).to.deep.equal(
        []
      )
    })

    it('rules out a replacement of a send dropped with its parent', async function () {
      const replacedTx = makeTx('replaced', ['coin'], -1)
      await store(
        [makeTx('coin', [], -1), replacedTx],
        [makeCoin('coin', true)]
      )
      expect(
        await findRulingOutTxs(dataLayer, send, {
          replacedTx,
          storedTx: undefined
        })
      ).to.deep.equal([])
    })
  })

  it('finds every transaction whose coins cannot pay for a replacement', async function () {
    const replacedTx = makeTx('replaced', ['coin'])
    await store([
      replacedTx,
      makeTx('child', ['replaced']),
      makeTx('first', ['coin'], -1),
      makeTx('child of first', ['first']),
      makeTx('other', ['another coin'])
    ])
    const txids = await findUnusableTxids(dataLayer, replacedTx)
    expect([...txids]).to.have.members([
      'replaced',
      'child',
      'first',
      'child of first'
    ])
  })

  describe('getReplacedUtxos', function () {
    /** Replaces a send, and returns which coins are spent after it. */
    const replace = async (
      txs: TransactionData[],
      coins: UtxoData[],
      replacement: TransactionData
    ): Promise<{ missing: string[]; spent: { [id: string]: boolean } }> => {
      await store(txs, coins)
      const { missingScriptPubkeys, utxos } = await getReplacedUtxos(
        dataLayer,
        await findReplacedTxs(dataLayer, txs[0]),
        [replacement]
      )
      const spent: { [id: string]: boolean } = {}
      for (const utxo of utxos) spent[utxo.id] = utxo.spent
      return { missing: missingScriptPubkeys, spent }
    }

    it('frees only what nothing else spends', async function () {
      const { missing, spent } = await replace(
        [
          makeTx('send', ['kept', 'freed', 'shared', 'missing']),
          makeTx('other', ['shared'])
        ],
        [
          makeCoin('kept', true),
          makeCoin('freed', true),
          makeCoin('shared', true),
          makeCoin('send', false)
        ],
        makeTx('replacement', ['kept'])
      )
      // The replaced send's own coin is gone:
      expect(spent).to.deep.equal({ freed_0: false, send_0: true })
      expect(missing).to.deep.equal(['script missing'])
    })

    it('frees a coin that only a dropped send spent too', async function () {
      const { spent } = await replace(
        [makeTx('send', ['kept', 'freed']), makeTx('dropped', ['freed'], -1)],
        [makeCoin('freed', true)],
        makeTx('replacement', ['kept'])
      )
      expect(spent).to.deep.equal({ freed_0: false })
    })

    it('frees nothing for a send that was dropped before', async function () {
      const { missing, spent } = await replace(
        [makeTx('send', ['kept', 'respent'], -1)],
        [makeCoin('respent', true)],
        makeTx('replacement', ['kept'])
      )
      expect(spent).to.deep.equal({})
      expect(missing).to.deep.equal([])
    })
  })
})
