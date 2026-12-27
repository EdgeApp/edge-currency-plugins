import { once } from 'events'
import { AddressInfo } from 'net'
import WS from 'ws'

import {
  AddressResponse,
  AddressUtxosResponse,
  BlockbookTransaction,
  BroadcastTxResponse,
  InfoResponse,
  SubscribeAddressResponse,
  SubscribeNewBlockResponse
} from '../../src/common/utxobased/network/blockbookApi'

/** A transaction as Blockbook reports it, less the count of confirmations,
 * which the server works out from its block height. */
export type FakeTransaction = Omit<BlockbookTransaction, 'confirmations'>

export interface FakeBlockbookRequest {
  method: string
  params: any
}

export interface FakeBlockbookOptions {
  blockHeight: number
  transactions: FakeTransaction[]

  /**
   * Gets the error when a client first asks a method this server does not know.
   * That is a fault of the test, so the server does not answer the request: the
   * engine would repeat a failed query at once, without end.
   */
  onUnknownMethod: (error: Error) => void
}

export interface FakeBlockbook {
  uri: string

  /** Every request the server got, oldest first */
  requests: FakeBlockbookRequest[]

  /** The hex of every broadcast transaction, oldest first */
  sentTransactions: string[]

  /** Adds a transaction and tells the connections that watch its addresses */
  addTransaction: (tx: FakeTransaction) => void

  /** Confirms a transaction in a new block and announces the block */
  mine: (txid: string, height: number) => void

  close: () => Promise<void>
}

// Only this machine can connect
const HOST = '127.0.0.1'

const NUDGE_MS = 20

/**
 * A Blockbook websocket server on this machine, which answers everything an
 * engine asks while it syncs. It listens on a free port.
 */
export const makeFakeBlockbook = async (
  opts: FakeBlockbookOptions
): Promise<FakeBlockbook> => {
  let { blockHeight } = opts
  let hasUnknownMethod = false
  const transactions = opts.transactions.map(tx => ({ ...tx }))
  const requests: FakeBlockbookRequest[] = []
  const sentTransactions: string[] = []

  // Each connection's latest subscriptions. Blockbook sends its notices under
  // the id of the request that subscribed.
  const blockSubscriptions = new Map<WS, string>()
  const addressSubscriptions = new Map<
    WS,
    { id: string; addresses: string[] }
  >()

  const send = (ws: WS, message: unknown): void => {
    if (ws.readyState === WS.OPEN) ws.send(JSON.stringify(message))
  }

  const usesAddress = (tx: FakeTransaction, address: string): boolean =>
    [...tx.vin, ...tx.vout].some(({ addresses }) => addresses.includes(address))

  const withConfirmations = (tx: FakeTransaction): BlockbookTransaction => ({
    ...tx,
    confirmations: tx.blockHeight > 0 ? blockHeight - tx.blockHeight + 1 : 0
  })

  const getAccountInfo = (
    address: string,
    from: number = 0
  ): AddressResponse => {
    const history = transactions.filter(tx => usesAddress(tx, address))
    const unconfirmed = history.filter(tx => tx.blockHeight <= 0)
    return {
      address,
      // The engine adds up its own balance, and ignores these
      balance: '0',
      totalReceived: '0',
      totalSent: '0',
      unconfirmedBalance: '0',
      txs: history.length - unconfirmed.length,
      unconfirmedTxs: unconfirmed.length,
      page: 1,
      totalPages: 1,
      itemsOnPage: 100,
      txids: history.map(({ txid }) => txid),
      transactions: history
        .filter(tx => tx.blockHeight <= 0 || tx.blockHeight >= from)
        .map(withConfirmations)
    }
  }

  const getAccountUtxo = (address: string): AddressUtxosResponse => {
    const isSpent = (txid: string, vout: number): boolean =>
      transactions.some(tx =>
        tx.vin.some(input => input.txid === txid && input.vout === vout)
      )
    const utxos: AddressUtxosResponse = []
    for (const { txid, blockHeight, vout } of transactions) {
      for (const { addresses, n, value } of vout) {
        if (!addresses.includes(address) || isSpent(txid, n)) continue
        utxos.push({
          txid,
          vout: n,
          value,
          height: blockHeight > 0 ? blockHeight : undefined
        })
      }
    }
    return utxos
  }

  const getInfo = (): InfoResponse => ({
    name: 'Fake',
    shortcut: 'FAKE',
    decimals: 8,
    version: '1',
    bestHeight: blockHeight,
    bestHash: '',
    block0Hash: '',
    testnet: false,
    backend: undefined
  })

  // The engine keeps its own txid, and ignores the one in this answer
  const sendTransaction = (hex: string): BroadcastTxResponse => {
    sentTransactions.push(hex)
    return { result: 'ignored' }
  }

  /** Returns undefined for a method it does not know */
  const answer = (
    ws: WS,
    id: string,
    { method, params }: FakeBlockbookRequest
  ): unknown => {
    switch (method) {
      case 'ping':
        return {}
      case 'getInfo':
        return getInfo()
      case 'getAccountInfo':
        return getAccountInfo(params.descriptor, params.from)
      case 'getAccountUtxo':
        return getAccountUtxo(params.descriptor)
      case 'getTransaction': {
        const tx = transactions.find(tx => tx.txid === params.txid)
        if (tx == null) throw new Error(`No transaction ${params.txid}`)
        return withConfirmations(tx)
      }
      case 'getTransactionSpecific':
        return {}
      case 'sendTransaction':
        return sendTransaction(params.hex)
      case 'subscribeNewBlock':
        blockSubscriptions.set(ws, id)
        return { subscribed: true }
      case 'subscribeAddresses':
        addressSubscriptions.set(ws, { id, addresses: params.addresses })
        return { subscribed: true }
      default:
        if (!hasUnknownMethod) {
          hasUnknownMethod = true
          opts.onUnknownMethod(new Error(`Unknown method ${method}`))
        }
    }
  }

  const server = new WS.Server({ host: HOST, port: 0 })
  // Rejects if the server cannot listen. A later error has no listener, so it is
  // thrown.
  await once(server, 'listening')
  server.on('connection', ws => {
    ws.on('message', raw => {
      const { id, method, params } = JSON.parse(raw as string)
      const request = { method, params }
      requests.push(request)
      try {
        const data = answer(ws, id, request)
        if (data !== undefined) send(ws, { id, data })
      } catch (error) {
        send(ws, { id, error: { message: String(error) } })
      }
    })
    ws.on('close', () => {
      blockSubscriptions.delete(ws)
      addressSubscriptions.delete(ws)
    })
  })

  // Repeat the acknowledgement of each block subscription. The engine ignores
  // its content, but picks its next task on any message. Without this, it waits
  // for its own 5-second timer each time its queue drains, and a sync takes 6
  // to 12 seconds instead of about 1.
  let nudgeTimer: ReturnType<typeof setTimeout>
  const scheduleNudge = (): void => {
    nudgeTimer = setTimeout(() => {
      for (const [ws, id] of blockSubscriptions) {
        send(ws, { id, data: { subscribed: true } })
      }
      scheduleNudge()
    }, NUDGE_MS)
  }
  scheduleNudge()

  const { port } = server.address() as AddressInfo

  return {
    uri: `ws://${HOST}:${port}`,
    requests,
    sentTransactions,

    addTransaction(tx) {
      transactions.push({ ...tx })
      for (const [ws, { id, addresses }] of addressSubscriptions) {
        for (const address of addresses) {
          if (!usesAddress(tx, address)) continue
          const data: SubscribeAddressResponse = {
            address,
            tx: withConfirmations(tx)
          }
          send(ws, { id, data })
        }
      }
    },

    mine(txid, height) {
      const tx = transactions.find(tx => tx.txid === txid)
      if (tx == null) throw new Error(`No transaction ${txid}`)
      tx.blockHeight = height
      blockHeight = height
      const data: SubscribeNewBlockResponse = { height, hash: '' }
      for (const [ws, id] of blockSubscriptions) send(ws, { id, data })
    },

    async close() {
      clearTimeout(nudgeTimer)
      for (const ws of server.clients) ws.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}
