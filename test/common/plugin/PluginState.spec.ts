import { expect } from 'chai'
import { Disklet, makeMemoryDisklet } from 'disklet'
import { makeFakeIo } from 'edge-core-js'

import {
  makePluginState,
  PluginState
} from '../../../src/common/plugin/PluginState'
import { UtxoEngineProcessor } from '../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { delay } from '../../../src/util/delay'
import { makeFakeLog } from '../../utils'

const SERVERS = ['wss://a.test', 'wss://b.test', 'wss://c.test']

describe('PluginState server quarantine', function () {
  let pluginState: PluginState

  beforeEach(async () => {
    pluginState = makePluginState({
      currencyCode: 'BTC',
      defaultSettings: {
        blockbookServers: SERVERS,
        enableCustomServers: false
      },
      infoPayload: undefined,
      io: makeFakeIo(),
      log: makeFakeLog(),
      pluginDisklet: makeMemoryDisklet(),
      pluginId: 'bitcoin'
    })
    await pluginState.load()
  })

  it('serves every configured server by default', () => {
    expect(pluginState.getLocalServers(10)).to.have.members(SERVERS)
    expect(pluginState.isServerQuarantined('wss://a.test')).to.equal(false)
    expect(pluginState.hasQuarantinedServers()).to.equal(false)
  })

  it('withholds a quarantined server from getLocalServers', () => {
    pluginState.quarantineServer('wss://a.test')

    expect(pluginState.isServerQuarantined('wss://a.test')).to.equal(true)
    expect(pluginState.hasQuarantinedServers()).to.equal(true)
    expect(pluginState.getLocalServers(10)).to.have.members([
      'wss://b.test',
      'wss://c.test'
    ])
  })

  it('fills the wanted count from unquarantined servers', () => {
    pluginState.quarantineServer('wss://a.test')

    expect(pluginState.getLocalServers(2)).to.have.members([
      'wss://b.test',
      'wss://c.test'
    ])
  })

  it('releases a server once its quarantine expires', async () => {
    pluginState.quarantineServer('wss://a.test', 50)
    expect(pluginState.isServerQuarantined('wss://a.test')).to.equal(true)

    await delay(75)

    expect(pluginState.isServerQuarantined('wss://a.test')).to.equal(false)
    expect(pluginState.hasQuarantinedServers()).to.equal(false)
    expect(pluginState.getLocalServers(10)).to.have.members(SERVERS)
  })

  it('lists live quarantines in dumpData without expired ones', async () => {
    pluginState.quarantineServer('wss://a.test')
    pluginState.quarantineServer('wss://b.test', 10)
    await delay(25)

    expect(pluginState.dumpData().quarantinedServers).to.deep.equal([
      'wss://a.test'
    ])
  })
})

describe('PluginState.updateServers', function () {
  let pluginDisklet: Disklet
  let pluginState: PluginState
  let starts: number
  let engineProcessor: UtxoEngineProcessor

  beforeEach(async () => {
    pluginDisklet = makeMemoryDisklet()
    pluginState = makePluginState({
      currencyCode: 'BTC',
      defaultSettings: {
        blockbookServers: SERVERS,
        enableCustomServers: false
      },
      infoPayload: undefined,
      io: makeFakeIo(),
      log: makeFakeLog(),
      pluginDisklet,
      pluginId: 'bitcoin'
    })
    await pluginState.load()

    starts = 0
    // Only the calls updateServers makes:
    engineProcessor = ({
      async start(): Promise<void> {
        starts++
      },
      async stop(): Promise<void> {},
      refillServers(): void {},
      setServerList(): void {}
    } as unknown) as UtxoEngineProcessor
    pluginState.addEngine(engineProcessor)
  })

  it('restarts its engines with the new servers', async () => {
    await pluginState.updateServers({
      blockbookServers: ['wss://d.test'],
      enableCustomServers: true
    })

    expect(starts).to.equal(1)
  })

  it('leaves an engine stopped once a logout removes it', async () => {
    const update = pluginState.updateServers({
      blockbookServers: ['wss://d.test'],
      enableCustomServers: true
    })
    // The logout lands while the update waits on its disk writes:
    pluginState.removeEngine(engineProcessor)
    await update

    expect(starts).to.equal(0)
  })

  it('restarts the other engines when one fails to start', async () => {
    const failing = ({
      ...engineProcessor,
      async start(): Promise<void> {
        throw new Error('no addresses')
      }
    } as unknown) as UtxoEngineProcessor
    pluginState.removeEngine(engineProcessor)
    pluginState.addEngine(failing)
    pluginState.addEngine(engineProcessor)

    let error: unknown
    await pluginState
      .updateServers({
        blockbookServers: ['wss://d.test'],
        enableCustomServers: true
      })
      .catch((e: unknown) => {
        error = e
      })

    expect(starts).to.equal(1)
    expect(String(error)).to.include('no addresses')

    // A failed change does not hold up the next one:
    pluginState.removeEngine(failing)
    await pluginState.updateServers({
      blockbookServers: ['wss://e.test'],
      enableCustomServers: true
    })
    expect(starts).to.equal(2)
    expect(pluginState.getLocalServers(10)).to.deep.equal(['wss://e.test'])
  })

  it('starts an engine that failed when the same change comes again', async () => {
    const settings = {
      blockbookServers: ['wss://d.test'],
      enableCustomServers: true
    }
    let failures = 2
    let recovered = 0
    pluginState.addEngine(({
      ...engineProcessor,
      async start(): Promise<void> {
        if (failures-- > 0) throw new Error('no addresses')
        recovered++
      }
    } as unknown) as UtxoEngineProcessor)
    const update = async (): Promise<unknown> =>
      await pluginState
        .updateServers(settings)
        .then(() => undefined)
        .catch((error: unknown) => error)

    // The change fails, and so does the first repeat:
    expect(String(await update())).to.include('no addresses')
    expect(String(await update())).to.include('no addresses')
    expect(await update()).to.equal(undefined)
    expect(recovered).to.equal(1)

    // Nothing is left to start, and the other engine never restarted:
    expect(await update()).to.equal(undefined)
    expect(recovered).to.equal(1)
    expect(starts).to.equal(1)
  })

  it('does not restart for a custom list that is switched off', async () => {
    await pluginState.updateServers({
      blockbookServers: ['wss://d.test'],
      enableCustomServers: false
    })

    expect(starts).to.equal(0)
    expect(pluginState.getLocalServers(10)).to.have.members(SERVERS)
  })

  it('applies overlapping changes one after the other', async () => {
    const events: string[] = []
    pluginState.removeEngine(engineProcessor)
    pluginState.addEngine(({
      ...engineProcessor,
      async start(): Promise<void> {
        events.push('start')
        await delay(20)
        events.push('started')
      },
      async stop(): Promise<void> {
        events.push('stop')
      }
    } as unknown) as UtxoEngineProcessor)

    await Promise.all([
      pluginState.updateServers({
        blockbookServers: ['wss://d.test'],
        enableCustomServers: true
      }),
      pluginState.updateServers({
        blockbookServers: ['wss://e.test'],
        enableCustomServers: true
      })
    ])

    const pass = ['stop', 'start', 'started']
    expect(events).to.deep.equal([...pass, ...pass])
    expect(pluginState.getLocalServers(10)).to.deep.equal(['wss://e.test'])
  })

  it('never saves an empty custom server list', async () => {
    const saves: string[] = []
    const { setText } = pluginDisklet
    pluginDisklet.setText = async (path, text) => {
      saves.push(text)
      await setText(path, text)
    }

    await pluginState.updateServers({
      blockbookServers: ['wss://d.test'],
      enableCustomServers: true
    })

    // The cache reaches the disk on a timer:
    while (saves.length === 0) {
      await delay(10)
    }
    for (const save of saves) expect(save).to.include('wss://d.test')
  })

  it('leaves the key in a custom server path out of dumpData', async () => {
    await pluginState.updateServers({
      blockbookServers: ['wss://d.test/fake-server-key'],
      enableCustomServers: true
    })

    const dump = JSON.stringify(pluginState.dumpData())
    expect(dump).to.include('wss://d.test/...')
    expect(dump).to.not.include('fake-server-key')
  })
})
