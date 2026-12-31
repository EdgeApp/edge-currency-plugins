import { filterUndefined } from '../../../../util/filterUndefined'
import { BlockRange, DataLayer } from '../../db/DataLayer'
import { TransactionData, UtxoData } from '../../db/types'
import { makeUtxoId, NO_TXID } from '../../db/util/utxoId'

export interface ReplacedTxs {
  /**
   * The transactions that cannot confirm beside another: one or more that lose
   * a coin to it, and every unconfirmed one that spends from those, however
   * many lie between. Some were in a block that is gone, and some are stored
   * as dropped already (a height of -1), since others can spend from those.
   */
  replacedTxs: TransactionData[]
  /** The pending and recently confirmed transactions that stay as they are. */
  otherTxs: TransactionData[]
}

export const NO_REPLACED_TXS: ReplacedTxs = { replacedTxs: [], otherTxs: [] }

/** Whether a transaction is not stored as dropped. */
export const isLive = (tx: TransactionData): boolean => tx.blockHeight !== -1

/** Every script that these transactions spend from or pay to. */
export const listScriptPubkeys = (txs: TransactionData[]): string[] => {
  const out = new Set<string>()
  for (const { inputs, outputs } of txs) {
    for (const { scriptPubkey } of inputs) out.add(scriptPubkey)
    for (const { scriptPubkey } of outputs) out.add(scriptPubkey)
  }
  return [...out]
}

/** The coins that these transactions spend, by id. */
const listSpentIds = (txs: TransactionData[]): Set<string> => {
  const out = new Set<string>()
  for (const { inputs } of txs) {
    for (const { outputIndex, txId } of inputs) {
      if (txId !== NO_TXID) out.add(makeUtxoId(txId, outputIndex))
    }
  }
  return out
}

/** Follows every unconfirmed transaction that spends from the first ones. */
const addDescendants = (
  firstTxs: TransactionData[],
  txs: TransactionData[]
): ReplacedTxs => {
  const replacedTxs = [...firstTxs]
  const firstTxids = new Set(firstTxs.map(tx => tx.txid))
  let otherTxs = txs.filter(tx => !firstTxids.has(tx.txid))

  // The list grows as it is walked, so this reaches every generation:
  for (let i = 0; i < replacedTxs.length; ++i) {
    const { txid } = replacedTxs[i]
    const remaining: TransactionData[] = []
    for (const tx of otherTxs) {
      const isChild = tx.inputs.some(input => input.txId === txid)
      if (isChild) replacedTxs.push(tx)
      else remaining.push(tx)
    }
    otherTxs = remaining
  }
  return { replacedTxs, otherTxs: otherTxs.filter(isLive) }
}

/** The heights of the transactions stored as pending or dropped */
const OPEN_RANGE: BlockRange = { max: 0, min: -1 }

/** The transactions stored as pending or dropped. */
export const fetchOpenTxs = async (
  dataLayer: DataLayer
): Promise<TransactionData[]> =>
  filterUndefined(
    await dataLayer.fetchTransactions({ blockRanges: [OPEN_RANGE] })
  )

/** How many of the newest blocks another chain of blocks can still replace */
const REORG_BLOCKS = 6

/** The blocks around these heights, as ranges that do not overlap. */
const listNearRanges = (blockHeights: number[]): BlockRange[] => {
  const ranges: BlockRange[] = []
  for (const blockHeight of [...blockHeights].sort((a, b) => a - b)) {
    const min = Math.max(1, blockHeight - REORG_BLOCKS)
    const max = blockHeight + REORG_BLOCKS
    const last = ranges[ranges.length - 1]
    if (last != null && min <= last.max + 1) last.max = max
    else ranges.push({ max, min })
  }
  return ranges
}

/** The stored transactions in the blocks around these heights. */
export const fetchConfirmedTxs = async (
  dataLayer: DataLayer,
  blockHeights: number[]
): Promise<TransactionData[]> =>
  filterUndefined(
    await dataLayer.fetchTransactions({
      blockRanges: listNearRanges(blockHeights)
    })
  )

/** Finds what a replacement of this transaction ends, and the transaction. */
export const findReplacedTxs = async (
  dataLayer: DataLayer,
  replacedTx: TransactionData
): Promise<ReplacedTxs> =>
  addDescendants([replacedTx], await fetchOpenTxs(dataLayer))

/**
 * Finds what these confirmed transactions end: those that spend a coin that
 * they spent, and are unconfirmed or were in a block that is gone. Most
 * wallets have none. This is one read of everything near these, however many
 * they are, and a second one for the details if it finds anything.
 */
export const findConflictingTxs = async (
  dataLayer: DataLayer,
  confirmedTxs: TransactionData[]
): Promise<ReplacedTxs> => {
  const blockHeights = confirmedTxs.map(tx => tx.blockHeight)
  const txs = filterUndefined(
    await dataLayer.fetchTransactions({
      blockRanges: [OPEN_RANGE, ...listNearRanges(blockHeights)],
      exceptTxids: confirmedTxs.map(tx => tx.txid)
    })
  )
  // A pending transaction can spend from a dropped one, if a server listed its
  // coins again. So the search goes through those too:
  const found = addDescendants(findRivalTxs(txs, confirmedTxs), txs)
  return found.replacedTxs.some(isLive) ? found : NO_REPLACED_TXS
}

/**
 * Finds what the confirmed transactions of a history page end. They were saved
 * one by one, so other answers can have dropped some since. Only those still
 * stored in a block win, and not over one of a page that was answered later and
 * still waits for its own check, which ends them. A later page that was checked
 * first is not known here, so an older answer can win over it. A new block
 * settles that while it is within `REORG_BLOCKS` of the winner.
 *
 * The caller holds both locks until the result is stored.
 */
export const findPageConflicts = async (
  dataLayer: DataLayer,
  pageTxs: TransactionData[],
  /** The confirmed transactions of later pages that are not checked yet */
  laterTxs: TransactionData[]
): Promise<{ replaced: ReplacedTxs; winners: TransactionData[] }> => {
  const found = await findConflictingTxs(dataLayer, pageTxs)
  if (found.replacedTxs.length === 0) return { replaced: found, winners: [] }

  const pageTxids = new Set(pageTxs.map(tx => tx.txid))
  const laterTxids = new Set(laterTxs.map(tx => tx.txid))
  const nearTxs = await fetchConfirmedTxs(
    dataLayer,
    pageTxs.map(tx => tx.blockHeight)
  )
  const storedTxs = nearTxs.filter(tx => pageTxids.has(tx.txid))
  const beatenTxs = findRivalTxs(
    storedTxs,
    nearTxs.filter(tx => laterTxids.has(tx.txid) && !pageTxids.has(tx.txid))
  )
  const winners = storedTxs.filter(tx => !beatenTxs.includes(tx))
  return { replaced: await findConflictingTxs(dataLayer, winners), winners }
}

/**
 * The transactions whose coins cannot pay for a replacement of this one: those
 * that it ends, and every other that spends the same coins, with what spends
 * from those.
 */
export const findUnusableTxids = async (
  dataLayer: DataLayer,
  replacedTx: TransactionData
): Promise<Set<string>> => {
  const openTxs = await fetchOpenTxs(dataLayer)
  const firstTxs = [replacedTx, ...findRivalTxs(openTxs, [replacedTx])]
  const { replacedTxs } = addDescendants(firstTxs, openTxs)
  return new Set(replacedTxs.map(tx => tx.txid))
}

/** Those of the first transactions that spend a coin that the others do. */
export const findRivalTxs = (
  txs: TransactionData[],
  otherTxs: TransactionData[]
): TransactionData[] => {
  const spentIds = listSpentIds(otherTxs)
  return txs.filter(tx => [...listSpentIds([tx])].some(id => spentIds.has(id)))
}

/** Those of these dropped transactions that spend from this one. */
export const findDroppedDescendants = (
  tx: TransactionData,
  openTxs: TransactionData[]
): TransactionData[] =>
  addDescendants(
    [tx],
    openTxs.filter(tx => !isLive(tx))
  ).replacedTxs.slice(1)

/**
 * The dropped transactions that these others give a reason to ask about: those
 * that could confirm in place of one, and those that spend from one, which were
 * dropped with it if it was dropped itself before.
 */
export const findRevivableTxs = (
  droppedTxs: TransactionData[],
  openTxs: TransactionData[]
): TransactionData[] => {
  const { replacedTxs } = addDescendants(openTxs, droppedTxs)
  return [
    ...findRivalTxs(droppedTxs, openTxs),
    ...replacedTxs.slice(openTxs.length)
  ]
}

/** How far back to look for a block that beat a send to its coins */
const RIVAL_BLOCKS = 100

/** What the stored transactions say about one that is not in a block. */
interface StoredRivals {
  /**
   * The confirmed transactions that spend a coin of this one, or of an
   * unconfirmed one that it descends from. With any, this one cannot confirm,
   * whatever a server that is behind says of it.
   */
  confirmedRivals: TransactionData[]
  /** Whether a pending one spends a coin of this one, so either can confirm. */
  hasPending: boolean
}

/**
 * Finds what beats a transaction to its coins. Everything that would store one
 * as pending asks this first, since no later event would drop it again. The
 * caller holds the transaction lock.
 */
export const findStoredRivals = async (
  dataLayer: DataLayer,
  tx: TransactionData
): Promise<StoredRivals> => {
  // By the wallet's own newest block, since a server can be behind it:
  const confirmedTxs = filterUndefined(
    await dataLayer.fetchTransactions({ newestBlocks: RIVAL_BLOCKS })
  ).filter(({ txid }) => txid !== tx.txid)
  const openTxs = (await fetchOpenTxs(dataLayer)).filter(
    ({ txid }) => txid !== tx.txid
  )

  // The list grows as it is walked, so this reaches every generation:
  const lineage = [tx]
  let restTxs = openTxs
  for (let i = 0; i < lineage.length; ++i) {
    const parentTxids = new Set(lineage[i].inputs.map(input => input.txId))
    lineage.push(...restTxs.filter(({ txid }) => parentTxids.has(txid)))
    restTxs = restTxs.filter(({ txid }) => !parentTxids.has(txid))
  }
  return {
    confirmedRivals: findRivalTxs(confirmedTxs, lineage),
    hasPending: findRivalTxs(openTxs.filter(isLive), [tx]).length > 0
  }
}

/**
 * Finds out if a send that is about to be saved can no longer confirm, since
 * what it spends is gone. If so, this returns the confirmed transactions that
 * beat it, as far as the wallet knows them, and otherwise nothing. The caller
 * holds the UTXO lock and the transaction lock.
 */
export const findRulingOutTxs = async (
  dataLayer: DataLayer,
  tx: TransactionData,
  stored: {
    replacedTx: TransactionData | undefined
    storedTx: TransactionData | undefined
  }
): Promise<TransactionData[] | undefined> => {
  const { replacedTx, storedTx } = stored
  const { confirmedRivals } = await findStoredRivals(dataLayer, tx)
  // This one can lie further back than the search for rivals goes:
  if (
    replacedTx != null &&
    replacedTx.blockHeight > 0 &&
    !confirmedRivals.some(({ txid }) => txid === replacedTx.txid)
  ) {
    confirmedRivals.push(replacedTx)
  }
  if (confirmedRivals.length > 0) return confirmedRivals

  // An earlier save of this same send marked its coins as spent, so they would
  // say nothing about its parents below:
  if (storedTx?.blockHeight === 0) return undefined

  // A coin that is stored as unspent is there to spend, even if the wallet took
  // the transaction that created it for dropped:
  const utxos = await dataLayer.fetchUtxos({
    utxoIds: tx.inputs.map(input => makeUtxoId(input.txId, input.outputIndex))
  })
  // The pending send that this one replaces spent the coins that they share:
  const sharedIds = listSpentIds(
    replacedTx?.blockHeight === 0 ? [replacedTx] : []
  )
  const takenInputs = tx.inputs.filter(
    ({ outputIndex, txId }, i) =>
      utxos[i]?.spent !== false && !sharedIds.has(makeUtxoId(txId, outputIndex))
  )
  if (takenInputs.length === 0) return undefined
  const parentTxids = new Set(takenInputs.map(input => input.txId))
  const hasDroppedParent = (await fetchOpenTxs(dataLayer)).some(
    tx => !isLive(tx) && parentTxids.has(tx.txid)
  )
  return hasDroppedParent ? [] : undefined
}

/**
 * The stored coins that change when these transactions take the place of
 * others, as they should be stored: those that the replaced transactions
 * created are gone, and those that nothing else spends are free again.
 *
 * The caller holds the UTXO lock until they are.
 */
export const getReplacedUtxos = async (
  dataLayer: DataLayer,
  { replacedTxs, otherTxs }: ReplacedTxs,
  txs: TransactionData[]
): Promise<{
  utxos: UtxoData[]
  /** The scripts of the free coins that are not stored, so not in `utxos` */
  missingScriptPubkeys: string[]
}> => {
  const createdIds: string[] = []
  for (const { outputs, txid } of replacedTxs) {
    for (const output of outputs) createdIds.push(makeUtxoId(txid, output.n))
  }

  const replacedTxids = new Set(replacedTxs.map(tx => tx.txid))
  const spentIds = listSpentIds([...txs, ...otherTxs])
  const released = new Map<string, string>()
  // One dropped before now gave its coins back then:
  for (const tx of replacedTxs.filter(isLive)) {
    for (const { outputIndex, scriptPubkey, txId } of tx.inputs) {
      const id = makeUtxoId(txId, outputIndex)
      if (replacedTxids.has(txId) || spentIds.has(id)) continue
      released.set(id, scriptPubkey)
    }
  }

  const utxos: UtxoData[] = []
  for (const utxo of await dataLayer.fetchUtxos({
    utxoIds: [...createdIds, ...released.keys()]
  })) {
    // A coin marked as spent stays stored until a server's answer, which can
    // bring it back if the replaced send is the one that confirms:
    if (utxo != null) utxos.push({ ...utxo, spent: !released.has(utxo.id) })
  }
  for (const { id } of utxos) released.delete(id)
  return { utxos, missingScriptPubkeys: [...released.values()] }
}
