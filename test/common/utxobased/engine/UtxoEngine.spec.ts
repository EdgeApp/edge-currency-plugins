import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeFetchResponse,
  EdgeSpendInfo,
  makeFakeIo
} from 'edge-core-js'
import { AddressInfo } from 'net'
import WS from 'ws'

import { SWEEP_IDLE_TIMEOUT_MS } from '../../../../src/common/utxobased/engine/constants'
import edgeCorePlugins from '../../../../src/index'
import { delay } from '../../../../src/util/delay'
import { noOp, testLog } from '../../../util/testLog'
import { makeFakeNativeIo } from '../../../utils'

const NETWORK_FEES_PATH = '/v1/networkFees/'

const failedResponse = ({
  ok: false,
  status: 500,
  text: async () => ''
} as unknown) as EdgeFetchResponse

const callbacks: EdgeCurrencyEngineCallbacks = {
  onAddressChanged: noOp,
  onAddressesChecked: noOp,
  onBalanceChanged: noOp,
  onBlockHeightChanged: noOp,
  onNewTokens: noOp,
  onSeenTxCheckpoint: noOp,
  onStakingStatusChanged: noOp,
  onTokenBalanceChanged: noOp,
  onTransactions: noOp,
  onTransactionsChanged: noOp,
  onTxidsChanged: noOp,
  onUnactivatedTokenIdsChanged: noOp,
  onWcNewContractCall: noOp
}

interface EngineHarness {
  engine: EdgeCurrencyEngine
  // Settles the pending info-server fee request:
  releaseFees: () => void
}

/**
 * Builds a bitcoin engine whose only server is the local WebSocket server,
 * with the info-server fee request held until the test releases it.
 */
const makeEngineHarness = async (wsUri: string): Promise<EngineHarness> => {
  let releaseFees = noOp
  const feesReleased = new Promise<void>(resolve => {
    releaseFees = resolve
  })
  const fakeIo = makeFakeIo()
  const pluginOpts: EdgeCorePluginOptions = {
    initOptions: {},
    io: {
      ...fakeIo,
      fetch: async (uri: string) => {
        if (uri.includes(NETWORK_FEES_PATH)) await feesReleased
        return failedResponse
      }
    },
    log: testLog,
    infoPayload: {},
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: makeMemoryDisklet()
  }
  const factory = edgeCorePlugins.bitcoin
  if (typeof factory !== 'function') throw new Error('No bitcoin factory')
  const plugin = (factory(pluginOpts) as unknown) as EdgeCurrencyPlugin
  const tools = await plugin.makeCurrencyTools()
  const privateKeys = await tools.createPrivateKey('wallet:bitcoin')
  const publicKeys = await tools.derivePublicKey({
    type: 'wallet:bitcoin',
    keys: privateKeys,
    id: '!'
  })
  const walletDisklet = makeMemoryDisklet()
  const engine = await plugin.makeCurrencyEngine(
    {
      type: 'wallet:bitcoin',
      keys: { ...privateKeys, ...publicKeys },
      id: '1'
    },
    {
      callbacks,
      log: testLog,
      walletLocalDisklet: walletDisklet,
      walletLocalEncryptedDisklet: walletDisklet,
      customTokens: {},
      enabledTokenIds: [],
      userSettings: { enableCustomServers: true, blockbookServers: [wsUri] }
    }
  )
  // Engine creation applies the server settings without waiting for them:
  await delay(200)
  return { engine, releaseFees }
}

describe('UtxoEngine start and kill', function () {
  this.timeout(10000)

  let server: WS.Server
  let connections = 0
  let wsUri: string

  // The well-known key for the number 1:
  const sweepSpend: EdgeSpendInfo = {
    tokenId: null,
    spendTargets: [],
    privateKeys: ['KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn']
  }

  /** Starts a sweep, and resolves to its error once it fails. */
  const failSweep = async (
    engine: EdgeCurrencyEngine,
    privateKeys: string[] | undefined = sweepSpend.privateKeys
  ): Promise<unknown> => {
    if (engine.sweepPrivateKeys == null) throw new Error('No sweepPrivateKeys')
    return await engine
      .sweepPrivateKeys({ ...sweepSpend, privateKeys })
      .then(() => undefined)
      .catch((error: unknown) => error)
  }

  /** Calls back each time a sweep starts to load its keys. */
  const watchKeyLoads = (onLoad: (loads: number) => void): string[] => {
    const keys = [...(sweepSpend.privateKeys ?? [])]
    let loads = 0
    return new Proxy(keys, {
      get(target, property, receiver) {
        if (property === Symbol.iterator) onLoad(++loads)
        return Reflect.get(target, property, receiver)
      }
    })
  }

  /** Shortens the sweep's own wait and leaves every other timer alone. */
  const withSweepTimeout = async <T>(
    timeoutMs: number,
    run: () => Promise<T>
  ): Promise<T> => {
    const { setTimeout: realSetTimeout } = globalThis
    const shortSetTimeout = (
      callback: () => void,
      ms?: number
    ): ReturnType<typeof setTimeout> =>
      realSetTimeout(callback, ms === SWEEP_IDLE_TIMEOUT_MS ? timeoutMs : ms)
    globalThis.setTimeout = shortSetTimeout as typeof setTimeout
    try {
      return await run()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  }

  const nextConnection = async (from: WS.Server): Promise<void> =>
    await new Promise(resolve => from.once('connection', () => resolve()))

  beforeEach(async function () {
    connections = 0
    server = new WS.Server({ port: 0 })
    server.on('connection', () => {
      connections++
    })
    await new Promise(resolve => server.once('listening', resolve))
    wsUri = `ws://localhost:${(server.address() as AddressInfo).port}`
  })

  afterEach(async function () {
    for (const client of server.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
  })

  it('connects to its server once the fees load', async function () {
    const { engine, releaseFees } = await makeEngineHarness(wsUri)
    const connected = new Promise(resolve => server.once('connection', resolve))

    const started = engine.startEngine()
    releaseFees()
    await connected
    await engine.killEngine()
    await started

    expect(connections).to.be.greaterThan(0)
  })

  it('stays offline when killed while the fees load', async function () {
    const { engine, releaseFees } = await makeEngineHarness(wsUri)

    const started = engine.startEngine()
    await engine.killEngine()
    releaseFees()
    await started
    await delay(500)

    expect(connections).to.equal(0)
  })

  it('stays offline when killed during a resync', async function () {
    const { engine, releaseFees } = await makeEngineHarness(wsUri)
    releaseFees()

    const resynced = engine.resyncBlockchain()
    await engine.killEngine()
    await resynced
    await delay(500)

    expect(connections).to.equal(0)
  })

  it('ends a private key sweep when killed', async function () {
    const { engine } = await makeEngineHarness(wsUri)
    const connected = nextConnection(server)

    // The server never answers, so the sweep is still syncing at the logout:
    const swept = failSweep(engine)
    await connected
    await engine.killEngine()

    expect(String(await swept)).to.include('stopped before the sweep finished')
    await delay(200)
    expect(server.clients.size).to.equal(0)
  })

  it('ends a sweep killed before it connects', async function () {
    const { engine } = await makeEngineHarness(wsUri)

    const swept = failSweep(engine)
    await engine.killEngine()

    expect(String(await swept)).to.include('stopped before the sweep finished')
    await delay(200)
    expect(connections).to.equal(0)
  })

  it('keeps a sweep running through a resync', async function () {
    const { engine, releaseFees } = await makeEngineHarness(wsUri)
    releaseFees()
    const connected = nextConnection(server)
    let isSettled = false
    const swept = failSweep(engine).then(error => {
      isSettled = true
      return error
    })
    await connected

    await engine.resyncBlockchain()
    await delay(100)
    expect(isSettled).to.equal(false)

    await engine.killEngine()
    expect(String(await swept)).to.include('stopped before the sweep finished')
  })

  it('moves a sweep to the new server on a settings change', async function () {
    const { engine } = await makeEngineHarness(wsUri)
    const newServer = new WS.Server({ port: 0 })
    await new Promise(resolve => newServer.once('listening', resolve))
    const { port } = newServer.address() as AddressInfo
    try {
      const connected = nextConnection(server)
      const swept = failSweep(engine)
      await connected

      const moved = nextConnection(newServer)
      await engine.changeUserSettings({
        enableCustomServers: true,
        blockbookServers: [`ws://localhost:${port}`]
      })
      await moved
      await delay(200)
      expect(server.clients.size).to.equal(0)

      await engine.killEngine()
      expect(String(await swept)).to.include(
        'stopped before the sweep finished'
      )
    } finally {
      for (const client of newServer.clients) client.terminate()
      await new Promise(resolve => newServer.close(resolve))
    }
  })

  it('connects two sweeps that run at once', async function () {
    const { engine } = await makeEngineHarness(wsUri)

    const sweeps = [failSweep(engine), failSweep(engine)]
    await delay(1000)
    expect(connections).to.equal(2)

    await engine.killEngine()
    for (const error of await Promise.all(sweeps)) {
      expect(String(error)).to.include('stopped before the sweep finished')
    }
  })

  it('ends a sweep killed while its keys load', async function () {
    const { engine } = await makeEngineHarness(wsUri)
    let killed: Promise<void> | undefined
    const keys = watchKeyLoads(() => {
      killed = engine.killEngine()
    })

    const error = await failSweep(engine, keys)
    await killed

    expect(String(error)).to.include('stopped before the sweep finished')
    await delay(200)
    expect(connections).to.equal(0)
  })

  it('ends a sweep that a settings change cannot start again', async function () {
    const { engine } = await makeEngineHarness(wsUri)
    const connected = nextConnection(server)
    const keys = watchKeyLoads(loads => {
      if (loads > 1) throw new Error('fake key failure')
    })
    const swept = failSweep(engine, keys)
    await connected

    await engine
      .changeUserSettings({
        enableCustomServers: true,
        blockbookServers: [`${wsUri}/moved`]
      })
      .catch(noOp)

    expect(String(await swept)).to.include('fake key failure')
  })

  it('waits as long as its server keeps answering', async function () {
    const { engine } = await makeEngineHarness(wsUri)
    const ANSWER_MS = 150
    const TIMEOUT_MS = 400
    server.on('connection', ws => {
      // Answers one request at a time, each well within the timeout:
      let answered = Promise.resolve()
      ws.on('message', message => {
        const { id, method, params } = JSON.parse(String(message))
        const replies: { [method: string]: unknown } = {
          getAccountInfo: {
            address: params?.descriptor,
            balance: '0',
            totalReceived: '0',
            totalSent: '0',
            txs: 0,
            unconfirmedBalance: '0',
            unconfirmedTxs: 0,
            page: 1,
            totalPages: 1,
            itemsOnPage: 100
          },
          getAccountUtxo: [],
          getInfo: {
            name: 'Bitcoin',
            shortcut: 'BTC',
            decimals: 8,
            version: '0.0.0',
            bestHeight: 1,
            bestHash: '00',
            block0Hash: '00',
            testnet: false
          },
          ping: {},
          subscribeAddresses: { subscribed: true },
          subscribeNewBlock: { subscribed: true }
        }
        answered = answered.then(async () => {
          await delay(ANSWER_MS)
          ws.send(JSON.stringify({ id, data: replies[method] }))
        })
      })
    })

    const startTime = Date.now()
    const error = await withSweepTimeout(
      TIMEOUT_MS,
      async () => await failSweep(engine)
    )

    // The sweep reached its end, which took longer than one timeout:
    expect(String(error)).to.include('Private key has no funds')
    expect(Date.now() - startTime).to.be.greaterThan(TIMEOUT_MS)
  })

  it('gives up on a sweep that no server answers', async function () {
    const { engine } = await makeEngineHarness(wsUri)

    const error = await withSweepTimeout(
      200,
      async () => await failSweep(engine)
    )

    expect(String(error)).to.include('No server answered')
    await delay(200)
    expect(server.clients.size).to.equal(0)
  })
})
