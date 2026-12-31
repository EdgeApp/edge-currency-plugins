import { Transaction } from 'altcoin-js'
import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { makeMemoryTxDatabase } from 'edge-core-js'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyPlugin,
  EdgeTransaction,
  EdgeTxDatabase,
  JsonObject
} from 'edge-core-js/types'

import { AddressPath } from '../../../../src/common/plugin/types'
import {
  DataLayer,
  makeDataLayer
} from '../../../../src/common/utxobased/db/DataLayer'
import { fromEdgeTransaction } from '../../../../src/common/utxobased/db/Models/TransactionData'
import {
  AddressData,
  TransactionData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import { UtxoTxOtherParams } from '../../../../src/common/utxobased/engine/types'
import {
  makeUtxoWalletTools,
  UtxoWalletTools
} from '../../../../src/common/utxobased/engine/UtxoWalletTools'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import edgeCorePlugins from '../../../../src/index'
import { RECIPIENT_ADDRESS } from '../../../util/addresses'
import { noOpCallbacks } from '../../../util/engineCallbacks'
import {
  accountInfo,
  FakeBlockbook,
  makeFakeBlockbook,
  NO_ANSWER
} from '../../../util/fakeBlockbook'
import { noOp, testLog } from '../../../util/testLog'
import { snooze, waitFor } from '../../../util/waitFor'
import {
  makeFakeIo,
  makeFakeNativeIo,
  makeMemoryPluginStore,
  makeReadOnlyDisklet,
  makeRecordingLog
} from '../../../utils'

const WALLET_TYPE = 'wallet:bitcoin'
const WALLET_ID = '!'
// The id the wallet's in-memory database is opened under:
const WALLET_DATABASE_ID = Buffer.alloc(32, 0x44).toString('base64')

const COIN_VALUE = 100000
const SEND_VALUE = 40000

/** A coin in the wallet, and the transaction that paid it */
interface Fund {
  coin: UtxoData
  tx: TransactionData
}

type BatchWrite = Parameters<EdgeTxDatabase['batchWrite']>[0]

/** Something the engine is made to wait for, so a test can act meanwhile */
interface Gate {
  /** Resolves once the engine is waiting */
  reached: Promise<void>
  release: () => void
  wait: () => Promise<void>
}

const makeGate = (): Gate => {
  let onReached: () => void = noOp
  let release: () => void = noOp
  const reached = new Promise<void>(resolve => (onReached = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  return {
    reached,
    release: () => release(),
    async wait() {
      onReached()
      await released
    }
  }
}

/** Whether a write stores this coin */
const storesCoin = (id: string) => ({ putRows = [] }: BatchWrite): boolean =>
  putRows.some(
    ({ table, rows }) =>
      table === 'utxo' && rows.some(row => (row as UtxoData).id === id)
  )

/** Holds the next write that matches. */
const holdWrite = (
  txDatabase: EdgeTxDatabase,
  matches: (ops: BatchWrite) => boolean
): Gate => {
  const { batchWrite } = txDatabase
  const gate = makeGate()
  txDatabase.batchWrite = async ops => {
    if (matches(ops)) {
      txDatabase.batchWrite = batchWrite
      await gate.wait()
    }
    await batchWrite(ops)
  }
  return gate
}

/** Holds the next save of this address. */
const holdAddress = (
  txDatabase: EdgeTxDatabase,
  scriptPubkey: string
): Gate => {
  const { putRows } = txDatabase
  const gate = makeGate()
  txDatabase.putRows = async writes => {
    const matches = writes.some(
      ({ table, rows }) =>
        table === 'address' &&
        rows.some(row => (row as AddressData).scriptPubkey === scriptPubkey)
    )
    if (matches) {
      txDatabase.putRows = putRows
      await gate.wait()
    }
    await putRows(writes)
  }
  return gate
}

/** Holds the next read of this coin by its id, with the rows already read. */
const holdRead = (txDatabase: EdgeTxDatabase, id: string): Gate => {
  const { getRows } = txDatabase
  const gate = makeGate()
  txDatabase.getRows = async requests => {
    const out = await getRows(requests)
    const matches = requests.some(
      ({ table, keys }) => table === 'utxo' && keys.includes(id)
    )
    if (matches) {
      txDatabase.getRows = getRows
      await gate.wait()
    }
    return out
  }
  return gate
}

describe('overlapping sends', function () {
  this.timeout(60000)

  let plugin: EdgeCurrencyPlugin
  let keys: JsonObject
  let walletTools: UtxoWalletTools
  let server: FakeBlockbook
  let engine: EdgeCurrencyEngine
  let txDatabase: EdgeTxDatabase
  let dataLayer: DataLayer
  let synced = false
  const { lines, log } = makeRecordingLog()
  /** Every sync ratio the engine reported */
  const syncRatios: number[] = []
  // The last report the engine made of each transaction:
  const reports = new Map<string, EdgeTransaction>()

  before(async function () {
    server = await makeFakeBlockbook()
    const factory = edgeCorePlugins.bitcoin
    if (typeof factory !== 'function') {
      throw new Error('Missing the bitcoin plugin factory')
    }
    // The plugin factory returns the generic core plugin type:
    plugin = factory({
      initOptions: {},
      io: makeFakeIo(),
      log: testLog,
      infoPayload: {},
      nativeIo: makeFakeNativeIo(),
      pluginDatabase: makeMemoryPluginStore(),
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
      publicKey: publicKeys as { publicKeys: { [format: string]: string } }
    })
  })

  afterEach(async function () {
    await engine.killEngine()
    server.answer = undefined
    server.requests.length = 0
    lines.length = 0
    reports.clear()
    syncRatios.length = 0
  })

  after(async function () {
    await server.close()
  })

  const receivePath = (addressIndex: number): AddressPath => ({
    format: 'bip84',
    changeIndex: 0,
    addressIndex
  })

  /** A transaction from elsewhere paying the wallet one coin per address */
  const makeFunds = (
    seed: number,
    addressIndexes: number[],
    blockHeight: number = 1,
    value: number = COIN_VALUE
  ): Fund[] => {
    const tx = new Transaction()
    tx.version = 2
    tx.addInput(Buffer.alloc(32, seed), 0)
    const scripts = addressIndexes.map(
      index => walletTools.getScriptPubkey(receivePath(index)).scriptPubkey
    )
    for (const script of scripts) {
      tx.addOutput(Buffer.from(script, 'hex'), value)
    }
    const txid = tx.getId()
    const record: TransactionData = {
      txid,
      hex: tx.toHex(),
      blockHeight,
      date: 1,
      fees: '0',
      inputs: [
        {
          n: 0,
          txId: Buffer.alloc(32, seed).toString('hex'),
          outputIndex: 0,
          scriptPubkey: walletTools.addressToScriptPubkey(RECIPIENT_ADDRESS),
          sequence: 0xffffffff,
          amount: String(value * scripts.length)
        }
      ],
      outputs: scripts.map((scriptPubkey, n) => ({
        n,
        scriptPubkey,
        amount: String(value)
      })),
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }
    return scripts.map((scriptPubkey, vout) => ({
      tx: record,
      coin: {
        id: `${txid}_${vout}`,
        txid,
        vout,
        value: String(value),
        scriptPubkey,
        script: scriptPubkey,
        scriptType: ScriptTypeEnum.p2wpkh,
        blockHeight,
        spent: false
      }
    }))
  }

  /** Separate confirmed transactions, each paying one coin to the first address */
  const makeCoins = (count: number): Fund[] => {
    const out: Fund[] = []
    for (let i = 1; i <= count; ++i) {
      out.push(...makeFunds(i, [0]))
    }
    return out
  }

  const makeEngine = async (): Promise<EdgeCurrencyEngine> => {
    const out = await plugin.makeCurrencyEngine(
      { type: WALLET_TYPE, keys, id: WALLET_ID },
      {
        callbacks: {
          ...noOpCallbacks,
          onAddressesChecked(ratio) {
            syncRatios.push(ratio)
            if (ratio === 1) synced = true
          },
          onTransactions(events) {
            for (const { transaction } of events) {
              reports.set(transaction.txid, transaction)
            }
          }
        },
        log,
        legacyDisklet: makeReadOnlyDisklet(makeMemoryDisklet()),
        walletLocalEncryptedDisklet: makeMemoryDisklet(),
        customTokens: {},
        enabledTokenIds: [],
        txDatabase,
        // Every engine here talks to the local server only:
        userSettings: {
          enableCustomServers: true,
          blockbookServers: [server.uri]
        },
        walletSettings: {}
      }
    )
    // The same initialization the core triggers when it loads a wallet:
    await out.addGapLimitAddresses([])
    return out
  }

  /** Loads the wallet with these coins already synced to its database. */
  const loadWallet = async (funds: Fund[]): Promise<void> => {
    synced = false
    txDatabase = await makeMemoryTxDatabase({
      walletId: WALLET_DATABASE_ID,
      pluginId: 'bitcoin'
    })
    // One engine derives the addresses, and another starts from the coins:
    await makeEngine()
    dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId: WALLET_DATABASE_ID,
      pluginId: 'bitcoin'
    })
    const balances = new Map<string, number>()
    for (const { coin, tx } of funds) {
      await dataLayer.updateUtxos({ remove: [], save: [coin] })
      await dataLayer.saveTransaction({
        tx,
        scriptPubkeys: [coin.scriptPubkey]
      })
      balances.set(
        coin.scriptPubkey,
        (balances.get(coin.scriptPubkey) ?? 0) + Number(coin.value)
      )
    }
    for (const [scriptPubkey, balance] of balances) {
      const address = await dataLayer.fetchAddress(scriptPubkey)
      if (address == null) throw new Error('Missing a derived address')
      await dataLayer.saveAddress({
        ...address,
        balance: String(balance),
        used: true
      })
    }

    engine = await makeEngine()
    await waitFor('the starting balance', () => balance() === totalOf(funds))
  }

  const totalOf = (funds: Fund[]): number =>
    funds.reduce((sum, { coin }) => sum + Number(coin.value), 0)

  const balance = (): number => Number(engine.getBalance({ tokenId: null }))

  /** The ids of the stored coins the wallet can spend */
  const spendableCoins = async (): Promise<string[]> => {
    const out: string[] = []
    for (const coin of await dataLayer.fetchUtxos({})) {
      if (coin != null && !coin.spent) out.push(coin.id)
    }
    return out
  }

  /** Makes a send, from these coins or the engine's own choice */
  const makeUnsigned = async (
    nativeAmount: number,
    funds?: Array<Pick<Fund, 'coin'>>,
    satPerByte: number = 2
  ): Promise<EdgeTransaction> =>
    await engine.makeSpend({
      tokenId: null,
      spendTargets: [
        {
          publicAddress: RECIPIENT_ADDRESS,
          nativeAmount: String(nativeAmount)
        }
      ],
      networkFeeOption: 'custom',
      customNetworkFee: { satPerByte: String(satPerByte) },
      otherParams:
        funds == null
          ? {}
          : { txOptions: { utxos: funds.map(fund => fund.coin) } }
    })

  const makeSend = async (
    nativeAmount: number,
    funds?: Array<Pick<Fund, 'coin'>>,
    satPerByte?: number
  ): Promise<EdgeTransaction> =>
    await engine.signTx(
      await makeUnsigned(nativeAmount, funds, satPerByte),
      keys
    )

  /** Makes a replacement for a send, with a higher fee */
  const makeReplacement = async (
    send: EdgeTransaction
  ): Promise<EdgeTransaction> => {
    const unsigned = await engine.accelerate?.(send)
    if (unsigned == null) throw new Error('No replacement')
    return await engine.signTx(unsigned, keys)
  }

  const fetchCoin = async (id: string): Promise<UtxoData> => {
    const [coin] = await dataLayer.fetchUtxos({ utxoIds: [id] })
    if (coin == null) throw new Error(`The wallet has no coin ${id}`)
    return coin
  }

  /** The coins a send spends */
  const inputIds = (tx: EdgeTransaction): string[] => {
    const { psbt }: UtxoTxOtherParams = tx.otherParams as UtxoTxOtherParams
    if (psbt == null) throw new Error('The send has no inputs')
    return psbt.inputs.map(
      ({ hash, index }) =>
        `${Buffer.from(hash).reverse().toString('hex')}_${index}`
    )
  }

  /** The coin a send pays back to the wallet */
  const changeOf = (tx: EdgeTransaction): { id: string; value: number } => {
    const recipient = walletTools.addressToScriptPubkey(RECIPIENT_ADDRESS)
    const { outs } = Transaction.fromHex(tx.signedTx)
    const n = outs.findIndex(out => out.script.toString('hex') !== recipient)
    if (n < 0) throw new Error('The send has no change')
    return { id: `${tx.txid}_${n}`, value: outs[n].value }
  }

  /**
   * Checks the wallet holds exactly these coins: what is stored, the balance,
   * and what a send of nearly everything picks.
   */
  const expectWallet = async (
    coins: Array<{ id: string; value: number }>
  ): Promise<void> => {
    const ids = coins.map(coin => coin.id)
    const total = coins.reduce((sum, coin) => sum + coin.value, 0)
    // The balance is saved after the coins, on its own time. A wrong one is
    // reported by the checks below:
    await waitFor('the balance', () => balance() === total).catch(noOp)
    const next = await makeUnsigned(total - 10000)
    expect(await spendableCoins()).to.have.members(ids)
    expect(balance()).to.equal(total)
    expect(inputIds(next)).to.have.members(ids)
  }

  const fundCoin = ({ coin }: Fund): { id: string; value: number } => ({
    id: coin.id,
    value: Number(coin.value)
  })

  for (const count of [2, 10]) {
    it(`spends two of ${count} coins at one address`, async function () {
      const funds = makeCoins(count)
      await loadWallet(funds)
      const sendA = await makeSend(SEND_VALUE, [funds[0]])
      const sendB = await makeSend(SEND_VALUE, [funds[1]])

      // The first is held after it reads the address's coins, in the write that
      // stores them with the new balance:
      const held = holdWrite(txDatabase, storesCoin(funds[0].coin.id))
      const saveA = engine.saveTx(sendA)
      await held.reached
      const saveB = engine.saveTx(sendB)
      await snooze(50)
      held.release()
      await Promise.all([saveA, saveB])

      await expectWallet([
        ...funds.slice(2).map(fundCoin),
        changeOf(sendA),
        changeOf(sendB)
      ])
    })
  }

  it('spends the change of a send that is still being saved', async function () {
    // Let one engine make both sends, the second from the first one's change:
    const funds = makeCoins(3)
    await loadWallet(funds)
    const sendA = await makeSend(250000)
    const change = changeOf(sendA)
    await engine.saveTx(sendA)
    const sendB = await makeSend(10000)
    expect(inputIds(sendB)).to.deep.equal([change.id])
    await engine.killEngine()

    // Save them in another. The second starts while the first still waits to
    // write the change that it spends:
    await loadWallet(funds)
    const held = holdWrite(txDatabase, storesCoin(change.id))
    const saveA = engine.saveTx(sendA)
    await held.reached
    const saveB = engine.saveTx(sendB)
    await snooze(50)
    held.release()
    await Promise.all([saveA, saveB])

    await expectWallet([changeOf(sendB)])
  })

  it('saves a send after the wallet pauses before it has synced', async function () {
    const funds = makeCoins(3)
    await loadWallet(funds)
    const send = await makeSend(SEND_VALUE, [funds[0]])

    await engine.killEngine()
    await engine.saveTx(send)

    await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
  })

  it('never pays for a replacement with coins it takes away', async function () {
    const [coin] = makeFunds(100, [1])
    const [other] = makeFunds(2, [2])
    await loadWallet([coin, other])

    // The change is too small to double the fee, so another coin is needed.
    // The only one comes from a send that spends that change:
    const first = await makeSend(COIN_VALUE - 4000, [coin], 20)
    await engine.saveTx(first)
    const change = await fetchCoin(changeOf(first).id)
    // The picker takes the confirmed coins first:
    const second = await makeSend(SEND_VALUE, [
      { coin: { ...change, blockHeight: 1 } },
      { coin: { ...other.coin, blockHeight: 0 } }
    ])
    expect(inputIds(second)).to.have.members([change.id, other.coin.id])
    await engine.saveTx(second)

    const replacement = await makeReplacement(first)
    expect(inputIds(replacement)).to.deep.equal([coin.coin.id])
  })

  describe('with a server', function () {
    interface ServerState {
      /** What the server lists as unspent, per address */
      coins: Map<string, Array<Pick<Fund, 'coin'>>>
      /** What the server lists as history, per address */
      history: Map<string, TransactionData[]>
      push: Map<string, (data: unknown) => void>
      /** The transactions the server can be asked for */
      txs: TransactionData[]
      /** The block the wallet's unconfirmed transactions are in, once mined */
      minedHeight: number
      /** Those that the server does not have in a block, whatever the height */
      pending: Set<string>
      /** Leaves out the addresses of the inputs, as Electrum does */
      hidesInputs: boolean
    }

    const addressOf = (scriptPubkey: string): string =>
      walletTools.scriptPubkeyToAddress({
        changePath: receivePath(0),
        scriptPubkey
      }).address

    const wireCoin = ({ coin }: Pick<Fund, 'coin'>): object => ({
      txid: coin.txid,
      vout: coin.vout,
      value: coin.value,
      height: 1,
      confirmations: 5
    })

    const wireTx = (tx: TransactionData, blockHeight: number): object => ({
      txid: tx.txid,
      hex: tx.hex,
      blockHeight,
      confirmations: blockHeight > 0 ? 1 : 0,
      blockTime: 1,
      fees: tx.fees,
      vin: tx.inputs.map(input => ({
        addresses: [addressOf(input.scriptPubkey)],
        n: input.n,
        sequence: input.sequence,
        txid: input.txId,
        value: input.amount,
        vout: input.outputIndex
      })),
      vout: tx.outputs.map(output => ({
        n: output.n,
        value: output.amount,
        addresses: [],
        hex: output.scriptPubkey
      }))
    })

    /** Loads the wallet and syncs it with a server that agrees with it */
    const syncWallet = async (funds: Fund[]): Promise<ServerState> => {
      const state: ServerState = {
        coins: new Map(),
        history: new Map(),
        push: new Map(),
        txs: funds.map(fund => fund.tx),
        minedHeight: 0,
        pending: new Set(),
        hidesInputs: false
      }
      const answerTx = (tx: TransactionData): object => {
        const height = state.pending.has(tx.txid) ? 0 : state.minedHeight
        const out = wireTx(tx, height)
        if (!state.hidesInputs) return out
        const vin = tx.inputs.map(input => ({
          addresses: [],
          n: input.n,
          sequence: input.sequence,
          txid: input.txId,
          value: input.amount,
          vout: input.outputIndex
        }))
        return { ...out, vin }
      }
      for (const fund of funds) {
        const address = addressOf(fund.coin.scriptPubkey)
        state.coins.set(address, [...(state.coins.get(address) ?? []), fund])
      }
      server.answer = (request, reply) => {
        const { descriptor = '', txid } = request.params
        switch (request.method) {
          case 'subscribeNewBlock':
          case 'subscribeAddresses':
            state.push.set(request.method, reply)
            return
          case 'getAccountUtxo':
            return (state.coins.get(descriptor) ?? []).map(wireCoin)
          case 'getAccountInfo': {
            const txs = state.history.get(descriptor)
            if (txs == null) return
            return accountInfo(descriptor, txs.map(answerTx))
          }
          case 'getTransaction': {
            const tx = state.txs.find(tx => tx.txid === txid)
            return tx != null
              ? answerTx(tx)
              : new Error(`Transaction ${String(txid)} not found`)
          }
        }
      }
      await loadWallet(funds)
      synced = false
      await engine.startEngine()
      await waitFor('the wallet to sync', () => synced)
      expect(balance()).to.equal(totalOf(funds))
      return state
    }

    /** Another coin at the first address, from a payment not seen yet */
    const makeNewCoin = (seed: number): Fund => makeFunds(seed, [0])[0]

    /** Sends what the server would for something the wallet subscribed to */
    const notify = (
      state: ServerState,
      method: 'subscribeAddresses' | 'subscribeNewBlock',
      data: object
    ): void => {
      const push = state.push.get(method)
      if (push == null) throw new Error(`The wallet never sent ${method}`)
      push(data)
    }

    /** Changes the coins at the first address, and tells the wallet */
    const changeCoins = (state: ServerState, funds: Fund[]): void => {
      const { address } = walletTools.getAddress(receivePath(0))
      state.coins.set(address, funds)
      const [{ tx }] = funds
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
    }

    /**
     * The engine looks for work after every message, but can do so before it
     * has queued the coins in an answer, so this sends it a few more.
     */
    const wakeEngine = async (state: ServerState): Promise<void> => {
      const { address } = walletTools.getAddress(receivePath(5))
      for (let i = 0; i < 4; ++i) {
        const tx = wireTx(state.txs[0], 0)
        notify(state, 'subscribeAddresses', { address, tx })
        await snooze(300)
      }
    }

    /** Changes the coins, and gives the engine time to act on the answer */
    const answer = async (state: ServerState, funds: Fund[]): Promise<void> => {
      const before = server.requests.length
      changeCoins(state, funds)
      await waitFor('the server to be asked', () =>
        server.requests
          .slice(before)
          .some(({ method }) => method === 'getAccountUtxo')
      )
      await wakeEngine(state)
    }

    const mineBlock = (state: ServerState): void => {
      state.minedHeight = 800001
      notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
    }

    for (const restarts of [false, true]) {
      const title = restarts ? 'starts again' : 'pauses'
      it(`reports no progress for an answer it is saving when it ${title}`, async function () {
        const funds = makeCoins(1)
        await loadWallet(funds)
        const { address } = walletTools.getAddress(receivePath(0))
        server.answer = ({ method, params }) => {
          if (method !== 'getAccountUtxo') return
          return params.descriptor === address ? funds.map(wireCoin) : []
        }
        // The other answers about coins wait for this one:
        const held = holdWrite(txDatabase, storesCoin(funds[0].coin.id))
        await engine.startEngine()
        await held.reached
        await waitFor('the histories', () => Math.max(...syncRatios) > 0.45)
        await snooze(300)

        // The next sync, if there is one, gets no answers:
        server.answer = () => NO_ANSWER
        const before = [...syncRatios]
        const stopping = engine.killEngine()
        const starting = restarts ? engine.startEngine() : undefined
        await snooze(50)
        held.release()
        await stopping
        await starting
        await snooze(300)
        expect(syncRatios).to.deep.equal(before)
        expect(synced).to.equal(false)
      })
    }

    // The answer still lists the coin the send spends:
    it('saves a send during an older answer about its address', async function () {
      const funds = makeCoins(3)
      const paid = makeNewCoin(200)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])

      const held = holdWrite(txDatabase, storesCoin(paid.coin.id))
      changeCoins(state, [...funds, paid])
      await held.reached
      const save = engine.saveTx(send)
      await snooze(50)
      held.release()
      await save

      await expectWallet([
        ...[...funds.slice(1), paid].map(fundCoin),
        changeOf(send)
      ])
    })

    it('applies the newest of two answers that arrive during a save', async function () {
      const funds = makeCoins(3)
      const paid = makeNewCoin(200)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])

      // The save stops while storing its change. The first answer is from
      // before the server saw the send, and the second from after:
      const held = holdWrite(txDatabase, storesCoin(changeOf(send).id))
      const save = engine.saveTx(send)
      await held.reached
      await answer(state, [...funds, paid])
      await answer(state, [...funds.slice(1), paid])
      held.release()
      await save
      // The wallet asks again, as both answers are older than the save:
      await wakeEngine(state)

      await expectWallet([
        ...[...funds.slice(1), paid].map(fundCoin),
        changeOf(send)
      ])
    })

    it('saves a send while its coin confirms', async function () {
      // One unconfirmed transaction with several outputs of the wallet's:
      const funds = makeFunds(203, [0, 1, 2], 0)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[2]])

      // The confirmation reads the coins, to write them back confirmed:
      const held = holdRead(txDatabase, funds[2].coin.id)
      mineBlock(state)
      await held.reached
      const save = engine.saveTx(send)
      await snooze(50)
      held.release()
      await save

      await expectWallet([...funds.slice(0, 2).map(fundCoin), changeOf(send)])
    })

    it('corrects the balance after a confirmation removes a coin', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const change = changeOf(send)
      await engine.saveTx(send)

      // An answer from before the server saw the send brings its coin back:
      await answer(state, funds)
      await waitFor('the older answer', async () =>
        (await spendableCoins()).includes(funds[0].coin.id)
      )

      // The send confirms, which removes the coin:
      state.txs.push(fromEdgeTransaction(send))
      mineBlock(state)
      await waitFor(
        'the confirmation',
        async () => !(await spendableCoins()).includes(funds[0].coin.id)
      )

      // The next answer agrees with the stored coins:
      await answer(state, funds.slice(1))
      await expectWallet([...funds.slice(1).map(fundCoin), change])
    })

    it('saves a send while a resync clears the wallet', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const { address } = walletTools.getAddress(receivePath(0))
      // The server knows the send by now:
      state.coins.set(address, funds.slice(1))

      const held = holdWrite(txDatabase, ({ removeRows = [] }) =>
        removeRows.some(({ table }) => table === 'address')
      )
      const resync = engine.resyncBlockchain()
      await held.reached
      // The save starts with every row in place, and the cleared wallet has
      // none until the resync derives its addresses again:
      const save = engine.saveTx(send)
      await snooze(50)
      const deriving = holdAddress(txDatabase, funds[0].coin.scriptPubkey)
      held.release()
      await deriving.reached
      await snooze(50)
      deriving.release()
      await Promise.all([resync, save])

      const [stored] = await dataLayer.fetchTransactions({ txId: send.txid })
      expect(stored?.txid).to.equal(send.txid)
      await waitFor('the wallet to fill', () => balance() >= 2 * COIN_VALUE)
      const coins = await spendableCoins()
      expect(coins).to.include.members(funds.slice(1).map(f => f.coin.id))
      expect(coins).to.not.include(funds[0].coin.id)
    })
  })
})
