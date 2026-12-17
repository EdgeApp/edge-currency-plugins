import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeFetchResponse,
  makeFakeIo
} from 'edge-core-js'
import WS from 'ws'

import edgeCorePlugins from '../../../../src/index'
import { noOp, testLog } from '../../../util/testLog'
import { makeFakeNativeIo } from '../../../utils'

const WS_PORT = 8562
const WS_URI = `ws://localhost:${WS_PORT}`
const NETWORK_FEES_PATH = '/v1/networkFees/'

const failedResponse = ({
  ok: false,
  status: 500,
  json: async () => ({})
} as unknown) as EdgeFetchResponse

const wait = async (ms: number): Promise<void> =>
  await new Promise(resolve => setTimeout(resolve, ms))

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
const makeEngineHarness = async (): Promise<EngineHarness> => {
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
      userSettings: { enableCustomServers: true, blockbookServers: [WS_URI] }
    }
  )
  // Engine creation applies the server settings without waiting for them:
  await wait(200)
  return { engine, releaseFees }
}

describe('UtxoEngine start and kill', function () {
  this.timeout(10000)

  let server: WS.Server
  let connections = 0

  beforeEach(async function () {
    connections = 0
    server = new WS.Server({ port: WS_PORT })
    server.on('connection', () => {
      connections++
    })
    await new Promise(resolve => server.once('listening', resolve))
  })

  afterEach(async function () {
    for (const client of server.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
  })

  it('connects to its server once the fees load', async function () {
    const { engine, releaseFees } = await makeEngineHarness()
    const connected = new Promise(resolve => server.once('connection', resolve))

    const started = engine.startEngine()
    releaseFees()
    await connected
    await engine.killEngine()
    await started

    expect(connections).to.be.greaterThan(0)
  })

  it('stays offline when killed while the fees load', async function () {
    const { engine, releaseFees } = await makeEngineHarness()

    const started = engine.startEngine()
    await engine.killEngine()
    releaseFees()
    await started
    await wait(500)

    expect(connections).to.equal(0)
  })

  it('stays offline when killed during a resync', async function () {
    const { engine, releaseFees } = await makeEngineHarness()
    releaseFees()

    const resynced = engine.resyncBlockchain()
    await engine.killEngine()
    await resynced
    await wait(500)

    expect(connections).to.equal(0)
  })
})
