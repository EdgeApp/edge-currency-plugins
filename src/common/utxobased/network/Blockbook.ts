import { Cleaner } from 'cleaners'
import { EdgeLog, EdgeTransaction } from 'edge-core-js/types'

import { sanitizeUri } from '../../../util/sanitizeUri'
import { EngineEmitter, EngineEvent } from '../../plugin/EngineEmitter'
import { BLOCKBOOK_TXS_PER_PAGE } from '../engine/constants'
import { UtxoInitOptions } from '../engine/types'
import {
  addressMessage,
  AddressResponse,
  AddresssMessageParams,
  addressUtxosMessage,
  AddressUtxosResponse,
  BlockbookTask,
  BlockbookTransaction,
  broadcastTxMessage,
  BroadcastTxResponse,
  infoMessage,
  InfoResponse,
  pingMessage,
  subscribeAddressesMessage,
  SubscribeAddressResponse,
  subscribeNewBlockMessage,
  SubscribeNewBlockResponse,
  transactionMessage,
  transactionMessageSpecific,
  TransactionResponse
} from './blockbookApi'
import Deferred from './Deferred'
import {
  makeSocket,
  TaskGeneratorFn,
  WsResponse,
  WsTask,
  WsTaskGenerator
} from './Socket'
import { SocketEmitter } from './SocketEmitter'

export type WatchAddressesCB = (
  response: SubscribeAddressResponse
) => void | Promise<void>
export type WatchBlocksCB = () => void | Promise<void>

export interface Blockbook {
  isConnected: boolean

  broadcastTx: (transaction: EdgeTransaction) => Promise<BroadcastTxResponse>

  connect: () => Promise<void>

  disconnect: () => Promise<void>

  fetchAddress: (
    address: string,
    params?: AddresssMessageParams
  ) => Promise<AddressResponse>

  fetchAddressUtxos: (account: string) => Promise<AddressUtxosResponse>

  fetchInfo: () => Promise<InfoResponse>

  fetchTransaction: (hash: string) => Promise<TransactionResponse>

  watchAddresses: (
    addresses: string[],
    deferredAddressSub: Deferred<unknown>
  ) => void

  watchBlocks: (deferredBlockSub: Deferred<unknown>) => void

  promisifyWsMessage: <T>(message: BlockbookTask<T>) => Promise<T>

  //
  // Task Methods:
  //

  addressQueryTask: (
    address: string,
    params: {
      asBlockbookAddress?: Cleaner<string> | undefined
      lastQueriedBlockHeight: number
      page: number
    }
  ) => WsTaskGenerator<AddressResponse>

  transactionQueryTask: (txId: string) => WsTaskGenerator<BlockbookTransaction>

  transactionSpecialQueryTask: (txId: string) => WsTaskGenerator<unknown>

  utxoListQueryTask: (
    address: string,
    params: {
      asBlockbookAddress?: Cleaner<string> | undefined
    }
  ) => WsTaskGenerator<AddressUtxosResponse>
}

interface BlockbookConfig {
  asAddress?: Cleaner<string>
  asResponse?: Cleaner<WsResponse>
  connectionUri: string
  engineEmitter: EngineEmitter
  initOptions: UtxoInitOptions
  log: EdgeLog
  taskGeneratorFn: TaskGeneratorFn
  ping?: () => Promise<void>
  /** The new-block subscription, for servers that are not Blockbook. */
  subscribeNewBlockMessage?: () => BlockbookTask<SubscribeNewBlockResponse>
  socketEmitter: SocketEmitter
  walletId: string
  /** Socket timing overrides, for tests. */
  keepAliveMs?: number
  wakeUpMs?: number
}

export function makeBlockbook(config: BlockbookConfig): Blockbook {
  const {
    asAddress,
    asResponse,
    connectionUri,
    engineEmitter,
    log,
    taskGeneratorFn,
    socketEmitter,
    walletId
  } = config
  log(`makeBlockbook with uri ${sanitizeUri(connectionUri)}`)

  const instance: Blockbook = {
    isConnected: false,

    async broadcastTx(
      transaction: EdgeTransaction
    ): Promise<BroadcastTxResponse> {
      return await instance.promisifyWsMessage(
        broadcastTxMessage(transaction.signedTx)
      )
    },

    async connect(): Promise<void> {
      log(
        `connecting to blockbook socket with uri ${sanitizeUri(connectionUri)}`
      )
      if (instance.isConnected) return

      await socket.connect()
      instance.isConnected = socket.isConnected()
    },

    async disconnect(): Promise<void> {
      log(
        `disconnecting from blockbook socket with uri ${sanitizeUri(
          connectionUri
        )}, currently connected: ${instance.isConnected}`
      )
      // Close the socket even when it has not opened yet. A socket still
      // connecting when its engine stops (at logout, for one) would
      // otherwise open afterwards and stay open, holding a WebSocket that
      // nothing uses.
      socket.disconnect()
      instance.isConnected = false
    },

    async fetchAddress(
      address: string,
      params: AddresssMessageParams = {}
    ): Promise<AddressResponse> {
      return await instance.promisifyWsMessage(
        addressMessage(address, asAddress, params)
      )
    },

    async fetchAddressUtxos(account: string): Promise<AddressUtxosResponse> {
      return await instance.promisifyWsMessage(addressUtxosMessage(account))
    },

    async fetchInfo(): Promise<InfoResponse> {
      return await instance.promisifyWsMessage(infoMessage())
    },

    async fetchTransaction(hash: string): Promise<TransactionResponse> {
      return await instance.promisifyWsMessage(transactionMessage(hash))
    },

    async promisifyWsMessage<T>(message: BlockbookTask<T>): Promise<T> {
      const deferred = new Deferred<T>()
      const taskGeneratorFn = async function* (): AsyncGenerator<
        WsTask<T>,
        false,
        T
      > {
        try {
          const value = yield { ...message }
          deferred.resolve(value)
        } catch (error: unknown) {
          // The socket reports a failed request (an error response, the
          // request timeout, the socket closing) by throwing into this
          // generator. Without this catch the deferred stays pending forever
          // and the caller hangs instead of seeing the failure.
          deferred.reject(error)
        }
        return false
      }
      const generator = taskGeneratorFn()
      const result = await generator.next()
      // Assertion mask the type checker
      if (result.done !== true) {
        const task = result.value
        socket.submitTask<T>(task, generator)
      }
      return await deferred.promise
    },

    watchAddresses(
      addresses: string[],
      deferredAddressSub: Deferred<unknown>
    ): void {
      const socketCb = async (res: SubscribeAddressResponse): Promise<void> => {
        engineEmitter.emit(
          EngineEvent.NEW_ADDRESS_TRANSACTION,
          connectionUri,
          res
        )
      }
      socket.subscribe({
        ...subscribeAddressesMessage(addresses, asAddress),
        cb: socketCb,
        deferred: deferredAddressSub,
        subscribed: false
      })
    },

    async watchBlocks(deferredBlockSub: Deferred<unknown>): Promise<void> {
      const socketCb = async (
        res: SubscribeNewBlockResponse
      ): Promise<void> => {
        engineEmitter.emit(
          EngineEvent.BLOCK_HEIGHT_CHANGED,
          connectionUri,
          res.height
        )
      }
      socket.subscribe({
        ...(config.subscribeNewBlockMessage ?? subscribeNewBlockMessage)(),
        cb: socketCb,
        deferred: deferredBlockSub,
        subscribed: false
      })
    },

    //
    // Task Methods:
    //

    addressQueryTask: function* (address, params) {
      return yield {
        ...addressMessage(address, params.asBlockbookAddress, {
          details: 'txs',
          from: params.lastQueriedBlockHeight,
          pageSize: BLOCKBOOK_TXS_PER_PAGE,
          page: params.page
        })
      }
    },

    transactionQueryTask: function* (txId) {
      return yield {
        ...transactionMessage(txId)
      }
    },

    transactionSpecialQueryTask: function* (txId: string) {
      return yield {
        ...transactionMessageSpecific(txId)
      }
    },

    utxoListQueryTask: function* (address, params) {
      return yield {
        ...addressUtxosMessage(address, params.asBlockbookAddress)
      }
    }
  }

  const socket = makeSocket(connectionUri, {
    asResponse,
    healthCheck: config.ping ?? ping,
    initOptions: config.initOptions,
    taskGeneratorFn,
    log,
    emitter: socketEmitter,
    walletId,
    keepAliveMs: config.keepAliveMs,
    wakeUpMs: config.wakeUpMs
  })

  async function ping(): Promise<void> {
    await instance.promisifyWsMessage(pingMessage())
  }

  return instance
}
