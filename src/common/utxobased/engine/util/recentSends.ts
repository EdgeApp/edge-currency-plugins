import { filterUndefined } from '../../../../util/filterUndefined'
import { DataLayer } from '../../db/DataLayer'
import { TransactionData, UtxoData } from '../../db/types'
import { findOwnInputs, getOutpoint } from './findOwnInputs'

/**
 * How long a server gets to notice one of the wallet's own transactions. After
 * this its UTXO list is taken as it is.
 */
export const LAGGING_SERVER_SECONDS = 10 * 60

/**
 * The wallet's own unconfirmed transactions of the last 10 minutes, made here
 * or on another device, and the stored ones they descend from, up to the first
 * confirmed one. Replaced transactions are left out.
 */
export interface RecentSends {
  txids: Set<string>
  /** The ids of the UTXOs they spend */
  spentUtxoIds: Set<string>
}

export const readRecentSends = async (
  dataLayer: DataLayer,
  /** Unix time, in seconds */
  now: number
): Promise<RecentSends> => {
  const recentTxs = filterUndefined(
    await dataLayer.fetchTransactions({
      options: {
        tokenId: null,
        startDate: new Date((now - LAGGING_SERVER_SECONDS) * 1000),
        // A date can come from a server whose clock is ahead:
        endDate: new Date((now + LAGGING_SERVER_SECONDS) * 1000)
      }
    })
  )
  const ownTxids: string[] = []
  for (const tx of recentTxs) {
    if (tx.blockHeight !== 0) continue
    // `saveTx` fills in `ourIns` for every input, also those of a swept
    // private key, which has no address here. A server's history does so only
    // for the address it was asked about:
    const isOwn =
      tx.ourIns.length > 0 || (await findOwnInputs(dataLayer, tx)).length > 0
    if (isOwn) ownTxids.push(tx.txid)
  }

  const txs = await fetchWithAncestors(dataLayer, ownTxids)
  const replacedTxids = findReplacedTxids(txs)
  const sends: RecentSends = { txids: new Set(), spentUtxoIds: new Set() }
  // The set grows while this loop goes over it. What a confirmed transaction
  // descends from was not read, so the walk ends there:
  const txids = new Set(ownTxids.filter(txid => !replacedTxids.has(txid)))
  for (const txid of txids) {
    const tx = txs.get(txid)
    if (tx == null) continue
    sends.txids.add(txid)
    for (const input of tx.inputs) {
      sends.spentUtxoIds.add(getOutpoint(input))
      txids.add(input.txId)
    }
  }
  return sends
}

/**
 * Whether a server's list for an address and the wallet's recent sends cannot
 * both be right. This is so if the list:
 *
 * - has a UTXO that they spend,
 * - lacks a stored unspent UTXO that they created and do not spend, or
 * - has an unconfirmed UTXO of a replaced transaction.
 *
 * Usually the server has not seen them yet. It can also be ahead of the wallet,
 * when another device has replaced one. Nothing stored tells the two apart.
 */
export const contradictsRecentSends = async (
  dataLayer: DataLayer,
  recentSends: RecentSends,
  serverUtxos: UtxoData[],
  storedUtxos: UtxoData[]
): Promise<boolean> => {
  const { txids, spentUtxoIds } = recentSends
  if (txids.size === 0) return false

  const serverUtxoIds = new Set(serverUtxos.map(utxo => utxo.id))
  if (
    serverUtxos.some(utxo => spentUtxoIds.has(utxo.id)) ||
    storedUtxos.some(
      utxo =>
        !utxo.spent &&
        txids.has(utxo.txid) &&
        // A list that no refresh asked for is applied without this check, so a
        // lagging one can store a spent UTXO as unspent again:
        !spentUtxoIds.has(utxo.id) &&
        !serverUtxoIds.has(utxo.id)
    )
  ) {
    return true
  }

  const unconfirmedTxids = serverUtxos
    .filter(utxo => utxo.blockHeight <= 0 && !txids.has(utxo.txid))
    .map(utxo => utxo.txid)
  const txs = await fetchWithAncestors(dataLayer, unconfirmedTxids)
  const replacedTxids = findReplacedTxids(txs)
  return unconfirmedTxids.some(txid => replacedTxids.has(txid))
}

/**
 * Reads the stored transactions among these, and the stored ones that the
 * unconfirmed ones descend from, up to the first confirmed one.
 */
const fetchWithAncestors = async (
  dataLayer: DataLayer,
  txids: string[]
): Promise<Map<string, TransactionData>> => {
  const txs = new Map<string, TransactionData>()
  const visitedTxids = new Set(txids)
  let nextTxids = [...visitedTxids]
  while (nextTxids.length > 0) {
    const foundTxs = filterUndefined(
      await dataLayer.fetchTransactions({ txIds: nextTxids })
    )
    nextTxids = []
    for (const tx of foundTxs) {
      txs.set(tx.txid, tx)
      if (tx.blockHeight > 0) continue
      for (const { txId } of tx.inputs) {
        if (visitedTxids.has(txId)) continue
        visitedTxids.add(txId)
        nextTxids.push(txId)
      }
    }
  }
  return txs
}

/**
 * Finds the replaced transactions: the ones that `saveTx` marked with height
 * -1, and the unconfirmed ones that descend from them.
 */
const findReplacedTxids = (txs: Map<string, TransactionData>): Set<string> => {
  const replacedTxids = new Set<string>()
  const childTxids = new Map<string, string[]>()
  for (const { txid, blockHeight, inputs } of txs.values()) {
    if (blockHeight > 0) continue
    if (blockHeight === -1) replacedTxids.add(txid)
    for (const { txId } of inputs) {
      const siblings = childTxids.get(txId)
      if (siblings == null) childTxids.set(txId, [txid])
      else siblings.push(txid)
    }
  }
  // The set grows while this loop goes over it:
  for (const txid of replacedTxids) {
    for (const childTxid of childTxids.get(txid) ?? []) {
      replacedTxids.add(childTxid)
    }
  }
  return replacedTxids
}
