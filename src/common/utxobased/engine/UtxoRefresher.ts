import { EdgeLog } from 'edge-core-js/types'

import { unixTime } from '../../../util/unixTime'
import { EngineEmitter, EngineEvent } from '../../plugin/EngineEmitter'
import { removeItem } from '../../plugin/utils'
import { DataLayer } from '../db/DataLayer'
import Deferred from '../network/Deferred'
import { readRecentSends, RecentSends } from './util/recentSends'
import {
  AddressForUtxosCache,
  AddressSubscribeCache
} from './UtxoEngineProcessor'

/**
 * How long after the start of the last refresh that asked about every address
 * the addresses whose last reply was applied are not asked about again.
 */
export const REFRESH_COOLDOWN_MS = 60000

/** A refresh reports what it has after this long. */
export const REFRESH_DEADLINE_MS = 30000

/** A refresh gives up on an address once this many queries for it failed. */
export const MAX_FAILED_QUERIES = 3

interface UtxoRefresherConfig {
  addressForUtxosCache: AddressForUtxosCache
  addressSubscribeCache: AddressSubscribeCache
  addressToScriptPubkey: (address: string) => string
  currencyCode: string
  dataLayer: DataLayer
  emitter: EngineEmitter
  log: EdgeLog
  cooldownMs?: number
  deadlineMs?: number
}

/**
 * Asks the servers for every known address's UTXOs again, and reports all the
 * balances in one event once the replies are processed.
 */
export interface UtxoRefresher {
  /**
   * Resolves once the balances are reported. Never rejects. During the
   * cooldown it asks only about the addresses that have no reply yet, or whose
   * last reply was not applied.
   */
  refresh: () => Promise<void>

  /** Settles a running refresh without reporting, and forgets the past ones. */
  stop: () => void

  /**
   * Counts a failed query against the running refresh. Takes the refreshId of
   * the refresh that queued it, if one did. Returns true if that refresh wants
   * to ask again.
   */
  recordFailure: (scriptPubkey: string, refreshId?: number) => boolean

  /**
   * The wallet's own unconfirmed transactions that a lagging server may have
   * missed. Read once per refresh, and again after forgetRecentSends or for a
   * reply that comes much later.
   */
  getRecentSends: () => Promise<RecentSends>
  forgetRecentSends: () => void

  /**
   * Takes note of an address's saved balance. Returns true if the caller must
   * not report it, which is only for a server reply that the running refresh
   * was waiting for. A server reply after the refresh is over still counts as
   * the address's reply. If that reply was not applied, the next refresh asks
   * about the address again, also during the cooldown.
   */
  recordBalance: (
    scriptPubkey: string,
    balance: string,
    isServerReply: boolean,
    isContradiction?: boolean
  ) => boolean
}

interface RunningRefresh {
  id: number
  startTime: number
  addressCount: number
  /** scriptPubkey -> failed queries, for those that may still get a reply */
  waiting: Map<string, number>
  /** scriptPubkey -> balance */
  balances: Map<string, string>
  deadline: ReturnType<typeof setTimeout>
  deferred: Deferred<void>
}

export const makeUtxoRefresher = (
  config: UtxoRefresherConfig
): UtxoRefresher => {
  const {
    addressForUtxosCache,
    addressSubscribeCache,
    addressToScriptPubkey,
    currencyCode,
    dataLayer,
    emitter,
    log,
    cooldownMs = REFRESH_COOLDOWN_MS,
    deadlineMs = REFRESH_DEADLINE_MS
  } = config

  let running: RunningRefresh | undefined
  let nextId = 0
  // When the last refresh that asked about every address started:
  let cooldownStartTime: number | undefined
  // The scriptPubkeys the last refresh gave up on. A late reply removes them:
  let unreached = new Set<string>()
  // The scriptPubkeys whose last reply was not applied:
  let contradicted = new Set<string>()
  let recentSends: { promise: Promise<RecentSends>; time: number } | undefined

  const settle = (isReported: boolean): void => {
    if (running == null) return
    const { id, startTime, addressCount, waiting, balances, deferred } = running
    clearTimeout(running.deadline)
    running = undefined
    for (const scriptPubkey of waiting.keys()) unreached.add(scriptPubkey)

    // Give the sockets back to the other tasks:
    for (const [address, cacheItem] of Object.entries(addressForUtxosCache)) {
      if (cacheItem.refreshId === id) removeItem(addressForUtxosCache, address)
    }

    if (isReported && balances.size > 0) {
      emitter.emit(
        EngineEvent.ADDRESS_BALANCE_CHANGED,
        currencyCode,
        Array.from(balances, ([scriptPubkey, balance]) => ({
          scriptPubkey,
          balance
        }))
      )
    }
    log(
      `refresh finished in ${Date.now() - startTime} ms: ` +
        `${addressCount} addresses, ${unreached.size} not reached, ` +
        `${contradicted.size} not applied`
    )
    deferred.resolve()
  }

  return {
    async refresh() {
      if (running != null) return await running.deferred.promise
      const startTime = Date.now()
      const isCoolingDown =
        cooldownStartTime != null && startTime - cooldownStartTime < cooldownMs
      if (isCoolingDown && unreached.size + contradicted.size === 0) return

      // The addresses without a usable reply to the last refresh go first:
      const first: string[] = []
      const rest: string[] = []
      const waiting = new Map<string, number>()
      let skippedCount = 0
      for (const address of Object.keys(addressSubscribeCache)) {
        const scriptPubkey = addressToScriptPubkey(address)
        const isFirst =
          unreached.has(scriptPubkey) || contradicted.has(scriptPubkey)
        if (isCoolingDown && !isFirst) {
          skippedCount++
          continue
        }
        waiting.set(scriptPubkey, 0)
        if (isFirst) first.push(address)
        else rest.push(address)
      }

      // Asking about some addresses must not make the others wait longer:
      if (skippedCount === 0) cooldownStartTime = startTime
      unreached = new Set()
      contradicted = new Set()
      recentSends = undefined

      const id = nextId++
      for (const address of [...first, ...rest]) {
        if (addressForUtxosCache[address] != null) continue
        addressForUtxosCache[address] = {
          processing: false,
          path: addressSubscribeCache[address].path,
          refreshId: id
        }
      }

      const deferred = new Deferred<void>()
      running = {
        id,
        startTime,
        addressCount: waiting.size,
        waiting,
        balances: new Map(),
        deadline: setTimeout(() => settle(true), deadlineMs),
        deferred
      }
      return await deferred.promise
    },

    stop() {
      settle(false)
      unreached = new Set()
      contradicted = new Set()
      cooldownStartTime = undefined
      recentSends = undefined
    },

    recordFailure(scriptPubkey, refreshId) {
      // The queries of a past refresh do not count against this one:
      if (running == null || (refreshId ?? running.id) !== running.id) {
        return false
      }
      const { waiting } = running
      const failures = waiting.get(scriptPubkey)
      if (failures == null) return false
      if (failures + 1 < MAX_FAILED_QUERIES) {
        waiting.set(scriptPubkey, failures + 1)
        return true
      }
      waiting.delete(scriptPubkey)
      unreached.add(scriptPubkey)
      if (waiting.size === 0) settle(true)
      return false
    },

    async getRecentSends() {
      const time = Date.now()
      if (recentSends == null || time - recentSends.time > deadlineMs) {
        const read = { promise: readRecentSends(dataLayer, unixTime()), time }
        recentSends = read
        // Forget a failed read, so that the next address reads again. The
        // error reaches the caller below:
        read.promise.catch(() => {
          if (recentSends === read) recentSends = undefined
        })
      }
      return await recentSends.promise
    },

    forgetRecentSends() {
      recentSends = undefined
    },

    recordBalance(scriptPubkey, balance, isServerReply, isContradiction) {
      if (isServerReply) {
        unreached.delete(scriptPubkey)
        if (isContradiction === true) contradicted.add(scriptPubkey)
        else contradicted.delete(scriptPubkey)
      }
      if (running == null) return false

      // Any newer balance replaces the recorded one, so the final event cannot
      // undo an event that went out before it:
      running.balances.set(scriptPubkey, balance)

      if (!isServerReply || !running.waiting.delete(scriptPubkey)) return false
      if (running.waiting.size === 0) settle(true)
      return true
    }
  }
}
