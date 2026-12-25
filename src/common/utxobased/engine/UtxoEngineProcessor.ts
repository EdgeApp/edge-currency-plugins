import { add } from 'biggystring'
import { asMaybe } from 'cleaners'
import {
  EdgeFreshAddress,
  EdgeIo,
  EdgeLog,
  EdgeTransaction
} from 'edge-core-js/types'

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
import AwaitLock from './await-lock'
import { CACHE_THROTTLE } from './constants'
import { makeServerStates, ServerState, ServerStates } from './ServerStates'
import { contradictsRecentSends } from './util/recentSends'
import { verifyOwnInputSignatures } from './util/verifyOwnInputSignatures'
import {
  getFormatSupportedBranches,
  getScriptTypeFromPurposeType,
  pathToPurposeType,
  validScriptPubkeyFromAddress
} from './utils'
import { makeUtxoRefresher, UtxoRefresher } from './UtxoRefresher'
import { UtxoWalletTools } from './UtxoWalletTools'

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

  processUtxos: (utxos: UtxoData[]) => Promise<void>

  /**
   * Asks the servers for every address's UTXOs again and reports the balances,
   * without touching the sync status. Does nothing before the initial sync
   * completes.
   *
   * Also asks for the history of each address with a coin whose transaction is
   * not stored. This resolves without waiting for that, so such a coin may not
   * be spendable yet.
   */
  refresh: () => Promise<void>
}

export interface UtxoEngineProcessorConfig extends EngineConfig {
  dataLayer: DataLayer
  seenTxCheckpoint: (value?: string) => string | undefined
  walletTools: UtxoWalletTools
  walletInfo: SafeWalletInfo
  /**
   * Timing overrides so tests can run refreshes in milliseconds. Production
   * uses the defaults.
   */
  refreshCooldownMs?: number
  refreshDeadlineMs?: number
  wakeUpMs?: number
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
    pluginState,
    pluginInfo,
    refreshCooldownMs,
    refreshDeadlineMs,
    seenTxCheckpoint,
    wakeUpMs,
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

  const serverStates = makeServerStates({
    engineEmitter: emitter,
    initOptions,
    io,
    log,
    pluginInfo,
    pluginState,
    walletInfo,
    wakeUpMs
  })
  const refresher = makeUtxoRefresher({
    addressForUtxosCache: taskCache.addressForUtxosCache,
    addressSubscribeCache: taskCache.addressSubscribeCache,
    addressToScriptPubkey: walletTools.addressToScriptPubkey,
    currencyCode: pluginInfo.currencyInfo.currencyCode,
    dataLayer,
    emitter,
    log,
    cooldownMs: refreshCooldownMs,
    deadlineMs: refreshDeadlineMs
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
    updateProgressRatio,
    updateSeenTxCheckpoint,
    io,
    log,
    maxSeenTxBlockHeight: 0,
    seenTxCheckpoint,
    serverStates,
    walletFormats,
    lock,
    utxoLock: new AwaitLock(),
    refresher
  }

  serverStates.setPickNextTaskCB(serverUri => {
    return pickNextTask(common, serverUri)
  })

  let running = false
  const run = async (): Promise<void> => {
    if (running) return
    running = true

    try {
      await initializeAddressSubscriptions()
      await setLookAhead(common)
    } catch (error: unknown) {
      // Let the next call try again instead of skipping the initialization:
      running = false
      throw error
    }
  }

  emitter.on(
    EngineEvent.BLOCK_HEIGHT_CHANGED,
    async (_uri: string, _blockHeight: number): Promise<void> => {
      // Add all unconfirmed transactions to the cache to check if these
      // transactions have been confirmed:
      const txs = await dataLayer.fetchTransactions({
        blockHeight: 0
      })
      for (const tx of txs) {
        if (tx == null) continue
        taskCache.transactionUpdateCache[tx.txid] = {
          processing: false
        }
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
    log(`${uri} dropped, re-queued ${requeued} addresses`)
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
        }).catch(() => {
          throw new Error('failed to add to transaction cache')
        })
        setLookAhead(common).catch(e => {
          log(e)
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
            (await dataLayer.fetchAddress(path)) ?? (await repairAddress(path))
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
      progressByScriptPubkey.clear()
      processedPercent = 0

      await run()
      serverStates.refillServers()
    },

    async stop(): Promise<void> {
      serverStates.stop()
      refresher.stop()
      clearTaskCache()
      clearPendingTimeouts()
      running = false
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
      await Promise.all(promises)
      await run()
    },

    async broadcastTx(transaction: EdgeTransaction): Promise<string> {
      await serverStates.broadcastTx(transaction)
      return transaction.txid
    },
    refillServers(): void {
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
    async processUtxos(utxos: UtxoData[]) {
      // The caller has just saved a transaction:
      refresher.forgetRecentSends()

      const utxoMap: Map<string, UtxoData[]> = new Map()
      for (const utxo of utxos) {
        const utxoSet = utxoMap.get(utxo.scriptPubkey) ?? []
        utxoMap.set(utxo.scriptPubkey, utxoSet)
        utxoSet.push(utxo)
      }

      // Process UTXO sets for each scriptPubkey in map
      for (const [scriptPubkey, utxos] of utxoMap.entries()) {
        await processDataLayerUtxos(common, {
          scriptPubkey,
          utxos,
          source: 'wallet'
        })
      }
    },

    async refresh() {
      if (!running || processedPercent < 1) return
      await refresher.refresh()
    }
  }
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
  updateProgressRatio: (
    scriptPubkey: string,
    process: AddressProcess
  ) => Promise<void>
  updateSeenTxCheckpoint: () => void
  io: EdgeIo
  log: EdgeLog
  maxSeenTxBlockHeight: number
  seenTxCheckpoint: (value?: string) => string | undefined
  serverStates: ServerStates
  walletFormats: CurrencyFormat[]
  lock: AwaitLock
  /** Held while an address's stored UTXOs are read and replaced */
  utxoLock: AwaitLock
  refresher: UtxoRefresher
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
export interface AddressForUtxosCache {
  [key: string]: {
    processing: boolean
    path: ChangePath
    /** Set if only a refresh wants this query */
    refreshId?: number
    /** The servers that failed a refresh's query. Others go first. */
    failedServers?: string[]
  }
}
/** The two per-address jobs that make up the sync progress ratio. */
type AddressProcess = 'txs' | 'utxos'

export interface AddressSubscribeCache {
  [key: string]: { processing: boolean; path: ChangePath }
}
/** The UTXOs of one reply about one address, gathered until all are parsed. */
interface AddressUtxoSet {
  full: boolean
  requiredCount: number
  utxos: UtxoData[]
  /** The address, if a refresh asked for this reply */
  refreshedAddress?: string
}
interface DataLayerUtxoCache {
  /** By scriptPubkey. A newer reply replaces the set of an older one. */
  [key: string]: AddressUtxoSet
}
interface BlockbookUtxoCache {
  [key: string]: {
    blockbookUtxo: BlockbookAccountUtxo
    processing: boolean
    path: ChangePath
    address: AddressData
    /** The set of the reply that listed this UTXO */
    utxoSet: AddressUtxoSet
  }
}
interface TransactionSpecificUpdateCache {
  [key: string]: { processing: boolean }
}
interface TransactionUpdateCache {
  [key: string]: { processing: boolean }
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
    common.log(`${serverUri} re-queued ${reopened} addresses Electrum answered`)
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
      if (cacheItem.full) {
        // Remove it first, so a reply that arrives meanwhile starts a new one:
        removeItem(dataLayerUtxoCache, scriptPubkey)
        await processDataLayerUtxos(common, {
          scriptPubkey,
          utxos: cacheItem.utxos,
          source: 'server',
          refreshedAddress: cacheItem.refreshedAddress
        })
        return true
      }
    }
  }

  // Loop unparsed utxos, some require a network call to get the full tx data
  for (const [utxoId, cacheItem] of Object.entries(blockbookUtxoCache)) {
    const utxo = cacheItem.blockbookUtxo
    // This loop pauses for replies, so the entry may be replaced by then:
    if (!cacheItem.processing && blockbookUtxoCache[utxoId] === cacheItem) {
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
          return hasFullUtxoSet(dataLayerUtxoCache)
      }
      cacheItem.processing = true
      removeItem(blockbookUtxoCache, utxoId)
      yield* processBlockbookUtxo(common, {
        serverUri,
        cacheItem
      })
    }
  }

  // Stop here if that completed an address, so the socket picks again and
  // processes it. Otherwise it could wait for the socket's timer:
  if (hasFullUtxoSet(dataLayerUtxoCache)) return true

  // Loop to process addresses to utxos
  for (const [address, cacheItem] of Object.entries(addressForUtxosCache)) {
    // Check if we need to fetch address UTXOs. This loop pauses for each
    // reply, and the entry may be gone from the queue by then:
    if (
      !cacheItem.processing &&
      addressForUtxosCache[address] === cacheItem &&
      common.serverStates.serverCanGetAddress(serverUri, address)
    ) {
      // A server that fails quickly would otherwise use up all the attempts
      // while another one could still answer:
      const { failedServers } = cacheItem
      if (
        failedServers?.includes(serverUri) === true &&
        common.serverStates.canAskOtherServer(address, failedServers)
      ) {
        continue
      }

      cacheItem.processing = true

      removeItem(addressForUtxosCache, address)

      // Fetch and process address for UTXOs
      yield* processAddressForUtxos(common, {
        address,
        cacheItem,
        serverState,
        serverUri
      })

      // Stop here, so the socket picks again and processes this reply before
      // it asks about the next address. Otherwise the replies wait for the last
      // query, and a refresh could reach its deadline with nothing to report:
      if (cacheItem.refreshId != null) return true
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

      await addToAddressForTransactionsCache(common, {
        address,
        changePath: cacheItem.path,
        blockHeight,
        addressForTransactionsCache
      })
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
  try {
    const txResponse: unknown = yield* common.serverStates.transactionSpecialQueryTask(
      serverUri,
      txId
    )
    // Grab tx to update it
    const txs = await common.dataLayer.fetchTransactions({ txId })
    let tx = txs[0]
    if (tx == null) return true

    if (common.pluginInfo.engineInfo.txSpecificHandling != null) {
      // Do coin-specific things to it
      tx = common.pluginInfo.engineInfo.txSpecificHandling(tx, txResponse)
    }

    // Process and save new tx
    const processedTx = await common.dataLayer.saveTransaction({
      tx
    })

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
  } catch (err) {
    console.error(err)
    common.log('error while processing transaction specific update:', err)
    common.taskCache.transactionSpecificUpdateCache[txId] = {
      processing: false
    }
    return false
  }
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
    serverState: ServerState
    serverUri: string
    txId: string
  }
): WsTaskAsyncGenerator<TransactionResponse> {
  const { serverState, serverUri, txId } = args

  try {
    const txResponse: TransactionResponse = yield* common.serverStates.transactionQueryTask(
      serverUri,
      txId
    )
    // check if blockbook tx is still not confirmed, if so, don't change anything
    if (txResponse.blockHeight < 1) return false
    // Create new tx from raw tx
    const tx = processTransactionResponse(common, { txResponse })
    await updateConfirmedUtxos(common, tx)
    // Process and save new tx
    const processedTx = await common.dataLayer.saveTransaction({
      tx
    })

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
  } catch (err) {
    console.error(err)
    common.log('error while processing transaction update:', err)
    // Delay putting the transaction back into the cache to avoid thrashing
    // on dropped transactions. 10 seconds is a reasonable compromise between
    // thrashing and not waiting too long.
    addPendingTimeout(
      common,
      () => {
        common.taskCache.transactionUpdateCache[txId] = {
          processing: false
        }
      },
      10000
    )
    return false
  }
}

/**
 * Removes the UTXOs a confirmed transaction spent, and sets the height of the
 * ones it created.
 */
const updateConfirmedUtxos = async (
  common: CommonParams,
  tx: TransactionData
): Promise<void> => {
  // A send being saved can mark one of these UTXOs spent meanwhile:
  await common.utxoLock.acquireAsync()
  try {
    for (const input of tx.inputs) {
      await common.dataLayer.removeUtxos([`${input.txId}_${input.outputIndex}`])
    }
    const utxos = await common.dataLayer.fetchUtxos({
      utxoIds: tx.outputs.map(output => `${tx.txid}_${output.n}`)
    })
    for (const utxo of utxos) {
      if (utxo == null) continue
      utxo.blockHeight = tx.blockHeight
      await common.dataLayer.saveUtxo(utxo)
    }
  } finally {
    common.utxoLock.release()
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
  const addressData = await common.dataLayer.fetchAddress(scriptPubkey)
  if (addressData == null) {
    throw new Error(`could not find address with script pubkey ${scriptPubkey}`)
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

  try {
    const addressResponse = yield* common.serverStates.addressQueryTask(
      serverUri,
      address,
      {
        lastQueriedBlockHeight: addressData.lastQueriedBlockHeight,
        page
      }
    )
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
    for (const txResponse of transactions) {
      const [existingTx] = await common.dataLayer.fetchTransactions({
        txId: txResponse.txid
      })

      const tx = processTransactionResponse(common, { txResponse })

      // An unconfirmed transaction that spends from this wallet, seen for the
      // first time, is dropped when its signatures are shown not to be the
      // wallet's own. One the verifier cannot judge (no hex, an unsupported
      // coin or script) is stored as before, so this keeps unverified spends
      // out of the transaction list where it can, but is not a guarantee:
      // `accelerate()` verifies again and refuses anything short of valid.
      // Confirmed transactions are
      // left to the chain, and a transaction already in the DataLayer keeps
      // its first-seen data either way.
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
            `Ignoring unconfirmed transaction ${tx.txid} from ${serverUri}: ` +
              verification.reason
          )
          continue
        }
      }

      const processedTx = await common.dataLayer.saveTransaction({
        tx,
        scriptPubkeys: [scriptPubkey]
      })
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
        existingTx == null &&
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

    // Update the lastQueriedBlockHeight for the address
    addressData.lastQueriedBlockHeight = queriedHeight

    // Save/update the fully-processed address
    await common.dataLayer.saveAddress(addressData)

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
  } catch (err) {
    // Log the error for debugging purposes without crashing the engine
    // This will cause frozen wallet syncs
    console.error(err)
    common.log('error while processing address for transactions:', err)
    addressForTransactionsCache[address] = { ...cacheItem, processing: false }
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
    } catch (error) {
      common.log.warn(
        `failed to get scriptPubkey from address ${vin.addresses[0]}: `,
        error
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
  try {
    const utxos: AddressUtxosResponse = yield* common.serverStates.utxoListQueryTask(
      serverUri,
      address
    )
    const scriptPubkey = common.walletTools.addressToScriptPubkey(address)
    const addressData = await common.dataLayer.fetchAddress(scriptPubkey)
    if (addressData == null || addressData.path == null) {
      return true
    }

    // Replaces the set of an older reply that is still being gathered. That
    // one's UTXOs must not count towards this one, or outlive it:
    const utxoSet: AddressUtxoSet = {
      full: utxos.length === 0,
      requiredCount: utxos.length,
      utxos: [],
      refreshedAddress: cacheItem.refreshId == null ? undefined : address
    }
    dataLayerUtxoCache[scriptPubkey] = utxoSet
    if (utxos.length === 0) return true

    for (const utxo of utxos) {
      const utxoId = `${utxo.txid}_${utxo.vout}`
      blockbookUtxoCache[utxoId] = {
        blockbookUtxo: utxo,
        processing: false,
        path: cacheItem.path,
        // TypeScript yells otherwise
        address: { ...addressData, path: addressData.path },
        utxoSet
      }
    }

    serverState.addresses.add(address)

    return true
  } catch (err: unknown) {
    console.error(err)
    common.log('error while processing address for UTXOs:', err)
    // A refresh asks again a few times until it is over, and leaves an entry
    // alone that something else has queued meanwhile:
    const isRetryWanted = common.refresher.recordFailure(
      common.walletTools.addressToScriptPubkey(address),
      cacheItem.refreshId
    )
    if (cacheItem.refreshId == null) {
      addressForUtxosCache[address] = { ...cacheItem, processing: false }
    } else if (isRetryWanted && addressForUtxosCache[address] == null) {
      const { failedServers = [] } = cacheItem
      addressForUtxosCache[address] = {
        ...cacheItem,
        processing: false,
        failedServers: [...failedServers, serverUri]
      }
    }
    return false
  }
}

/**
 * Must compare every field of UtxoData, because a UTXO that is the same as its
 * stored row is not saved.
 */
const isSameUtxo = (a: UtxoData, b: UtxoData): boolean =>
  a.id === b.id &&
  a.txid === b.txid &&
  a.vout === b.vout &&
  a.value === b.value &&
  a.scriptPubkey === b.scriptPubkey &&
  a.script === b.script &&
  a.redeemScript === b.redeemScript &&
  a.scriptType === b.scriptType &&
  a.blockHeight === b.blockHeight &&
  a.spent === b.spent

interface ProcessUtxosArgs {
  scriptPubkey: string
  utxos: UtxoData[]
  /**
   * A `server` reports the address's whole UTXO set. The `wallet` reports only
   * the UTXOs that a transaction it saved has changed.
   */
  source: 'server' | 'wallet'
  /** The address, if a refresh asked for this reply */
  refreshedAddress?: string
}

/**
 * Processes UtxoData from the DataLayerUtxoCache by saving/removing UTXOs
 * to/from the DataLayer and updating the address balance.
 */
const processDataLayerUtxos = async (
  common: CommonParams,
  args: ProcessUtxosArgs
): Promise<void> => {
  // A server's reply and a transaction being saved can touch the same address,
  // and neither may work from rows the other is replacing:
  await common.utxoLock.acquireAsync()
  try {
    await updateStoredUtxos(common, args)
  } finally {
    common.utxoLock.release()
  }

  // Extend the lookahead first, as in processAddressForTransactions:
  await setLookAhead(common).catch(err => {
    common.log.error(err)
    throw err
  })

  // Update the progress now that the UTXOs for an address have been processed
  await common.updateProgressRatio(args.scriptPubkey, 'utxos')
}

/** Whether the transaction that created an unspent UTXO is not stored. */
const hasMissingTx = async (
  common: CommonParams,
  utxos: UtxoData[]
): Promise<boolean> => {
  const txids = new Set<string>()
  for (const utxo of utxos) {
    if (!utxo.spent) txids.add(utxo.txid)
  }
  const txs = await common.dataLayer.fetchTransactions({ txIds: [...txids] })
  return txs.includes(undefined)
}

const updateStoredUtxos = async (
  common: CommonParams,
  args: ProcessUtxosArgs
): Promise<void> => {
  const { utxos, scriptPubkey, source, refreshedAddress } = args

  const currentUtxos: UtxoData[] = []
  for (const utxo of await common.dataLayer.fetchUtxos({ scriptPubkey })) {
    if (utxo == null)
      throw new Error(
        'Unexpected undefined utxo when processing unspent transactions'
      )
    currentUtxos.push(utxo)
  }

  const updatedUtxos = new Map<string, UtxoData>()
  if (source === 'wallet') {
    for (const utxo of currentUtxos) updatedUtxos.set(utxo.id, utxo)
  }
  // A pull must not undo the wallet's recent sends because it reached a server
  // that has not seen them. A list that cannot be right beside them counts as
  // the address's reply, and everything stored stays. A list that no refresh
  // asked for is applied as it is, like without a pull:
  if (refreshedAddress != null) {
    const isContradiction = await contradictsRecentSends(
      common.dataLayer,
      await common.refresher.getRecentSends(),
      utxos,
      currentUtxos
    )
    if (isContradiction) {
      common.log('address list not applied, it contradicts recent sends:', {
        scriptPubkey
      })
      const address = await common.dataLayer.fetchAddress(scriptPubkey)
      common.refresher.recordBalance(
        scriptPubkey,
        address?.balance ?? '0',
        true,
        true
      )
      return
    }
  }
  for (const utxo of utxos) updatedUtxos.set(utxo.id, utxo)

  //
  // Modify existing UTXO set
  //

  const currentUtxosById = new Map<string, UtxoData>()
  const utxoIdsToRemove: string[] = []
  let oldBalance = '0'
  for (const utxo of currentUtxos) {
    currentUtxosById.set(utxo.id, utxo)
    if (!utxo.spent) {
      // Accumulate over the current address balance
      oldBalance = add(utxo.value, oldBalance)
    }

    // If the UTXO isn't present in the update UTXO set, then it is spent or dropped.
    // Remove it from the database if so
    if (!updatedUtxos.has(utxo.id)) {
      utxoIdsToRemove.push(utxo.id)
    }
  }

  // Read this before anything is saved, so that a failed read changes nothing.
  // Look at every UTXO in the reply, not only at the new ones, because the
  // server that answered an earlier history query may not have had the
  // transaction yet:
  const isHistoryMissing =
    refreshedAddress != null && (await hasMissingTx(common, utxos))

  // Remove any spent UTXOs that have confirmations
  await common.dataLayer.removeUtxos(utxoIdsToRemove)

  //
  // Save updated UTXO set
  //

  let newBalance = '0'
  for (const utxo of updatedUtxos.values()) {
    if (!utxo.spent) {
      // Accumulate over the new address balance
      newBalance = add(utxo.value, newBalance)
    }
    // Save new and changed UTXOs
    const currentUtxo = currentUtxosById.get(utxo.id)
    if (currentUtxo == null || !isSameUtxo(currentUtxo, utxo)) {
      await common.dataLayer.saveUtxo(utxo)
    }
  }

  //
  // Balance update
  //

  // A confirmed transaction removes the UTXOs it spent without updating the
  // address, so the stored balance can be wrong while the UTXOs are right:
  const address = await common.dataLayer.fetchAddress(scriptPubkey)
  const isUtxoChange = newBalance !== oldBalance
  const isChanged =
    isUtxoChange ||
    (source === 'server' && newBalance !== (address?.balance ?? '0'))
  if (isChanged) {
    common.log('address balance changed:', {
      scriptPubkey,
      storedBalance: address?.balance,
      oldBalance,
      newBalance
    })

    if (address == null) {
      throw new Error('address not found when processing UTXO transactions')
    }

    await common.dataLayer.saveAddress({
      ...address,
      balance: newBalance,
      used: address.used || isUtxoChange
    })
  }

  // Without its transaction, a UTXO counts in the balance but cannot be spent,
  // and the transaction list does not show where it came from. This asks once
  // per refresh, because the answer can lack the transaction every time:
  if (refreshedAddress != null && isHistoryMissing) {
    const {
      addressForTransactionsCache,
      addressSubscribeCache
    } = common.taskCache
    const cacheItem = addressSubscribeCache[refreshedAddress]
    // The engine may have stopped meanwhile:
    if (cacheItem != null) {
      await addToAddressForTransactionsCache(common, {
        address: refreshedAddress,
        changePath: cacheItem.path,
        blockHeight: 0,
        addressForTransactionsCache
      })
    }
  }

  // A running refresh reports the balances of the addresses it asked about.
  // Its last address ends it, so tell it once everything is saved:
  const isReportedByRefresh = common.refresher.recordBalance(
    scriptPubkey,
    newBalance,
    source === 'server'
  )
  if (isChanged && !isReportedByRefresh) {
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
  }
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
  const purposeType = pathToPurposeType(
    cacheItem.path,
    common.pluginInfo.engineInfo.scriptTemplates
  )
  const scriptType: ScriptTypeEnum = getScriptTypeFromPurposeType(purposeType)
  let script: string
  let redeemScript: string | undefined

  // Function to call once we are finished. If a newer reply has replaced the
  // set meanwhile, nothing reads it any more.
  const done = (): void => {
    const { utxoSet } = cacheItem
    utxoSet.utxos.push({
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
    })
    utxoSet.full = utxoSet.utxos.length >= utxoSet.requiredCount
  }

  switch (purposeType) {
    case BIP43PurposeTypeEnum.Airbitz:
    case BIP43PurposeTypeEnum.Legacy:
    case BIP43PurposeTypeEnum.ReplayProtection:
      redeemScript = cacheItem.address.redeemScript

      // Legacy UTXOs need the previous transaction hex as the script
      // If we do not currently have it, add it to the queue to fetch it
      {
        const [tx] = await common.dataLayer.fetchTransactions({
          txId: cacheItem.blockbookUtxo.txid
        })
        if (tx == null) {
          try {
            const txResponse: TransactionResponse = yield* common.serverStates.transactionQueryTask(
              serverUri,
              cacheItem.blockbookUtxo.txid
            )

            const processedTx = processTransactionResponse(common, {
              txResponse
            })
            script = processedTx.hex
            // Only after we have successfully fetched the tx, set our script and call done
            done()

            return true
          } catch (err) {
            common.log('error while processing Blockbook UTXO:', err)
            // If something went wrong, add the UTXO back to the queue, unless
            // a newer reply has replaced the set. It may have queued the same
            // UTXO itself:
            const { address, utxoSet } = cacheItem
            if (dataLayerUtxoCache[address.scriptPubkey] !== utxoSet) {
              return false
            }
            const utxoId = `${cacheItem.blockbookUtxo.txid}_${cacheItem.blockbookUtxo.vout}`
            blockbookUtxoCache[utxoId] = { ...cacheItem, processing: false }
            return false
          }
        } else {
          script = tx.hex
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

/** Whether an address has all its UTXOs gathered and is ready to process. */
const hasFullUtxoSet = (dataLayerUtxoCache: DataLayerUtxoCache): boolean =>
  Object.values(dataLayerUtxoCache).some(({ full }) => full)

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
