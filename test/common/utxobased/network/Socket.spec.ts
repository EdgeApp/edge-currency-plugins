import { expect } from 'chai'
import { AddressInfo, createServer, Server, Socket as TcpSocket } from 'net'
import WS from 'ws'

import { makeSocket } from '../../../../src/common/utxobased/network/Socket'
import {
  SocketEmitter,
  SocketEvent
} from '../../../../src/common/utxobased/network/SocketEmitter'
import { delay } from '../../../../src/util/delay'
import { makeCaptureLog, makeFakeLog } from '../../../utils'

describe('Socket connect timeout', function () {
  let server: Server
  let clients: TcpSocket[]

  beforeEach(async () => {
    clients = []
    // Accepts the TCP connection and never answers the WebSocket handshake:
    server = createServer(client => {
      clients.push(client)
      client.on('error', () => {})
      // Reads the stream, so that the client's disconnect is noticed:
      client.resume()
    })
    await new Promise<void>(resolve => server.listen(0, () => resolve()))
  })

  afterEach(async () => {
    for (const client of clients) client.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('gives up on a server that never finishes the handshake', async () => {
    const { port } = server.address() as AddressInfo
    const { log, lines } = makeCaptureLog()
    const emitter = new SocketEmitter()
    const closes: Array<Error | undefined> = []
    const closed = new Promise<void>(resolve => {
      emitter.on(SocketEvent.CONNECTION_CLOSE, (_uri, error) => {
        closes.push(error)
        resolve()
      })
    })
    const socket = makeSocket(`ws://localhost:${port}/fake-server-key`, {
      emitter,
      healthCheck: async () => {},
      initOptions: {},
      log,
      taskGeneratorFn: async function* () {
        return false
      },
      timeout: 0.1,
      walletId: 'fake-wallet-id'
    })

    // Settles only once the socket opens, which never happens here:
    socket.connect().catch((error: unknown) => {
      expect.fail(String(error))
    })
    await closed
    await delay(200)

    expect(closes).to.have.lengthOf(1)
    expect(String(closes[0])).to.include('Timeout connecting to')
    expect(socket.isConnected()).to.equal(false)
    expect(clients.every(client => client.destroyed)).to.equal(true)
    expect(lines.join('\n')).to.not.include('fake-server-key')
  })

  it('leaves a socket that opened in time connected', async () => {
    const openServer = new WS.Server({ port: 0 })
    await new Promise<void>(resolve =>
      openServer.once('listening', () => resolve())
    )
    const { port } = openServer.address() as AddressInfo
    const emitter = new SocketEmitter()
    let closes = 0
    emitter.on(SocketEvent.CONNECTION_CLOSE, () => {
      closes++
    })
    const socket = makeSocket(`ws://localhost:${port}`, {
      emitter,
      healthCheck: async () => {},
      initOptions: {},
      log: makeFakeLog(),
      taskGeneratorFn: async function* () {
        return false
      },
      timeout: 0.1,
      walletId: 'fake-wallet-id'
    })

    try {
      await socket.connect()
      await delay(300)

      expect(socket.isConnected()).to.equal(true)
      expect(closes).to.equal(0)
    } finally {
      socket.disconnect()
      await new Promise<void>(resolve => openServer.close(() => resolve()))
    }
  })
})
