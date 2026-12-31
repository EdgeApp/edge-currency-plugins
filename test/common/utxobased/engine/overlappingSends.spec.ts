import { Transaction } from 'altcoin-js'
import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { makeMemoryTxDatabase } from 'edge-core-js'
import {
  EdgeCurrencyEngine,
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

/** The first change address */
const CHANGE_PATH: AddressPath = {
  format: 'bip84',
  changeIndex: 1,
  addressIndex: 0
}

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

/** Holds the next read of the coins at this script, with the rows read. */
const holdScriptRead = (
  txDatabase: EdgeTxDatabase,
  scriptPubkey: string
): Gate => {
  const { findRows } = txDatabase
  const gate = makeGate()
  txDatabase.findRows = async (table, query) => {
    const out = await findRows(table, query)
    if (table === 'utxo' && query.equals?.['$.scriptPubkey'] === scriptPubkey) {
      txDatabase.findRows = findRows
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

  it('gives back the coins of a pending send that is saved after its rival', async function () {
    const funds = makeCoins(3)
    await loadWallet(funds)
    // Both sends spend the first coin:
    const rival = await makeSend(SEND_VALUE, [funds[0]])
    const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
    await engine.saveTx(send)

    // A block has the rival, and the send was not dropped with that:
    await dataLayer.saveTransaction({
      tx: { ...fromEdgeTransaction(rival), blockHeight: 800001 }
    })
    await engine.saveTx(send)
    expect(await storedHeight(send.txid)).to.equal(-1)
    await expectWallet(funds.slice(1).map(fundCoin))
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
    const failRead = async (): Promise<never> => {
      throw new Error('database is locked')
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

    // The first write holds all of it. The sender hears of no later failure,
    // since the send is stored by then:
    const { findRows, getRows } = txDatabase
    txDatabase.batchWrite = async ops => {
      await batchWrite(ops)
      txDatabase.batchWrite = failWrite
      txDatabase.findRows = failRead
      txDatabase.getRows = failRead
    }
    expect(await save()).to.equal('saved')
    Object.assign(txDatabase, { batchWrite, findRows, getRows })
    // The core is told of all that is stored:
    expect(reports.get(send.txid)?.blockHeight).to.equal(-1)
    expect(reports.get(child.txid)?.blockHeight).to.equal(-1)
    expect(await storedHeight(send.txid)).to.equal(-1)
    expect(await storedHeight(child.txid)).to.equal(-1)
    expect(await storedHeight(replacement.txid)).to.equal(0)
  })

  it('reports a drop as it was stored, whatever the core writes since', async function () {
    const funds = makeCoins(2)
    await loadWallet(funds)
    const send = await makeSend(SEND_VALUE, [funds[0]])
    await engine.saveTx(send)
    const replacement = await makeReplacement(send)

    // The core stores an older report of the send right after the drop:
    const { batchWrite } = txDatabase
    txDatabase.batchWrite = async ops => {
      txDatabase.batchWrite = batchWrite
      await batchWrite(ops)
      await batchWrite({ patchTxs: [{ txid: send.txid, blockHeight: 0 }] })
    }
    await engine.saveTx(replacement)
    expect(reports.get(send.txid)?.blockHeight).to.equal(-1)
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

    /**
     * Holds the next answer to this request about an address or a txid. It says
     * what the server knew when it was asked.
     */
    const holdAnswer = (method: string, address: string): Gate => {
      const { answer } = server
      const gate = makeGate()
      server.answer = (request, reply) => {
        const data = answer?.(request, reply)
        const { descriptor = request.params.txid } = request.params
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

    /** Leaves requests for coins open, so the wallet has only its own word. */
    const ignoreCoinRequests = (): void => {
      const { answer } = server
      server.answer = (request, reply) =>
        request.method === 'getAccountUtxo'
          ? NO_ANSWER
          : answer?.(request, reply)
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

    for (const isHistory of [false, true]) {
      const title = isHistory ? 'in a history' : 'by a new block'
      it(`keeps a coin spent when an older answer follows a confirmation ${title}`, async function () {
        const funds = makeCoins(3)
        const state = await syncWallet(funds)
        // Another device makes this send, and the server only reports it:
        const send = await makeSend(SEND_VALUE, [funds[0]])
        const tx = fromEdgeTransaction(send)
        const { address } = walletTools.getAddress(receivePath(0))
        if (!isHistory) state.txs.push(tx)
        state.history.set(address, [tx])
        const held = holdAnswer('getAccountUtxo', address)
        notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
        await held.reached
        await waitFor(
          'the send',
          async () => (await storedHeight(send.txid)) === 0
        )

        state.coins.set(address, funds.slice(1))
        if (isHistory) {
          // At another address, so that nothing asks for the coin again:
          const { address } = walletTools.getAddress(CHANGE_PATH)
          state.minedHeight = 800001
          state.history.set(address, [tx])
          notify(state, 'subscribeAddresses', {
            address,
            tx: wireTx(tx, 800001)
          })
        } else {
          mineBlock(state)
        }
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
    }

    it('keeps the change of a send that an older answer leaves out', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const change = changeOf(send)
      const { address } = walletTools.getAddress(CHANGE_PATH)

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

    /** The change of a send, as a server lists it */
    const listChange = (
      coin: UtxoData,
      send: EdgeTransaction
    ): { coin: UtxoData } => {
      const { id, value } = changeOf(send)
      const [txid, vout] = id.split('_')
      return {
        coin: { ...coin, id, txid, vout: Number(vout), value: String(value) }
      }
    }

    it('asks once per block for a dropped send that the server lacks', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      await engine.saveTx(await makeReplacement(send))

      const before = server.requests.length
      notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
      await wakeEngine(state)
      const asked = server.requests
        .slice(before)
        .filter(({ params }) => params.txid === send.txid)
      expect(asked.length).to.equal(1)
      // A failure would be reported, and asked about again ten seconds later:
      const text = lines.map(line => line.text).join('\n')
      expect(text).to.include('refused getTransaction')
      expect(text).to.not.include('cannot handle the answer')
    })

    it('corrects a balance with no coins behind it', async function () {
      const funds = makeCoins(1)
      const state = await syncWallet(funds)
      const { address, scriptPubkey } = {
        ...walletTools.getAddress(receivePath(2)),
        ...walletTools.getScriptPubkey(receivePath(2))
      }
      const row = await dataLayer.fetchAddress(scriptPubkey)
      if (row == null) throw new Error('Missing a derived address')
      await dataLayer.saveAddress({ ...row, balance: '5000' })

      const tx = wireTx(funds[0].tx, 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await wakeEngine(state)
      const corrected = await dataLayer.fetchAddress(scriptPubkey)
      expect(corrected?.balance).to.equal('0')
    })

    for (const isMined of [false, true]) {
      const title = isMined ? 'in a block' : 'as pending'
      it(`spends every coin of a send that a history brings back ${title}`, async function () {
        const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
        const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
        const state = await syncWallet(funds)
        const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
        await engine.saveTx(send)
        const sent = await fetchCoin(changeOf(send).id)
        const replacement = await makeReplacement(send)
        await engine.saveTx(replacement)
        const spent = inputIds(replacement)
        const isShared = ({ coin }: Fund): boolean => spent.includes(coin.id)
        const [shared] = funds.slice(0, 2).filter(isShared)
        const [freed] = funds.filter(fund => !isShared(fund))
        await expectWallet([fundCoin(freed), changeOf(replacement)])

        // Only the address of the coin that both spend has news:
        const address = addressOf(shared.coin.scriptPubkey)
        const tx = fromEdgeTransaction(send)
        state.minedHeight = isMined ? 800001 : 0
        state.coins.set(address, [])
        state.coins.set(walletTools.getAddress(CHANGE_PATH).address, [
          { coin: sent }
        ])
        state.history.set(address, [tx])
        notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
        await waitFor(
          'the send',
          async () => (await storedHeight(send.txid)) === state.minedHeight
        )
        await wakeEngine(state)
        expect(await storedHeight(replacement.txid)).to.equal(isMined ? -1 : 0)
        await expectWallet([
          ...(isMined ? [fundCoin(large)] : []),
          changeOf(send)
        ])
      })
    }

    it('asks about a dropped send that is saved as pending again', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const child = await makeSend(10000, [{ coin: sent }])
      const replacement = await makeReplacement(send)
      await engine.saveTx(child)
      await engine.saveTx(replacement)
      await wakeEngine(state)
      expect(await spendableCoins()).to.not.include(sent.id)

      const { address } = walletTools.getAddress(CHANGE_PATH)
      state.coins.set(address, [{ coin: sent }])
      const before = server.requests.length
      expect(reports.get(send.txid)?.blockHeight).to.equal(-1)
      await engine.saveTx(send)
      expect(await storedHeight(send.txid)).to.equal(0)
      expect(reports.get(send.txid)?.blockHeight).to.equal(0)
      await wakeEngine(state)
      expect(
        server.requests.slice(before).map(({ params }) => params.txid)
      ).to.include(child.txid)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('ignores an older answer about a confirmed send of an Electrum server', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)

      // This answer still lists the coin that the send spends:
      const { address } = walletTools.getAddress(receivePath(0))
      const held = holdAnswer('getAccountUtxo', address)
      const tx = wireTx(state.txs[0], 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await held.reached
      state.hidesInputs = true
      state.coins.set(address, funds.slice(1))
      state.coins.set(walletTools.getAddress(CHANGE_PATH).address, [
        { coin: sent }
      ])
      state.txs.push(fromEdgeTransaction(send))
      mineBlock(state)
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
      // The next one stays open, so that only the older one can count:
      const next = holdAnswer('getAccountUtxo', address)
      held.release()
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
      next.release()
    })

    it('ignores an older answer about a confirmation that a history shows', async function () {
      const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
      const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
      const state = await syncWallet(funds)
      const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      // Another device replaces it, and adds the large coin:
      const replacement = await makeReplacement(send)
      const spent = inputIds(replacement)
      expect(spent).to.include(large.coin.id)
      const [shared] = funds.filter(({ coin }) => spent.includes(coin.id))
      const [freed] = funds.filter(({ coin }) => !spent.includes(coin.id))

      // This answer still lists the large coin:
      const largeAddress = addressOf(large.coin.scriptPubkey)
      const held = holdAnswer('getAccountUtxo', largeAddress)
      notify(state, 'subscribeAddresses', {
        address: largeAddress,
        tx: wireTx(large.tx, 0)
      })
      await held.reached
      const address = addressOf(shared.coin.scriptPubkey)
      const tx = fromEdgeTransaction(replacement)
      state.minedHeight = 800001
      for (const spentAddress of [address, largeAddress]) {
        state.coins.set(spentAddress, [])
      }
      state.coins.set(walletTools.getAddress(CHANGE_PATH).address, [
        listChange(sent, replacement)
      ])
      state.history.set(address, [tx])
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 800001) })
      await waitFor(
        'the send to go',
        async () => (await storedHeight(send.txid)) === -1
      )
      // The older answer does not count, so the wallet asks again:
      held.release()
      await wakeEngine(state)
      await expectWallet([fundCoin(freed), changeOf(replacement)])
    })

    it('confirms a send in a history while an answer about its coin is saved', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)

      // This server does not know the send yet, so it lists the coin:
      const { scriptPubkey } = funds[0].coin
      const held = holdScriptRead(txDatabase, scriptPubkey)
      changeCoins(state, funds)
      await held.reached

      const { address } = walletTools.getAddress(CHANGE_PATH)
      const tx = fromEdgeTransaction(send)
      state.minedHeight = 800001
      state.coins.set(address, [{ coin: sent }])
      state.history.set(address, [tx])
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 800001) })
      await wakeEngine(state)
      held.release()
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    it('keeps the height of a coin that a dropped send gives back', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)
      const kept = await fetchCoin(changeOf(replacement).id)

      // A server lists the change of both, and a later send spends both:
      const { address } = walletTools.getAddress(CHANGE_PATH)
      state.coins.set(address, [{ coin: sent }, { coin: kept }])
      const tx = wireTx(state.txs[0], 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await wakeEngine(state)
      await waitFor('both coins', async () => {
        const ids = await spendableCoins()
        return ids.includes(sent.id) && ids.includes(kept.id)
      })
      const later = await makeSend(1.1 * COIN_VALUE, [
        { coin: await fetchCoin(sent.id) },
        { coin: await fetchCoin(kept.id) }
      ])
      expect(inputIds(later)).to.have.members([sent.id, kept.id])
      await engine.saveTx(later)

      // No server says anything about the coins, so this is the wallet's own:
      ignoreCoinRequests()
      await confirmFirst(state, funds, send)
      expect(await storedHeight(later.txid)).to.equal(-1)
      const freed = await fetchCoin(sent.id)
      expect(freed.spent).to.equal(false)
      expect(freed.blockHeight).to.equal(800001)
    })

    for (const method of ['getAccountInfo', 'getTransaction']) {
      it(`keeps a child dropped with its parent after an older ${method}`, async function () {
        const funds = makeCoins(3)
        const state = await syncWallet(funds)
        const send = await makeSend(SEND_VALUE, [funds[0]])
        await engine.saveTx(send)
        const child = await makeSend(10000, [
          { coin: await fetchCoin(changeOf(send).id) }
        ])
        await engine.saveTx(await makeReplacement(send))

        // The server was asked while it still had the child:
        const tx = fromEdgeTransaction(child)
        const { address } = walletTools.getAddress(receivePath(1))
        const isHistory = method === 'getAccountInfo'
        const held = holdAnswer(method, isHistory ? address : child.txid)
        if (isHistory) {
          state.history.set(address, [tx])
          notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
        } else {
          state.txs.push(tx)
          // It asks about a send that it stores as dropped:
          await engine.saveTx(child)
          notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
        }
        await held.reached
        state.history.delete(address)
        state.txs = state.txs.filter(({ txid }) => txid !== child.txid)
        await engine.saveTx(child)
        expect(await storedHeight(child.txid)).to.equal(-1)
        held.release()
        await wakeEngine(state)
        expect(await storedHeight(child.txid)).to.equal(-1)
      })
    }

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
      ignoreCoinRequests()
      await confirmFirst(state, funds, send)
      const change = await fetchCoin(changeOf(send).id)
      expect(change.blockHeight).to.equal(800001)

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

      const { address } = walletTools.getAddress(CHANGE_PATH)
      state.coins.set(address, [{ coin: sent }])
      // The balance is right before a server says anything about the coins:
      const { answer } = server
      ignoreCoinRequests()
      await confirmFirst(state, funds, send)
      await waitFor('the freed coin', () => balance() === 2 * COIN_VALUE)
      server.answer = answer
      await engine.killEngine()
      await engine.startEngine()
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
      const change = walletTools.getAddress(CHANGE_PATH)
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
      const { address } = walletTools.getAddress(CHANGE_PATH)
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
        const { address } = walletTools.getAddress(CHANGE_PATH)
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

      const { address } = walletTools.getAddress(CHANGE_PATH)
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
      const changeAddress = walletTools.getAddress(CHANGE_PATH).address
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

      const { address } = walletTools.getAddress(CHANGE_PATH)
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

    for (const isSaved of [true, false]) {
      const title = isSaved ? 'a replaced send' : 'two unknown sends'
      it(`keeps one of ${title} when two servers disagree`, async function () {
        const funds = makeCoins(3)
        const state = await syncWallet(funds)
        const send = await makeSend(SEND_VALUE, [funds[0]])
        if (isSaved) await engine.saveTx(send)
        const rival = isSaved
          ? await makeReplacement(send)
          : await makeSend(SEND_VALUE + 1000, [funds[0]])
        if (isSaved) await engine.saveTx(rival)
        ignoreCoinRequests()

        // One answer is from before a reorg, and the other from after it:
        const { address } = walletTools.getAddress(receivePath(0))
        const { address: laterAddress } = walletTools.getAddress(CHANGE_PATH)
        state.history.set(address, [fromEdgeTransaction(send)])
        state.history.set(laterAddress, [fromEdgeTransaction(rival)])
        const tx = wireTx(funds[0].tx, 0)
        const held = holdAnswer('getAccountInfo', address)
        const heldLater = holdAnswer('getAccountInfo', laterAddress)
        state.minedHeight = 800002
        notify(state, 'subscribeAddresses', { address: laterAddress, tx })
        await heldLater.reached
        state.minedHeight = 800001
        notify(state, 'subscribeAddresses', { address, tx })
        await held.reached

        held.release()
        heldLater.release()
        await waitFor(
          'the later answer',
          async () => (await storedHeight(rival.txid)) === 800002
        )
        await wakeEngine(state)
        expect(await storedHeight(rival.txid)).to.equal(800002)
        expect(await storedHeight(send.txid)).to.equal(-1)
        expect(reports.get(rival.txid)?.blockHeight).to.equal(800002)
        expect(reports.get(send.txid)?.blockHeight).to.equal(-1)
      })
    }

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
      const { address: changeAddress } = walletTools.getAddress(CHANGE_PATH)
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
      const { address } = walletTools.getAddress(CHANGE_PATH)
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

    it('writes no address, script or balance to the log', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      await confirmFirst(state, funds, send)
      await wakeEngine(state)
      const text = lines.map(line => line.text).join('\n')
      expect(text).to.include('nextTask: getAccountUtxo')
      expect(text).to.include('received new transaction')

      const privateTexts = [String(COIN_VALUE), String(balance())]
      for (const row of await txDatabase.findRows('address', {})) {
        const { path, scriptPubkey } = row as AddressData
        privateTexts.push(scriptPubkey)
        if (path?.format === 'bip84') privateTexts.push(addressOf(scriptPubkey))
      }
      expect(privateTexts.filter(entry => text.includes(entry))).to.deep.equal(
        []
      )
    })

    it('handles a conflict on a late page of a long history', async function () {
      const PAGES = 12
      const funds = makeCoins(2)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)

      const { address } = walletTools.getAddress(receivePath(0))
      const pages = makeFunds(150, [0]).map(fund => fund.tx)
      for (let i = 1; i < PAGES; ++i) pages.push(makeNewCoin(150 + i).tx)
      pages[PAGES - 2] = fromEdgeTransaction(send)
      state.coins.set(address, funds.slice(1))
      const { answer } = server
      server.answer = (request, reply) => {
        const { descriptor, page = 1 } = request.params
        if (request.method !== 'getAccountInfo' || descriptor !== address) {
          return answer?.(request, reply)
        }
        // Far enough apart that none is close to another:
        const tx = wireTx(pages[page - 1], 800001 - 100 * page)
        const info = accountInfo(address, [tx])
        return { ...info, page, totalPages: PAGES }
      }
      // This reads the whole history, so no page may need it:
      let fullReads = 0
      const { getTxs } = txDatabase
      txDatabase.getTxs = async query => {
        ++fullReads
        return await getTxs(query)
      }
      const tx = wireTx(pages[0], 0)
      notify(state, 'subscribeAddresses', { address, tx })
      const lastTxid = pages[PAGES - 1].txid
      for (
        let i = 0;
        i < PAGES && (await storedHeight(lastTxid)) == null;
        ++i
      ) {
        await wakeEngine(state)
      }
      expect(await storedHeight(lastTxid)).to.be.above(0)
      expect(await storedHeight(send.txid)).to.be.above(0)
      expect(await storedHeight(replacement.txid)).to.equal(-1)
      expect(fullReads).to.equal(0)
      expect(reports.get(replacement.txid)?.blockHeight).to.equal(-1)
    })

    it('finishes a drop whose first write fails', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)
      const { address } = walletTools.getAddress(receivePath(0))
      const { address: changeAddress } = walletTools.getAddress(CHANGE_PATH)
      state.coins.set(address, funds.slice(1))
      state.coins.set(changeAddress, [{ coin: sent }])
      state.txs.push(fromEdgeTransaction(send))
      state.txs.push(fromEdgeTransaction(replacement))
      state.pending.add(replacement.txid)

      const { batchWrite } = txDatabase
      let failures = 0
      txDatabase.batchWrite = async ops => {
        const { patchTxs = [] } = ops
        if (patchTxs.some(({ txid }) => txid === send.txid)) {
          txDatabase.batchWrite = batchWrite
          ++failures
          throw new Error('database is locked')
        }
        await batchWrite(ops)
      }
      mineBlock(state)
      await waitFor('the failure', () => failures > 0)
      expect(await storedHeight(send.txid)).to.equal(-1)
      expect(await storedHeight(replacement.txid)).to.equal(0)

      mineBlock(state)
      await waitFor(
        'the confirmation',
        async () => (await storedHeight(send.txid)) === 800001
      )
      await wakeEngine(state)
      expect(reports.get(replacement.txid)?.blockHeight).to.equal(-1)
      expect(reports.get(send.txid)?.blockHeight).to.equal(800001)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    for (const hidesInputs of [false, true]) {
      const title = hidesInputs ? 'an Electrum server' : 'a server that is late'
      it(`keeps the coins that a confirmation frees, with ${title}`, async function () {
        const [large] = makeFunds(100, [1], 1, 3 * COIN_VALUE)
        const funds = [...makeCoins(1), ...makeFunds(2, [2]), large]
        const state = await syncWallet(funds)
        const send = await makeSend(1.5 * COIN_VALUE, funds.slice(0, 2))
        await engine.saveTx(send)
        const sent = await fetchCoin(changeOf(send).id)
        const replacement = await makeReplacement(send)
        expect(inputIds(replacement)).to.include(large.coin.id)
        await engine.saveTx(replacement)

        // The server still has the replacement, so it lists none of its coins:
        state.hidesInputs = hidesInputs
        for (const index of [0, 1, 2]) {
          const { address } = walletTools.getAddress(receivePath(index))
          state.coins.set(address, [])
        }
        const { address } = walletTools.getAddress(CHANGE_PATH)
        state.coins.set(address, [{ coin: sent }])
        state.txs.push(fromEdgeTransaction(send))
        mineBlock(state)
        await waitFor(
          'the confirmation',
          async () => (await storedHeight(send.txid)) === 800001
        )
        await wakeEngine(state)
        expect(await storedHeight(replacement.txid)).to.equal(-1)
        await expectWallet([fundCoin(large), changeOf(send)])
      })
    }

    it('keeps a confirmation that comes before an older answer', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const replacement = await makeReplacement(send)
      await engine.saveTx(replacement)
      await wakeEngine(state)

      // This answer says that the send is pending:
      state.txs.push(fromEdgeTransaction(send))
      const held = holdAnswer('getTransaction', send.txid)
      notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
      await held.reached
      await confirmFirst(state, funds, send)
      held.release()
      await wakeEngine(state)
      expect(await storedHeight(send.txid)).to.equal(800001)
      expect(reports.get(send.txid)?.blockHeight).to.equal(800001)
    })

    it('keeps the loser dropped when a server behind the block has it', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const sent = await fetchCoin(changeOf(send).id)
      const replacement = await makeReplacement(send)
      const tx = fromEdgeTransaction(replacement)
      const { address } = walletTools.getAddress(CHANGE_PATH)
      state.coins.set(address, [{ coin: sent }])
      state.txs.push(tx)
      state.pending.add(replacement.txid)

      // It lists the replacement before the wallet has saved it:
      await confirmFirst(state, funds, send)
      state.history.set(address, [tx])
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
      await wakeEngine(state)
      expect(await storedHeight(replacement.txid)).to.equal(undefined)

      // And it still has it after that:
      await engine.saveTx(replacement)
      const before = server.requests.length
      notify(state, 'subscribeNewBlock', { height: 800002, hash: '' })
      notify(state, 'subscribeAddresses', { address, tx: wireTx(tx, 0) })
      await wakeEngine(state)
      const asked = server.requests
        .slice(before)
        .map(({ params }) => params.txid)
      expect(asked).to.include(replacement.txid)
      expect(await storedHeight(replacement.txid)).to.equal(-1)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(send)])
    })

    /**
     * Drops a send with its child. The server then has the send in block
     * 800001, and the caller announces a block.
     */
    const mineReplaced = async (): Promise<{
      child: EdgeTransaction
      childAddress: string
      funds: Fund[]
      kept: UtxoData
      send: EdgeTransaction
      state: ServerState
    }> => {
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
      const { address } = walletTools.getAddress(receivePath(0))
      state.coins.set(address, funds.slice(1))
      state.txs.push(fromEdgeTransaction(send))
      state.minedHeight = 800001
      const childAddress = addressOf(kept.scriptPubkey)
      return { child, childAddress, funds, kept, send, state }
    }

    for (const isListed of [false, true]) {
      const title = isListed ? 'an address lists' : 'is found'
      it(`restores what spends from a send that ${title} deep in the chain`, async function () {
        const {
          child,
          childAddress,
          funds,
          kept,
          send,
          state
        } = await mineReplaced()
        state.coins.set(childAddress, [{ coin: kept }])
        if (isListed) {
          const { address } = walletTools.getAddress(receivePath(0))
          const tx = fromEdgeTransaction(send)
          state.txs = [fromEdgeTransaction(child)]
          state.history.set(address, [tx])
          notify(state, 'subscribeAddresses', {
            address,
            tx: wireTx(tx, 800001)
          })
        } else {
          state.txs.push(fromEdgeTransaction(child))
          notify(state, 'subscribeNewBlock', { height: 800050, hash: '' })
        }
        for (const { txid } of [send, child]) {
          await waitFor(
            'the confirmation',
            async () => (await storedHeight(txid)) === 800001
          )
        }
        await wakeEngine(state)
        await expectWallet([...funds.slice(1).map(fundCoin), changeOf(child)])
      })
    }

    for (const isLate of [false, true]) {
      const title = isLate ? ', despite an older answer' : ''
      it(`takes back the coins of a send that a server still has${title}`, async function () {
        const {
          child,
          childAddress,
          funds,
          kept,
          send,
          state
        } = await mineReplaced()
        notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
        await waitFor(
          'the replaced send',
          async () => (await storedHeight(send.txid)) === 800001
        )
        await wakeEngine(state)
        expect(await storedHeight(child.txid)).to.equal(-1)

        // This answer is from before the server had the child:
        const held = holdAnswer('getAccountUtxo', childAddress)
        if (isLate) {
          state.coins.set(childAddress, [])
          const tx = wireTx(state.txs[0], 0)
          notify(state, 'subscribeAddresses', { address: childAddress, tx })
          await held.reached
        } else {
          held.release()
        }

        state.coins.set(childAddress, [{ coin: kept }])
        state.txs.push(fromEdgeTransaction(child))
        state.pending.add(child.txid)
        notify(state, 'subscribeNewBlock', { height: 800002, hash: '' })
        await waitFor(
          'the child',
          async () => (await storedHeight(child.txid)) === 0
        )
        // The wallet asks about the coins again, unprompted:
        await wakeEngine(state)
        await waitFor('the change', async () =>
          (await spendableCoins()).includes(kept.id)
        )
        held.release()
        await wakeEngine(state)
        await expectWallet([...funds.slice(1).map(fundCoin), changeOf(child)])
      })
    }

    it('ignores an older answer about a send that an Electrum server restores', async function () {
      const {
        child,
        childAddress,
        funds,
        kept,
        send,
        state
      } = await mineReplaced()
      notify(state, 'subscribeNewBlock', { height: 800001, hash: '' })
      await waitFor(
        'the replaced send',
        async () => (await storedHeight(send.txid)) === 800001
      )
      await wakeEngine(state)
      expect(await spendableCoins()).to.not.include(changeOf(send).id)

      // This answer is from before the server had the child, which spends the
      // coin in it:
      const { address } = walletTools.getAddress(CHANGE_PATH)
      const held = holdAnswer('getAccountUtxo', address)
      state.coins.set(address, [listChange(kept, send)])
      const tx = wireTx(state.txs[0], 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await held.reached
      state.coins.set(address, [])
      state.coins.set(childAddress, [{ coin: kept }])
      state.hidesInputs = true
      state.txs.push(fromEdgeTransaction(child))
      state.pending.add(child.txid)
      notify(state, 'subscribeNewBlock', { height: 800002, hash: '' })
      await waitFor(
        'the child',
        async () => (await storedHeight(child.txid)) === 0
      )
      const next = holdAnswer('getAccountUtxo', address)
      held.release()
      await wakeEngine(state)
      await expectWallet([...funds.slice(1).map(fundCoin), changeOf(child)])
      next.release()
    })

    it('keeps the height that a server gave the change of a send', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      const change = changeOf(send)
      const { address } = walletTools.getAddress(CHANGE_PATH)
      const [txid, vout] = change.id.split('_')
      const coin = { ...funds[0].coin, id: change.id, txid, vout: Number(vout) }
      state.coins.set(address, [
        { coin: { ...coin, value: String(change.value) } }
      ])
      const tx = wireTx(state.txs[0], 0)
      notify(state, 'subscribeAddresses', { address, tx })
      await wakeEngine(state)
      const { blockHeight } = await fetchCoin(change.id)
      expect(blockHeight).to.be.above(0)

      expect(await storedHeight(send.txid)).to.equal(undefined)
      await engine.saveTx(send)
      expect((await fetchCoin(change.id)).blockHeight).to.equal(blockHeight)
    })

    it('drops a second replacement of a coin that an older answer lists', async function () {
      const funds = makeCoins(3)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])
      await engine.saveTx(send)
      const first = await makeReplacement(send)
      await engine.saveTx(first)
      const second = await makeReplacement(first)
      await confirmFirst(state, funds, send)
      await waitFor(
        'the first replacement to go',
        async () => (await storedHeight(first.txid)) === -1
      )
      await answer(state, funds)
      await waitFor('the older answer', async () =>
        (await spendableCoins()).includes(funds[0].coin.id)
      )
      await engine.saveTx(second)
      expect(await storedHeight(second.txid)).to.equal(-1)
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
