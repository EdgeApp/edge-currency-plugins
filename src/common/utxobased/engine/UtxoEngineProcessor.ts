import { add } from 'biggystring'
import { asMaybe } from 'cleaners'
import {
  EdgeFreshAddress,
  EdgeIo,
  EdgeLog,
  EdgeTransaction
} from 'edge-core-js/types'

import {
  FailureReporter,
  makeFailureReporter
} from '../../../util/failureReporter'
import { filterUndefined } from '../../../util/filterUndefined'
import { sanitizeServerUri } from '../../../util/sanitizeServerUri'
import { EngineEmitter, EngineEvent } from '../../plugin/EngineEmitter'
import {
  AddressPath,
  ChangePath,
  CurrencyFormat,
  EngineConfig,
  EngineInfo,
  PluginInfo
} from '../../plugin/types'
import { removeItem } from '../../plugin/utils'
import { DataLayer } from '../db/DataLayer'
import { toEdgeTransaction } from '../db/Models/TransactionData'
import {
  AddressData,
  makeAddressData,
  TransactionData,
  UtxoData
} from '../db/types'
import { getSupportedFormats, SafeWalletInfo } from '../keymanager/cleaners'
import {
  BIP43PurposeTypeEnum,
  derivationLevelScriptHash,
  ScriptTypeEnum
} from '../keymanager/keymanager'
import {
  AddressResponse,
  AddressUtxosResponse,
  BlockbookAccountUtxo,
  SubscribeAddressResponse,
  TransactionResponse
} from '../network/blockbookApi'
import { isElectrumUri } from '../network/BlockbookElectrum'
import { WsTask, WsTaskAsyncGenerator } from '../network/Socket'
import AwaitLock, { withLock } from './await-lock'
import { CACHE_THROTTLE } from './constants'
import { makeServerStates, ServerState, ServerStates } from './ServerStates'
import { getOwnUtxosFromTx } from './util/getOwnUtxosFromTx'
import {
  fetchConfirmedTxs,
  findConflictingTxs,
  findRevivableTxs,
  findRivalTxs,
  getReplacedUtxos,
  hasLiveRival,
  listScriptPubkeys
} from './util/getReplacedUtxos'
import { makeSendLog, SendLog } from './util/sendLog'
import { verifyOwnInputSignatures } from './util/verifyOwnInputSignatures'
import {
  getFormatSupportedBranches,
  getScriptTypeFromPurposeType,
  pathToPurposeType,
  validScriptPubkeyFromAddress
} from './utils'
import { UtxoWalletTools } from './UtxoWalletTools'

/** What saving a send, or a confirmation, changed */
export interface SavedSend {
  utxos: UtxoData[]
  /** The transactions that can no longer confirm */
  droppedTxids: string[]
  /** Every script that the saved and dropped transactions use */
  scriptPubkeys: string[]
}

export interface UtxoEngineProcessor {
  processedPercent: number

  start: () => Promise<void>

  stop: () => Promise<void>

  deriveScriptAddress: (script: string) => Promise<EdgeFreshAddress>

  getFreshAddress: (params: {
    branch?: number
    forceIndex?: number
  }) => Promise<EdgeFreshAddress>

  addGapLimitAddresses: (addresses: string[]) => Promise<void>

  broadcastTx: (transaction: EdgeTransaction) => Promise<string>

  refillServers: () => void

  getServerList: () => string[]

  setServerList: (serverList: string[]) => void

  loadWifs: (wifs: string[]) => Promise<void>

  /**
   * Runs `saveSend`, which saves a send and returns what it changed, and then
   * updates the balance of each address with a changed coin. Nothing else
   * changes a coin until all of it is done, and no server's answer from before
   * it can undo it.
   */
  processSend: (saveSend: () => Promise<SavedSend>) => Promise<void>

  /** Asks a server once whether it has a send that was saved as dropped. */
  queryDroppedTx: (txid: string) => void

  /** Asks a server again for the coins of these addresses of the wallet's. */
  queryUtxos: (scriptPubkeys: string[]) => Promise<void>

  /**
   * Runs work that writes to the wallet's database, and makes `stop` wait for
   * all of it, including the time between its writes.
   */
  runBeforeStop: <T>(work: () => Promise<T>) => Promise<T>
}

export interface UtxoEngineProcessorConfig extends EngineConfig {
  dataLayer: DataLayer
  seenTxCheckpoint: (value?: string) => string | undefined
  walletTools: UtxoWalletTools
  walletInfo: SafeWalletInfo
  /**
   * Called when a server's answer cannot be saved. The processor tries again
   * either way, so this is for a caller that would otherwise wait forever.
   */
  onSaveError?: (error: unknown) => void
}

export function makeUtxoEngineProcessor(
  config: UtxoEngineProcessorConfig
): UtxoEngineProcessor {
  const {
    dataLayer,
    initOptions,
    io,
    emitter,
    engineOptions,
    onSaveError,
    pluginState,
    pluginInfo,
    seenTxCheckpoint,
    walletInfo,
    walletTools
  } = config
  const { log } = engineOptions

  const { walletFormats } = walletInfo.keys

  const taskCache: TaskCache = {
    addressForTransactionsCache: {},
    addressForUtxosCache: {},
    addressSubscribeCache: {},
    blockbookUtxoCache: {},
    dataLayerUtxoCache: {},
    transactionSpecificUpdateCache: {},
    transactionUpdateCache: {}
  }

  // Track pending timeouts so they can be cleared on stop
  const pendingTimeouts: Set<NodeJS.Timeout> = new Set()

  // Clear all pending timeouts
  const clearPendingTimeouts = (): void => {
    for (const timeoutId of pendingTimeouts) {
      clearTimeout(timeoutId)
    }
    pendingTimeouts.clear()
  }

  // Addresses whose history an Electrum server answered. Electrum only
  // reports how many transactions an address has, so a Blockbook server
  // queries these again once one is picking tasks:
  const electrumHistoryAddresses = new Set<string>()

  const clearTaskCache = (): void => {
    for (const key of Object.keys(taskCache.addressForTransactionsCache)) {
      removeItem(taskCache.addressForTransactionsCache, key)
    }
    for (const key of Object.keys(taskCache.addressForUtxosCache)) {
      removeItem(taskCache.addressForUtxosCache, key)
    }
    for (const key of Object.keys(taskCache.addressSubscribeCache)) {
      removeItem(taskCache.addressSubscribeCache, key)
    }
    for (const key of Object.keys(taskCache.blockbookUtxoCache)) {
      removeItem(taskCache.blockbookUtxoCache, key)
    }
    for (const key of Object.keys(taskCache.dataLayerUtxoCache)) {
      removeItem(taskCache.dataLayerUtxoCache, key)
    }
    for (const key of Object.keys(taskCache.transactionSpecificUpdateCache)) {
      removeItem(taskCache.transactionSpecificUpdateCache, key)
    }
    for (const key of Object.keys(taskCache.transactionUpdateCache)) {
      removeItem(taskCache.transactionUpdateCache, key)
    }
    electrumHistoryAddresses.clear()
  }

  /**
   * There are two processes that need to complete per address:
   * 1. Address transaction processing
   * 2. Address UTXO processing
   **/
  const processesPerAddress = 2
  // Which of the two processes have completed, per address (by scriptPubkey).
  // Flags rather than a running count, so an address re-queued after a server
  // drop is not counted twice and the ratio cannot pass 1 with work pending.
  const progressByScriptPubkey = new Map<
    string,
    { txs: boolean; utxos: boolean }
  >()
  let processedPercent = 0 // last sync ratio emitted
  const updateProgressRatio = async (
    scriptPubkey: string,
    process: AddressProcess
  ): Promise<void> => {
    // Work that a stop waits for is not progress. The next sync starts over,
    // and cannot begin until that work is done:
    if (stopped) return

    const progress = progressByScriptPubkey.get(scriptPubkey) ?? {
      txs: false,
      utxos: false
    }
    progress[process] = true
    progressByScriptPubkey.set(scriptPubkey, progress)

    // Avoid re-sending sync ratios / sending ratios larger than 1
    if (processedPercent >= 1) return

    // We expect the total number of progress updates to equal the number of
    // addresses multiplied the number of processes per address.
    const expectedProcessCount =
      Object.keys(taskCache.addressSubscribeCache).length * processesPerAddress

    let processedCount = 0
    for (const { txs, utxos } of progressByScriptPubkey.values()) {
      if (txs) processedCount++
      if (utxos) processedCount++
    }

    // If we have no addresses, we should not have not yet began processing.
    if (expectedProcessCount === 0) throw new Error('No addresses to process')

    const percent = processedCount / expectedProcessCount
    if (percent - processedPercent > CACHE_THROTTLE || percent === 1) {
      log(
        `processed changed, percent: ${percent}, processedCount: ${processedCount}, totalCount: ${expectedProcessCount}`
      )
      processedPercent = percent
      common.updateSeenTxCheckpoint()
      emitter.emit(EngineEvent.ADDRESSES_CHECKED, percent)
    }
  }

  const updateSeenTxCheckpoint = (): void => {
    // Only update the seenTxCheckpoint if the wallet is fully synced.
    // This ensure that initial syncs without a defined seenTxCheckpoint,
    // will not incorrectly update the seenTxCheckpoint in the middle of an
    // initial sync.
    if (processedPercent < 1) return

    const seenTxCheckpoint = common.seenTxCheckpoint()
    const seenTxBlockHeight =
      seenTxCheckpoint != null ? parseInt(seenTxCheckpoint) : undefined

    // Update the seenTxCheckpoint
    if (
      seenTxBlockHeight == null ||
      common.maxSeenTxBlockHeight > seenTxBlockHeight
    ) {
      const newSeenTxCheckpoint = common.maxSeenTxBlockHeight.toString()
      common.emitter.emit(EngineEvent.SEEN_TX_CHECKPOINT, newSeenTxCheckpoint)
    }
  }

  /**
   * Queues already-processed addresses to be queried again. Each query starts
   * from the address's stored lastQueriedBlockHeight, and the address only
   * counts as processed once the new queries complete. Returns how many
   * addresses were re-queued.
   */
  const reopenAddresses = (addresses: Iterable<string>): number => {
    let reopened = 0
    for (const address of addresses) {
      const cacheItem = taskCache.addressSubscribeCache[address]
      if (cacheItem == null || !cacheItem.processing) continue
      cacheItem.processing = false
      taskCache.addressForUtxosCache[address] = {
        processing: false,
        path: cacheItem.path
      }
      progressByScriptPubkey.delete(walletTools.addressToScriptPubkey(address))
      reopened++
    }
    return reopened
  }

  const lock = new AwaitLock()
  const utxoLock = new AwaitLock()
  const txLock = new AwaitLock()

  // Counts the stops, so work can tell that the processor it began under has
  // stopped since:
  let generation = 0

  // Work that can still write to the database. `stop` waits for it, so the
  // caller can clear the database without a late write filling it again.
  const activeWork = new Set<Promise<unknown>>()
  const trackWork = async <T>(work: Promise<T>): Promise<T> => {
    activeWork.add(work)
    try {
      return await work
    } finally {
      activeWork.delete(work)
    }
  }
  const finishActiveWork = async (): Promise<void> => {
    while (activeWork.size > 0) {
      // Whoever began the work handles its error:
      await Promise.all(
        [...activeWork].map(async work => await work.catch(() => undefined))
      )
    }
  }

  /**
   * Runs the task picker for one server until the processor stops. Waiting on
   * the network happens between steps, so each step only waits on the database.
   */
  async function* pickNextTaskUntilStopped(
    serverUri: string
  ): PickNextTaskGenerator {
    const startGeneration = generation
    const generator = pickNextTask(common, serverUri)

    let result = await trackWork(generator.next())
    while (result.done !== true) {
      if (generation !== startGeneration) return false
      let step: ReturnType<typeof generator.next>
      try {
        const response = yield result.value
        if (generation !== startGeneration) return false
        step = generator.next(response)
      } catch (error: unknown) {
        if (generation !== startGeneration) return false
        step = generator.throw(error)
      }
      result = await trackWork(step)
    }
    return result.value
  }

  const serverStates = makeServerStates({
    engineEmitter: emitter,
    initOptions,
    io,
    log,
    pluginInfo,
    pluginState,
    walletInfo
  })
  const common: CommonParams = {
    pluginInfo,
    walletInfo,
    walletTools,
    dataLayer,
    emitter,
    taskCache,
    pendingTimeouts,
    electrumHistoryAddresses,
    reopenAddresses,
    reportFailure: makeFailureReporter(log),
    onSaveError,
    updateProgressRatio,
    updateSeenTxCheckpoint,
    io,
    log,
    maxSeenTxBlockHeight: 0,
    seenTxCheckpoint,
    sendLog: makeSendLog(),
    serverStates,
    walletFormats,
    lock,
    utxoLock,
    txLock
  }

  serverStates.setPickNextTaskCB(serverUri => {
    return pickNextTaskUntilStopped(serverUri)
  })

  let stopping: Promise<void> = Promise.resolve()
  // Set from a stop until the next start:
  let stopped = false
  // Set once a start has finished, so nothing connects before or after:
  let connected = false

  // The initialization, which every caller shares until the next stop:
  let initialization: Promise<void> | undefined
  const initialize = async (): Promise<void> => {
    if (initialization == null) {
      const attempt = (async () => {
        await initializeAddressSubscriptions()
        await setLookAhead(common)
      })()
      initialization = attempt
      attempt.catch(() => {
        // Let the next call try again instead of skipping the initialization.
        // The callers handle the error itself:
        if (initialization === attempt) initialization = undefined
      })
    }
    await initialization
  }

  emitter.on(
    EngineEvent.BLOCK_HEIGHT_CHANGED,
    async (_uri: string, blockHeight: number): Promise<void> => {
      // Add all unconfirmed transactions to the cache to check if these
      // transactions have been confirmed:
      const startGeneration = generation
      try {
        const { droppedTxs, pendingTxs } = await trackWork(
          (async () => {
            const pendingTxs = filterUndefined(
              await dataLayer.fetchTransactions({ blockHeight: 0 })
            )
            // A miner can still pick a send that was replaced, also in a block
            // that takes the place of a recent one. No server announces that:
            const openTxs = [
              ...pendingTxs,
              ...(await fetchConfirmedTxs(dataLayer, blockHeight))
            ]
            const droppedTxs =
              openTxs.length === 0
                ? []
                : filterUndefined(
                    await dataLayer.fetchTransactions({ blockHeight: -1 })
                  )
            return {
              droppedTxs: findRevivableTxs(droppedTxs, openTxs),
              pendingTxs
            }
          })()
        )
        // A stop during the read leaves nothing to check:
        if (stopped || generation !== startGeneration) return
        for (const tx of pendingTxs) {
          taskCache.transactionUpdateCache[tx.txid] = { processing: false }
        }
        for (const tx of droppedTxs) {
          taskCache.transactionUpdateCache[tx.txid] = {
            isDropped: true,
            processing: false
          }
        }
      } catch (error: unknown) {
        // The next block checks again:
        log.error('Processor: cannot read unconfirmed transactions', error)
      }
    }
  )

  emitter.on(EngineEvent.SERVER_DROPPED, (uri: string): void => {
    // Everything this server told us about may stop short of the chain tip.
    // Re-open every address so the surviving connection re-queries it. Each
    // query starts from the address's stored lastQueriedBlockHeight, which is
    // never above the height of the server that answered it, so the range
    // the dropped server missed is fetched again.
    const requeued = reopenAddresses(
      Object.keys(taskCache.addressSubscribeCache)
    )
    log(`${sanitizeServerUri(uri)} dropped, re-queued ${requeued} addresses`)
  })

  emitter.on(
    EngineEvent.NEW_ADDRESS_TRANSACTION,
    async (_uri: string, response: SubscribeAddressResponse): Promise<void> => {
      const state = taskCache.addressSubscribeCache[response.address]
      if (state != null) {
        const { path } = state
        taskCache.addressForUtxosCache[response.address] = {
          processing: false,
          path
        }
        addToAddressForTransactionsCache(common, {
          address: response.address,
          changePath: path,
          blockHeight: 0,
          addressForTransactionsCache: taskCache.addressForTransactionsCache
        }).catch((error: unknown) => {
          log.error('Processor: cannot queue the address history', error)
        })
        trackWork(setLookAhead(common)).catch((error: unknown) => {
          log.error('Processor: cannot extend the address lookahead', error)
        })
      }
    }
  )

  // The DataLayer can count an address that it can no longer read, such as
  // when a write to disk was cut short. Every address derives from the wallet
  // keys and its path, so rebuild the missing row instead of failing the
  // engine. The rebuilt row has no sync state, so the address syncs again.
  const repairAddress = async (path: AddressPath): Promise<AddressData> => {
    const { format, changeIndex, addressIndex } = path
    const pathName = `${format}/${changeIndex}/${addressIndex}`
    log.warn(`Repairing missing data-layer address with '${pathName}' path`)

    const { scriptPubkey, redeemScript } = walletTools.getScriptPubkey(path)
    await dataLayer.saveAddress(
      makeAddressData({ scriptPubkey, redeemScript, path })
    )

    // Read the row back, since the save keeps any state that survived:
    const addressData = await dataLayer.fetchAddress(path)
    if (addressData == null) {
      throw new Error(
        `Missing data-layer address with '${pathName}' path during initialization`
      )
    }
    return addressData
  }

  // Initialize the addressSubscribeCache with the existing addresses already
  // processed by the DataLayer. This happens only once before any call to
  // setLookAhead.
  const initializeAddressSubscriptions = async (): Promise<void> => {
    const addressBalanceChanges: Array<{
      scriptPubkey: string
      balance: string
    }> = []

    for (const format of walletFormats) {
      const branches = getFormatSupportedBranches(pluginInfo.engineInfo, format)
      for (const branch of branches) {
        const addressesToSubscribe = new Set<string>()
        const changePath = {
          format,
          changeIndex: branch
        }
        const branchAddressCount = dataLayer.numAddressesByFormatPath(
          changePath
        )
        const storedAddresses = new Map<number, AddressData>()
        for (const row of await dataLayer.fetchAddressesByChangePath(
          changePath
        )) {
          if (row.path != null) storedAddresses.set(row.path.addressIndex, row)
        }
        // If the DataLayer has not processed any addresses then the loop
        // condition will only iterate once when branchAddressCount is 0 for the
        // first address in the derivation path.
        for (
          let addressIndex = 0;
          addressIndex < branchAddressCount;
          addressIndex++
        ) {
          const path: AddressPath = {
            format,
            changeIndex: branch,
            addressIndex
          }
          const addressData =
            storedAddresses.get(addressIndex) ?? (await repairAddress(path))
          const { address } = walletTools.scriptPubkeyToAddress({
            changePath,
            scriptPubkey: addressData.scriptPubkey
          })
          addressesToSubscribe.add(address)
          if (addressData.balance != null) {
            addressBalanceChanges.push({
              scriptPubkey: addressData.scriptPubkey,
              balance: addressData.balance
            })
          }
        }
        addToAddressSubscribeCache(common.taskCache, addressesToSubscribe, {
          format,
          changeIndex: branch
        })
      }
    }

    // Only emit address balance events after processing all initial addresses
    // because we want to only propagate the wallet balance change event after
    // initialization is complete.
    emitter.emit(
      EngineEvent.ADDRESS_BALANCE_CHANGED,
      pluginInfo.currencyInfo.currencyCode,
      addressBalanceChanges
    )
  }

  return {
    processedPercent,
    async start(): Promise<void> {
      const startGeneration = generation
      // A stop still under way clears the caches this fills:
      await stopping
      if (generation !== startGeneration) return
      stopped = false
      progressByScriptPubkey.clear()
      processedPercent = 0

      await trackWork(initialize())
      if (generation !== startGeneration) return
      connected = true
      serverStates.refillServers()
    },

    async stop(): Promise<void> {
      ++generation
      stopped = true
      connected = false
      serverStates.stop()
      const previousStop = stopping
      stopping = (async () => {
        await previousStop
        await finishActiveWork()
        clearTaskCache()
        clearPendingTimeouts()
        initialization = undefined
      })()
      await stopping
    },

    async getFreshAddress({
      branch = 0,
      forceIndex
    }): Promise<EdgeFreshAddress> {
      const { privateKeyFormat } = walletInfo.keys

      // Airbitz wallets only use branch 0
      if (privateKeyFormat === 'bip32') branch = 0

      const {
        address: publicAddress,
        nativeBalance = '0',
        legacyAddress
      } = await internalGetFreshAddress(common, {
        forceIndex,
        changePath: {
          format: privateKeyFormat,
          changeIndex: branch
        }
      })

      const freshAddress: EdgeFreshAddress = {
        publicAddress,
        nativeBalance,
        legacyAddress:
          legacyAddress !== publicAddress ? legacyAddress : undefined,
        // Legacy address is just a different encoding of the standard public address
        // and therefore would have the same balance
        legacyNativeBalance:
          legacyAddress !== publicAddress ? nativeBalance : undefined
      }

      // Exclude the privateKeyFormat because it's covered by 'publicAddress'
      const supportedFormats = getSupportedFormats(
        pluginInfo.engineInfo,
        walletInfo.keys.privateKeyFormat
      ).filter(format => format !== privateKeyFormat)

      // Loop over all other supported formats for their equivalent address:
      for (const format of supportedFormats) {
        if (format === 'bip84') {
          const {
            address,
            nativeBalance = '0'
          } = await internalGetFreshAddress(common, {
            forceIndex,
            changePath: {
              format,
              changeIndex: branch
            }
          })

          freshAddress.segwitAddress = address
          freshAddress.segwitNativeBalance = nativeBalance
        }
      }

      return freshAddress
    },

    async deriveScriptAddress(script): Promise<EdgeFreshAddress> {
      const { address } = await internalDeriveScriptAddress({
        walletTools: common.walletTools,
        engineInfo: common.pluginInfo.engineInfo,
        dataLayer: common.dataLayer,
        taskCache: common.taskCache,
        format: walletInfo.keys.privateKeyFormat,
        script
      })
      return {
        publicAddress: address
      }
    },

    async addGapLimitAddresses(addresses: string[]): Promise<void> {
      const promises = addresses.map(async address => {
        const scriptPubkey = walletTools.addressToScriptPubkey(address)
        await dataLayer.saveAddress(
          makeAddressData({
            scriptPubkey,
            used: true
          })
        )
      })
      await trackWork(Promise.all(promises))
      // The next start initializes a stopped processor:
      if (stopped) return
      await trackWork(initialize())
    },

    async broadcastTx(transaction: EdgeTransaction): Promise<string> {
      await serverStates.broadcastTx(transaction)
      return transaction.txid
    },
    refillServers(): void {
      if (!connected) return
      serverStates.refillServers()
    },
    getServerList(): string[] {
      return serverStates.getServerList()
    },
    setServerList(serverList: string[]) {
      serverStates.setServerList(serverList)
    },

    async loadWifs(wifs: string[]) {
      for (const wif of wifs) {
        for (const format of walletFormats) {
          const changePath: ChangePath = {
            format,
            changeIndex: 0
          }
          const path: AddressPath = {
            ...changePath,
            addressIndex: 0
          }
          const {
            scriptPubkey,
            redeemScript
          } = walletTools.getScriptPubkeyFromWif(wif, format)
          const { address } = walletTools.scriptPubkeyToAddress({
            changePath: path,
            scriptPubkey
          })

          // Make a new IAddress and save it
          await dataLayer.saveAddress(
            makeAddressData({ scriptPubkey, redeemScript, path })
          )

          taskCache.addressSubscribeCache[address] = {
            path: changePath,
            processing: false
          }
        }
      }
    },
    async processSend(saveSend) {
      const work = withLock(common.utxoLock, async () => {
        // No server's report of a transaction can come between what this reads
        // and what it writes:
        const changedUtxos = await withLock(common.txLock, async () => {
          const { droppedTxids, scriptPubkeys, utxos } = await saveSend()
          common.sendLog.add({ droppedTxids, scriptPubkeys })
          return utxos
        })
        await updateChangedAddresses(common, changedUtxos)
      })
      await trackWork(work)
    },

    queryDroppedTx(txid) {
      taskCache.transactionUpdateCache[txid] = {
        isDropped: true,
        processing: false
      }
    },

    async queryUtxos(scriptPubkeys) {
      await queryUtxos(common, scriptPubkeys)
    },

    async runBeforeStop<T>(work: () => Promise<T>): Promise<T> {
      return await trackWork(work())
    }
  }
}

/**
 * Updates the balance of each address with a changed coin. The caller holds the
 * UTXO lock.
 */
const updateChangedAddresses = async (
  common: CommonParams,
  changedUtxos: UtxoData[]
): Promise<void> => {
  const utxoMap: Map<string, UtxoData[]> = new Map()
  const utxoIds: Set<string> = new Set()

  // Map updated utxos
  for (const utxo of changedUtxos) {
    const utxoSet = utxoMap.get(utxo.scriptPubkey) ?? []
    if (!utxoMap.has(utxo.scriptPubkey)) utxoMap.set(utxo.scriptPubkey, utxoSet)
    // Add utxo to set for scriptPubkey
    utxoSet.push(utxo)
    // Add UTXO ID set
    utxoIds.add(utxo.id)
  }

  // Process UTXO sets for each scriptPubkey in map
  for (const [scriptPubkey, utxos] of utxoMap.entries()) {
    // Get saved utxo set
    const savedUtxos = await common.dataLayer.fetchUtxos({ scriptPubkey })
    // Filter UTXOs to de-duplicate (and undefined utxo as a type assert)
    const filteredUtxos = savedUtxos.filter(
      utxo => utxo != null && !utxoIds.has(utxo?.id)
    ) as UtxoData[]

    // Add updated utxos to utxo set
    const combinedUtxos = [...filteredUtxos, ...utxos]

    await processDataLayerUtxos(common, {
      scriptPubkey,
      utxos: combinedUtxos
    })
  }
}

/** Asks a server again for the coins of these addresses of the wallet's. */
const queryUtxos = async (
  common: CommonParams,
  scriptPubkeys: string[]
): Promise<void> => {
  for (const addressData of await common.dataLayer.fetchAddresses(
    scriptPubkeys
  )) {
    if (addressData?.path == null) continue
    const { address } = common.walletTools.scriptPubkeyToAddress({
      changePath: addressData.path,
      scriptPubkey: addressData.scriptPubkey
    })
    // The next start asks about every address of a stopped processor:
    const state = common.taskCache.addressSubscribeCache[address]
    if (state == null) continue
    common.taskCache.addressForUtxosCache[address] = {
      processing: false,
      path: state.path
    }
  }
}

/**
 * Drops the unconfirmed transactions that can no longer confirm, now that these
 * others have. The caller holds the UTXO lock and then the transaction lock,
 * and afterwards updates the changed addresses and reports the drops.
 */
const dropConflictingTxs = async (
  common: CommonParams,
  confirmedTxs: TransactionData[]
): Promise<SavedSend> => {
  const { dataLayer, sendLog } = common
  const conflicts = await findConflictingTxs(dataLayer, confirmedTxs)
  const { replacedTxs } = conflicts
  if (replacedTxs.length === 0) {
    return { droppedTxids: [], scriptPubkeys: [], utxos: [] }
  }
  const utxos = await getReplacedUtxos(dataLayer, conflicts, confirmedTxs)
  const droppedTxids = replacedTxs.map(tx => tx.txid)
  await dataLayer.dropTransactions({ txids: droppedTxids, utxos })

  // A page of history has many more that are no part of this:
  const winners = findRivalTxs(confirmedTxs, replacedTxs)
  const scriptPubkeys = listScriptPubkeys([...replacedTxs, ...winners])
  sendLog.add({ droppedTxids, scriptPubkeys })
  return { droppedTxids, scriptPubkeys, utxos }
}

/** Tells the core about stored transactions that changed. */
const reportTxs = async (
  common: CommonParams,
  txids: string[]
): Promise<void> => {
  for (const txId of txids) {
    const [tx] = await common.dataLayer.fetchTransactions({ txId })
    if (tx == null) continue
    const transaction = await toEdgeTransaction({
      dataLayer: common.dataLayer,
      pluginInfo: common.pluginInfo,
      tx,
      walletId: common.walletInfo.id,
      walletTools: common.walletTools
    })
    common.emitter.emit(EngineEvent.TRANSACTIONS, [
      { isNew: false, transaction }
    ])
  }
}

/** Tells the core about dropped transactions, and checks their coins. */
const reportDroppedTxs = async (
  common: CommonParams,
  { droppedTxids, scriptPubkeys }: SavedSend
): Promise<void> => {
  await reportTxs(common, droppedTxids)
  // The stored coins can lack one that a dropped transaction had spent, or that
  // a confirmed one created while the wallet took it for dropped:
  await queryUtxos(common, scriptPubkeys)
}

const internalDeriveScriptAddress = async (args: {
  walletTools: UtxoWalletTools
  engineInfo: EngineInfo
  dataLayer: DataLayer
  format: CurrencyFormat
  taskCache: TaskCache
  script: string
}): Promise<{
  address: string
  scriptPubkey: string
  redeemScript: string
}> => {
  const { walletTools, engineInfo, dataLayer, format, taskCache, script } = args
  if (engineInfo.scriptTemplates == null) {
    throw new Error(
      `cannot derive script address ${script} without defined script template`
    )
  }

  const scriptTemplate = engineInfo.scriptTemplates[script]

  const path: AddressPath = {
    format,
    changeIndex: derivationLevelScriptHash(scriptTemplate),
    addressIndex: 0
  }

  // save the address to the dataLayer and add it to the cache
  const { address, scriptPubkey, redeemScript } = walletTools.getScriptAddress({
    path,
    scriptTemplate
  })
  await dataLayer.saveAddress(
    makeAddressData({ scriptPubkey, redeemScript, path })
  )
  const addresses = new Set<string>()
  addresses.add(address)
  addToAddressSubscribeCache(taskCache, addresses, {
    format: path.format,
    changeIndex: path.changeIndex
  })
  return { address, scriptPubkey, redeemScript }
}

const internalGetFreshAddress = async (
  common: CommonParams,
  args: {
    forceIndex?: number
    changePath: ChangePath
  }
): Promise<{
  address: string
  legacyAddress: string
  nativeBalance?: string
}> => {
  const { changePath, forceIndex } = args

  const numAddresses = common.dataLayer.numAddressesByFormatPath(changePath)

  const path: AddressPath = {
    format: changePath.format,
    changeIndex: changePath.changeIndex,
    // while syncing, we may hit negative numbers when only subtracting. Use the address at /0 in that case.
    addressIndex: Math.max(
      numAddresses - common.pluginInfo.engineInfo.gapLimit,
      0
    )
  }
  if (forceIndex != null) {
    path.addressIndex = forceIndex
  }

  const iAddress = await common.dataLayer.fetchAddress(path)
  const nativeBalance = iAddress?.balance ?? '0'
  const { scriptPubkey } =
    iAddress ?? (await common.walletTools.getScriptPubkey(path))

  if (scriptPubkey == null) {
    throw new Error('Unknown address path')
  }
  const address = common.walletTools.scriptPubkeyToAddress({
    changePath: path,
    scriptPubkey
  })

  return {
    ...address,
    nativeBalance
  }
}
interface CommonParams {
  pluginInfo: PluginInfo
  walletInfo: SafeWalletInfo
  walletTools: UtxoWalletTools
  dataLayer: DataLayer
  emitter: EngineEmitter
  taskCache: TaskCache
  pendingTimeouts: Set<NodeJS.Timeout>
  electrumHistoryAddresses: Set<string>
  reopenAddresses: (addresses: Iterable<string>) => number
  reportFailure: FailureReporter
  onSaveError?: (error: unknown) => void
  updateProgressRatio: (
    scriptPubkey: string,
    process: AddressProcess
  ) => Promise<void>
  updateSeenTxCheckpoint: () => void
  io: EdgeIo
  log: EdgeLog
  maxSeenTxBlockHeight: number
  seenTxCheckpoint: (value?: string) => string | undefined
  sendLog: SendLog
  serverStates: ServerStates
  walletFormats: CurrencyFormat[]
  lock: AwaitLock
  /**
   * Held while reading coins and writing them back: one address's for a
   * server's answer, and all those of a send.
   */
  utxoLock: AwaitLock
  /**
   * Held from reading a stored transaction until what follows from it is
   * stored. Work that needs both locks takes the UTXO lock first.
   */
  txLock: AwaitLock
}

interface TaskCache {
  readonly addressForTransactionsCache: AddressForTransactionsCache
  readonly addressForUtxosCache: AddressForUtxosCache
  readonly addressSubscribeCache: AddressSubscribeCache
  readonly blockbookUtxoCache: BlockbookUtxoCache
  readonly dataLayerUtxoCache: DataLayerUtxoCache
  readonly transactionSpecificUpdateCache: TransactionSpecificUpdateCache
  readonly transactionUpdateCache: TransactionUpdateCache
}

interface AddressForTransactionsCache {
  [key: string]: {
    processing: boolean
    path: ChangePath
    page: number
    blockHeight: number
  }
}
interface AddressForUtxosCache {
  [key: string]: { processing: boolean; path: ChangePath }
}
/** The two per-address jobs that make up the sync progress ratio. */
type AddressProcess = 'txs' | 'utxos'

interface AddressSubscribeCache {
  [key: string]: { processing: boolean; path: ChangePath }
}
/** One server answer: every coin an address holds. */
interface DataLayerUtxoCacheItem {
  processing: boolean
  full: boolean
  address: string
  /** The time in the send log when the server was asked */
  askedAt: number
  path: ChangePath
  requiredCount: number
  utxos: UtxoData[]
}
/** The newest answer for each address, by script pubkey. */
interface DataLayerUtxoCache {
  [key: string]: DataLayerUtxoCacheItem
}
interface BlockbookUtxoCache {
  [key: string]: {
    blockbookUtxo: BlockbookAccountUtxo
    processing: boolean
    path: ChangePath
    address: AddressData
    /** The answer this coin belongs to. */
    answer: DataLayerUtxoCacheItem
  }
}
interface TransactionSpecificUpdateCache {
  [key: string]: { processing: boolean }
}
interface TransactionUpdateCache {
  [key: string]: {
    /** Most servers will not know it, so it is only asked about once a block */
    isDropped?: boolean
    processing: boolean
  }
}

const setLookAhead = async (common: CommonParams): Promise<void> => {
  // Wait for the lock to be released before continuing invocation.
  // This is to ensure that setLockAhead is not called while the lock is held.
  await common.lock.acquireAsync()

  try {
    for (const format of common.walletFormats) {
      const branches = getFormatSupportedBranches(
        common.pluginInfo.engineInfo,
        format
      )
      for (const branch of branches) {
        await deriveKeys({ format, changeIndex: branch })
      }
    }
  } finally {
    common.lock.release()
  }

  async function deriveKeys(changePath: ChangePath): Promise<void> {
    const addressesToSubscribe = new Set<string>()
    const totalAddressCount = common.dataLayer.numAddressesByFormatPath(
      changePath
    )
    let lastUsedIndex = await common.dataLayer.lastUsedIndexByFormatPath(
      changePath
    )

    // Loop until the total address count equals the lookahead count
    let lookAheadIndex = lastUsedIndex + common.pluginInfo.engineInfo.gapLimit
    let nextAddressIndex = totalAddressCount
    while (nextAddressIndex <= lookAheadIndex) {
      const path: AddressPath = {
        ...changePath,
        addressIndex: nextAddressIndex
      }

      const { scriptPubkey, redeemScript } = common.walletTools.getScriptPubkey(
        path
      )
      const { address } = common.walletTools.scriptPubkeyToAddress({
        changePath: path,
        scriptPubkey
      })

      // Make a new IAddress and save it
      await common.dataLayer.saveAddress(
        makeAddressData({ scriptPubkey, redeemScript, path })
      )

      // Add the displayAddress to the set of addresses to subscribe to after loop
      addressesToSubscribe.add(address)

      // Update the state for the loop
      lastUsedIndex = await common.dataLayer.lastUsedIndexByFormatPath(
        changePath
      )
      lookAheadIndex = lastUsedIndex + common.pluginInfo.engineInfo.gapLimit
      nextAddressIndex = common.dataLayer.numAddressesByFormatPath(changePath)
    }

    // Add all the addresses to the subscribe cache for registering subscriptions later
    addToAddressSubscribeCache(
      common.taskCache,
      addressesToSubscribe,
      changePath
    )
  }
}

const addToAddressSubscribeCache = (
  taskCache: TaskCache,
  addresses: Set<string>,
  path: ChangePath
): void => {
  addresses.forEach(address => {
    taskCache.addressSubscribeCache[address] = {
      path,
      processing: false
    }
  })
}

const addToAddressForTransactionsCache = async (
  common: CommonParams,
  args: {
    address: string
    changePath: ChangePath
    blockHeight: number
    addressForTransactionsCache: AddressForTransactionsCache
  }
): Promise<void> => {
  const { address, changePath, addressForTransactionsCache } = args
  let { blockHeight } = args
  // Fetch the blockHeight for the address from the database
  const scriptPubkey = common.walletTools.addressToScriptPubkey(address)

  if (blockHeight === 0) {
    const { lastQueriedBlockHeight = 0 } =
      (await common.dataLayer.fetchAddress(scriptPubkey)) ?? {}
    blockHeight = lastQueriedBlockHeight
  }

  addressForTransactionsCache[address] = {
    processing: false,
    path: changePath,
    page: 1, // Page starts on 1
    blockHeight
  }
}

/**
 * Some currencies require an additional blockbook payload 'getTransactionSpecific' in order
 * to provide all relevant transaction data. Since this is currency-specific, we can limit
 * the usage to currencies that require it.
 **/
const needsTxSpecific = (common: CommonParams): boolean => {
  return common.pluginInfo.engineInfo.txSpecificHandling != null
}

/**
 * The pickNextTask generator is responsible for selecting the next WsTask
 * to be done by the network layer. It will yield WsTasks or booleans for early
 * exit, and it will return a boolean when it's done.
 */
type PickNextTaskGenerator = AsyncGenerator<
  boolean | WsTask<unknown>,
  boolean,
  // Expect only these responses from yielding:
  AddressUtxosResponse & AddressResponse & TransactionResponse
>

export async function* pickNextTask(
  common: CommonParams,
  serverUri: string
): PickNextTaskGenerator {
  const {
    addressForTransactionsCache,
    addressForUtxosCache,
    addressSubscribeCache,
    blockbookUtxoCache,
    dataLayerUtxoCache,
    transactionSpecificUpdateCache,
    transactionUpdateCache
  } = common.taskCache

  const serverState = common.serverStates.getServerState(serverUri)
  if (serverState == null) return false

  // Re-query the addresses whose history came from Electrum, now that a
  // Blockbook server can answer with their transactions:
  const { electrumHistoryAddresses } = common
  if (!isElectrumUri(serverUri) && electrumHistoryAddresses.size > 0) {
    const reopened = common.reopenAddresses(electrumHistoryAddresses)
    electrumHistoryAddresses.clear()
    common.log(
      `${sanitizeServerUri(serverUri)} re-queued ${reopened} addresses ` +
        'Electrum answered'
    )
  }

  // subscribe all servers to new blocks
  if (serverState.blockSubscriptionStatus === 'unsubscribed') {
    common.serverStates.watchBlocks(serverUri)
    return true
  }

  // Loop processed utxos, these are just database ops, triggers setLookAhead
  if (Object.keys(dataLayerUtxoCache).length > 0) {
    for (const [scriptPubkey, cacheItem] of Object.entries(
      dataLayerUtxoCache
    )) {
      // Only process when all utxos for a specific address have been gathered
      if (!cacheItem.processing && cacheItem.full) {
        cacheItem.processing = true
        try {
          const isSaved = await withLock(common.utxoLock, async () => {
            // The server may not have known of a send saved since it was asked:
            if (common.sendLog.hasNewCoins(scriptPubkey, cacheItem.askedAt)) {
              return false
            }
            await processDataLayerUtxos(common, {
              scriptPubkey,
              utxos: cacheItem.utxos
            })
            return true
          })
          if (!isSaved) {
            // A newer answer can have come while this waited for the lock:
            if (dataLayerUtxoCache[scriptPubkey] === cacheItem) {
              removeItem(dataLayerUtxoCache, scriptPubkey)
              addressForUtxosCache[cacheItem.address] = {
                processing: false,
                path: cacheItem.path
              }
            }
            continue
          }
          // Only an answer is progress. A send can be saved with no sync under
          // way. This follows the lookahead, as in processAddressForTransactions:
          await common.updateProgressRatio(scriptPubkey, 'utxos')
        } catch (error: unknown) {
          common.reportFailure(
            "Processor: cannot save an address's UTXOs",
            error
          )
          common.onSaveError?.(error)
          // Try again later, rather than on every pick while the disk fails:
          addPendingTimeout(
            common,
            () => {
              cacheItem.processing = false
            },
            10000
          )
          return false
        }
        // A newer answer can arrive during the save, and still needs its own:
        if (dataLayerUtxoCache[scriptPubkey] === cacheItem) {
          removeItem(dataLayerUtxoCache, scriptPubkey)
        }
        return true
      }
    }
  }

  // Loop unparsed utxos, some require a network call to get the full tx data
  for (const [utxoId, cacheItem] of Object.entries(blockbookUtxoCache)) {
    const utxo = cacheItem.blockbookUtxo
    if (!isCurrentAnswer(dataLayerUtxoCache, cacheItem)) {
      // The server has answered for this address again since. The new answer
      // can hold the same coin, which stays:
      if (blockbookUtxoCache[utxoId] === cacheItem) {
        removeItem(blockbookUtxoCache, utxoId)
      }
      continue
    }
    if (!cacheItem.processing) {
      // check if we need to fetch additional network content for legacy purpose type
      const purposeType = pathToPurposeType(
        cacheItem.path,
        common.pluginInfo.engineInfo.scriptTemplates
      )
      if (
        purposeType === BIP43PurposeTypeEnum.Airbitz ||
        purposeType === BIP43PurposeTypeEnum.Legacy ||
        purposeType === BIP43PurposeTypeEnum.ReplayProtection
      ) {
        // if we do need to make a network call, check with the serverState
        if (!common.serverStates.serverCanGetTx(serverUri, utxo.txid))
          return false
      }
      cacheItem.processing = true
      removeItem(blockbookUtxoCache, utxoId)
      yield* processBlockbookUtxo(common, {
        serverUri,
        cacheItem
      })
    }
  }

  // Loop to process addresses to utxos
  for (const [address, cacheItem] of Object.entries(addressForUtxosCache)) {
    // Check if we need to fetch address UTXOs
    if (
      !cacheItem.processing &&
      common.serverStates.serverCanGetAddress(serverUri, address)
    ) {
      cacheItem.processing = true

      removeItem(addressForUtxosCache, address)

      // Fetch and process address for UTXOs
      yield* processAddressForUtxos(common, {
        address,
        cacheItem,
        serverState,
        serverUri
      })
    }
  }

  // Check if there are any addresses pending to be subscribed
  if (Object.keys(addressSubscribeCache).length > 0) {
    // These are addresses to which the server has not subscribed
    const newAddresses: string[] = []
    const blockHeight = common.serverStates.getBlockHeight(serverUri)

    // Loop each address in the cache
    for (const [address, cacheItem] of Object.entries(addressSubscribeCache)) {
      const isAddressNewlySubscribed = !common.serverStates.serverIsAwareOfAddress(
        serverUri,
        address
      )

      // Add address in the cache to the set of addresses to watch
      if (isAddressNewlySubscribed) {
        newAddresses.push(address)
      }

      // Add to the addressForTransactionsCache if they're not yet added:
      // Only process newly watched addresses
      if (cacheItem.processing) continue

      // Add the newly watched addresses to the UTXO cache
      if (isAddressNewlySubscribed) {
        addressForUtxosCache[address] = {
          processing: false,
          path: cacheItem.path
        }
      }

      try {
        await addToAddressForTransactionsCache(common, {
          address,
          changePath: cacheItem.path,
          blockHeight,
          addressForTransactionsCache
        })
      } catch (error: unknown) {
        common.reportFailure('Processor: cannot read an address', error)
        common.onSaveError?.(error)
        // The address stays queued, so the next pick tries it again:
        return false
      }
      cacheItem.processing = true
    }

    // Subscribe to any new addresses
    if (newAddresses.length > 0) {
      common.serverStates.watchAddresses(serverUri, newAddresses)
      return true
    }
  }

  // filled when transactions potentially changed (e.g. through new block notification)
  if (Object.keys(transactionSpecificUpdateCache).length > 0) {
    let hasProcessedAtLeastOnce = false
    for (const [txId, cacheItem] of Object.entries(
      transactionSpecificUpdateCache
    )) {
      if (
        !cacheItem.processing &&
        common.serverStates.serverCanGetTx(serverUri, txId)
      ) {
        hasProcessedAtLeastOnce = true
        cacheItem.processing = true
        removeItem(transactionSpecificUpdateCache, txId)
        yield* processTransactionsSpecificUpdate(common, {
          serverState,
          serverUri,
          txId
        })
      }
    }
    // This condition prevents infinite loops
    if (hasProcessedAtLeastOnce) return true
  }

  // filled when transactions potentially changed (e.g. through new block notification)
  if (Object.keys(transactionUpdateCache).length > 0) {
    let hasProcessedAtLeastOnce = false
    for (const [txId, cacheItem] of Object.entries(transactionUpdateCache)) {
      if (
        !cacheItem.processing &&
        common.serverStates.serverCanGetTx(serverUri, txId)
      ) {
        hasProcessedAtLeastOnce = true
        cacheItem.processing = true
        removeItem(transactionUpdateCache, txId)
        yield* processCheckTransactionConfirmation(common, {
          isDropped: cacheItem.isDropped,
          serverState,
          serverUri,
          txId
        })
      }
    }
    // This condition prevents infinite loops
    if (hasProcessedAtLeastOnce) return true
  }

  // loop to get and process transaction history of single addresses, triggers setLookAhead
  for (const [address, cacheItem] of Object.entries(
    addressForTransactionsCache
  )) {
    if (
      !cacheItem.processing &&
      common.serverStates.serverCanGetAddressHistory(serverUri, address)
    ) {
      cacheItem.processing = true

      removeItem(addressForTransactionsCache, address)

      // Fetch and process address UTXOs
      yield* processAddressForTransactions(common, {
        address,
        cacheItem,
        serverState,
        serverUri
      })
    }
  }

  // Nothing to do
  return false
}

/**
 * Process a transaction specific update from the TransactionSpecificUpdateCache
 * by querying the network for the transaction data using the specific handling
 * query and processing the data into the DataLayer.
 */
async function* processTransactionsSpecificUpdate(
  common: CommonParams,
  args: {
    serverState: ServerState
    serverUri: string
    txId: string
  }
): WsTaskAsyncGenerator<unknown> {
  const { serverState, serverUri, txId } = args
  const requeue = (): void => {
    common.taskCache.transactionSpecificUpdateCache[txId] = {
      processing: false
    }
  }
  let isAnswered = false
  try {
    const txResponse: unknown = yield* common.serverStates.transactionSpecialQueryTask(
      serverUri,
      txId
    )
    isAnswered = true
    // Another save must not come in between, or this would undo it:
    const processedTx = await withLock(common.txLock, async () => {
      // Grab tx to update it
      const txs = await common.dataLayer.fetchTransactions({ txId })
      let tx = txs[0]
      if (tx == null) return

      if (common.pluginInfo.engineInfo.txSpecificHandling != null) {
        // Do coin-specific things to it
        tx = common.pluginInfo.engineInfo.txSpecificHandling(tx, txResponse)
      }

      // Process and save new tx
      return await common.dataLayer.saveTransaction({ tx })
    })
    if (processedTx == null) return true

    const edgeTx = await toEdgeTransaction({
      dataLayer: common.dataLayer,
      pluginInfo: common.pluginInfo,
      tx: processedTx,
      walletId: common.walletInfo.id,
      walletTools: common.walletTools
    })
    common.emitter.emit(EngineEvent.TRANSACTIONS, [
      { isNew: false, transaction: edgeTx }
    ])

    // Add the txid to the server cache
    serverState.txids.add(txId)

    return true
  } catch (error: unknown) {
    retryTask(common, {
      error,
      isAnswered,
      message: 'Processor: cannot update a transaction',
      requeue
    })
    return false
  }
}

/**
 * Makes a dropped transaction pending again, now that a server has it. One with
 * a rival stays dropped, since either can confirm, and so does one dropped
 * since the server was asked.
 */
const restoreDroppedTx = async (
  common: CommonParams,
  args: { askedAt: number; chainHeight: number; tx: TransactionData }
): Promise<void> => {
  const { askedAt, chainHeight, tx } = args
  const { dataLayer, sendLog } = common
  const scriptPubkeys = listScriptPubkeys([tx])

  const isRestored = await withLock(common.utxoLock, async () => {
    const utxos = await withLock(common.txLock, async () => {
      const [storedTx] = await dataLayer.fetchTransactions({ txId: tx.txid })
      if (storedTx?.blockHeight !== -1) return
      if (sendLog.hasDropped(tx.txid, askedAt)) return
      if (await hasLiveRival(dataLayer, tx, chainHeight)) return

      const utxos = await getOwnUtxosFromTx(
        common.pluginInfo.engineInfo,
        dataLayer,
        tx
      )
      await dataLayer.saveTransactionWithUtxos({ tx, utxos })
      sendLog.add({ droppedTxids: [], scriptPubkeys })
      return utxos
    })
    if (utxos == null) return false
    await updateChangedAddresses(common, utxos)
    return true
  })
  if (!isRestored) return
  await reportTxs(common, [tx.txid])
  // Its own coins can be marked as spent, from when it was dropped:
  await queryUtxos(common, scriptPubkeys)
}

/**
 * Processes an item from transactionUpdateCache by querying
 * the network for the transaction data and processing it into the DataLayer.
 * It updates the transaction and all of the transaction's UTXO with the
 * blockHeight received from the network.
 */
async function* processCheckTransactionConfirmation(
  common: CommonParams,
  args: {
    isDropped?: boolean
    serverState: ServerState
    serverUri: string
    txId: string
  }
): WsTaskAsyncGenerator<TransactionResponse> {
  const { isDropped = false, serverState, serverUri, txId } = args
  let isAnswered = false

  try {
    const askedAt = common.sendLog.now()
    const txResponse: TransactionResponse = yield* common.serverStates.transactionQueryTask(
      serverUri,
      txId,
      isDropped
    )
    isAnswered = true
    // If it is still not confirmed, only a dropped one can change:
    if (txResponse.blockHeight < 1 && !isDropped) return false
    // Create new tx from raw tx
    const tx = processTransactionResponse(common, { txResponse })
    if (tx.blockHeight < 1) {
      const chainHeight = serverState.blockHeight
      await restoreDroppedTx(common, { askedAt, chainHeight, tx })
      return false
    }
    // Remove the coins the transaction spends, move the coins it creates to its
    // height, and store it, all before a send can change any of them:
    const { drops, processedTx } = await withLock(common.utxoLock, async () => {
      const out = await withLock(common.txLock, async () => {
        // This goes first: until the transaction itself is stored, the next
        // block repeats all of it.
        const drops = await dropConflictingTxs(common, [tx])

        const utxos = await common.dataLayer.fetchUtxos({
          utxoIds: tx.outputs.map(output => `${tx.txid}_${output.n}`)
        })
        const save: UtxoData[] = []
        for (const utxo of utxos) {
          if (utxo != null) save.push({ ...utxo, blockHeight: tx.blockHeight })
        }
        await common.dataLayer.updateUtxos({
          remove: tx.inputs.map(input => `${input.txId}_${input.outputIndex}`),
          save
        })
        common.sendLog.add({
          droppedTxids: [],
          scriptPubkeys: listScriptPubkeys([tx])
        })
        // Process and save new tx
        const processedTx = await common.dataLayer.saveTransaction({ tx })
        return { drops, processedTx }
      })
      await updateChangedAddresses(common, out.drops.utxos)
      return out
    })
    await reportDroppedTxs(common, drops)
    // Its own coins were marked as spent when it was dropped:
    if (isDropped) await queryUtxos(common, listScriptPubkeys([tx]))

    const edgeTx = await toEdgeTransaction({
      dataLayer: common.dataLayer,
      pluginInfo: common.pluginInfo,
      tx: processedTx,
      walletId: common.walletInfo.id,
      walletTools: common.walletTools
    })
    common.emitter.emit(EngineEvent.TRANSACTIONS, [
      { isNew: false, transaction: edgeTx }
    ])

    if (needsTxSpecific(common)) {
      // Add task to grab transactionSpecific payload
      common.taskCache.transactionSpecificUpdateCache[txId] = {
        processing: false
      }
    }

    // Add the txid to the server cache
    serverState.txids.add(txId)

    return true
  } catch (error: unknown) {
    if (isDropped && !isAnswered) return false
    common.reportFailure('Processor: cannot confirm a transaction', error)
    // Delay putting the transaction back into the cache to avoid thrashing
    // on dropped transactions. 10 seconds is a reasonable compromise between
    // thrashing and not waiting too long.
    addPendingTimeout(
      common,
      () => {
        common.taskCache.transactionUpdateCache[txId] = {
          isDropped,
          processing: false
        }
      },
      10000
    )
    return false
  }
}

/**
 * Processes an address for transactions by querying the network for the
 * transaction data.
 */
export async function* processAddressForTransactions(
  common: CommonParams,
  args: {
    address: string
    cacheItem: AddressForTransactionsCache[string]
    serverState: ServerState
    serverUri: string
  }
): WsTaskAsyncGenerator<AddressResponse> {
  const { address, cacheItem, serverState, serverUri } = args
  const { page = 1, blockHeight } = cacheItem
  const addressForTransactionsCache =
    common.taskCache.addressForTransactionsCache

  const scriptPubkey = common.walletTools.addressToScriptPubkey(address)

  let isAsking = false
  try {
    const addressData = await common.dataLayer.fetchAddress(scriptPubkey)
    if (addressData == null) {
      throw new Error('could not find an address of the wallet')
    }

    // The address was queued with the height of whichever server subscribed
    // it, but any server can answer the query. Never record more than the
    // answering server has indexed, so a lagging server cannot move
    // lastQueriedBlockHeight past blocks it never saw. A height of 0 means this
    // server has not reported one yet, so nothing it answers can be trusted to
    // move the cursor; the next query covers the range again. Electrum answers
    // carry no transactions, so they never move it either:
    const queriedHeight =
      serverState.blockHeight > 0 && !isElectrumUri(serverUri)
        ? Math.min(blockHeight, serverState.blockHeight)
        : addressData.lastQueriedBlockHeight

    isAsking = true
    const askedAt = common.sendLog.now()
    const addressResponse = yield* common.serverStates.addressQueryTask(
      serverUri,
      address,
      {
        lastQueriedBlockHeight: addressData.lastQueriedBlockHeight,
        page
      }
    )
    isAsking = false
    const {
      transactions = [],
      txs,
      unconfirmedTxs,
      totalPages
    } = addressResponse

    // If address is used and previously not marked as used, mark as used.
    const used = txs > 0 || unconfirmedTxs > 0
    if (!addressData.used && used && page === 1) {
      addressData.used = true
    }

    const seenTxCheckpoint = common.seenTxCheckpoint()
    const seenTxBlockHeight =
      seenTxCheckpoint != null ? parseInt(seenTxCheckpoint) : undefined

    // Process and save the address's transactions
    const confirmedTxs: TransactionData[] = []
    for (const txResponse of transactions) {
      const tx = processTransactionResponse(common, { txResponse })
      if (tx.blockHeight > 0) confirmedTxs.push(tx)

      // Two addresses of one transaction can be answered at the same time, and
      // only one of them may find it missing:
      const saved = await withLock(common.txLock, async () => {
        const [existingTx] = await common.dataLayer.fetchTransactions({
          txId: txResponse.txid
        })

        // The server may not have known of a replacement saved since it was
        // asked. A later answer that lists the transaction brings it back:
        if (
          tx.blockHeight === 0 &&
          existingTx?.blockHeight === -1 &&
          common.sendLog.hasDropped(tx.txid, askedAt)
        ) {
          return undefined
        }

        // An unconfirmed transaction that spends from this wallet, seen for the
        // first time, is dropped when its signatures are shown not to be the
        // wallet's own. One the verifier cannot judge (no hex, an unsupported
        // coin or script) is stored as before, so this keeps unverified spends
        // out of the transaction list where it can, but is not a guarantee:
        // `accelerate()` verifies again and refuses anything short of valid.
        // Confirmed transactions are left to the chain, and a transaction
        // already in the DataLayer keeps its first-seen data either way.
        if (tx.blockHeight === 0 && existingTx == null) {
          const verification = await verifyOwnInputSignatures({
            dataLayer: common.dataLayer,
            pluginInfo: common.pluginInfo,
            walletTools: common.walletTools,
            tx
          }).catch((error: unknown) => {
            // A verifier fault must not stall the address sync:
            common.log.warn(`Cannot verify ${tx.txid}: ${String(error)}`)
            return { status: 'unsupported', reason: String(error) } as const
          })
          if (verification.status === 'invalid') {
            common.log.warn(
              `Ignoring unconfirmed transaction ${tx.txid} from ` +
                `${sanitizeServerUri(serverUri)}: ${verification.reason}`
            )
            return undefined
          }
        }

        const processedTx = await common.dataLayer.saveTransaction({
          tx,
          scriptPubkeys: [scriptPubkey]
        })
        return { isUnseen: existingTx == null, processedTx }
      })
      if (saved == null) continue
      const { isUnseen, processedTx } = saved

      const edgeTx = await toEdgeTransaction({
        dataLayer: common.dataLayer,
        pluginInfo: common.pluginInfo,
        tx: processedTx,
        walletId: common.walletInfo.id,
        walletTools: common.walletTools
      })

      // Keep track of transactions which are determined to be unseen:
      const isNew =
        seenTxBlockHeight != null &&
        // Unseen in the DataLayer
        isUnseen &&
        // The tx unconfirmed or confirmed after/at the last seenTxCheckpoint
        (tx.blockHeight === 0 || tx.blockHeight > seenTxBlockHeight)

      common.emitter.emit(EngineEvent.TRANSACTIONS, [
        { isNew, transaction: edgeTx }
      ])

      if (edgeTx.blockHeight > common.maxSeenTxBlockHeight) {
        common.maxSeenTxBlockHeight = edgeTx.blockHeight
      }

      if (needsTxSpecific(common)) {
        // Add task to grab transactionSpecific payload
        common.taskCache.transactionSpecificUpdateCache[tx.txid] = {
          processing: false
        }
      }
    }

    // Once for the whole page, since a first sync has many. If this fails, the
    // page is asked for again:
    if (confirmedTxs.length > 0) {
      const drops = await withLock(common.utxoLock, async () => {
        const out = await withLock(
          common.txLock,
          async () => await dropConflictingTxs(common, confirmedTxs)
        )
        await updateChangedAddresses(common, out.utxos)
        return out
      })
      await reportDroppedTxs(common, drops)
    }

    // Make sure to update the seenTxCheckpoint after processing the transactions
    common.updateSeenTxCheckpoint()

    // Halt on finishing the processing of address transaction until
    // we have progressed through all of the blockbook pages
    if (page < totalPages) {
      // Add the address back to the cache, incrementing the page
      addressForTransactionsCache[address] = {
        ...cacheItem,
        processing: false,
        page: page + 1,
        blockHeight: queriedHeight
      }
      return true
    }

    // Update the lastQueriedBlockHeight for the address. Without a balance the
    // save keeps the stored one, which can have changed during the query.
    await common.dataLayer.saveAddress({
      ...addressData,
      balance: undefined,
      lastQueriedBlockHeight: queriedHeight
    })

    // Electrum saved no transactions, so a Blockbook server queries this
    // address again once one is picking tasks:
    if (isElectrumUri(serverUri)) common.electrumHistoryAddresses.add(address)

    // Extend the lookahead before counting progress, so any addresses it adds
    // are in the total before this address's flag can bring the ratio to 1:
    await setLookAhead(common)

    // Update the progress now that the transactions for an address have processed
    await common.updateProgressRatio(scriptPubkey, 'txs')

    // Add the address to the server cache
    serverState.addresses.add(address)

    return true
  } catch (error: unknown) {
    retryTask(common, {
      error,
      isAnswered: !isAsking,
      message: "Processor: cannot process an address's transactions",
      requeue: () => {
        // A dropped server or a new transaction can have queued it already:
        if (addressForTransactionsCache[address] != null) return
        addressForTransactionsCache[address] = {
          ...cacheItem,
          processing: false
        }
      }
    })
    return false
  }
}

/**
 * Processes a blockbook transaction response object (a blockbook transaction).
 * It will simply convert the blockbook transaction into a TransactionData
 * object to be saved in the DataLayer
 */
const processTransactionResponse = (
  common: CommonParams,
  args: { txResponse: TransactionResponse }
): TransactionData => {
  const { txResponse } = args

  let outputTotalValue = '0'
  const outputs: TransactionData['outputs'] = txResponse.vout.map(vout => {
    const scriptPubkey =
      vout.hex ??
      asMaybe(
        raw => validScriptPubkeyFromAddress(raw),
        'unknown'
      )({
        address: vout.addresses[0],
        coin: common.pluginInfo.coinInfo.name
      })
    outputTotalValue = add(outputTotalValue, vout.value)
    return {
      n: vout.n,
      scriptPubkey,
      amount: vout.value
    }
  })

  const inputs: TransactionData['inputs'] = txResponse.vin.map(vin => {
    // Handle coinbase input
    if (vin.coinbase != null) {
      return {
        amount: outputTotalValue,
        n: 0,
        // UINT32_MAX value, as a coinbase has no previous outpoint
        outputIndex: 0xffffffff,
        scriptPubkey: '', // Maybe there's a bogus scriptPubkey we can use here?
        sequence: vin.sequence,
        txId: '0000000000000000000000000000000000000000000000000000000000000000'
      }
    }

    let scriptPubkey: string = 'unknown'
    try {
      // Note: Blockbook has empirically not sent a hex value as the
      // scriptPubkey for vins. If we discover this to be changed for some
      // cases, we may want to use the `hex` field as an optimization.
      scriptPubkey = validScriptPubkeyFromAddress({
        address: vin.addresses[0],
        coin: common.pluginInfo.coinInfo.name
      })
    } catch (error: unknown) {
      // The error names the address, so it stays out of the log too:
      common.log.warn(
        `Processor: cannot get the script of input ${vin.n} of ${txResponse.txid}`
      )
    }

    // Some inputs may not have a txid in addition to coinbase inputs, such as
    // private transaction inputs from privacy chains (e.g. SparkSpend inputs in FIRO).
    // Warning: Because the engine doesn't support private transactions, or any
    // transaction outputs that wouldn't have a txid as their input in the spend transaction,
    // we can safely assume an all-zero txid for these inputs.
    // If we're to ever support private transaction spends, then this wouldn't
    // be safe to assume as "our own input" because it wouldn't remove the UTXO
    // from the DataLayer properly.
    const txId =
      vin.txid ??
      '0000000000000000000000000000000000000000000000000000000000000000'

    return {
      txId,
      outputIndex: vin.vout,
      n: vin.n,
      scriptPubkey,
      sequence: vin.sequence,
      amount: vin.value
    }
  })

  return {
    txid: txResponse.txid,
    hex: txResponse.hex,
    // Blockbook can return a blockHeight of -1 when the tx is pending in the mempool
    blockHeight: txResponse.blockHeight > 0 ? txResponse.blockHeight : 0,
    date: txResponse.blockTime,
    fees: txResponse.fees,
    inputs,
    outputs,
    ourIns: [],
    ourOuts: [],
    ourAmount: '0'
  }
}

/**
 * Process a given address for UTXO data by querying the network for UTXO data
 * and processing it into the `blockbookUtxoCache` to later be processed by
 * `processBlockbookUtxo`.
 */
async function* processAddressForUtxos(
  common: CommonParams,
  args: {
    address: string
    cacheItem: AddressForUtxosCache[string]
    serverState: ServerState
    serverUri: string
  }
): WsTaskAsyncGenerator<AddressUtxosResponse> {
  const { address, cacheItem, serverState, serverUri } = args
  const {
    addressForUtxosCache,
    blockbookUtxoCache,
    dataLayerUtxoCache
  } = common.taskCache
  let isAnswered = false
  try {
    const askedAt = common.sendLog.now()
    const utxos: AddressUtxosResponse = yield* common.serverStates.utxoListQueryTask(
      serverUri,
      address
    )
    isAnswered = true
    const scriptPubkey = common.walletTools.addressToScriptPubkey(address)
    const addressData = await common.dataLayer.fetchAddress(scriptPubkey)
    if (addressData == null || addressData.path == null) {
      return true
    }

    // Replaces any earlier answer, so a coin spent since is not saved again:
    const answer: DataLayerUtxoCacheItem = {
      processing: false,
      full: utxos.length === 0,
      address,
      askedAt,
      path: cacheItem.path,
      requiredCount: utxos.length,
      utxos: []
    }
    dataLayerUtxoCache[scriptPubkey] = answer
    if (utxos.length === 0) return true

    for (const utxo of utxos) {
      const utxoId = `${utxo.txid}_${utxo.vout}`
      blockbookUtxoCache[utxoId] = {
        blockbookUtxo: utxo,
        processing: false,
        answer,
        path: cacheItem.path,
        // TypeScript yells otherwise
        address: { ...addressData, path: addressData.path }
      }
    }

    serverState.addresses.add(address)

    return true
  } catch (error: unknown) {
    retryTask(common, {
      error,
      isAnswered,
      message: "Processor: cannot process an address's UTXOs",
      requeue: () => {
        addressForUtxosCache[address] = { ...cacheItem, processing: false }
      }
    })
    return false
  }
}

/**
 * Processes UtxoData from the DataLayerUtxoCache by saving/removing UTXOs
 * to/from the DataLayer and updating the address balance. The caller holds the
 * UTXO lock.
 */
const processDataLayerUtxos = async (
  common: CommonParams,
  args: {
    scriptPubkey: string
    utxos: UtxoData[]
  }
): Promise<void> => {
  const { utxos, scriptPubkey } = args

  const updatedUtxos: { [utxoId: string]: UtxoData } = Object.fromEntries(
    [...utxos].map(utxo => [utxo.id, utxo])
  )
  const utxoIdsToRemove: string[] = []
  const currentUtxos = await common.dataLayer.fetchUtxos({ scriptPubkey })

  //
  // Modify existing UTXO set
  //

  for (const utxo of currentUtxos) {
    if (utxo == null)
      throw new Error(
        'Unexpected undefined utxo when processing unspent transactions'
      )
    // If the UTXO isn't present in the update UTXO set, then it is spent or dropped.
    // Remove it from the database if so
    if (updatedUtxos[utxo.id] == null) {
      utxoIdsToRemove.push(utxo.id)
    }
  }

  //
  // Save updated UTXO set
  //

  let newBalance = '0'
  for (const utxo of Object.values(updatedUtxos)) {
    if (!utxo.spent) {
      // Accumulate over the new address balance
      newBalance = add(utxo.value, newBalance)
    }
  }

  // One write, so no crash can remove the spent coins without saving the coins
  // that replace them:
  await common.dataLayer.updateUtxos({
    remove: utxoIdsToRemove,
    save: Object.values(updatedUtxos)
  })

  //
  // Balance update
  //

  // The address row holds the balance last reported. The stored UTXOs cannot
  // stand in for it: a send saves its coins before it gets here, so they
  // already add up to the new balance.
  const address = await common.dataLayer.fetchAddress(scriptPubkey)
  const oldBalance =
    address?.balance == null || address.balance === '' ? '0' : address.balance

  // Address balance and emit address balance change event
  if (newBalance !== oldBalance) {
    // Without the address or the amounts, since users send their logs:
    common.log('Processor: the balance of an address changed')
    common.emitter.emit(
      EngineEvent.ADDRESS_BALANCE_CHANGED,
      common.pluginInfo.currencyInfo.currencyCode,
      [
        {
          scriptPubkey,
          balance: newBalance
        }
      ]
    )

    // Update balances for address that have this scriptPubkey
    if (address == null) {
      throw new Error('address not found when processing UTXO transactions')
    }

    await common.dataLayer.saveAddress({
      ...address,
      balance: newBalance,
      used: true
    })
  }

  await setLookAhead(common)
}

/**
 * Process a blockbook UTXO from the cache by querying the network for
 * the UTXO's transaction data to get its script for legacy addresses.
 * After the network fetching, the UTXO is processed into a UtxoData object
 * to be later processed into the DataLayer.
 */
async function* processBlockbookUtxo(
  common: CommonParams,
  args: {
    serverUri: string
    cacheItem: BlockbookUtxoCache[string]
  }
): WsTaskAsyncGenerator<TransactionResponse> {
  const { serverUri, cacheItem } = args
  const { blockbookUtxoCache, dataLayerUtxoCache } = common.taskCache
  const { answer } = cacheItem
  const purposeType = pathToPurposeType(
    cacheItem.path,
    common.pluginInfo.engineInfo.scriptTemplates
  )
  const scriptType: ScriptTypeEnum = getScriptTypeFromPurposeType(purposeType)
  let script: string
  let redeemScript: string | undefined

  // Function to call once we are finished
  const done = (): void => {
    const utxoData: UtxoData = {
      id: `${cacheItem.blockbookUtxo.txid}_${cacheItem.blockbookUtxo.vout}`,
      txid: cacheItem.blockbookUtxo.txid,
      vout: cacheItem.blockbookUtxo.vout,
      value: cacheItem.blockbookUtxo.value,
      scriptPubkey: cacheItem.address.scriptPubkey,
      script,
      redeemScript,
      scriptType,
      blockHeight: cacheItem.blockbookUtxo.height ?? -1,
      spent: false
    }
    answer.utxos.push(utxoData)
    answer.full = answer.utxos.length >= answer.requiredCount
  }

  switch (purposeType) {
    case BIP43PurposeTypeEnum.Airbitz:
    case BIP43PurposeTypeEnum.Legacy:
    case BIP43PurposeTypeEnum.ReplayProtection:
      redeemScript = cacheItem.address.redeemScript

      // Legacy UTXOs need the previous transaction hex as the script
      // If we do not currently have it, add it to the queue to fetch it
      {
        const { txid, vout } = cacheItem.blockbookUtxo
        let isAsking = false
        try {
          const [tx] = await common.dataLayer.fetchTransactions({ txId: txid })
          if (tx != null) {
            script = tx.hex
          } else {
            isAsking = true
            const txResponse: TransactionResponse = yield* common.serverStates.transactionQueryTask(
              serverUri,
              txid
            )
            isAsking = false
            script = processTransactionResponse(common, { txResponse }).hex
          }
        } catch (error: unknown) {
          retryTask(common, {
            error,
            isAnswered: !isAsking,
            message: 'Processor: cannot process a UTXO',
            requeue: () => {
              // The server can have answered for this address again since:
              if (!isCurrentAnswer(dataLayerUtxoCache, cacheItem)) return
              blockbookUtxoCache[`${txid}_${vout}`] = {
                ...cacheItem,
                processing: false
              }
            }
          })
          return false
        }
      }

      break
    case BIP43PurposeTypeEnum.WrappedSegwit:
      script = cacheItem.address.scriptPubkey
      if (cacheItem.address.redeemScript == null) {
        throw new Error(
          'Address redeem script not defined, but required for p2sh wrapped segwit utxo processing'
        )
      }
      redeemScript = cacheItem.address.redeemScript

      break
    case BIP43PurposeTypeEnum.Segwit:
      script = cacheItem.address.scriptPubkey

      break
  }

  // Since we have everything, call done
  done()

  return true
}

/** Whether a coin belongs to the newest answer for its address. */
const isCurrentAnswer = (
  dataLayerUtxoCache: DataLayerUtxoCache,
  cacheItem: BlockbookUtxoCache[string]
): boolean =>
  dataLayerUtxoCache[cacheItem.address.scriptPubkey] === cacheItem.answer

/**
 * Reports a failed task and queues it again. A server that did not answer
 * leaves the task to the next one at once. A failed read, or an answer that
 * cannot be processed or saved, waits, rather than being fetched again on every pick.
 */
const retryTask = (
  common: CommonParams,
  args: {
    error: unknown
    isAnswered: boolean
    message: string
    requeue: () => void
  }
): void => {
  const { error, isAnswered, message, requeue } = args
  common.reportFailure(message, error)
  if (isAnswered) {
    common.onSaveError?.(error)
    addPendingTimeout(common, requeue, 10000)
  } else {
    requeue()
  }
}

/**
 * This adds a pending timeout to the common.pendingTimeouts set.
 * It will call the callback after the timeout.
 *
 * This utility is a safe way to add pending timeouts for the processor because
 * it will clear the timeout when the processor stops.
 */
const addPendingTimeout = (
  common: CommonParams,
  callback: () => void,
  timeout: number
): void => {
  const timeoutId = setTimeout(() => {
    common.pendingTimeouts.delete(timeoutId)
    callback()
  }, timeout)
  common.pendingTimeouts.add(timeoutId)
}
