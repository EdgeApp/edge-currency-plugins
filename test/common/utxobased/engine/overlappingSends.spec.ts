import { Transaction } from 'altcoin-js'
import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { makeMemoryTxDatabase } from 'edge-core-js'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeMemo,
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
import {
  accountInfo,
  FakeBlockbook,
  makeFakeBlockbook,
  NO_ANSWER
} from '../../../util/fakeBlockbook'
import { noOp, testLog } from '../../../util/testLog'
import {
  makeFakeIo,
  makeFakeNativeIo,
  makeMemoryPluginStore,
  makeReadOnlyDisklet
} from '../../../utils'

const WALLET_TYPE = 'wallet:bitcoin'
const WALLET_ID = '!'
// The id the wallet's in-memory database is opened under:
const WALLET_DATABASE_ID = Buffer.alloc(32, 0x44).toString('base64')

// An address this wallet does not control; the recipient of the spends below.
const RECIPIENT_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const COIN_VALUE = 100000
const SEND_VALUE = 40000

const snooze = async (ms: number): Promise<void> =>
  await new Promise(resolve => setTimeout(resolve, ms))

/** Waits for something the engine does on its own time. */
const waitFor = async (
  what: string,
  check: () => boolean | Promise<boolean>
): Promise<void> => {
  // The engine can look for work before a message's work is queued, and then
  // only looks again after up to 5.5 s:
  const deadline = Date.now() + 10000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
    await snooze(1)
  }
}

/** A coin in the wallet, and the transaction that paid it */
interface Fund {
  coin: UtxoData
  tx: TransactionData
}

const callbacks: EdgeCurrencyEngineCallbacks = {
  onAddressChanged: noOp,
  onAddressesChecked: noOp,
  onBalanceChanged: noOp,
  onBlockHeightChanged: noOp,
  onNewTokens: noOp,
  onSeenTxCheckpoint: noOp,
  onStakingStatusChanged: noOp,
  onSubscribeAddresses: noOp,
  onSyncStatusChanged: noOp,
  onTokenBalanceChanged: noOp,
  onTransactions: noOp,
  onTransactionsChanged: noOp,
  onTxidsChanged: noOp,
  onUnactivatedTokenIdsChanged: noOp,
  onWcNewContractCall: noOp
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
          ...callbacks,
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
        log: testLog,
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

  const storedHeight = async (txid: string): Promise<number | undefined> => {
    const [tx] = await dataLayer.fetchTransactions({ txId: txid })
    return tx?.blockHeight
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
      // stores the whole set again:
      const held = holdWrite(
        txDatabase,
        ops => ops.saveTxs == null && storesCoin(funds[0].coin.id)(ops)
      )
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

    // Save them in another. The second starts once the balance has the change,
    // while the first still waits to write that address:
    await loadWallet(funds)
    const { address } = walletTools.getAddress({
      ...receivePath(0),
      changeIndex: 1
    })
    const held = holdAddress(
      txDatabase,
      walletTools.addressToScriptPubkey(address)
    )
    const saveA = engine.saveTx(sendA)
    await held.reached
    await waitFor('the change', () => balance() === change.value)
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

  it('swaps the coins of a send for those of its replacement', async function () {
    const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
    const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
    await loadWallet(funds)
    // This needs both small coins:
    const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
    await engine.saveTx(send)
    await expectWallet([fundCoin(large), changeOf(send)])

    const replacement = await makeReplacement(send)
    await engine.saveTx(replacement)

    // The large coin takes the place of a small one, which is free again:
    const spent = inputIds(replacement)
    const left = funds.filter(({ coin }) => !spent.includes(coin.id))
    expect(spent).to.include(large.coin.id)
    expect(left.length).to.equal(1)
    await expectWallet([...left.map(fundCoin), changeOf(replacement)])

    // A later send spends the free coin, and saving the replacement again does
    // not bring it back:
    const later = await makeSend(SEND_VALUE, left)
    await engine.saveTx(later)
    await engine.saveTx(replacement)
    await expectWallet([changeOf(later), changeOf(replacement)])
  })

  it('drops every send that spends from a replaced one', async function () {
    const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
    const [small] = makeFunds(2, [2])
    await loadWallet([large, small])

    // The second send needs the change of the first and the small coin, and
    // the third needs the change of the second:
    const first = await makeSend(2.5 * COIN_VALUE, [large])
    await engine.saveTx(first)
    const second = await makeSend(1.2 * COIN_VALUE)
    expect(inputIds(second)).to.have.members([
      changeOf(first).id,
      small.coin.id
    ])
    const memos: EdgeMemo[] = [{ type: 'text', value: 'rent' }]
    await engine.saveTx({ ...second, memos })
    const third = await makeSend(10000)
    expect(inputIds(third)).to.deep.equal([changeOf(second).id])
    await engine.saveTx(third)

    const replacement = await makeReplacement(first)
    expect(inputIds(replacement)).to.deep.equal([large.coin.id])
    reports.clear()
    await engine.saveTx(replacement)

    for (const { txid } of [first, second, third]) {
      expect(await storedHeight(txid)).to.equal(-1)
      expect(reports.get(txid)?.blockHeight).to.equal(-1)
    }
    const [kept] = await dataLayer.fetchTransactions({ txId: second.txid })
    expect(kept?.memos?.map(memo => memo.value)).to.deep.equal(['rent'])
    await expectWallet([fundCoin(small), changeOf(replacement)])

    // A later send spends the small coin, and saving the replacement again
    // does not bring it back:
    const later = await makeSend(SEND_VALUE, [small])
    await engine.saveTx(later)
    await engine.saveTx(replacement)
    expect(await storedHeight(later.txid)).to.equal(0)
    await expectWallet([changeOf(later), changeOf(replacement)])
  })

  it('drops a send whose parent was replaced before it was saved', async function () {
    const funds = makeCoins(3)
    await loadWallet(funds)
    const send = await makeSend(SEND_VALUE, [funds[0]])
    await engine.saveTx(send)
    // This needs the change and another coin:
    const child = await makeSend(1.2 * COIN_VALUE, [
      { coin: await fetchCoin(changeOf(send).id) },
      funds[1]
    ])
    expect(inputIds(child).length).to.equal(2)
    const replacement = await makeReplacement(send)
    await engine.saveTx(replacement)

    await engine.saveTx(child)
    expect(await storedHeight(child.txid)).to.equal(-1)
    expect(reports.get(child.txid)?.blockHeight).to.equal(-1)
    await expectWallet([...funds.slice(1).map(fundCoin), changeOf(replacement)])
  })

  it('drops a replaced send in the write that saves its replacement', async function () {
    const funds = makeCoins(3)
    await loadWallet(funds)
    const send = await makeSend(SEND_VALUE, [funds[0]])
    await engine.saveTx(send)
    const child = await makeSend(10000, [
      { coin: await fetchCoin(changeOf(send).id) }
    ])
    await engine.saveTx(child)
    const replacement = await makeReplacement(send)

    // A write that fails changes neither:
    const { batchWrite } = txDatabase
    const failWrite = async (): Promise<void> => {
      throw new Error('disk full')
    }
    const save = async (): Promise<string> =>
      await engine.saveTx(replacement).then(
        () => 'saved',
        error => String(error)
      )
    txDatabase.batchWrite = failWrite
    expect(await save()).to.include('disk full')
    expect(await storedHeight(send.txid)).to.equal(0)
    expect(await storedHeight(child.txid)).to.equal(0)
    expect(await storedHeight(replacement.txid)).to.equal(undefined)

    // Nothing gets written after the first write, as in a crash:
    txDatabase.batchWrite = async ops => {
      txDatabase.batchWrite = failWrite
      await batchWrite(ops)
    }
    expect(await save()).to.include('disk full')
    txDatabase.batchWrite = batchWrite
    expect(await storedHeight(send.txid)).to.equal(-1)
    expect(await storedHeight(child.txid)).to.equal(-1)
    expect(await storedHeight(replacement.txid)).to.equal(0)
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
        minedHeight: 0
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
            return accountInfo(
              descriptor,
              txs.map(tx => wireTx(tx, state.minedHeight))
            )
          }
          case 'getTransaction': {
            const tx = state.txs.find(tx => tx.txid === txid)
            if (tx != null) return wireTx(tx, state.minedHeight)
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

    /**
     * Holds the next answer to this request about an address. It says what the
     * server knew when it was asked.
     */
    const holdAnswer = (method: string, address: string): Gate => {
      const { answer } = server
      const gate = makeGate()
      server.answer = (request, reply) => {
        const data = answer?.(request, reply)
        const { descriptor } = request.params
        if (request.method !== method || descriptor !== address) return data
        server.answer = answer
        gate
          .wait()
          .then(() => reply(data))
          .catch(noOp)
        return NO_ANSWER
      }
      return gate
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

    it('asks again when a send was saved since it asked', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const { address } = walletTools.getAddress(receivePath(0))

      const held = holdAnswer('getAccountUtxo', address)
      changeCoins(state, funds)
      await held.reached
      await engine.saveTx(send)
      const paid = makeNewCoin(200)
      state.coins.set(address, [...funds.slice(1), paid])
      held.release()
      await wakeEngine(state)
      expect(await spendableCoins()).to.not.include(funds[0].coin.id)
      await waitFor('the newer answer', async () =>
        (await spendableCoins()).includes(paid.coin.id)
      )

      await expectWallet([
        ...[...funds.slice(1), paid].map(fundCoin),
        changeOf(send)
      ])
    })

    it('keeps a coin spent when a newer answer came before the send was saved', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const { address } = walletTools.getAddress(receivePath(0))
      const held = holdAnswer('getAccountUtxo', address)
      changeCoins(state, funds)
      await held.reached

      // The server sees the send, so its next answer removes the coin:
      changeCoins(state, funds.slice(1))
      await wakeEngine(state)
      await waitFor(
        'the spent coin to go',
        async () => !(await spendableCoins()).includes(funds[0].coin.id)
      )
      await engine.saveTx(send)

      held.release()
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('keeps a coin spent when an older answer follows a confirmation', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      // Another device makes this send, and the server only reports it:
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const tx = fromEdgeTransaction(send)
      const { address } = walletTools.getAddress(receivePath(0))
      state.txs.push(tx)
      state.history.set(address, [tx])
      const held = holdAnswer('getAccountUtxo', address)
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
      await held.reached
      await waitFor(
        'the send',
        async () => (await storedHeight(send.txid)) === 0
      )

      state.coins.set(address, funds.slice(1))
      mineBlock(state)
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
      expect(await spendableCoins()).to.not.include(funds[0].coin.id)
      held.release()
      await wakeEngine(state)
      expect(await spendableCoins()).to.have.members(
        funds.slice(1).map(fund => fund.coin.id)
      )
    })

    it('keeps the change of a send that an older answer leaves out', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const change = changeOf(send)
      const { address } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })

      const held = holdAnswer('getAccountUtxo', address)
      const tx = wireTx(state.txs[0], 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await held.reached
      await engine.saveTx(send)
      state.coins.set(address, [{ coin: await fetchCoin(change.id) }])
      held.release()
      await wakeEngine(state)

      await expectWallet([...funds.slice(1).map(fundCoin), change])
    })

    it('keeps a replaced send dropped until a newer answer lists it', async function () {
      const [fund] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
      const state = await syncWallet([fund])
      const send = await makeSend(SEND_VALUE, [fund])
      await engine.saveTx(send)
      const { address } = walletTools.getAddress(receivePath(1))
      const sentTx = fromEdgeTransaction(send)
      const replacement = await makeReplacement(send)

      // This answer is from before the server saw the replacement:
      state.history.set(address, [sentTx])
      state.coins.set(address, [])
      const held = holdAnswer('getAccountInfo', address)
      const tx = wireTx(sentTx, 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await held.reached
      await engine.saveTx(replacement)
      expect(await storedHeight(send.txid)).to.equal(-1)
      held.release()
      await wakeEngine(state)
      expect(await storedHeight(send.txid)).to.equal(-1)

      // The server knows better than the wallet which of the two is alive:
      notify(state, 'subscribeAddresses', { address, tx })
      await waitFor(
        'the send to come back',
        async () => (await storedHeight(send.txid)) === 0
      )
    })

    /** Lets the server report this send as mined, to one of its addresses. */
    const confirmSend = (state: ServerState, send: EdgeTransaction): void => {
      const { address } = walletTools.getAddress(receivePath(0))
      const tx = fromEdgeTransaction(send)
      state.minedHeight = 800001
      state.history.set(address, [tx])
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 800001) })
    }

    it('keeps the height of a send that confirms before it is saved', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const { address } = walletTools.getAddress(receivePath(0))
      state.coins.set(address, funds.slice(1))
      confirmSend(state, send)
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )

      await engine.saveTx(send)
      expect(await storedHeight(send.txid)).to.equal(800001)
      const change = changeOf(send)
      expect((await fetchCoin(change.id)).blockHeight).to.equal(800001)
      await expectWallet([...funds.slice(1).map(fundCoin), change])
    })

    it('keeps the height of a send that confirms while it is saved', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const { address } = walletTools.getAddress(receivePath(0))
      state.coins.set(address, funds.slice(1))

      const held = holdRead(txDatabase, funds[0].coin.id)
      const save = engine.saveTx(send)
      await held.reached
      confirmSend(state, send)
      await wakeEngine(state)
      held.release()
      await save

      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
    })

    /** Confirms the first coin's send, as the server knows it. */
    const confirmFirst = async (
      state: ServerState,
      funds: Fund[],
      send: EdgeTransaction
    ): Promise<void> => {
      const { address } = walletTools.getAddress(receivePath(0))
      state.coins.set(address, funds.slice(1))
      confirmSend(state, send)
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
    }

    it('drops a replacement when the send it replaces has confirmed', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)
      await confirmFirst(state, funds, send)

      const memos: EdgeMemo[] = [{ type: 'text', value: 'rent' }]
      await engine.saveTx({ ...replacement, memos })
      expect(await storedHeight(send.txid)).to.equal(800001)
      expect(await storedHeight(replacement.txid)).to.equal(-1)
      const report = reports.get(replacement.txid)
      expect(report?.blockHeight).to.equal(-1)
      expect(report?.memos.map(memo => memo.value)).to.deep.equal(['rent'])
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('saves a replacement while the send it replaces confirms', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)

      // The confirmation has removed the coin, but is not stored yet:
      state.txs.push(fromEdgeTransaction(send))
      const held = holdWrite(txDatabase, ({ removeRows = [] }) =>
        removeRows.some(
          ({ keys, table }) =>
            table === 'utxo' && keys.some(key => key === funds[0].coin.id)
        )
      )
      mineBlock(state)
      await held.reached
      const save = engine.saveTx(replacement)
      await snooze(50)
      held.release()
      await save

      expect(await storedHeight(send.txid)).to.equal(800001)
      expect(await storedHeight(replacement.txid)).to.equal(-1)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('drops a saved replacement when the send it replaces confirms', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)
      // This needs the change of the replacement and another coin:
      const child = await makeSend(1.2 * COIN_VALUE, [
        { coin: await fetchCoin(changeOf(replacement).id) },
        funds[1]
      ])
      expect(inputIds(child).length).to.equal(2)
      await engine.saveTx(child)

      const { address } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      state.coins.set(address, [{ coin: sent }])
      await confirmFirst(state, funds, send)
      await wakeEngine(state)

      for (const { txid } of [replacement, child]) {
        expect(await storedHeight(txid)).to.equal(-1)
        expect(reports.get(txid)?.blockHeight).to.equal(-1)
      }
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('asks only about the addresses of a conflict', async function () {
      const funds = makeCoins(3)
      const [other] = makeFunds(210, [4])
      const state = await syncWallet([...funds, other])
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)

      // One page of history has the send, and one that is no part of this:
      const { address } = walletTools.getAddress(receivePath(0))
      const tx = fromEdgeTransaction(send)
      state.coins.set(address, funds.slice(1))
      state.minedHeight = 800001
      state.history.set(address, [tx, other.tx])
      const before = server.requests.length
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 800001) })
      await waitFor(
        'the replacement to go',
        async () => (await storedHeight(replacement.txid)) === -1
      )
      await wakeEngine(state)
      const asked = server.requests
        .slice(before)
        .filter(({ method }) => method === 'getAccountUtxo')
        .map(({ params }) => params.descriptor)
      const change = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      expect(asked).to.include(change.address)
      expect(asked).to.not.include(addressOf(other.coin.scriptPubkey))
    })

    it('saves a send of a coin that a server lists again', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)
      const kept = await fetchCoin(changeOf(replacement).id)

      // The server still has the first send, so its change is there to spend:
      const { address } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      state.coins.set(address, [{ coin: sent }])
      notify(state, 'subscribeAddresses', {
        address,
        tx: wireTx(state.txs[0], 0)
      })
      await wakeEngine(state)
      await waitFor('the change', async () =>
        (await spendableCoins()).includes(sent.id)
      )
      const child = await makeSend(10000, [{ coin: await fetchCoin(sent.id) }])
      // The second save finds the coin spent, by this same send:
      for (let i = 0; i < 2; ++i) {
        await engine.saveTx(child)
        expect(await storedHeight(child.txid)).to.equal(0)
        expect(await spendableCoins()).to.not.include(sent.id)
      }

      // The replacement confirms after all, which ends the coin and the send:
      state.coins.set(address, [{ coin: kept }])
      await confirmFirst(state, funds, replacement)
      await waitFor(
        'the send to go',
        async () => (await storedHeight(child.txid)) === -1
      )
      await wakeEngine(state)
      await expectWallet([
        ...funds.slice(1).map(fundCoin),
        changeOf(replacement)
      ])
    })

    for (const isKnown of [true, false]) {
      const title = isKnown ? 'keeps a send that a' : 'drops a send that no'
      it(`${title} server has, of a coin gone from storage`, async function () {
        const funds = makeCoins(3)
        const state = await syncWallet(funds)
        const send = await makeSend(SEND_VALUE, [funds[0]])
        await engine.saveTx(send)
        const sent = await fetchCoin(changeOf(send).id)
        const child = await makeSend(10000, [{ coin: sent }])
        const replacement = await makeReplacement(send)
        await engine.saveTx(replacement)
        const kept = await fetchCoin(changeOf(replacement).id)

        // The server has seen the child, so it lists its change instead of the
        // coin that it spends:
        const { address } = walletTools.getAddress({
          ...receivePath(0),
          changeIndex: 1
        })
        const change = changeOf(child)
        const listed = {
          ...sent,
          id: change.id,
          txid: child.txid,
          vout: Number(change.id.split('_')[1]),
          value: String(change.value)
        }
        const tx = wireTx(state.txs[0], 0)
        state.coins.set(address, [])
        notify(state, 'subscribeAddresses', { address, tx })
        await wakeEngine(state)
        const [stored] = await dataLayer.fetchUtxos({ utxoIds: [sent.id] })
        expect(stored).to.equal(undefined)
        state.coins.set(address, [{ coin: isKnown ? listed : kept }])
        // A server can have the replaced send as well, which has a rival:
        state.txs.push(fromEdgeTransaction(send))
        if (isKnown) state.txs.push(fromEdgeTransaction(child))

        await engine.saveTx(child)
        notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
        await wakeEngine(state)
        const height = isKnown ? 0 : -1
        expect(await storedHeight(child.txid)).to.equal(height)
        expect(reports.get(child.txid)?.blockHeight).to.equal(height)
        expect(await storedHeight(send.txid)).to.equal(-1)
        await expectWallet([
          ...funds.slice(1).map(fundCoin),
          isKnown ? change : changeOf(replacement)
        ])
      })
    }

    it('drops a second replacement when the first send has confirmed', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const first = await makeReplacement(send)
      await engine.saveTx(first)
      const second = await makeReplacement(first)

      const { address } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      state.coins.set(address, [{ coin: sent }])
      await confirmFirst(state, funds, send)
      await waitFor(
        'the first replacement to go',
        async () => (await storedHeight(first.txid)) === -1
      )
      await engine.saveTx(second)
      expect(await storedHeight(second.txid)).to.equal(-1)
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('restores a replaced send when a block has it', async function () {
      const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
      const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
      const state = await syncWallet(funds)
      const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      expect(inputIds(replacement)).to.include(large.coin.id)
      await engine.saveTx(replacement)
      await wakeEngine(state)

      // Servers only announce the block, not which send is in it:
      const changeAddress = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      }).address
      for (const index of [0, 2]) {
        const { address } = walletTools.getAddress(receivePath(index))
        state.coins.set(address, [])
      }
      state.coins.set(changeAddress, [{ coin: sent }])
      state.txs.push(fromEdgeTransaction(send))
      mineBlock(state)
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
      await wakeEngine(state)

      // The large coin is free, since only the replacement spent it:
      expect(await storedHeight(replacement.txid)).to.equal(-1)
      await expectWallet([fundCoin(large), changeOf(send)])
    })

    it('follows a block that swaps a send for its replacement', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)
      const kept = await fetchCoin(changeOf(replacement).id)

      const { address } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      state.coins.set(address, [{ coin: sent }])
      await confirmFirst(state, funds, send)
      await waitFor(
        'the replacement to go',
        async () => (await storedHeight(replacement.txid)) === -1
      )
      await wakeEngine(state)

      // Another block takes the place of that one, and nothing is pending:
      state.history.clear()
      state.coins.set(address, [{ coin: kept }])
      state.txs.push(fromEdgeTransaction(replacement))
      mineBlock(state)
      await waitFor(
        'the replacement',
        async () => (await storedHeight(replacement.txid)) === 800001
      )
      expect(await storedHeight(send.txid)).to.equal(-1)
      await wakeEngine(state)
      await expectWallet([
        ...funds.slice(1).map(fundCoin),
        changeOf(replacement)
      ])
    })

    it('restores a replaced send and what spends from it', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const child = await makeSend(10000, [
        { coin: await fetchCoin(changeOf(send).id) }
      ])
      const replacement = await makeReplacement(send)
      await engine.saveTx(child)
      const kept = await fetchCoin(changeOf(child).id)
      await engine.saveTx(replacement)
      expect(await storedHeight(child.txid)).to.equal(-1)

      // The replaced send is mined after all, and the server finds its child
      // only later:
      state.coins.set(
        walletTools.getAddress(receivePath(0)).address,
        funds.slice(1)
      )
      state.coins.set(addressOf(kept.scriptPubkey), [{ coin: kept }])
      state.txs.push(fromEdgeTransaction(send))
      mineBlock(state)
      await waitFor(
        'the replaced send',
        async () => (await storedHeight(send.txid)) === 800001
      )
      expect(await storedHeight(replacement.txid)).to.equal(-1)

      const countAsked = async (height: number): Promise<number> => {
        const before = server.requests.length
        notify(state, 'subscribeNewBlock', { height, hash: '' })
        await wakeEngine(state)
        return server.requests
          .slice(before)
          .filter(({ params }) => params.txid === child.txid).length
      }
      expect(await countAsked(800002)).to.equal(1)
      expect(await storedHeight(child.txid)).to.equal(-1)
      // It asks no longer once the send is deep in the chain:
      expect(await countAsked(800020)).to.equal(0)

      state.txs.push(fromEdgeTransaction(child))
      expect(await countAsked(800003)).to.equal(1)
      expect(await storedHeight(child.txid)).to.equal(800001)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(child)])
    })

    it('drops a send when a replacement from elsewhere confirms', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)

      // Another device replaced it, and the server lists only that one:
      const replacement = await makeReplacement(send)
      const tx = fromEdgeTransaction(replacement)
      const change = changeOf(replacement)
      const { address } = walletTools.getAddress(receivePath(0))
      const { address: changeAddress } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      state.txs.push(tx)
      state.history.set(address, [tx])
      state.coins.set(address, funds.slice(1))
      state.coins.set(changeAddress, [
        {
          coin: {
            ...sent,
            id: change.id,
            txid: replacement.txid,
            vout: Number(change.id.split('_')[1]),
            value: String(change.value)
          }
        }
      ])
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
      await waitFor(
        'the replacement',
        async () => (await storedHeight(replacement.txid)) === 0
      )

      mineBlock(state)
      await waitFor(
        'the send to go',
        async () => (await storedHeight(send.txid)) === -1
      )
      expect(await storedHeight(replacement.txid)).to.equal(800001)
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), change])
    })

    it('takes back the change of a replacement that came too late', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)

      // The server lists the change of the replacement before it is saved:
      const change = changeOf(replacement)
      const { address } = walletTools.getAddress({
        ...receivePath(0),
        changeIndex: 1
      })
      const listed = {
        ...sent,
        id: change.id,
        txid: replacement.txid,
        vout: Number(change.id.split('_')[1]),
        value: String(change.value)
      }
      const tx = wireTx(state.txs[0], 0)
      state.coins.set(address, [{ coin: listed }])
      notify(state, 'subscribeAddresses', { address, tx })
      await wakeEngine(state)
      await waitFor('the change', async () =>
        (await spendableCoins()).includes(change.id)
      )

      // The send it replaces confirms instead:
      await confirmFirst(state, funds, send)
      state.coins.set(address, [{ coin: sent }])
      await engine.saveTx(replacement)
      expect(await spendableCoins()).to.not.include(change.id)

      // The wallet asks about that address again, unprompted:
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('keeps a late replacement dropped when an older answer lists it', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)
      await confirmFirst(state, funds, send)

      // The server was asked while it still listed the replacement:
      const { address } = walletTools.getAddress(receivePath(1))
      const tx = fromEdgeTransaction(replacement)
      state.minedHeight = 0
      state.history.set(address, [tx])
      const held = holdAnswer('getAccountInfo', address)
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
      await held.reached
      await engine.saveTx(replacement)
      held.release()
      await wakeEngine(state)
      expect(await storedHeight(replacement.txid)).to.equal(-1)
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

    it('asks for the coins that a replacement frees', async function () {
      const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
      const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
      const state = await syncWallet(funds)
      const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
      await engine.saveTx(send)

      // The server sees the send, so the wallet drops the coins it spends:
      const addresses = [0, 2].map(
        index => walletTools.getAddress(receivePath(index)).address
      )
      for (const address of addresses) {
        state.coins.set(address, [])
        notify(state, 'subscribeAddresses', {
          address,
          tx: wireTx(large.tx, 0)
        })
      }
      await waitFor('the spent coins to go', async () => {
        const ids = funds.slice(0, 2).map(fund => fund.coin.id)
        const coins = await dataLayer.fetchUtxos({ utxoIds: ids })
        return coins.every(coin => coin == null)
      })

      // The server lists the freed coin again, but does not say so:
      const replacement = await makeReplacement(send)
      const spent = inputIds(replacement)
      const left = funds.filter(({ coin }) => !spent.includes(coin.id))
      expect(left.length).to.equal(1)
      addresses.forEach((address, i) => {
        state.coins.set(
          address,
          left.filter(fund => fund === funds[i])
        )
      })
      await engine.saveTx(replacement)

      await wakeEngine(state)
      await waitFor('the freed coin', async () =>
        (await spendableCoins()).includes(left[0].coin.id)
      )
      await expectWallet([...left.map(fundCoin), changeOf(replacement)])
    })

    it('keeps a freed coin that a server does not list yet', async function () {
      const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
      const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
      const state = await syncWallet(funds)
      const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)

      // The server has seen the send, but not its replacement:
      for (const index of [0, 2]) {
        const { address } = walletTools.getAddress(receivePath(index))
        state.coins.set(address, [])
      }
      await engine.saveTx(replacement)
      await wakeEngine(state)

      const spent = inputIds(replacement)
      const left = funds.filter(({ coin }) => !spent.includes(coin.id))
      expect(left.length).to.equal(1)
      await expectWallet([...left.map(fundCoin), changeOf(replacement)])
    })

    it('keeps a freed coin that an older answer leaves out', async function () {
      const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
      const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
      const state = await syncWallet(funds)
      const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)
      const spent = inputIds(replacement)
      const left = funds.filter(({ coin }) => !spent.includes(coin.id))
      expect(left.length).to.equal(1)

      // The server was asked when it knew the send and not its replacement:
      const address = addressOf(left[0].coin.scriptPubkey)
      state.coins.set(address, [])
      const held = holdAnswer('getAccountUtxo', address)
      notify(state, 'subscribeAddresses', { address, tx: wireTx(large.tx, 0) })
      await held.reached
      await engine.saveTx(replacement)
      state.coins.set(address, left)
      held.release()
      await wakeEngine(state)
      await expectWallet([...left.map(fundCoin), changeOf(replacement)])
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
