import { filterUndefined } from '../../../../util/filterUndefined'
import { DataLayer } from '../../db/DataLayer'
import { TransactionData, TransactionDataInput, UtxoData } from '../../db/types'

export interface ReplacedTxs {
  /**
   * The replaced send, and every unconfirmed transaction that spends from it,
   * however many transactions lie between. None of them can confirm.
   */
  replacedTxs: TransactionData[]
  /** The unconfirmed transactions that the replacement leaves alone. */
  otherTxs: TransactionData[]
}

/** Every script that these transactions spend from or pay to. */
export const listScriptPubkeys = (txs: TransactionData[]): string[] => {
  const out = new Set<string>()
  for (const { inputs, outputs } of txs) {
    for (const { scriptPubkey } of inputs) out.add(scriptPubkey)
    for (const { scriptPubkey } of outputs) out.add(scriptPubkey)
  }
  return [...out]
}

/**
 * The stored coins that a transaction created, for one that cannot confirm. The
 * caller holds the UTXO lock until they are stored as returned.
 */
export const getDroppedUtxos = async (
  dataLayer: DataLayer,
  tx: TransactionData
): Promise<UtxoData[]> => {
  const utxos = await dataLayer.fetchUtxos({
    utxoIds: tx.outputs.map(output => `${tx.txid}_${output.n}`)
  })
  return filterUndefined(utxos).map(utxo => ({ ...utxo, spent: true }))
}

/** What an input without a coin names, as in a coinbase or a private spend */
const NO_TXID = '0'.repeat(64)

/** The coins that these transactions spend, by id. */
const listSpentIds = (txs: TransactionData[]): Set<string> => {
  const out = new Set<string>()
  for (const { inputs } of txs) {
    for (const { outputIndex, txId } of inputs) {
      if (txId !== NO_TXID) out.add(`${txId}_${outputIndex}`)
    }
  }
  return out
}

/** Follows every unconfirmed transaction that spends from the first ones. */
const addDescendants = (
  firstTxs: TransactionData[],
  pendingTxs: TransactionData[]
): ReplacedTxs => {
  const replacedTxs = [...firstTxs]
  const firstTxids = new Set(firstTxs.map(tx => tx.txid))
  let otherTxs = pendingTxs.filter(tx => !firstTxids.has(tx.txid))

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
  return { replacedTxs, otherTxs }
}

/** Finds what a replacement of this send ends. */
export const findReplacedTxs = async (
  dataLayer: DataLayer,
  replacedTx: TransactionData
): Promise<ReplacedTxs> =>
  addDescendants(
    [replacedTx],
    filterUndefined(await dataLayer.fetchTransactions({ blockHeight: 0 }))
  )

/** How many of the newest blocks another chain of blocks can still replace */
const REORG_BLOCKS = 6

/** The stored transactions in the blocks around this height. */
export const fetchConfirmedTxs = async (
  dataLayer: DataLayer,
  blockHeight: number,
  blocks: number = REORG_BLOCKS
): Promise<TransactionData[]> =>
  filterUndefined(
    await dataLayer.fetchTransactions({
      blockHeight: Math.max(1, blockHeight - blocks),
      blockHeightMax: blockHeight + blocks
    })
  )

/**
 * Finds what these confirmed transactions end: those that spend a coin that
 * they spent, and are unconfirmed or were in a block that is gone.
 */
export const findConflictingTxs = async (
  dataLayer: DataLayer,
  confirmedTxs: TransactionData[]
): Promise<ReplacedTxs> => {
  const confirmedTxids = new Set(confirmedTxs.map(tx => tx.txid))
  // A pending transaction can spend from a dropped one, if a server listed its
  // coins again. So the search goes through those too:
  const newestHeight = Math.max(...confirmedTxs.map(tx => tx.blockHeight))
  const txs = filterUndefined([
    ...(await dataLayer.fetchTransactions({ blockHeight: 0 })),
    ...(await fetchConfirmedTxs(dataLayer, newestHeight)),
    ...(await dataLayer.fetchTransactions({ blockHeight: -1 }))
  ]).filter(tx => !confirmedTxids.has(tx.txid))
  const found = addDescendants(findRivalTxs(txs, confirmedTxs), txs)

  const isLive = (tx: TransactionData): boolean => tx.blockHeight !== -1
  return {
    replacedTxs: found.replacedTxs.some(isLive) ? found.replacedTxs : [],
    otherTxs: found.otherTxs.filter(isLive)
  }
}

/** Those of the first transactions that spend a coin that the others do. */
export const findRivalTxs = (
  txs: TransactionData[],
  otherTxs: TransactionData[]
): TransactionData[] => {
  const spentIds = listSpentIds(otherTxs)
  return txs.filter(tx => [...listSpentIds([tx])].some(id => spentIds.has(id)))
}

/**
 * The dropped transactions that these others give a reason to ask about: those
 * that could confirm in place of one, and those that spend from one, which were
 * dropped with it if it was dropped itself before.
 */
export const findRevivableTxs = (
  droppedTxs: TransactionData[],
  openTxs: TransactionData[]
): TransactionData[] => {
  // As in most wallets, on every block:
  if (droppedTxs.length === 0) return []
  const { replacedTxs } = addDescendants(openTxs, droppedTxs)
  return [
    ...findRivalTxs(droppedTxs, openTxs),
    ...replacedTxs.slice(openTxs.length)
  ]
}

/** How far back to look for a block that beat a send to its coins */
const RIVAL_BLOCKS = 100

/**
 * Whether a pending or confirmed transaction spends a coin that this one does.
 */
export const hasLiveRival = async (
  dataLayer: DataLayer,
  tx: TransactionData,
  chainHeight: number
): Promise<boolean> => {
  const liveTxs = filterUndefined([
    ...(await dataLayer.fetchTransactions({ blockHeight: 0 })),
    ...(await fetchConfirmedTxs(dataLayer, chainHeight, RIVAL_BLOCKS))
  ])
  return findRivalTxs(liveTxs, [tx]).length > 0
}

/**
 * Whether a send that is about to be saved can no longer confirm, since what it
 * spends is gone. The caller holds the UTXO lock.
 */
export const isRuledOut = async (
  dataLayer: DataLayer,
  tx: TransactionData,
  replacedTx: TransactionData | undefined,
  chainHeight: number
): Promise<boolean> => {
  if (replacedTx != null && replacedTx.blockHeight > 0) return true

  // A coin that is stored as unspent is there to spend, even if the wallet took
  // the transaction that created it for dropped:
  const utxos = await dataLayer.fetchUtxos({
    utxoIds: tx.inputs.map(input => `${input.txId}_${input.outputIndex}`)
  })
  const takenInputs = tx.inputs.filter((_input, i) => utxos[i]?.spent !== false)
  if (takenInputs.length === 0 && replacedTx?.blockHeight !== -1) return false

  const parentTxids = new Set(takenInputs.map(input => input.txId))
  const droppedTxids = await dataLayer.fetchDroppedTxids([...parentTxids])
  if (droppedTxids.length > 0) return true

  const confirmedTxs = await fetchConfirmedTxs(
    dataLayer,
    chainHeight,
    RIVAL_BLOCKS
  )
  return findRivalTxs(confirmedTxs, [tx]).length > 0
}

/**
 * The inputs of replaced transactions that none of these other transactions
 * spend, leaving out the coins that the replaced ones created.
 */
export const getReleasedInputs = (
  replacedTxs: TransactionData[],
  otherTxs: TransactionData[]
): TransactionDataInput[] => {
  const replacedTxids = new Set(replacedTxs.map(tx => tx.txid))
  const spentIds = listSpentIds(otherTxs)
  const out: TransactionDataInput[] = []
  for (const tx of replacedTxs) {
    // One dropped before now gave its coins back then:
    if (tx.blockHeight === -1) continue
    for (const input of tx.inputs) {
      if (replacedTxids.has(input.txId)) continue
      if (spentIds.has(`${input.txId}_${input.outputIndex}`)) continue
      out.push(input)
    }
  }
  return out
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
): Promise<UtxoData[]> => {
  const createdIds: string[] = []
  for (const { outputs, txid } of replacedTxs) {
    for (const output of outputs) createdIds.push(`${txid}_${output.n}`)
  }
  const released = new Set(
    getReleasedInputs(replacedTxs, [...txs, ...otherTxs]).map(
      input => `${input.txId}_${input.outputIndex}`
    )
  )
  const out: UtxoData[] = []
  for (const utxo of await dataLayer.fetchUtxos({
    utxoIds: [...createdIds, ...released]
  })) {
    // A coin marked as spent stays stored until a server's answer, which can
    // bring it back if the replaced send is the one that confirms:
    if (utxo != null) out.push({ ...utxo, spent: !released.has(utxo.id) })
  }
  return out
}
