import { AddressInfo } from 'net'
import WS from 'ws'

export interface FakeBlockbookRequest {
  id: string
  method: string
  params: { descriptor?: string; page?: number; txid?: string }
}

export interface FakeBlockbook {
  uri: string
  /** Every request received, oldest first. */
  requests: FakeBlockbookRequest[]
  /** How many connections were ever opened. */
  connections: () => number
  /**
   * Replaces the answer to a request. Return `undefined` for the usual
   * answer, which is an address with no history. An `Error` refuses the request.
   */
  answer?: (request: FakeBlockbookRequest, reply: Reply) => unknown
  close: () => Promise<void>
}

type Reply = (data: unknown) => void

/** Return this from `answer` to leave a request open. */
export const NO_ANSWER = Symbol('no answer')

const usualAnswer = (request: FakeBlockbookRequest): unknown => {
  switch (request.method) {
    case 'ping':
      return {}
    case 'subscribeNewBlock':
    case 'subscribeAddresses':
      return { subscribed: true }
    case 'getInfo':
      return {
        name: 'Fake',
        shortcut: 'FAKE',
        decimals: 8,
        version: '1',
        bestHeight: 800000,
        bestHash: '',
        block0Hash: '',
        testnet: false
      }
    case 'getAccountUtxo':
      return []
    case 'getAccountInfo':
      return accountInfo(request.params.descriptor ?? '', [])
    default:
      return NO_ANSWER
  }
}

/** One full page of history for an address. */
export const accountInfo = (
  address: string,
  transactions: object[]
): object => ({
  address,
  balance: '0',
  totalReceived: '0',
  totalSent: '0',
  txs: transactions.length,
  unconfirmedBalance: '0',
  unconfirmedTxs: 0,
  transactions,
  page: 1,
  totalPages: 1,
  itemsOnPage: 1000
})

/** A local Blockbook server, so a test never waits on a real one. */
export const makeFakeBlockbook = async (): Promise<FakeBlockbook> => {
  const server = new WS.Server({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => server.on('listening', () => resolve()))
  const { port } = server.address() as AddressInfo
  let connections = 0

  const out: FakeBlockbook = {
    uri: `ws://127.0.0.1:${port}`,
    requests: [],
    connections: () => connections,
    async close() {
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
  server.on('connection', socket => {
    ++connections
    socket.on('message', message => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      const request: FakeBlockbookRequest = JSON.parse(message.toString())
      out.requests.push(request)
      const reply: Reply = data => {
        // A real server puts its error inside the data:
        const answer =
          data instanceof Error ? { error: { message: data.message } } : data
        socket.send(JSON.stringify({ id: request.id, data: answer }))
      }
      const data = out.answer?.(request, reply) ?? usualAnswer(request)
      if (data !== NO_ANSWER) reply(data)
    })
  })
  return out
}
