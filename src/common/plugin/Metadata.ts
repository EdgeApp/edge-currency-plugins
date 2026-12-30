import { add } from 'biggystring'
import { EdgeLog, EdgeTableKeys, EdgeTxDatabase } from 'edge-core-js/types'

import { WALLET_META_KEY } from '../utxobased/db/DataLayer'
import AwaitLock from '../utxobased/engine/await-lock'
import { EngineEmitter, EngineEvent } from './EngineEmitter'
import { asLocalWalletMetadata, LocalWalletMetadata } from './types'
import { removeItem } from './utils'

interface MetadataConfig {
  /**
   * The wallet's own storage, with `dataLayerTables` already defined on it.
   * The metadata is one row, rewritten whole on every change.
   */
  txDatabase: EdgeTxDatabase
  emitter: EngineEmitter
  log: EdgeLog
}

export interface Metadata {
  state: LocalWalletMetadata

  /**
   * Sets the balance back to zero. The rows it added up are removed in the
   * same write, so a failure leaves both or neither.
   */
  clear: (removeRows: EdgeTableKeys[]) => Promise<void>
}

export const makeMetadata = async (
  config: MetadataConfig
): Promise<Metadata> => {
  const { txDatabase: db, emitter, log } = config

  // Every change to the cache is followed by a write of the whole row, so two
  // changes at once could store the older one last:
  const lock = new AwaitLock()
  const withLock = async <T>(work: () => Promise<T>): Promise<T> => {
    await lock.acquireAsync()
    try {
      return await work()
    } finally {
      lock.release()
    }
  }

  const instance: Metadata = {
    get state() {
      return cache
    },
    clear: async removeRows => {
      await withLock(async () => {
        const data = makeEmptyMetadata()
        await db.batchWrite({
          removeRows,
          putRows: [{ table: 'meta', rows: [{ ...data, id: WALLET_META_KEY }] }]
        })
        Object.assign(cache, data)
      })
    }
  }

  const updateWalletBalance = async (currencyCode: string): Promise<void> => {
    const cumulativeBalance = Object.values(cache.addressBalances).reduce(
      (sum, addressBalance) => add(sum, addressBalance),
      '0'
    )
    cache.balance = cumulativeBalance
    await setMetadata(cache)
    emitter.emit(
      EngineEvent.WALLET_BALANCE_CHANGED,
      currencyCode,
      cumulativeBalance
    )
  }

  emitter.on(
    EngineEvent.ADDRESS_BALANCE_CHANGED,
    async (
      currencyCode: string,
      addressBalanceChanges: Array<{ scriptPubkey: string; balance: string }>
    ) => {
      await withLock(async () => {
        addressBalanceChanges.forEach(({ scriptPubkey, balance }) => {
          if (balance === '0') {
            removeItem(cache.addressBalances, scriptPubkey)
          } else {
            cache.addressBalances[scriptPubkey] = balance
          }
        })

        await updateWalletBalance(currencyCode)
      }).catch((error: unknown) => {
        log.error('Metadata: cannot save the balance', error)
      })
    }
  )

  emitter.on(
    EngineEvent.BLOCK_HEIGHT_CHANGED,
    async (_uri: string, height: number) => {
      await withLock(async () => {
        if (height <= cache.lastSeenBlockHeight) return
        cache.lastSeenBlockHeight = height
        await setMetadata(cache)
      }).catch((error: unknown) => {
        log.error('Metadata: cannot save the block height', error)
      })
    }
  )

  const fetchMetadata = async (): Promise<LocalWalletMetadata> => {
    // A failed read rejects, and the next start tries again. Only a row that
    // is absent or damaged starts over from zero:
    const [result] = await db.getRows([
      { table: 'meta', keys: [WALLET_META_KEY] }
    ])
    if (result.rows[0] == null) return await resetMetadata()
    try {
      return asLocalWalletMetadata(result.rows[0])
    } catch (error: unknown) {
      log.error('Metadata: the stored row is damaged', error)
      return await resetMetadata()
    }
  }

  const makeEmptyMetadata = (): LocalWalletMetadata => ({
    balance: '0',
    addressBalances: {},
    lastSeenBlockHeight: 0
  })

  const resetMetadata = async (): Promise<LocalWalletMetadata> => {
    const data = makeEmptyMetadata()
    await setMetadata(data)
    return data
  }

  const setMetadata = async (data: LocalWalletMetadata): Promise<void> => {
    await db.putRows([
      { table: 'meta', rows: [{ ...data, id: WALLET_META_KEY }] }
    ])
  }

  const cache = await fetchMetadata()

  return instance
}
