import { expect } from 'chai'
import { makeFakeIo } from 'edge-core-js'

import {
  makePluginState,
  PluginState
} from '../../../src/common/plugin/PluginState'
import { makePluginStore } from '../../../src/common/plugin/pluginStore'
import { UtxoEngineProcessor } from '../../../src/common/utxobased/engine/UtxoEngineProcessor'
import { testLog } from '../../util/testLog'
import {
  makeFakeLog,
  makeMemoryPluginStore,
  makeRecordingLog
} from '../../utils'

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
      pluginId: 'bitcoin',
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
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

    await new Promise(resolve => setTimeout(resolve, 75))

    expect(pluginState.isServerQuarantined('wss://a.test')).to.equal(false)
    expect(pluginState.hasQuarantinedServers()).to.equal(false)
    expect(pluginState.getLocalServers(10)).to.have.members(SERVERS)
  })

  it('lists live quarantines in dumpData without expired ones', async () => {
    pluginState.quarantineServer('wss://a.test')
    pluginState.quarantineServer('wss://b.test', 10)
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(pluginState.dumpData().quarantinedServers).to.deep.equal([
      'wss://a.test'
    ])
  })
})

describe('PluginState server cache', function () {
  it('saves again after a failed save, and logs each result once', async () => {
    const { log, lines } = makeRecordingLog()
    const database = makeMemoryPluginStore()
    const pluginStore = makePluginStore(database, testLog)
    let failing = true
    let saves = 0
    const pluginState = makePluginState({
      currencyCode: 'BTC',
      defaultSettings: {
        blockbookServers: SERVERS,
        enableCustomServers: false
      },
      infoPayload: undefined,
      io: makeFakeIo(),
      log,
      pluginId: 'bitcoin',
      pluginStore: {
        ...pluginStore,
        saveServerCache: async cache => {
          ++saves
          if (failing) throw new Error('disk full')
          await pluginStore.saveServerCache(cache)
        }
      }
    })
    await pluginState.load()
    await pluginState.refreshServers()
    // Loading starts a refresh of its own in the background:
    await new Promise(resolve => setTimeout(resolve, 20))
    const errors = lines.filter(line => line.level === 'error')
    expect(errors.length).equals(saves)
    expect(errors[0].text).includes('bitcoin - cannot save the server cache')
    expect(errors[0].text).includes('disk full')

    // The failure left the cache unsaved, so the next refresh writes it:
    failing = false
    const failedSaves = saves
    await pluginState.refreshServers()
    expect(saves).equals(failedSaves + 1)
    expect(lines.filter(line => line.level === 'error').length).equals(
      errors.length
    )
    const saved = await pluginStore.loadServerCache()
    expect(Object.keys(saved?.internalServers ?? {})).to.have.members(SERVERS)
  })
  it('keeps a failed save pending when no score changes', async () => {
    let saves = 0
    const pluginState = makePluginState({
      currencyCode: 'BTC',
      // With no servers, a refresh changes no score:
      defaultSettings: { blockbookServers: [], enableCustomServers: false },
      infoPayload: undefined,
      io: makeFakeIo(),
      log: testLog,
      pluginId: 'bitcoin',
      pluginStore: {
        ...makePluginStore(makeMemoryPluginStore(), testLog),
        saveServerCache: async () => {
          if (++saves === 1) throw new Error('disk full')
        }
      }
    })
    await pluginState.clearCache()
    await pluginState.refreshServers()
    expect(saves).equals(1)
    await pluginState.refreshServers()
    expect(saves).equals(2)
    await pluginState.refreshServers()
    expect(saves).equals(2)
  })
})

describe('PluginState with a slow disk', function () {
  const settings = {
    currencyCode: 'BTC',
    defaultSettings: { blockbookServers: SERVERS, enableCustomServers: false },
    infoPayload: undefined,
    io: makeFakeIo(),
    log: testLog,
    pluginId: 'bitcoin'
  }
  const customServers = {
    blockbookServers: ['wss://custom.test'],
    enableCustomServers: true
  }
  const settle = async (): Promise<void> =>
    await new Promise(resolve => setTimeout(resolve, 20))

  /** Only the parts the plugin state calls. */
  const makeFakeEngine = (
    overrides: Partial<UtxoEngineProcessor>
  ): UtxoEngineProcessor => {
    const engine: unknown = {
      processedPercent: 1,
      getServerList: () => SERVERS,
      refillServers: () => {},
      setServerList: () => {},
      start: async () => {},
      stop: async () => {},
      ...overrides
    }
    return engine as UtxoEngineProcessor
  }

  it('saves again after a change during a save', async function () {
    let saves = 0
    let finishSave: () => void = () => {}
    const pluginState = makePluginState({
      ...settings,
      // With no servers, a refresh changes nothing by itself:
      defaultSettings: { blockbookServers: [], enableCustomServers: false },
      pluginStore: {
        ...makePluginStore(makeMemoryPluginStore(), testLog),
        saveServerCache: async () => {
          ++saves
          await new Promise<void>(resolve => (finishSave = resolve))
        }
      }
    })
    await pluginState.clearCache()
    const refreshing = pluginState.refreshServers()
    await settle()
    expect(saves).equals(1)
    await pluginState.clearCache()
    finishSave()
    await refreshing

    const again = pluginState.refreshServers()
    await settle()
    expect(saves).equals(2)
    finishSave()
    await again
  })

  it('keeps new settings when the stored servers load late', async function () {
    const memory = makePluginStore(makeMemoryPluginStore(), testLog)
    let finishLoad: () => void = () => {}
    const pluginState = makePluginState({
      ...settings,
      pluginStore: {
        ...memory,
        loadServerCache: async () => {
          await new Promise<void>(resolve => (finishLoad = resolve))
          return {
            customServers: {},
            enableCustomServers: false,
            internalServers: {}
          }
        }
      }
    })
    const loading = pluginState.load()
    const updating = pluginState.updateServers(customServers)
    await settle()
    finishLoad()
    await Promise.all([loading, updating])
    await settle()
    expect(pluginState.getLocalServers(10)).deep.equals(['wss://custom.test'])
  })

  it('leaves an engine off when it is killed during a server change', async function () {
    const pluginState = makePluginState({
      ...settings,
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
    })
    const started: string[] = []
    const kept = makeFakeEngine({
      start: async () => {
        started.push('kept')
      }
    })
    const killed = makeFakeEngine({
      start: async () => {
        started.push('killed')
      },
      // The kill arrives while the server change stops the engine:
      stop: async () => pluginState.removeEngine(killed)
    })
    pluginState.addEngine(killed)
    pluginState.addEngine(kept)
    await pluginState.updateServers(customServers)
    expect(started).deep.equals(['kept'])
  })

  it('restarts the other engines when one cannot start', async function () {
    const { log, lines } = makeRecordingLog()
    const pluginState = makePluginState({
      ...settings,
      log,
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
    })
    let isStarted = false
    pluginState.addEngine(
      makeFakeEngine({
        start: async () => {
          throw new Error('disk failed')
        }
      })
    )
    pluginState.addEngine(
      makeFakeEngine({
        start: async () => {
          isStarted = true
        }
      })
    )
    await pluginState.updateServers(customServers)
    expect(isStarted).equals(true)
    const errors = lines.filter(line => line.level === 'error')
    expect(errors.length).equals(1)
    expect(errors[0].text).includes('disk failed')
  })

  it('stops the engines once for a change every wallet reports', async function () {
    const pluginState = makePluginState({
      ...settings,
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
    })
    let starts = 0
    let stops = 0
    pluginState.addEngine(
      makeFakeEngine({
        start: async () => {
          ++starts
        },
        stop: async () => {
          ++stops
          await settle()
        }
      })
    )
    await Promise.all([
      pluginState.updateServers(customServers),
      pluginState.updateServers({ ...customServers })
    ])
    expect([stops, starts]).deep.equals([1, 1])
  })

  it('leaves the engines alone when a repeat changes nothing in effect', async function () {
    const pluginState = makePluginState({
      ...settings,
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
    })
    let stops = 0
    pluginState.addEngine(
      makeFakeEngine({
        stop: async () => {
          ++stops
        }
      })
    )
    const servers = customServers.blockbookServers
    // On with no servers and off with a list kept both mean the usual ones:
    const same = [
      { blockbookServers: [], enableCustomServers: true },
      { blockbookServers: servers, enableCustomServers: false },
      { blockbookServers: [], enableCustomServers: false }
    ]
    for (const update of [...same, ...same]) {
      await pluginState.updateServers(update)
    }
    expect(stops).equals(0)

    await pluginState.updateServers(customServers)
    expect(stops).equals(1)
    for (const update of [...same, ...same]) {
      await pluginState.updateServers(update)
    }
    expect(stops).equals(2)
    expect(pluginState.getLocalServers(10)).not.includes('wss://custom.test')
  })

  it('changes the servers again after a failed change', async function () {
    const pluginState = makePluginState({
      ...settings,
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
    })
    const broken = makeFakeEngine({
      stop: async () => {
        throw new Error('cannot stop')
      }
    })
    pluginState.addEngine(broken)
    const outcome = await pluginState.updateServers(customServers).then(
      () => 'changed',
      (error: unknown) => String(error)
    )
    expect(outcome).equals('Error: cannot stop')

    pluginState.removeEngine(broken)
    await pluginState.updateServers(customServers)
    expect(pluginState.getLocalServers(10)).deep.equals(['wss://custom.test'])
  })

  it('logs no server password', async function () {
    const { log, lines } = makeRecordingLog()
    const pluginState = makePluginState({
      ...settings,
      log,
      pluginStore: makePluginStore(makeMemoryPluginStore(), testLog)
    })
    const uri = 'wss://user:hunter2@custom.test/ws?token=sesame'
    await pluginState.updateServers({
      blockbookServers: [uri],
      enableCustomServers: true
    })
    pluginState.serverScoreUp(uri, 100)
    pluginState.serverScoreDown(uri)
    pluginState.quarantineServer(uri)
    const text = lines.map(line => line.text).join('\n')
    expect(text).includes('wss://custom.test')
    expect(text).not.includes('hunter2')
    expect(text).not.includes('sesame')
  })
})
