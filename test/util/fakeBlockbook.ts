import WS from 'ws'

import {
  BlockbookAccountUtxo,
  BlockbookTransaction
} from '../../src/common/utxobased/network/blockbookApi'

export interface FakeRequest {
  method: string
  /** The address or txid it asks about */
  key: string
}

/** A local Blockbook server whose answers a test can change. */
export interface FakeBlockbook {
  uri: string
  requests: FakeRequest[]
  /** address -> UTXOs. Read when the reply goes out. */
  utxos: Map<string, BlockbookAccountUtxo[]>
  txs: Map<string, BlockbookTransaction>
  /** address -> its transactions */
  history: Map<string, BlockbookTransaction[]>
  /** Addresses and txids whose queries get no reply until `release` */
  held: Set<string>
  /** Answers every UTXO query with an error */
  isFailing: boolean
  /** address -> how many of its next UTXO queries to answer with an error */
  failures: Map<string, number>
  /** The same for its history queries */
  historyFailures: Map<string, number>
  replyDelayMs: number
  /** Sends the oldest held replies, or all of them and holds no more */
  release: (count?: number) => void
  notify: (address: string, tx: BlockbookTransaction) => void
  /** Closes every connection. New ones are accepted. */
  dropClients: () => void
  close: () => Promise<void>
}

export const makeFakeBlockbook = async (): Promise<FakeBlockbook> => {
  // Without a host, macOS can pick a port that another program holds on ::1, and
  // `localhost` then reaches that program:
  const server = new WS.Server({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => {
    server.on('listening', () => {
      resolve()
    })
  })
  const serverAddress = server.address()
  if (typeof serverAddress === 'string') throw new Error('Expected a TCP port')

  const heldReplies: Array<() => void> = []

  /** Uses up one of the failures a test asked for */
  const takeFailure = (map: Map<string, number>, key: string): boolean => {
    const count = map.get(key) ?? 0
    if (count > 0) map.set(key, count - 1)
    return count > 0
  }

  const answer = (method: string, key: string): object => {
    switch (method) {
      case 'getInfo':
        return {
          name: 'Bitcoin',
          shortcut: 'BTC',
          decimals: 8,
          version: '0.0.0',
          bestHeight: 1000,
          bestHash: '00',
          block0Hash: '00',
          testnet: false
        }
      case 'subscribeNewBlock':
      case 'subscribeAddresses':
        return { subscribed: true }
      case 'getAccountInfo': {
        if (takeFailure(instance.historyFailures, key)) {
          return { error: { message: 'Busy' } }
        }
        const transactions = instance.history.get(key) ?? []
        return {
          address: key,
          balance: '0',
          totalReceived: '0',
          totalSent: '0',
          txs: transactions.length,
          unconfirmedBalance: '0',
          unconfirmedTxs: 0,
          page: 1,
          totalPages: 1,
          itemsOnPage: 100,
          transactions
        }
      }
      case 'getAccountUtxo':
        if (takeFailure(instance.failures, key) || instance.isFailing) {
          return { error: { message: 'Busy' } }
        }
        return instance.utxos.get(key) ?? []
      case 'getTransaction':
        return instance.txs.get(key) ?? { error: { message: 'Not found' } }
      default:
        return {}
    }
  }

  server.on('connection', (socket: WebSocket) => {
    socket.onmessage = event => {
      const { id, method, params } = JSON.parse(event.data)
      const key: string = params?.descriptor ?? params?.txid ?? ''
      instance.requests.push({ method, key })
      const reply = (): void => {
        if (socket.readyState !== WS.OPEN) return
        socket.send(JSON.stringify({ id, data: answer(method, key) }))
      }
      if (instance.held.has(key)) {
        heldReplies.push(reply)
      } else if (instance.replyDelayMs > 0) {
        setTimeout(reply, instance.replyDelayMs)
      } else {
        reply()
      }
    }
  })

  const instance: FakeBlockbook = {
    uri: `ws://127.0.0.1:${serverAddress.port}`,
    requests: [],
    utxos: new Map(),
    txs: new Map(),
    history: new Map(),
    held: new Set(),
    isFailing: false,
    failures: new Map(),
    historyFailures: new Map(),
    replyDelayMs: 0,

    release(count) {
      if (count == null) instance.held.clear()
      for (const reply of heldReplies.splice(0, count ?? Infinity)) reply()
    },

    notify(address, tx) {
      const message = { id: 'subscribeAddresses', data: { address, tx } }
      for (const client of server.clients) client.send(JSON.stringify(message))
    },

    dropClients() {
      for (const client of server.clients) client.terminate()
    },

    async close() {
      instance.dropClients()
      await new Promise<void>(resolve => {
        server.close(() => {
          resolve()
        })
      })
    }
  }
  return instance
}
