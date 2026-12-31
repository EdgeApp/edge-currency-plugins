import { add, gt, sub } from 'biggystring'
import { assert } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeTransaction,
  EdgeTransactionEvent,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { afterEach, before, beforeEach, describe, it } from 'mocha'

import edgeCorePlugins from '../../../../src/index'
import { FakeBlockbook, makeFakeBlockbook } from '../../../util/fakeBlockbook'
import { readTransaction, verifyInputs } from '../../../util/readTransaction'
import { noOpCallbacks, testLog } from '../../../util/testLog'
import { makeFakeNativeIo } from '../../../utils'
import { key } from '../../plugin/CurrencyPlugin.fixtures/common'
import {
  HistoryEntry,
  SpendCase,
  WalletCaseFixture
} from './engine.fixtures/common'
import { fixtures } from './engine.fixtures/walletCases'

const WALLET_ID = '!'
const POLL_MS = 10

// All the waits of one test share this time. A mocha timeout is always longer,
// so a test that waits in vain fails with the name of what it waited for.
const WAIT_MS = 8000
const SPARE_MS = 2000

/** Pays the hash 11…11, which is the outside address on every chain */
const OUTSIDE_SCRIPT = `76a914${'11'.repeat(20)}88ac`

/** These sign in ways that verifyInputs does not know */
const UNVERIFIED_PLUGINS = ['bitcoincash', 'ecash', 'groestlcoin']

interface StartedWallet {
  engine: EdgeCurrencyEngine
  server: FakeBlockbook

  // Every transaction event the engine sent, oldest first
  events: EdgeTransactionEvent[]

  // What the engine last reported through its other callbacks
  reported: Reported
}

/**
 * While the engine runs, the app shows the values from these callbacks. It reads
 * the engine's own balance and height for display only once, when it makes the
 * engine.
 */
interface Reported {
  balance?: string
  blockHeight?: number

  // A sync ends at 1
  progress: number
}

interface TestRun {
  deadline: number
  ended: boolean

  // What a fake server could not answer. The test fails with it.
  serverError?: Error

  // What closes everything the test opened, oldest first
  closers: Array<() => Promise<void>>
}

let testRun: TestRun

/**
 * Opens something that the running test must close, and leaves the closing to
 * `afterEach`. Mocha does not stop the body of a test that timed out, so what
 * such a body still opens is closed here, and the body ends with an error.
 */
const openForTest = async <T>(
  open: () => Promise<T>,
  close: (opened: T) => Promise<void>
): Promise<T> => {
  const run = testRun
  const opened = await open()
  if (run.ended) {
    await close(opened)
    throw new Error('The test has already ended')
  }
  run.closers.push(async () => await close(opened))
  return opened
}

/**
 * Polls until a value is the expected one. Fails when the test's time is up, or
 * at once when a fake server got a request it does not know.
 */
const waitFor = async <T>(
  what: string,
  read: () => T | Promise<T>,
  expected: T
): Promise<void> => {
  const run = testRun
  let value = await read()
  while (value !== expected) {
    const { serverError } = run
    if (serverError != null) {
      // Thrown here, so afterEach does not throw it again
      run.serverError = undefined
      throw serverError
    }
    if (Date.now() > run.deadline) {
      throw new Error(
        `Timed out waiting for ${what}: got ${String(value)}, ` +
          `expected ${String(expected)}`
      )
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
    value = await read()
  }
}

/**
 * Waits until the engine reports the balance, and checks that it gives the same
 * one when asked. The report can come after the event or the progress that goes
 * with it, because Metadata saves one balance change at a time.
 */
const waitForBalance = async (
  { engine, reported }: StartedWallet,
  balance: string
): Promise<void> => {
  await waitFor('the reported balance', () => reported.balance, balance)
  assert.equal(engine.getBalance({ tokenId: null }), balance)
}

/** Waits until the engine reports that it has synced all the server knows */
const waitForSync = async (
  wallet: StartedWallet,
  { balance, blockbook }: WalletCaseFixture
): Promise<void> => {
  const { reported } = wallet
  await waitFor('the sync', () => reported.progress, 1)
  await waitFor(
    'the reported block height',
    () => reported.blockHeight,
    blockbook.blockHeight
  )
  await waitForBalance(wallet, balance)
}

/** The last event for a transaction, which is the state the app shows */
const findLastEvent = (
  events: EdgeTransactionEvent[],
  txid: string
): EdgeTransactionEvent | undefined =>
  events.filter(({ transaction }) => transaction.txid === txid).pop()

const makePlugin = ({ pluginId }: WalletCaseFixture): EdgeCurrencyPlugin => {
  const factory = edgeCorePlugins[pluginId]
  if (typeof factory !== 'function') {
    throw new TypeError(`No plugin for fixture "${pluginId}"`)
  }
  // This io rejects each fetch, so the fees are the chain's defaults. It does
  // not cover the engine's websockets: see startWallet.
  const corePlugin = factory({
    initOptions: {},
    infoPayload: {},
    io: { ...makeFakeIo(), random: () => Uint8Array.from(key) },
    log: testLog,
    nativeIo: makeFakeNativeIo(),
    pluginDisklet: makeMemoryDisklet()
  })
  return corePlugin as EdgeCurrencyPlugin
}

const makeKeys = async (fixture: WalletCaseFixture): Promise<JsonObject> => {
  const { WALLET_TYPE } = fixture
  const tools = await makePlugin(fixture).makeCurrencyTools()
  const privateKeys = await tools.createPrivateKey(WALLET_TYPE)
  const publicKeys = await tools.derivePublicKey({
    type: WALLET_TYPE,
    keys: privateKeys,
    id: WALLET_ID
  })
  return { ...privateKeys, ...publicKeys }
}

const toHistoryEntry = (tx: EdgeTransaction): HistoryEntry => ({
  txid: tx.txid,
  nativeAmount: tx.nativeAmount,
  networkFee: tx.networkFee,
  blockHeight: tx.blockHeight,
  date: tx.date,
  isSend: tx.isSend,
  ourReceiveAddresses: tx.ourReceiveAddresses
})

const getHistory = async (
  engine: EdgeCurrencyEngine
): Promise<HistoryEntry[]> => {
  const transactions = await engine.getTransactions({ tokenId: null })
  return transactions.map(toHistoryEntry)
}

/**
 * Gets the history of a wallet that has one transaction more than its fixture,
 * with that one first.
 */
const getLongerHistory = async (
  engine: EdgeCurrencyEngine,
  fixture: WalletCaseFixture
): Promise<HistoryEntry[]> => {
  const history = await getHistory(engine)
  assert.lengthOf(history, fixture.history.length + 1)
  return history
}

const assertWallet = async (
  engine: EdgeCurrencyEngine,
  { balance, history }: WalletCaseFixture
): Promise<void> => {
  assert.equal(engine.getBalance({ tokenId: null }), balance)
  assert.equal(engine.getNumTransactions({ tokenId: null }), history.length)
  assert.deepEqual(await getHistory(engine), history)
}

/** Checks both addresses the app can show to receive the incoming payment */
const assertFreshAddress = async (
  engine: EdgeCurrencyEngine,
  incoming: NonNullable<WalletCaseFixture['incoming']>
): Promise<void> => {
  const fresh = await engine.getFreshAddress({ tokenId: null })
  assert.equal(fresh.publicAddress, incoming.address)
  assert.equal(fresh.segwitAddress, incoming.segwitAddress)
}

/**
 * Pushes the fixture's incoming payment, unconfirmed, to the address the wallet
 * shows, and waits until the engine reports it and the balance that counts it.
 * Returns that balance.
 */
const receiveIncoming = async (
  fixture: WalletCaseFixture,
  wallet: StartedWallet
): Promise<string> => {
  const { engine, events, server } = wallet
  const payment = fixture.blockbook.incoming
  const expected = fixture.incoming
  if (payment == null || expected == null) {
    throw new Error(`No incoming payment for fixture "${fixture.pluginId}"`)
  }
  const { txid } = payment
  const { address, nativeAmount } = expected

  await assertFreshAddress(engine, expected)

  const balance = add(fixture.balance, nativeAmount)
  const findEvent = (): EdgeTransactionEvent | undefined =>
    events.find(({ transaction }) => transaction.txid === txid)
  server.addTransaction(payment)
  await waitFor(
    'the incoming transaction',
    () => findEvent()?.transaction.txid,
    txid
  )
  await waitForBalance(wallet, balance)

  const event = findEvent()
  assert.equal(event?.isNew, true)
  assert.equal(event?.transaction.blockHeight, 0)
  assert.equal(event?.transaction.nativeAmount, nativeAmount)
  assert.deepEqual(event?.transaction.ourReceiveAddresses, [address])
  return balance
}

/**
 * Builds, signs and broadcasts a spend that needs every coin in the wallet, and
 * checks it against the fixture and against what the server got. Each input must
 * be signed with the key of the coin it spends. The coins add up to the balance
 * given, so the outputs and the fee must too.
 */
const spendEverything = async (
  { pluginId, blockbook }: WalletCaseFixture,
  { engine, server }: StartedWallet,
  keys: JsonObject,
  expected: SpendCase,
  balance: string
): Promise<EdgeTransaction> => {
  const { publicAddress, nativeAmount, networkFee, txid, inputs } = expected
  const unsigned = await engine.makeSpend({
    tokenId: null,
    spendTargets: [{ publicAddress, nativeAmount }]
  })
  const signed = await engine.signTx(unsigned, keys)
  const sent = await engine.broadcastTx(signed)
  assert.deepEqual(server.sentTransactions, [signed.signedTx])
  assert.equal(signed.signedTx, expected.signedTx)
  assert.equal(sent.txid, txid)
  assert.equal(sent.networkFee, networkFee)

  const tx = readTransaction(signed.signedTx)
  assert.sameMembers(
    tx.inputs.map(({ txid, vout }) => `${txid}:${vout}`),
    inputs
  )
  if (!UNVERIFIED_PLUGINS.includes(pluginId)) {
    const { incoming, transactions } = blockbook
    const known = incoming == null ? transactions : [...transactions, incoming]
    const coins = tx.inputs.map(({ txid, vout }) => {
      const output = known.find(tx => tx.txid === txid)?.vout[vout]
      if (output?.hex == null) throw new Error(`No coin ${txid}:${vout}`)
      return { script: output.hex, value: output.value }
    })
    assert.deepEqual(
      verifyInputs(tx, coins, pluginId),
      coins.map(() => true)
    )
  }
  const payments = tx.outputs.filter(({ script }) => script === OUTSIDE_SCRIPT)
  assert.deepEqual(
    payments.map(({ value }) => value),
    [nativeAmount]
  )
  const total = tx.outputs.reduce(
    (sum, { value }) => add(sum, value),
    networkFee
  )
  assert.equal(total, balance)
  return sent
}

describe('walletCases.spec', function () {
  this.timeout(WAIT_MS + SPARE_MS)

  beforeEach('Test run', function () {
    testRun = { deadline: Date.now() + WAIT_MS, ended: false, closers: [] }
  })

  afterEach('Engines and servers', async function () {
    testRun.ended = true
    const errors: unknown[] = []
    for (const close of testRun.closers.reverse()) {
      await close().catch(error => errors.push(error))
    }
    const { serverError } = testRun
    if (serverError != null) errors.unshift(serverError)
    if (errors.length > 0) throw errors[0]
  })

  /** Makes an engine on a copy of the fixture's tables, without starting it */
  const openEngine = async (
    fixture: WalletCaseFixture,
    keys: JsonObject,
    userSettings: JsonObject = {},
    callbacks: Partial<EdgeCurrencyEngineCallbacks> = {}
  ): Promise<EdgeCurrencyEngine> => {
    const walletLocalDisklet = makeMemoryDisklet()
    for (const [path, table] of Object.entries(fixture.tables)) {
      await walletLocalDisklet.setText(path, JSON.stringify(table))
    }
    return await openForTest(
      async () =>
        await makePlugin(fixture).makeCurrencyEngine(
          { type: fixture.WALLET_TYPE, keys, id: WALLET_ID },
          {
            callbacks: { ...noOpCallbacks, ...callbacks },
            log: testLog,
            walletLocalDisklet,
            walletLocalEncryptedDisklet: makeMemoryDisklet(),
            customTokens: {},
            enabledTokenIds: [],
            // Without a checkpoint, the engine reports no transaction as new
            seenTxCheckpoint: String(fixture.blockbook.blockHeight),
            userSettings
          }
        ),
      async engine => await engine.killEngine()
    )
  }

  /**
   * Starts an engine against its own fake server, and waits for its sync. Only
   * the custom server setting keeps the engine's websockets on this machine:
   * without it, a started engine connects to the chain's real servers.
   */
  const startWallet = async (
    fixture: WalletCaseFixture,
    keys: JsonObject
  ): Promise<StartedWallet> => {
    const run = testRun
    const server = await openForTest(
      async () =>
        await makeFakeBlockbook({
          ...fixture.blockbook,
          onUnknownMethod(error) {
            run.serverError = error
          }
        }),
      async server => await server.close()
    )

    const events: EdgeTransactionEvent[] = []
    const reported: Reported = { progress: 0 }
    const engine = await openEngine(
      fixture,
      keys,
      { enableCustomServers: true, blockbookServers: [server.uri] },
      {
        onAddressesChecked(ratio) {
          reported.progress = ratio
        },
        onBalanceChanged(_currencyCode, balance) {
          reported.balance = balance
        },
        onBlockHeightChanged(height) {
          reported.blockHeight = height
        },
        onTransactions(transactionEvents) {
          events.push(...transactionEvents)
        }
      }
    )
    await openForTest(
      async () => await engine.startEngine(),
      async () => await engine.killEngine()
    )
    const wallet = { engine, events, reported, server }
    await waitForSync(wallet, fixture)
    return wallet
  }

  for (const fixture of fixtures) {
    describe(`Wallet type ${fixture.WALLET_TYPE}`, function () {
      let keys: JsonObject

      before('Keys', async function () {
        keys = await makeKeys(fixture)
      })

      it(fixture.historyCase, async function () {
        // Never started, so all it knows is in the tables
        const engine = await openEngine(fixture, keys)
        await assertWallet(engine, fixture)
      })

      it(fixture.resyncCase, async function () {
        const wallet = await startWallet(fixture, keys)
        const { engine, events, reported, server } = wallet
        await assertWallet(engine, fixture)

        const eventCount = events.length
        const requestCount = server.requests.length
        reported.progress = 0
        reported.blockHeight = undefined
        // A resync starts the engine again
        await openForTest(
          async () => await engine.resyncBlockchain(),
          async () => await engine.killEngine()
        )
        assert.equal(reported.balance, '0')
        assert.equal(engine.getBalance({ tokenId: null }), '0')
        assert.equal(engine.getNumTransactions({ tokenId: null }), 0)
        assert.isEmpty(await getHistory(engine))

        await waitForSync(wallet, fixture)
        await assertWallet(engine, fixture)
        if (fixture.incoming != null) {
          // The sync marked the addresses before these as used
          await assertFreshAddress(engine, fixture.incoming)
        }

        const queries = server.requests
          .slice(requestCount)
          .filter(({ method }) => method === 'getAccountInfo')
        assert.isNotEmpty(queries)
        for (const { params } of queries) assert.equal(params.from, 0)

        // The engine reports the old transactions again, but not as new ones
        const resyncEvents = events.slice(eventCount)
        for (const entry of fixture.history) {
          const event = findLastEvent(resyncEvents, entry.txid)
          if (event == null) throw new Error(`No event for ${entry.txid}`)
          assert.deepEqual(toHistoryEntry(event.transaction), entry)
        }
        for (const { isNew } of resyncEvents) assert.equal(isNew, false)
      })

      const {
        receiveCase,
        send,
        unconfirmedBalanceCase,
        unconfirmedSpend
      } = fixture

      if (send != null) {
        it(send.title, async function () {
          const wallet = await startWallet(fixture, keys)
          const { engine } = wallet
          const { networkFee, txid } = send

          const sent = await spendEverything(
            fixture,
            wallet,
            keys,
            send,
            fixture.balance
          )
          await engine.saveTx(sent)

          const spent = add(send.nativeAmount, networkFee)
          await waitForBalance(wallet, sub(fixture.balance, spent))
          const [newest, ...older] = await getLongerHistory(engine, fixture)
          assert.equal(newest.txid, txid)
          assert.equal(newest.isSend, true)
          assert.equal(newest.nativeAmount, `-${spent}`)
          assert.equal(newest.networkFee, networkFee)
          assert.deepEqual(older, fixture.history)
        })
      }

      if (receiveCase != null) {
        // #780231 is skipped because an eCash engine ignores the notice of a
        // new transaction until it restarts: asBlockbookAddress in
        // info/ecash.ts strips the "ecash:" prefix from the notice's address,
        // and the engine's own addresses keep it.
        // https://github.com/EdgeApp/edge-currency-plugins/issues/473
        const receiveIt = fixture.pluginId === 'ecash' ? it.skip : it

        receiveIt(receiveCase, async function () {
          const wallet = await startWallet(fixture, keys)
          const { engine, events, reported, server } = wallet
          const balance = await receiveIncoming(fixture, wallet)

          const height = fixture.blockbook.blockHeight + 1
          const [{ txid }] = await getLongerHistory(engine, fixture)
          assert.equal(txid, fixture.blockbook.incoming?.txid)
          server.mine(txid, height)
          await waitFor(
            'the confirmation',
            () => findLastEvent(events, txid)?.transaction.blockHeight,
            height
          )
          // The app counts confirmations from the block height it was told
          await waitFor(
            'the new block height',
            () => reported.blockHeight,
            height
          )
          const confirmed = findLastEvent(events, txid)
          if (confirmed == null) throw new Error(`No event for ${txid}`)
          const [newest] = await getLongerHistory(engine, fixture)
          assert.deepEqual(toHistoryEntry(confirmed.transaction), newest)
          await waitForBalance(wallet, balance)

          // The payment is announced once, not again when it confirms
          const announced = events.filter(({ isNew }) => isNew)
          assert.deepEqual(
            announced.map(({ transaction }) => transaction.txid),
            [txid]
          )
        })
      }

      if (unconfirmedBalanceCase != null) {
        it(unconfirmedBalanceCase, async function () {
          const wallet = await startWallet(fixture, keys)
          const { engine, events, reported, server } = wallet
          await receiveIncoming(fixture, wallet)

          const [newest, ...older] = await getLongerHistory(engine, fixture)
          assert.equal(newest.txid, fixture.blockbook.incoming?.txid)
          assert.equal(newest.blockHeight, 0)
          assert.deepEqual(older, fixture.history)

          // After a restart, the engine asks for the payment again while it is
          // still unconfirmed, and does not announce it a second time
          await engine.killEngine()
          const eventCount = events.length
          const requestCount = server.requests.length
          reported.progress = 0
          await openForTest(
            async () => await engine.startEngine(),
            async () => await engine.killEngine()
          )
          await waitFor('the sync after a restart', () => reported.progress, 1)
          const queried = server.requests
            .slice(requestCount)
            .filter(({ method }) => method === 'getAccountInfo')
            .map(({ params }) => params.descriptor)
          assert.include(queried, fixture.incoming?.address)
          // It may report the payment again, but not as a new one
          const repeated = events
            .slice(eventCount)
            .filter(({ transaction }) => transaction.txid === newest.txid)
          for (const { isNew } of repeated) assert.equal(isNew, false)
        })
      }

      if (unconfirmedSpend != null) {
        it(unconfirmedSpend.title, async function () {
          const wallet = await startWallet(fixture, keys)
          const balance = await receiveIncoming(fixture, wallet)
          assert.isTrue(gt(unconfirmedSpend.nativeAmount, fixture.balance))

          await spendEverything(
            fixture,
            wallet,
            keys,
            unconfirmedSpend,
            balance
          )
        })
      }
    })
  }

  describe('Address rotation', function () {
    it('#780140 fresh address after use', async function () {
      const rotating = fixtures.filter(({ nextAddress }) => nextAddress != null)
      assert.isNotEmpty(rotating)

      // This test syncs one wallet after another
      const waitMs = rotating.length * WAIT_MS
      this.timeout(waitMs + SPARE_MS)
      testRun.deadline = Date.now() + waitMs

      for (const fixture of rotating) {
        const wallet = await startWallet(fixture, await makeKeys(fixture))
        const { engine } = wallet
        const { publicAddress: usedAddress } = await engine.getFreshAddress({
          tokenId: null
        })
        assert.isFalse(await engine.isAddressUsed(usedAddress))
        await receiveIncoming(fixture, wallet)

        await waitFor(
          `a fresh ${fixture.pluginId} address`,
          async () => {
            const { publicAddress } = await engine.getFreshAddress({
              tokenId: null
            })
            return publicAddress
          },
          fixture.nextAddress
        )
        assert.isTrue(await engine.isAddressUsed(usedAddress))
      }
    })
  })
})
