import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeFetchFunction,
  EdgeTransaction
} from 'edge-core-js/types'
import WS from 'ws'

import { makeFees } from '../../src/common/fees/makeFees'
import {
  EngineEmitter,
  EngineEvent
} from '../../src/common/plugin/EngineEmitter'
import {
  makePluginState,
  PluginState
} from '../../src/common/plugin/PluginState'
import { ServerScores } from '../../src/common/plugin/ServerScores'
import { InfoPayload } from '../../src/common/plugin/types'
import {
  makeServerStates,
  ServerStates
} from '../../src/common/utxobased/engine/ServerStates'
import {
  makeUtxoEngineProcessor,
  UtxoEngineProcessorConfig
} from '../../src/common/utxobased/engine/UtxoEngineProcessor'
import { SafeWalletInfo } from '../../src/common/utxobased/keymanager/cleaners'
import { SubscribeAddressResponse } from '../../src/common/utxobased/network/blockbookApi'
import { fakeInfo, waitFor } from '../util/fakeServer'
import { makeFakePlugin, makeFakeWallet } from '../util/fakeWallet'
import {
  expectShortened,
  LogRecorder,
  makeLogRecorder
} from '../util/logRecorder'
import { makeFakeIo, makeFakePluginInfo } from '../utils'

const PORT = 8571
const ELECTRUM_PORT = 8572

// An address with a user name, password, path and query:
const longUri = (scheme: string, host: string): string =>
  `${scheme}://user:middle@${host}/suffix?query=suffix`
const SAFE_URI = `ws://localhost:${PORT}`
const URI = longUri('ws', `localhost:${PORT}`)
const SAFE_ELECTRUM_URI = `electrumws://localhost:${ELECTRUM_PORT}`
const ELECTRUM_URI = longUri('electrumws', `localhost:${ELECTRUM_PORT}`)
const SAFE_HTTP_URI = 'https://localhost'
// With a space, where a search of the message would stop:
const HTTP_URI = 'https://user:middle middle@localhost/suffix'

const walletInfo = ({
  id: 'fake-wallet-id',
  type: 'wallet:bitcoin',
  keys: { walletFormats: [] }
} as unknown) as SafeWalletInfo

const transaction = ({
  txid: 'deadbeef',
  signedTx: '0100000000'
} as unknown) as EdgeTransaction

const paymentTransaction: EdgeTransaction = {
  ...transaction,
  otherParams: { paymentProtocolInfo: { payment: {}, paymentUrl: HTTP_URI } }
}

/** Fails like `fetch` does, with an error that quotes the address. */
const refuse: EdgeFetchFunction = async uri => {
  throw new Error(`request to ${uri} failed`)
}

const catchError = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
  }
  throw new Error('expected an error')
}

const makeTestPluginState = async (
  recorder: LogRecorder,
  opts: { customServers?: string[]; infoPayload?: InfoPayload } = {}
): Promise<PluginState> => {
  const pluginState = makePluginState({
    currencyCode: 'BTC',
    defaultSettings: { blockbookServers: [], enableCustomServers: false },
    infoPayload: opts.infoPayload,
    io: makeFakeIo(),
    log: recorder.log,
    pluginDisklet: makeMemoryDisklet(),
    pluginId: 'bitcoin'
  })
  if (opts.customServers != null) {
    await pluginState.updateServers({
      blockbookServers: opts.customServers,
      enableCustomServers: true
    })
  }
  return pluginState
}

describe('server addresses in the plugin state logs', function () {
  let recorder: LogRecorder
  beforeEach(() => {
    recorder = makeLogRecorder()
  })

  it('shortens the servers the info server lists', async () => {
    const pluginState = await makeTestPluginState(recorder, {
      infoPayload: { blockbookServers: { [URI]: true } }
    })
    await pluginState.refreshServers()
    recorder.expectShortLine(`info server list [ '${SAFE_URI}' ]`)
  })

  it('shortens a server in its score lines', async () => {
    const pluginState = await makeTestPluginState(recorder, {
      customServers: [URI]
    })
    recorder.expectShortLine(`ms 0 ${SAFE_URI}`)
    pluginState.serverScoreUp(URI, 10)
    recorder.expectShortLine(`${SAFE_URI}: score UP`)
    pluginState.serverScoreDown(URI)
    recorder.expectShortLine(`${SAFE_URI}: score DOWN to`)
  })

  it('shortens a server whose score stays', () => {
    const scores = new ServerScores({ log: recorder.log })
    scores.lastScoreUpTime = 0
    scores.serverScoreDown({}, URI)
    recorder.expectShortLine(`${SAFE_URI}: score DOWN cancelled`)
  })

  it('shortens a quarantined server', async () => {
    const pluginState = await makeTestPluginState(recorder)
    pluginState.quarantineServer(URI)
    recorder.expectShortLine(`quarantining ${SAFE_URI} for`)
  })

  it('shortens every server in dumpData, and keeps each one', async () => {
    const otherUri = `${SAFE_URI}/middle`
    const pluginState = await makeTestPluginState(recorder, {
      customServers: [URI, otherUri],
      infoPayload: { blockbookServers: { [otherUri]: true } }
    })
    pluginState.quarantineServer(otherUri)
    const dump = pluginState.dumpData()
    expect(dump.customServers).to.deep.equal([SAFE_URI, SAFE_URI])
    expect(dump.infoServers).to.deep.equal([SAFE_URI])
    expect(dump.quarantinedServers).to.deep.equal([SAFE_URI])
    expect(dump['pluginState.servers_']).to.have.all.keys(
      SAFE_URI,
      `${SAFE_URI}#2`
    )
    expectShortened(dump)
  })

  it('logs a refused info payload without its servers', async () => {
    const plugin = makeFakePlugin(undefined, recorder.log)
    await plugin.updateInfoPayload?.({
      blockbookServers: { [URI]: 'yes', 'user:middle@custom.test': 'yes' }
    })
    expect(recorder.lines).to.include('invalid infoPayload')
    expectShortened(recorder.lines)
  })
})

describe('server addresses in the fee logs', function () {
  const startFees = async (fetch: EdgeFetchFunction): Promise<LogRecorder> => {
    const recorder = makeLogRecorder()
    const pluginInfo = makeFakePluginInfo()
    pluginInfo.engineInfo.mempoolSpaceFeeInfoServer = HTTP_URI
    const fees = await makeFees({
      disklet: makeMemoryDisklet(),
      pluginInfo,
      io: { ...makeFakeIo(), fetch },
      log: recorder.log
    })
    await fees.start()
    fees.stop()
    return recorder
  }

  it('shortens a fee server that answers with an error', async () => {
    const { fetch } = makeFakeIo()
    const recorder = await startFees(async (uri, opts) => ({
      ...(await fetch(uri, opts)),
      ok: false
    }))
    recorder.expectShortLine(`Error fetching fees from ${SAFE_HTTP_URI}`)
  })

  it('shortens a fee server that cannot be reached', async () => {
    const recorder = await startFees(refuse)
    recorder.expectShortLine(`request to ${SAFE_HTTP_URI} failed`)
  })
})

describe('server addresses in the engine logs', function () {
  // Most of these tests make a wallet, which takes a while on a busy machine:
  this.timeout(20000)

  // An engine whose requests to payment servers go to `fetch`:
  const makeEngine = async (
    fetch: EdgeFetchFunction
  ): Promise<EdgeCurrencyEngine> => {
    const wallet = await makeFakeWallet({ ...makeFakeIo(), fetch })
    return await wallet.makeEngine(makeMemoryDisklet())
  }

  it('shortens a payment server that does not acknowledge', async () => {
    const { fetch } = makeFakeIo()
    const engine = await makeEngine(async (uri, opts) => ({
      ...(await fetch(uri, opts)),
      json: async () => undefined
    }))
    const error = await catchError(engine.broadcastTx(paymentTransaction))
    expect(error.message).to.equal(`Error when sending to ${SAFE_HTTP_URI}`)
  })

  const catchPaymentErrors = async (
    fetch: EdgeFetchFunction
  ): Promise<Error[]> => {
    const engine = await makeEngine(fetch)
    return [
      await catchError(engine.broadcastTx(paymentTransaction)),
      await catchError(
        engine.getPaymentProtocolInfo?.(HTTP_URI) ?? Promise.resolve()
      )
    ]
  }

  it('shortens a payment server that cannot be reached', async () => {
    for (const error of await catchPaymentErrors(refuse)) {
      expect(error.message).to.equal(`request to ${SAFE_HTTP_URI} failed`)
      expectShortened(error)
    }
  })

  for (const status of [200, 500]) {
    it(`shortens a payment server with an unreadable ${status} answer`, async () => {
      const { fetch } = makeFakeIo()
      const errors = await catchPaymentErrors(async (uri, opts) => ({
        ...(await fetch(uri, opts)),
        status,
        json: async () => await refuse(uri),
        text: async () => await (await refuse(uri)).text()
      }))
      for (const error of errors) {
        expect(error.message).to.equal(`request to ${SAFE_HTTP_URI} failed`)
        expectShortened(error)
      }
    })
  }

  it('keeps what a payment server answers', async () => {
    const { fetch } = makeFakeIo()
    const answer = 'Expired, see https://pay.test/help'
    const errors = await catchPaymentErrors(async (uri, opts) => ({
      ...(await fetch(uri, opts)),
      status: 400,
      text: async () => answer
    }))
    for (const error of errors) expect(error.message).to.equal(answer)
  })

  it('still recognizes a transaction that is too small', async () => {
    const io = makeFakeIo()
    const wallet = await makeFakeWallet({
      ...io,
      fetchCors: async (uri, opts) => ({
        ...(await io.fetch(uri, opts)),
        json: async () => ({ error: { message: '-26: dust' } })
      })
    })
    const engine = await wallet.makeEngine(makeMemoryDisklet())
    const error = await catchError(engine.broadcastTx(transaction))
    expect(error.name).to.equal('DustSpendError')
  })

  it('shortens a dropped server', () => {
    const recorder = makeLogRecorder()
    const emitter = new EngineEmitter()
    // Only the parts the processor reads before it starts:
    const config = ({
      emitter,
      engineOptions: { log: recorder.log },
      initOptions: {},
      io: makeFakeIo(),
      pluginInfo: makeFakePluginInfo(),
      pluginState: {},
      walletInfo
    } as unknown) as UtxoEngineProcessorConfig
    makeUtxoEngineProcessor(config)
    emitter.emit(EngineEvent.SERVER_DROPPED, URI)
    recorder.expectShortLine(`${SAFE_URI} dropped, re-queued 0 addresses`)
  })
})

describe('server addresses in the connection logs', function () {
  this.timeout(10000)

  let recorder: LogRecorder
  let engineEmitter: EngineEmitter
  let servers: WS.Server[]
  let serverStates: ServerStates
  let stopServerStates: () => void
  let consoleLines: unknown[]
  const originalConsoleLog = console.log

  // What the servers answer, which some tests change:
  let answers: { [method: string]: object }
  let fetchCors: EdgeFetchFunction

  const listen = async (port: number): Promise<WS.Server> => {
    const server = new WS.Server({ port })
    server.on('connection', (ws: WebSocket) => {
      ws.onmessage = event => {
        const { id, method } = JSON.parse(event.data)
        const answer = answers[method]
        if (answer == null) return
        ws.send(
          JSON.stringify(
            port === ELECTRUM_PORT
              ? { jsonrpc: '2.0', id, result: answer }
              : { id, ...answer }
          )
        )
      }
    })
    await new Promise<void>(resolve => server.on('listening', () => resolve()))
    servers.push(server)
    return server
  }

  const respond = (status: number, json: unknown): EdgeFetchFunction => {
    const { fetch } = makeFakeIo()
    return async (uri, opts) => ({
      ...(await fetch(uri, opts)),
      ok: status === 200,
      status,
      json: async () => json
    })
  }

  const makeStates = async (
    uris: string[],
    opts: {
      httpServers?: boolean
      keepAliveMs?: number
      nowNodesApiKey?: string
    } = {}
  ): Promise<void> => {
    const pluginInfo = makeFakePluginInfo()
    const type = opts.nowNodesApiKey == null ? 'blockbook' : 'blockbook-nownode'
    pluginInfo.engineInfo.serverConfigs =
      opts.httpServers === true ? [{ type, uris: [HTTP_URI] }] : []
    engineEmitter = new EngineEmitter()
    serverStates = makeServerStates({
      engineEmitter,
      initOptions: { nowNodesApiKey: opts.nowNodesApiKey },
      io: { ...makeFakeIo(), fetchCors: async (...a) => await fetchCors(...a) },
      log: recorder.log,
      pluginInfo,
      pluginState: await makeTestPluginState(recorder, { customServers: uris }),
      walletInfo,
      broadcastTimeoutMs: 200,
      healthProbeTimeoutMs: 200,
      keepAliveMs: opts.keepAliveMs,
      wakeUpMs: opts.keepAliveMs
    })
    stopServerStates = () => serverStates.stop()
    serverStates.setPickNextTaskCB(async function* () {
      return false
    })
  }

  const isConnected = (uri: string): boolean =>
    serverStates.getServerState(uri)?.blockbook.isConnected === true

  const connect = async (...uris: string[]): Promise<void> => {
    serverStates.setServerList([...uris])
    serverStates.refillServers()
    await waitFor(() => uris.every(isConnected))
  }

  const hasLine = (text: string): boolean =>
    recorder.lines.some(line => line.includes(text))

  beforeEach(async () => {
    recorder = makeLogRecorder()
    servers = []
    stopServerStates = () => {}
    fetchCors = respond(500, {})
    answers = {
      ping: { data: {} },
      getInfo: {
        data: fakeInfo
      },
      'blockchain.headers.subscribe': { height: 1, hex: '00'.repeat(80) }
    }
    consoleLines = []
    console.log = (...args: unknown[]) => {
      consoleLines.push(...args)
    }
    await listen(PORT)
  })

  afterEach(async () => {
    console.log = originalConsoleLog
    stopServerStates()
    for (const server of servers) {
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('shortens a server through a whole connection', async () => {
    await makeStates([URI], { keepAliveMs: 50 })
    let given = false
    serverStates.setPickNextTaskCB(async function* () {
      if (given) return false
      given = true
      yield { method: 'getInfo', params: {} }
      return true
    })
    await connect(URI)
    await waitFor(() => hasLine('returned healthCheck'))
    const newTx: unknown = { address: 'address', tx: { txid: 'deadbeef' } }
    engineEmitter.emit(
      EngineEvent.NEW_ADDRESS_TRANSACTION,
      URI,
      newTx as SubscribeAddressResponse
    )
    await serverStates.stop()

    for (const line of [
      `refillServers: Top`,
      `makeBlockbook with uri ${SAFE_URI}`,
      `makeSocket connects to ${SAFE_URI}`,
      `setupTimer with server ${SAFE_URI}`,
      `connecting to blockbook socket with uri ${SAFE_URI}`,
      `onSocketConnect with server ${SAFE_URI}`,
      `${SAFE_URI} ** Connected **`,
      `wakeUp socket with server ${SAFE_URI}`,
      `doWakeUp socket with server ${SAFE_URI}`,
      `${SAFE_URI} nextTask: getInfo`,
      `${SAFE_URI} block height changed to 1`,
      `socket timer with server ${SAFE_URI} expired`,
      `submitting healthCheck to server ${SAFE_URI}`,
      `${SAFE_URI} returned healthCheck`,
      `${SAFE_URI} received received new transaction`,
      `disconnecting from blockbook socket with uri ${SAFE_URI}`,
      `disconnecting from socket ${SAFE_URI}`
    ]) {
      recorder.expectShortLine(line)
    }
  })

  it('shortens an Electrum server', async () => {
    await listen(ELECTRUM_PORT)
    await makeStates([ELECTRUM_URI])
    await connect(ELECTRUM_URI)
    recorder.expectShortLine(
      `makeBlockbookElectrum with uri ${SAFE_ELECTRUM_URI}`
    )
  })

  it('shortens a server that closes the connection', async () => {
    await makeStates([URI])
    await connect(URI)
    for (const client of servers[0].clients) client.terminate()
    await waitFor(() => serverStates.getServerState(URI) == null)
    recorder.expectShortLine(`onSocketClose with server ${SAFE_URI}:`)
    recorder.expectShortLine(`${SAFE_URI} onClose`)
  })

  it('shortens a server that fails to describe itself', async () => {
    answers.getInfo = { error: { message: `request to ${URI} failed` } }
    await makeStates([URI])
    serverStates.setServerList([URI])
    serverStates.refillServers()
    await waitFor(() => hasLine('request to'))
    recorder.expectShortLine(`request to ${SAFE_URI} failed`)
    expectShortened(consoleLines)
  })

  it('hides a key that was filled into the address', async () => {
    const uri = `${SAFE_URI}/%{nowNodesApiKey}`
    answers.getInfo = { error: { message: 'unknown key otherKey7' } }
    await makeStates([uri], { nowNodesApiKey: 'otherKey7' })
    serverStates.setServerList([uri])
    serverStates.refillServers()
    await waitFor(() => hasLine('unknown key'))
    recorder.expectShortLine('unknown key (hidden)')
    expectShortened(consoleLines)
  })

  // A server can put its error beside the data or inside of it:
  const error = { message: `request to ${URI} failed` }
  for (const [title, answer] of [
    ['an error', { error }],
    ['an error in its data', { data: { error } }]
  ] as Array<[string, object]>) {
    it(`shortens a server that answers a task with ${title}`, async () => {
      answers.getTransaction = answer
      const errors: unknown[] = []
      await makeStates([URI])
      serverStates.setPickNextTaskCB(async function* (uri) {
        if (errors.length > 0) return false
        try {
          yield* serverStates.transactionQueryTask(uri, 'txid')
        } catch (error) {
          errors.push(error)
          throw error
        }
        return true
      })
      await connect(URI)
      await waitFor(() => hasLine('request to'))
      recorder.expectShortLine(`request to ${SAFE_URI} failed`)
      expect(errors).to.not.have.length(0)
      expectShortened([errors, consoleLines])
    })
  }

  it('shortens a server that sends a message nobody asked for', async () => {
    await makeStates([URI])
    await connect(URI)
    for (const client of servers[0].clients) {
      client.send(JSON.stringify({ id: 'other', data: { from: URI } }))
    }
    await waitFor(() => hasLine('handled error!'))
    recorder.expectShortLine('Unknown message id from incoming ws message')
  })

  it('shortens the error that closes a connection', async () => {
    // The browser wrapper reports that it closed, which the Node one does not:
    const globals: { window?: unknown; WebSocket?: unknown } = global as any
    const { window, WebSocket } = globals
    globals.window = { WebSocket: WS }
    globals.WebSocket = WS
    try {
      const uri = `${URI}&key=%{nowNodesApiKey}`
      const errors: unknown[] = []
      await makeStates([uri], { nowNodesApiKey: 'otherKey7' })
      let given = false
      serverStates.setPickNextTaskCB(async function* () {
        if (given) return false
        given = true
        try {
          yield* serverStates.transactionQueryTask(uri, 'txid')
        } catch (error) {
          errors.push(error)
        }
        return true
      })
      await connect(uri)
      for (const client of servers[0].clients) {
        client.send(JSON.stringify({ id: 'other', data: [URI, 'otherKey7'] }))
      }
      await waitFor(() => errors.length > 0 && hasLine('onClose'))
      for (const text of ['handled error!', 'onSocketClose', 'onClose']) {
        const line = recorder.lines.find(line => line.includes(text))
        expect(line).to.include('Unknown message id')
        expect(line).to.include('(hidden)')
      }
      expect(String(errors[0])).to.include('Unknown message id')
      expectShortened([errors, recorder.lines])
    } finally {
      globals.window = window
      globals.WebSocket = WebSocket
    }
  })

  it('shortens an error from the socket itself', async () => {
    const globals: { window?: unknown } = global as any
    const { window } = globals
    globals.window = {
      WebSocket: class {
        onerror?: (error: Error) => void
        onclose?: (event: object) => void
        constructor(uri: string) {
          setTimeout(() => {
            this.onerror?.(new Error(`no otherKey7 at ${uri}`))
            this.onclose?.({ code: 1006, reason: '' })
          }, 0)
        }
      }
    }
    try {
      const uri = `${URI}&key=%{nowNodesApiKey}`
      await makeStates([uri], { nowNodesApiKey: 'otherKey7' })
      serverStates.setServerList([uri])
      serverStates.refillServers()
      await waitFor(() => hasLine('onSocketClose'))
      recorder.expectShortLine(`1006 no (hidden) at ${SAFE_URI}`)
    } finally {
      globals.window = window
    }
  })

  it('shortens an error that comes after a server connects', async () => {
    await makeStates([URI])
    engineEmitter.on(EngineEvent.BLOCK_HEIGHT_CHANGED, uri => {
      throw new Error(`no wallet for ${uri}`)
    })
    await connect(URI)
    await waitFor(() => hasLine('no wallet for'))
    recorder.expectShortLine(`no wallet for ${SAFE_URI}`)
  })

  it('shortens a server whose address has an unknown parameter', async () => {
    const uri = `${URI}&key=%{nowNodesApiKey}`
    await makeStates([uri])
    serverStates.setServerList([uri])
    serverStates.refillServers()
    await waitFor(() => hasLine('Missing key'))
    recorder.expectShortLine(
      `Missing key nowNodesApiKey for connection URI ${SAFE_URI}`
    )

    // A socket that never opened keeps its timer, so let stop() clear it:
    const blockbook = serverStates.getServerState(uri)?.blockbook
    if (blockbook != null) blockbook.isConnected = true
  })

  it('shortens a server whose answer cannot be read', async () => {
    await makeStates([URI])
    await connect(URI)
    const blockbook = serverStates.getServerState(URI)?.blockbook
    answers.getInfo = { data: { name: 7 } }
    await catchError(blockbook?.fetchInfo() ?? Promise.resolve())
    expect(consoleLines[0]).to.have.property('uri', SAFE_URI)
    expectShortened(consoleLines)
  })

  for (const [title, data] of [
    ['cannot be read', { from: URI }],
    ['is an error', { error: { message: `no otherKey7 at ${URI}` } }]
  ] as Array<[string, object]>) {
    it(`shortens a server whose notification ${title}`, async () => {
      const uri = `${URI}&key=%{nowNodesApiKey}`
      await makeStates([uri], { nowNodesApiKey: 'otherKey7' })
      await connect(uri)
      answers.subscribeNewBlock = { data: { subscribed: true } }
      serverStates.watchBlocks(uri)
      await waitFor(
        () =>
          serverStates.getServerState(uri)?.blockSubscriptionStatus ===
          'subscribed'
      )
      for (const client of servers[0].clients) {
        client.send(JSON.stringify({ id: 'subscribeNewBlock', data }))
      }
      await waitFor(() => consoleLines.length > 0)
      expect(consoleLines[0]).to.have.property('uri', SAFE_URI)
      expectShortened(consoleLines)
    })
  }

  it('shortens a server we have no connection to', async () => {
    await makeStates([URI])
    const params = { lastQueriedBlockHeight: 0, page: 1 }
    const calls: Array<() => unknown> = [
      () => serverStates.watchAddresses(URI, []),
      () => serverStates.watchBlocks(URI),
      () => serverStates.addressQueryTask(URI, '', params).next(),
      () => serverStates.transactionQueryTask(URI, '').next(),
      () => serverStates.transactionSpecialQueryTask(URI, '').next(),
      () => serverStates.utxoListQueryTask(URI, '').next()
    ]
    for (const call of calls) {
      expect(call).to.throw(
        new RegExp(`^No blockbook connection with ${SAFE_URI}$`)
      )
    }
  })

  describe('health probe', () => {
    const probe = async (text: string): Promise<void> => {
      await makeStates([URI], { httpServers: true })
      await connect(URI)
      await waitFor(() => hasLine(text))
      recorder.expectShortLine(`${SAFE_URI} ${text}`)
    }

    it('shortens a server that refuses it', async () => {
      await probe('health probe: HTTP 500')
      recorder.expectShortLine(`${SAFE_URI} health: pending -> unknown`)
    })

    it('shortens a server that cannot be reached', async () => {
      fetchCors = refuse
      await probe(
        'health probe failed: Error: request to https://localhost failed'
      )
    })

    it('shortens a server that never answers', async () => {
      fetchCors = async () => await new Promise(() => {})
      await probe('health probe failed: Error: Timeout for health probe to')
    })

    it('shortens an out-of-sync server, kept or dropped', async () => {
      fetchCors = respond(200, { blockbook: { inSync: false } })
      await probe('reports inSync: false but is the only usable connection')

      // The connection to an unprobed peer lets the stale server go:
      const peerUri = longUri('ws', `127.0.0.1:${PORT}`)
      const blockbook = serverStates.getServerState(URI)?.blockbook
      if (blockbook == null) throw new Error('no connection')
      const { disconnect } = blockbook
      blockbook.disconnect = async () => {
        await disconnect()
        throw new Error('no such socket')
      }
      await connect(peerUri)
      await waitFor(() => hasLine('disconnect failed'))
      recorder.expectShortLine(`${SAFE_URI} dropped: Blockbook reports`)
      recorder.expectShortLine(`${SAFE_URI} disconnect failed: Error: no such`)
    })
  })

  it('shortens a server whose health check fails', async () => {
    // A probe result that throws while it is applied:
    fetchCors = respond(200, { blockbook: { inSync: false } })
    const { log } = recorder
    recorder.log = Object.assign(log.bind(null), {
      breadcrumb: log.breadcrumb,
      crash: log.crash,
      error: log.error,
      warn: (message: string): void => {
        log.warn(message)
        if (message.includes('only usable')) throw new Error('log is full')
      }
    })
    await makeStates([URI], { httpServers: true })
    await connect(URI)
    await waitFor(() => hasLine('health check failed'))
    recorder.expectShortLine(`${SAFE_URI} health check failed: Error: log is`)
  })

  describe('broadcast', () => {
    it('shortens the server that took the transaction', async () => {
      fetchCors = respond(200, { result: 'deadbeef' })
      await makeStates([], { httpServers: true })
      await serverStates.broadcastTx(transaction)
      recorder.expectShortLine(
        `broadcastTx succeeded via ${SAFE_HTTP_URI}: deadbeef`
      )
    })

    it('shortens a server that cannot be reached', async () => {
      fetchCors = refuse
      await makeStates([], { httpServers: true })
      const error = await catchError(serverStates.broadcastTx(transaction))
      expect(error.message).to.equal(`request to ${SAFE_HTTP_URI} failed`)
      expectShortened(error)
      recorder.expectShortLine(`attempt failed for ${SAFE_HTTP_URI}: request`)
      recorder.expectShortLine(`\n${SAFE_HTTP_URI}: request`)
    })

    it('shortens a server that never answers', async () => {
      fetchCors = async () => await new Promise(() => {})
      await makeStates([], { httpServers: true })
      const error = await catchError(serverStates.broadcastTx(transaction))
      expect(error.message).to.equal(
        `Timeout for broadcast to ${SAFE_HTTP_URI}`
      )
      expectShortened(error)
    })

    it('hides the key that was sent to a server', async () => {
      fetchCors = respond(200, { error: { message: 'unknown key otherKey7' } })
      await makeStates([], { httpServers: true, nowNodesApiKey: 'otherKey7' })
      const error = await catchError(serverStates.broadcastTx(transaction))
      expect(error.message).to.equal('Blockbook Error: unknown key (hidden)')
      recorder.expectShortLine(`${SAFE_HTTP_URI}: Blockbook Error: unknown key`)
    })

    it('shortens a server that fails without an error object', async () => {
      fetchCors = async uri => {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw `request to ${uri} failed`
      }
      await makeStates([], { httpServers: true })
      const error = await catchError(serverStates.broadcastTx(transaction))
      expect(error.message).to.equal(
        `Broadcast failed: ${SAFE_HTTP_URI}: request to ${SAFE_HTTP_URI} failed`
      )
    })

    it('shortens a server whose address holds a space', async () => {
      const uri = `ws://user:mid dle@localhost:${PORT}/suffix`
      await makeStates([uri])
      await connect(uri)
      const error = await catchError(serverStates.broadcastTx(transaction))
      expect(error.message).to.equal(`Timeout for broadcast to ${SAFE_URI}`)
      expect(recorder.lines.join()).to.not.include('dle@')
    })

    it("logs the transaction ID, the hex and each server's error when a broadcast fails", async () => {
      await makeStates([], { httpServers: true })
      await catchError(serverStates.broadcastTx(paymentTransaction))
      const lines = recorder.lines.filter(line => line.includes('fail:'))
      expect(lines).to.have.lengthOf(1)
      const [title, ...reasons] = lines[0].split('\n')
      expect(title).to.equal('broadcastTx fail: deadbeef 0100000000')
      expect(reasons).to.have.lengthOf(1)
      expect(reasons[0]).to.include(`${SAFE_HTTP_URI}: `)
    })
  })
})
