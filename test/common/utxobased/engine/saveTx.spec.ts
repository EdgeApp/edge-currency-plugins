import { expect } from 'chai'
import { asArray, asJSON, asObject, asOptional, asString } from 'cleaners'
import { Disklet, makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeFetchFunction,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'
import WS from 'ws'

import { AddressPath } from '../../../../src/common/plugin/types'
import { makeDataLayer } from '../../../../src/common/utxobased/db/DataLayer'
import { UtxoData } from '../../../../src/common/utxobased/db/types'
import {
  makeUtxoWalletTools,
  UtxoWalletTools
} from '../../../../src/common/utxobased/engine/UtxoWalletTools'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'
import { asPublicKey } from '../../../../src/common/utxobased/keymanager/cleaners'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import Deferred from '../../../../src/common/utxobased/network/Deferred'
import edgeCorePlugins from '../../../../src/index'
import { delay } from '../../../../src/util/delay'
import { fakeCallbacks } from '../../../util/fakeCallbacks'
import { testLog } from '../../../util/testLog'
import { waitFor } from '../../../util/waitFor'
import { makeFakeIo, makeFakeNativeIo } from '../../../utils'

const WALLET_TYPE = 'wallet:bitcoin'
const WALLET_ID = '!'
const TXID_A = 'aa'.repeat(32)
const TXID_B = 'bb'.repeat(32)
const SENT_TXID = 'cc'.repeat(32)

// Long enough for the data layer to write its changes to the disklet:
const FLUSH_WAIT_MS = 500

// Every pay-to-witness-public-key-hash address is in this one address bucket:
const ADDRESS_BUCKET = 'addressByScriptPubkey/0014.json'

// Enough transactions for a save to finish while a sync task saves them. The
// last one has a file of its own, so a case can hold the task there. The held
// read also blocks saving any other transaction, so the save must store its own
// before the task gets there:
const LAST_TX_BUCKET = 'txById/ee.json'
const HISTORY_TXIDS = [
  ...Array.from({ length: 30 }, (_, i) => `dd${String(i).padStart(62, '0')}`),
  'ee'.repeat(32)
]

// The first addresses of the receive branch:
const FIRST_PATH_BUCKET = 'tables/scriptPubkeyByPath/bip84_0/0.json'

// The address load is the only one to read this path bucket, which holds the
// receive addresses from index 50:
const LATE_PATH_BUCKET = 'scriptPubkeyByPath/bip84_0/1.json'
const LATE_USED_INDEXES = [25, 50]

// Long enough for an idle socket to wake up, which it does every 5 seconds:
const WAKE_UP_WAIT_MS = 5500

// Long enough for a sync, which can wait for more than one wake-up:
const SYNC_WAIT_MS = 20000

// Time for any update that should not follow:
const SETTLE_MS = 300

const asServerRequest = asJSON(
  asObject({
    id: asString,
    method: asString,
    params: asObject({ descriptor: asOptional(asString) })
  })
)

const makePath = (changeIndex: 0 | 1, addressIndex: number): AddressPath => ({
  format: 'bip84',
  changeIndex,
  addressIndex
})

describe('saveTx in each engine state', function () {
  this.timeout(60000)

  let plugin: EdgeCurrencyPlugin
  let keys: JsonObject
  let walletTools: UtxoWalletTools
  let fundingUtxos: UtxoData[]
  let changeScript: string

  // The stub server:
  let server: WS.Server
  let serverUri: string
  let isAnswering: boolean // whether it answers address queries
  let requests: string[]
  let answered: string[] // "method address" for each answered address query
  let heldAddress: string | undefined // its UTXO reply waits for heldReply
  let heldReply: Promise<void> | undefined
  let heldQueries: number

  let historyTxids: string[] // transactions of the first receive address

  let heldFees: Promise<void> | undefined // startEngine waits for this
  let restoreGlobals: (() => void) | undefined
  let engines: EdgeCurrencyEngine[]
  let ratios: number[]
  let onTransactions: (() => void) | undefined // called for each one
  let checkpoints: string[]
  let answeredAtFullSync: string[] // answered when the ratio reached 1

  const getScript = (path: AddressPath): string =>
    walletTools.getScriptPubkey(path).scriptPubkey

  const getAddress = (scriptPubkey: string): string =>
    walletTools.scriptPubkeyToAddress({
      changePath: makePath(0, 0),
      scriptPubkey
    }).address

  const makeUtxo = (
    txid: string,
    value: string,
    path: AddressPath
  ): UtxoData => ({
    id: `${txid}_0`,
    txid,
    vout: 0,
    value,
    scriptPubkey: getScript(path),
    script: getScript(path),
    scriptType: ScriptTypeEnum.p2wpkh,
    blockHeight: 1,
    spent: false
  })

  const answerQuery = async (
    method: string,
    address?: string
  ): Promise<unknown> => {
    switch (method) {
      case 'getInfo':
        return {
          name: 'Bitcoin',
          shortcut: 'BTC',
          decimals: 8,
          version: '1',
          bestHeight: 800000,
          bestHash: '',
          block0Hash: '',
          testnet: false
        }
      case 'ping':
        return {}
      case 'subscribeNewBlock':
      case 'subscribeAddresses':
        return { subscribed: true }
    }
    if (!isAnswering) return
    switch (method) {
      case 'getAccountUtxo':
        if (address === heldAddress) {
          heldQueries++
          await heldReply
        }
        return fundingUtxos
          .filter(utxo => getAddress(utxo.scriptPubkey) === address)
          .map(({ txid, vout, value }) => ({ txid, vout, value, height: 1 }))
      case 'getAccountInfo': {
        const script = getScript(makePath(0, 0))
        const txids = address === getAddress(script) ? historyTxids : []
        return {
          address,
          balance: '0',
          totalReceived: '0',
          totalSent: '0',
          txs: txids.length,
          transactions: txids.map((txid, index) => ({
            txid,
            hex: '',
            blockHeight: 700000 + index,
            confirmations: 1,
            blockTime: 1,
            fees: '0',
            vin: [],
            vout: [{ n: 0, value: '1', addresses: [address], hex: script }]
          })),
          unconfirmedBalance: '0',
          unconfirmedTxs: 0,
          page: 1,
          totalPages: 1,
          itemsOnPage: 25
        }
      }
    }
  }

  before(async function () {
    const factory = edgeCorePlugins.bitcoin
    if (typeof factory !== 'function') throw new Error('No bitcoin plugin')

    const io = makeFakeIo()
    const fetch: EdgeFetchFunction = async (uri, opts) => {
      if (uri.includes('networkFees')) await heldFees
      return await io.fetch(uri, opts)
    }
    plugin = factory({
      initOptions: {},
      io: { ...io, fetch },
      log: testLog,
      infoPayload: {},
      nativeIo: makeFakeNativeIo(),
      pluginDisklet: makeMemoryDisklet()
    }) as EdgeCurrencyPlugin

    const tools = await plugin.makeCurrencyTools()
    const privateKeys = await tools.createPrivateKey(WALLET_TYPE)
    const publicKeys = await tools.derivePublicKey({
      type: WALLET_TYPE,
      keys: privateKeys,
      id: WALLET_ID
    })
    keys = { ...privateKeys, ...publicKeys }
    walletTools = makeUtxoWalletTools({
      pluginInfo: bitcoin,
      publicKey: asPublicKey(publicKeys)
    })
    fundingUtxos = [
      makeUtxo(TXID_A, '100000', makePath(0, 0)),
      makeUtxo(TXID_B, '50000', makePath(0, 1))
    ]
    changeScript = getScript(makePath(1, 0))

    server = new WS.Server({ port: 0 })
    server.on('connection', socket => {
      socket.on('message', (message: string) => {
        const { id, method, params } = asServerRequest(message)
        requests.push(method)
        const { descriptor } = params
        answerQuery(method, descriptor)
          .then(data => {
            if (data == null) return
            if (descriptor != null) answered.push(`${method} ${descriptor}`)
            socket.send(JSON.stringify({ id, data }))
          })
          .catch((error: unknown) => {
            socket.send(
              JSON.stringify({ id, error: { message: String(error) } })
            )
          })
      })
    })
    const serverAddress = server.address()
    if (typeof serverAddress === 'string') throw new Error('No server port')
    serverUri = `ws://localhost:${serverAddress.port}`
  })

  after(function () {
    server.close()
  })

  beforeEach(function () {
    isAnswering = false
    requests = []
    answered = []
    heldAddress = undefined
    heldReply = undefined
    heldQueries = 0
    historyTxids = []
    heldFees = undefined
    restoreGlobals = undefined
    engines = []
    ratios = []
    onTransactions = undefined
    checkpoints = []
    answeredAtFullSync = []
  })

  afterEach(async function () {
    for (const engine of engines) await engine.killEngine()
    restoreGlobals?.()
  })

  /**
   * Makes the engines use the app's kind of socket until the case ends. Its
   * close event still fires after the engine closes it, unlike the Node one.
   */
  const useBrowserSockets = (): void => {
    const globals = { window: { WebSocket: WS }, WebSocket: WS }
    const originals = Object.keys(globals).map(name => ({
      name,
      descriptor: Object.getOwnPropertyDescriptor(globalThis, name)
    }))
    restoreGlobals = () => {
      for (const { name, descriptor } of originals) {
        Reflect.deleteProperty(globalThis, name)
        if (descriptor != null) {
          Object.defineProperty(globalThis, name, descriptor)
        }
      }
    }
    Object.assign(globalThis, globals)
  }

  const makeEngine = async (
    disklet: Disklet,
    opts: { callbacks?: EdgeCurrencyEngineCallbacks; walletId?: string } = {}
  ): Promise<EdgeCurrencyEngine> => {
    const {
      callbacks = {
        ...fakeCallbacks,
        onAddressesChecked: ratio => {
          ratios.push(ratio)
          if (ratio === 1) answeredAtFullSync = [...answered]
        },
        onSeenTxCheckpoint: checkpoint => {
          checkpoints.push(checkpoint)
        },
        onTransactions: () => onTransactions?.()
      },
      walletId = WALLET_ID
    } = opts
    const engine = await plugin.makeCurrencyEngine(
      { type: WALLET_TYPE, keys, id: walletId },
      {
        callbacks,
        customTokens: {},
        enabledTokenIds: [],
        log: testLog,
        userSettings: {
          enableCustomServers: true,
          blockbookServers: [serverUri]
        },
        walletLocalDisklet: disklet,
        walletLocalEncryptedDisklet: disklet
      }
    )
    engines.push(engine)
    return engine
  }

  /** Makes the disklet of a wallet whose lookahead is already full. */
  const makeWalletDisklet = async (
    usedAddresses: string[] = []
  ): Promise<Disklet> => {
    const disklet = makeMemoryDisklet()
    const earlierEngine = await makeEngine(disklet)
    await earlierEngine.addGapLimitAddresses(usedAddresses)
    await delay(FLUSH_WAIT_MS)
    return disklet
  }

  /**
   * Makes the disklet of a wallet that holds the funding UTXOs. Its lookahead
   * is already full, so saving the two inputs, which come first, adds no
   * address. One added that early would hide the "No addresses to process"
   * error these cases guard against. Saving the change still adds one.
   */
  const makeFundedDisklet = async (
    usedIndexes: number[] = []
  ): Promise<Disklet> => {
    const disklet = await makeWalletDisklet([
      ...fundingUtxos.map(utxo => getAddress(utxo.scriptPubkey)),
      ...usedIndexes.map(index => getAddress(getScript(makePath(0, index))))
    ])
    const dataLayer = await makeDataLayer({ disklet })
    for (const utxo of fundingUtxos) {
      const addressData = await dataLayer.fetchAddress(utxo.scriptPubkey)
      if (addressData == null) throw new Error('Missing funded address')
      await dataLayer.saveAddress({ ...addressData, balance: utxo.value })
      await dataLayer.saveUtxo(utxo)
    }
    await delay(FLUSH_WAIT_MS)
    return disklet
  }

  /** Spends both funding UTXOs, with one outside output and one change. */
  const makeSentTx = (): EdgeTransaction => ({
    blockHeight: 0,
    currencyCode: 'BTC',
    date: 0,
    isSend: true,
    memos: [],
    nativeAmount: '-40300',
    networkFee: '300',
    networkFees: [],
    otherParams: {
      ourScriptPubkeys: [],
      psbt: {
        base64: '',
        inputs: fundingUtxos.map(utxo => ({
          hash: Buffer.from(utxo.txid, 'hex').reverse(),
          index: utxo.vout,
          scriptPubkey: Buffer.from(utxo.scriptPubkey, 'hex'),
          sequence: 0xffffffff,
          value: Number(utxo.value)
        })),
        outputs: [
          {
            scriptPubkey: Buffer.from('0014' + '11'.repeat(20), 'hex'),
            value: 40000
          },
          { scriptPubkey: Buffer.from(changeScript, 'hex'), value: 109700 }
        ]
      }
    },
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId: null,
    txid: SENT_TXID,
    walletId: WALLET_ID
  })

  const expectSaved = async (disklet: Disklet): Promise<void> => {
    await delay(FLUSH_WAIT_MS)
    const dataLayer = await makeDataLayer({ disklet })
    const [inputA, inputB, change] = await dataLayer.fetchUtxos({
      utxoIds: [`${TXID_A}_0`, `${TXID_B}_0`, `${SENT_TXID}_1`]
    })
    expect(inputA?.spent).equals(true)
    expect(inputB?.spent).equals(true)
    expect(change?.spent).equals(false)
    expect(change?.value).equals('109700')
  }

  /** Holds each read of a file until the case resolves `read`. */
  const holdReads = (
    disklet: Disklet,
    file: string
  ): { disklet: Disklet; isHeld: () => boolean; read: Deferred<void> } => {
    const read = new Deferred<void>()
    let isHeld = false
    return {
      disklet: {
        ...disklet,
        getText: async path => {
          if (path.endsWith(file)) {
            isHeld = true
            await read.promise
          }
          return await disklet.getText(path)
        }
      },
      isHeld: () => isHeld,
      read
    }
  }

  /**
   * Starts the engine, but holds it at its fee fetch while its servers connect.
   * Resolves once they have, to a function that lets the start finish. A case
   * saves after this, not before, because the resync that connects the servers
   * also empties the file cache that all wallets share.
   */
  const startWithServersConnected = async (
    engine: EdgeCurrencyEngine
  ): Promise<() => Promise<void>> => {
    const fees = new Deferred<void>()
    heldFees = fees.promise
    requests = []
    isAnswering = true
    const started = engine.startEngine()

    // A resync of one wallet connects the servers of every other wallet:
    const otherEngine = await makeEngine(makeMemoryDisklet(), {
      callbacks: fakeCallbacks,
      walletId: 'other'
    })
    const resynced = otherEngine.resyncBlockchain()
    await waitFor(() => requests.includes('subscribeNewBlock'))

    return async () => {
      fees.resolve()
      await Promise.all([started, resynced])
    }
  }

  /** Whether the queries include both that an address needs to sync. */
  const isSynced = (path: AddressPath, queries: string[]): boolean => {
    const address = getAddress(getScript(path))
    return (
      queries.includes(`getAccountUtxo ${address}`) &&
      queries.includes(`getAccountInfo ${address}`)
    )
  }

  const expectNoProgress = (): void => {
    expect(ratios).deep.equals([])
    expect(checkpoints).deep.equals([])
  }

  const expectFullSync = async (checkpoint = '0'): Promise<void> => {
    await waitFor(() => ratios.includes(1), SYNC_WAIT_MS)
    await delay(SETTLE_MS)
    for (let i = 1; i < ratios.length; i++) {
      expect(ratios[i]).greaterThan(ratios[i - 1])
    }
    expect(ratios[ratios.length - 1]).equals(1)
    expect(checkpoints).deep.equals([checkpoint])
  }

  it('saves on an engine that never started', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)

    await engine.saveTx(makeSentTx())
    await expectSaved(disklet)
    expectNoProgress()
  })

  it('saves while the engine is starting', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)
    const fees = new Deferred<void>()
    heldFees = fees.promise
    const started = engine.startEngine()

    await engine.saveTx(makeSentTx())
    await expectSaved(disklet)
    expectNoProgress()

    fees.resolve()
    await started
  })

  it('syncs once started when its servers connect early', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)
    const finishStart = await startWithServersConnected(engine)

    // The open socket finds the address that the save adds when it wakes up:
    await engine.saveTx(makeSentTx())
    await delay(WAKE_UP_WAIT_MS)
    expectNoProgress()

    await finishStart()
    await expectFullSync()
  })

  it('syncs once restarted when its servers connect early', async function () {
    useBrowserSockets()
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)
    await engine.startEngine()
    await waitFor(() => requests.includes('getAccountUtxo'), SYNC_WAIT_MS)

    // The close event of the socket queues the unanswered queries again:
    await engine.killEngine()
    const finishStart = await startWithServersConnected(engine)

    await engine.saveTx(makeSentTx())
    await delay(WAKE_UP_WAIT_MS)
    expectNoProgress()

    await finishStart()
    await expectFullSync()
  })

  it('connects no server once stopped during the address load', async function () {
    const { disklet, isHeld, read } = holdReads(
      await makeFundedDisklet(LATE_USED_INDEXES),
      LATE_PATH_BUCKET
    )
    const engine = await makeEngine(disklet)
    isAnswering = true
    const started = engine.startEngine()
    await waitFor(isHeld)
    await engine.killEngine()
    read.resolve()
    await started

    await engine.saveTx(makeSentTx())
    await expectSaved(disklet)
    expect(requests).deep.equals([])
    expectNoProgress()

    await engine.startEngine()
    await expectFullSync()
  })

  it('waits for the second address load after a restart during the first', async function () {
    const { disklet, isHeld, read } = holdReads(
      await makeFundedDisklet(LATE_USED_INDEXES),
      LATE_PATH_BUCKET
    )
    const engine = await makeEngine(disklet)
    const started = engine.startEngine()
    await waitFor(isHeld)
    await engine.killEngine()
    const finishStart = await startWithServersConnected(engine)

    // The first load ends before the second one begins:
    read.resolve()
    await started
    await engine.saveTx(makeSentTx())
    await delay(WAKE_UP_WAIT_MS)
    expectNoProgress()

    await finishStart()
    await expectFullSync()
  })

  it('fails a restart whose load replaces one that fails', async function () {
    const walletDisklet = await makeWalletDisklet()

    // Point the first path at a script that the wallet cannot derive. That
    // script has no address row, so every load tries to repair the path, and
    // the repair throws because the scripts differ:
    const pathBucket = asJSON(asArray(asString))(
      await walletDisklet.getText(FIRST_PATH_BUCKET)
    )
    pathBucket[0] = `a914${'ff'.repeat(20)}87`
    await walletDisklet.setText(FIRST_PATH_BUCKET, JSON.stringify(pathBucket))

    const { disklet, isHeld, read } = holdReads(walletDisklet, ADDRESS_BUCKET)
    const engine = await makeEngine(disklet)
    const start = async (): Promise<string> =>
      await engine.startEngine().then(
        () => 'started',
        (error: unknown) => String(error)
      )
    const started = start()

    // The held read is part of the repair, which a stop does not end:
    await waitFor(isHeld)
    await engine.killEngine()
    const restarted = start()
    await delay(SETTLE_MS)

    // The first load fails while the second one is under way:
    read.resolve()
    for (const outcome of await Promise.all([started, restarted])) {
      expect(outcome).includes('existing path, but different script pubkey')
    }
  })

  it('keeps the balance of a save during the address load', async function () {
    const { disklet, isHeld, read } = holdReads(
      await makeFundedDisklet(),
      ADDRESS_BUCKET
    )
    const engine = await makeEngine(disklet)
    const started = engine.startEngine()
    await waitFor(isHeld)

    // The load reads the old input balances before the save changes them:
    const saved = engine.saveTx(makeSentTx())
    read.resolve()
    await Promise.all([started, saved])
    await expectSaved(disklet)
    expect(engine.getBalance({ tokenId: null })).equals('109700')
  })

  it('keeps the balance of a save when a stop ends the load', async function () {
    const { disklet, isHeld, read } = holdReads(
      await makeFundedDisklet(),
      ADDRESS_BUCKET
    )
    const engine = await makeEngine(disklet)
    const started = engine.startEngine()
    await waitFor(isHeld)
    await engine.killEngine()

    const saved = engine.saveTx(makeSentTx())
    read.resolve()
    await Promise.all([started, saved])
    await expectSaved(disklet)
    expect(engine.getBalance({ tokenId: null })).equals('109700')
  })

  it('keeps the balance of a save when a restart replaces the load', async function () {
    const addresses = holdReads(
      await makeFundedDisklet(LATE_USED_INDEXES),
      ADDRESS_BUCKET
    )
    const latePaths = holdReads(addresses.disklet, LATE_PATH_BUCKET)
    const engine = await makeEngine(latePaths.disklet)
    const started = engine.startEngine()
    await waitFor(addresses.isHeld)

    // The first load reads the old input balances, and the save changes them
    // before that load ends:
    const saved = engine.saveTx(makeSentTx())
    addresses.read.resolve()
    await saved
    await waitFor(latePaths.isHeld)
    await engine.killEngine()
    const restarted = engine.startEngine()
    await delay(SETTLE_MS)

    latePaths.read.resolve()
    await Promise.all([started, restarted])
    await expectSaved(latePaths.disklet)
    expect(engine.getBalance({ tokenId: null })).equals('109700')
  })

  it('saves on an engine stopped before it synced, then syncs', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)
    await engine.startEngine()
    await waitFor(() => requests.includes('getAccountUtxo'), SYNC_WAIT_MS)
    await engine.killEngine()

    await engine.saveTx(makeSentTx())
    await expectSaved(disklet)
    expectNoProgress()

    isAnswering = true
    await engine.startEngine()
    await expectFullSync()
  })

  it('reports nothing once stopped while a reply is being saved', async function () {
    const { disklet, isHeld, read } = holdReads(
      await makeFundedDisklet(),
      LAST_TX_BUCKET
    )
    const engine = await makeEngine(disklet)
    isAnswering = true
    historyTxids = HISTORY_TXIDS

    // Stop and save as the sync task saves the first transaction of its reply:
    const saved = new Promise<void>((resolve, reject) => {
      onTransactions = () => {
        onTransactions = undefined
        ratios = []
        engine
          .killEngine()
          .then(async () => await engine.saveTx(makeSentTx()))
          .then(resolve, reject)
      }
    })
    await engine.startEngine()
    await saved

    // The save added an address, and the task has yet to end:
    await waitFor(isHeld)
    read.resolve()
    await expectSaved(disklet)
    expectNoProgress()

    await engine.startEngine()
    await expectFullSync('700030')
  })

  it('syncs from start to finish after an earlier save', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)

    // Saving the change adds an address before the engine loads the others:
    await engine.saveTx(makeSentTx())
    expectNoProgress()

    isAnswering = true
    await engine.startEngine()
    await expectFullSync()
  })

  it('reports sync progress on a started engine', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)
    isAnswering = true
    await engine.startEngine()
    await expectFullSync()
  })

  it('syncs an address the last UTXO reply adds before 1', async function () {
    const engine = await makeEngine(await makeWalletDisklet())
    isAnswering = true
    const reply = new Deferred<void>()
    heldAddress = getAddress(getScript(makePath(0, 1)))
    heldReply = reply.promise
    await engine.startEngine()

    // The first funding UTXO adds the last address the sync can reach:
    await waitFor(
      () => heldQueries > 0 && isSynced(makePath(0, 25), answered),
      SYNC_WAIT_MS
    )
    await delay(SETTLE_MS)
    expect(ratios[ratios.length - 1]).lessThan(1)

    // The second funding UTXO, in the held reply, adds one more:
    reply.resolve()
    await expectFullSync()
    expect(isSynced(makePath(0, 26), answeredAtFullSync)).equals(true)
  })

  it('reaches 1 when a transaction is saved during the sync', async function () {
    const disklet = await makeFundedDisklet()
    const engine = await makeEngine(disklet)
    isAnswering = true
    const reply = new Deferred<void>()
    heldAddress = getAddress(changeScript)
    heldReply = reply.promise
    await engine.startEngine()
    await waitFor(() => heldQueries > 0 && ratios.length > 0, SYNC_WAIT_MS)
    expect(ratios[ratios.length - 1]).lessThan(1)

    // The save does not count the change address, only its held query does.
    // The rest of the sync ends with the address that the save adds:
    await engine.saveTx(makeSentTx())
    await waitFor(() => isSynced(makePath(1, 25), answered), SYNC_WAIT_MS)
    await delay(SETTLE_MS)
    expect(ratios[ratios.length - 1]).lessThan(1)
    expect(checkpoints).deep.equals([])

    reply.resolve()
    await expectFullSync()
  })
})
