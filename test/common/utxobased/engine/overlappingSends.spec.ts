import { Transaction } from 'altcoin-js'
import { expect } from 'chai'
import { Disklet, makeMemoryDisklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'

import { AddressPath } from '../../../../src/common/plugin/types'
import { makeDataLayer } from '../../../../src/common/utxobased/db/DataLayer'
import { fromEdgeTransaction } from '../../../../src/common/utxobased/db/Models/TransactionData'
import {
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
  FakeBlockbook,
  makeFakeBlockbook,
  NO_ANSWER
} from '../../../util/fakeBlockbook'
import { noOp, testLog } from '../../../util/testLog'
import { makeFakeIo, makeFakeNativeIo } from '../../../utils'

const WALLET_TYPE = 'wallet:bitcoin'
const WALLET_ID = '!'

// An address this wallet does not control; the recipient of the spends below.
const RECIPIENT_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const COIN_VALUE = 100000
const SEND_VALUE = 40000

// The DataLayer writes through a cache that flushes to disk on a timer:
const FLUSH_WAIT_MS = 500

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
  onTokenBalanceChanged: noOp,
  onTransactions: noOp,
  onTransactionsChanged: noOp,
  onTxidsChanged: noOp,
  onUnactivatedTokenIdsChanged: noOp,
  onWcNewContractCall: noOp
}

interface GatedDisk {
  disklet: Disklet
  /**
   * Holds the next read of a file whose path includes this text. Resolves
   * once the engine is waiting for that read, with a way to let it finish.
   */
  hold: (path: string) => Promise<() => void>
}

const makeGatedDisk = (files: { [path: string]: string }): GatedDisk => {
  const inner = makeMemoryDisklet(files)
  const gates: Array<{
    path: string
    onRead: (release: () => void) => void
  }> = []
  return {
    disklet: {
      ...inner,
      async getText(path) {
        const index = gates.findIndex(gate => path.includes(gate.path))
        if (index >= 0) {
          const [gate] = gates.splice(index, 1)
          await new Promise<void>(resolve => gate.onRead(resolve))
        }
        return await inner.getText(path)
      }
    },
    hold: async path =>
      await new Promise(resolve => gates.push({ path, onRead: resolve }))
  }
}

describe('overlapping sends', function () {
  this.timeout(20000)

  let plugin: EdgeCurrencyPlugin
  let keys: JsonObject
  let walletTools: UtxoWalletTools
  let server: FakeBlockbook
  let engine: EdgeCurrencyEngine
  let disk: GatedDisk
  let synced = false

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
    blockHeight: number = 1
  ): Fund[] => {
    const tx = new Transaction()
    tx.version = 2
    tx.addInput(Buffer.alloc(32, seed), 0)
    const scripts = addressIndexes.map(
      index => walletTools.getScriptPubkey(receivePath(index)).scriptPubkey
    )
    for (const script of scripts) {
      tx.addOutput(Buffer.from(script, 'hex'), COIN_VALUE)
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
          amount: String(COIN_VALUE * scripts.length)
        }
      ],
      outputs: scripts.map((scriptPubkey, n) => ({
        n,
        scriptPubkey,
        amount: String(COIN_VALUE)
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
        value: String(COIN_VALUE),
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

  const makeEngine = async (disklet: Disklet): Promise<EdgeCurrencyEngine> => {
    const out = await plugin.makeCurrencyEngine(
      { type: WALLET_TYPE, keys, id: WALLET_ID },
      {
        callbacks: {
          ...callbacks,
          onAddressesChecked(ratio) {
            if (ratio === 1) synced = true
          }
        },
        log: testLog,
        walletLocalDisklet: disklet,
        walletLocalEncryptedDisklet: disklet,
        customTokens: {},
        enabledTokenIds: [],
        // Every engine here talks to the local server only:
        userSettings: {
          enableCustomServers: true,
          blockbookServers: [server.uri]
        }
      }
    )
    // The same initialization the core triggers when it loads a wallet:
    await out.addGapLimitAddresses([])
    return out
  }

  /** Loads the wallet with these coins already synced to its disk. */
  const loadWallet = async (funds: Fund[]): Promise<void> => {
    const files: { [path: string]: string } = {}
    const setupDisklet = makeMemoryDisklet(files)
    await makeEngine(setupDisklet)
    await snooze(FLUSH_WAIT_MS)
    const dataLayer = await makeDataLayer({ disklet: setupDisklet })
    const balances = new Map<string, number>()
    for (const { coin, tx } of funds) {
      await dataLayer.saveUtxo(coin)
      await dataLayer.saveTransaction({
        tx,
        scriptPubkeys: [coin.scriptPubkey]
      })
      balances.set(
        coin.scriptPubkey,
        (balances.get(coin.scriptPubkey) ?? 0) + COIN_VALUE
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
    await snooze(FLUSH_WAIT_MS)

    // A copy of the files, so nothing is in the new engine's memory yet:
    disk = makeGatedDisk({ ...files })
    engine = await makeEngine(disk.disklet)
    await waitFor(
      'the starting balance',
      () => balance() === funds.length * COIN_VALUE
    )
  }

  const balance = (): number => Number(engine.getBalance({ tokenId: null }))

  /** The ids of the stored coins the wallet can spend */
  const spendableCoins = async (): Promise<string[]> => {
    const { data } = await engine.dumpData()
    const tables = data.storageState as Array<{
      databaseName: string
      data: { data: { [partition: string]: { [id: string]: UtxoData } } }
    }>
    const table = tables.find(table => table.databaseName === 'utxoById')
    if (table == null) throw new Error('Missing the coin table')
    return Object.values(table.data.data[''] ?? {})
      .filter(coin => !coin.spent)
      .map(coin => coin.id)
  }

  /** Makes a send, from these coins or the engine's own choice */
  const makeUnsigned = async (
    nativeAmount: number,
    funds?: Fund[]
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
      customNetworkFee: { satPerByte: '2' },
      otherParams:
        funds == null
          ? {}
          : { txOptions: { utxos: funds.map(fund => fund.coin) } }
    })

  const makeSend = async (
    nativeAmount: number,
    funds?: Fund[]
  ): Promise<EdgeTransaction> =>
    await engine.signTx(await makeUnsigned(nativeAmount, funds), keys)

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

  // Both saves start at once, and nothing is delayed:
  for (const count of [2, 10]) {
    it(`spends two of ${count} coins at one address`, async function () {
      const funds = makeCoins(count)
      await loadWallet(funds)
      const sendA = await makeSend(SEND_VALUE, [funds[0]])
      const sendB = await makeSend(SEND_VALUE, [funds[1]])

      await Promise.all([engine.saveTx(sendA), engine.saveTx(sendB)])

      await expectWallet([
        ...funds.slice(2).map(fundCoin),
        changeOf(sendA),
        changeOf(sendB)
      ])
    })
  }

  /** Makes a send and one that spends its change, and saves neither */
  const makeChainedSends = async (): Promise<
    [EdgeTransaction, EdgeTransaction]
  > => {
    // One engine makes both, and the test saves them in another:
    const funds = makeCoins(3)
    await loadWallet(funds)
    const sendA = await makeSend(250000)
    await engine.saveTx(sendA)
    const sendB = await makeSend(10000)
    expect(inputIds(sendB)).to.deep.equal([changeOf(sendA).id])
    await engine.killEngine()
    await loadWallet(funds)
    return [sendA, sendB]
  }

  // A save reads its coins only once the save before it is done:
  it('saves a send together with one that spends its change', async function () {
    const [sendA, sendB] = await makeChainedSends()
    await Promise.all([engine.saveTx(sendA), engine.saveTx(sendB)])
    await expectWallet([changeOf(sendB)])
  })

  // The change is only offered once it is stored, so this order is safe without
  // the lock too:
  it('spends the change of a send that is still being saved', async function () {
    const [sendA, sendB] = await makeChainedSends()
    const change = changeOf(sendA)

    // Save the second once the balance has the change of the first:
    const saveA = engine.saveTx(sendA)
    // This lets no timer run, so give up well after the several hundred turns
    // a whole save takes:
    for (let i = 0; i < 10000 && balance() !== change.value; ++i) {
      await Promise.resolve()
    }
    // A save that failed should report its own error:
    if (balance() !== change.value) await saveA
    expect(balance()).to.equal(change.value)
    await Promise.all([saveA, engine.saveTx(sendB)])

    await expectWallet([changeOf(sendB)])
  })

  describe('with a server', function () {
    interface ServerState {
      /** What the server lists as unspent, per address */
      coins: Map<string, Fund[]>
      push: Map<string, (data: unknown) => void>
      /** The transactions the server can be asked for */
      txs: TransactionData[]
      /** The block the wallet's unconfirmed transactions are in, once mined */
      minedHeight: number
    }

    const wireCoin = ({ coin }: Fund): object => ({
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
        addresses: [RECIPIENT_ADDRESS],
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
        push: new Map(),
        txs: funds.map(fund => fund.tx),
        minedHeight: 0
      }
      const addressOf = (scriptPubkey: string): string =>
        walletTools.scriptPubkeyToAddress({
          changePath: receivePath(0),
          scriptPubkey
        }).address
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
      expect(balance()).to.equal(funds.length * COIN_VALUE)
      return state
    }

    /** A coin the wallet stores in a file it has not read yet */
    const makeNewCoin = (known: Fund[]): Fund => {
      const file = (fund: Fund): string => fund.coin.id.slice(0, 2)
      for (let seed = 200; seed < 256; ++seed) {
        const [fund] = makeFunds(seed, [0])
        if (known.every(other => file(other) !== file(fund))) return fund
      }
      throw new Error('Every coin shares a file')
    }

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

    /** Holds the read of the file that stores this coin */
    const holdCoin = async (id: string): Promise<() => void> =>
      await disk.hold(`utxoById/${id.slice(0, 2)}`)

    // The answer still lists the coin the send spends:
    it('saves a send during an older answer about its address', async function () {
      const funds = makeCoins(3)
      const firstNew = makeNewCoin(funds)
      const lastNew = makeNewCoin([...funds, firstNew])
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])

      // Two payments arrive. The engine stores the server's coins in order,
      // and stops at the first one, whose file it has not read yet. Without the
      // lock, the last one, also in a new file, would let the send save before
      // the answer finishes:
      const held = holdCoin(firstNew.coin.id)
      changeCoins(state, [firstNew, ...funds, lastNew])
      const release = await held
      const save = engine.saveTx(send)
      await snooze(20)
      release()
      await save

      await expectWallet([
        ...[firstNew, ...funds.slice(1), lastNew].map(fundCoin),
        changeOf(send)
      ])
    })

    it('applies the newest of two answers that arrive during a save', async function () {
      const funds = makeCoins(3)
      const paid = makeNewCoin(funds)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[0]])

      // The save stops while storing its change. The first answer is from
      // before the server saw the send, and the second from after:
      const held = holdCoin(changeOf(send).id)
      const save = engine.saveTx(send)
      const release = await held
      await answer(state, [...funds, paid])
      await answer(state, [...funds.slice(1), paid])
      release()
      await save

      await expectWallet([
        ...[...funds.slice(1), paid].map(fundCoin),
        changeOf(send)
      ])
    })

    for (const order of [
      [0, 1],
      [1, 0]
    ]) {
      const title = order[0] === 0 ? 'together' : 'out of order'
      it(`keeps the newer of two answers that arrive ${title}`, async function () {
        const funds = makeCoins(4)
        const state = await syncWallet(funds.slice(0, 1))
        const { address } = walletTools.getAddress(receivePath(0))
        const { answer: usualAnswer } = server

        // The server is slow, and answers two requests at once:
        const replies: Array<(data: unknown) => void> = []
        server.answer = (request, reply) => {
          const { method, params } = request
          if (method === 'getAccountUtxo' && params.descriptor === address) {
            replies.push(reply)
            return NO_ANSWER
          }
          return usualAnswer?.(request, reply)
        }
        changeCoins(state, funds.slice(0, 2))
        await waitFor('the first request', () => replies.length === 1)
        changeCoins(state, funds.slice(1, 3))
        await waitFor('the second request', () => replies.length === 2)
        for (const n of order) replies[n](funds.slice(n, n + 2).map(wireCoin))
        server.answer = usualAnswer
        await wakeEngine(state)
        await expectWallet(funds.slice(1, 3).map(fundCoin))

        // Nothing is left over for the next answer:
        await answer(state, funds.slice(3))
        await expectWallet(funds.slice(3).map(fundCoin))
      })
    }

    it('saves a send while its coin confirms', async function () {
      // One unconfirmed transaction with many outputs of the wallet's. The
      // confirmation saves them one at a time. Without the lock, it takes this
      // many for the send to land before the last one:
      const funds = makeFunds(203, [0, 1, 2, 3, 4, 5, 6, 7], 0)
      const state = await syncWallet(funds)
      const send = await makeSend(SEND_VALUE, [funds[7]])

      // The confirmation first looks for the coin the transaction spent:
      const held = holdCoin(funds[0].tx.inputs[0].txId)
      mineBlock(state)
      const release = await held
      const save = engine.saveTx(send)
      await snooze(20)
      release()
      await save

      await expectWallet([...funds.slice(0, 7).map(fundCoin), changeOf(send)])
    })

    it('drops the retry of a failed answer when the wallet stops', async function () {
      const funds = makeCoins(1)
      await loadWallet(funds)
      const { getText } = disk.disklet
      let failures = 0
      disk.disklet.getText = async path => {
        if (!path.includes('utxoById/')) return await getText(path)
        ++failures
        throw new Error('disk failure')
      }
      const { address } = walletTools.getAddress(receivePath(0))
      server.answer = ({ method, params }) => {
        if (method === 'getAccountUtxo' && params.descriptor === address) {
          return funds.map(wireCoin)
        }
      }

      // Watch the timers of this length, which are the retries:
      const { clearTimeout, setTimeout } = global
      const retries = new Set<unknown>()
      let started = 0
      const watchedSet = (callback: () => void, delay?: number): unknown => {
        const id = setTimeout(callback, delay)
        if (delay === 10000) {
          retries.add(id)
          ++started
        }
        return id
      }
      const watchedClear = (id: NodeJS.Timeout): void => {
        retries.delete(id)
        clearTimeout(id)
      }
      global.setTimeout = (watchedSet as unknown) as typeof setTimeout
      global.clearTimeout = (watchedClear as unknown) as typeof clearTimeout
      try {
        await engine.startEngine()
        await waitFor('a retry', () => started > 0)
        expect(failures).to.be.greaterThan(0)
        await engine.killEngine()
        expect(retries.size).to.equal(0)

        // The stop leaves nothing behind that blocks a retry after a restart:
        const before = started
        await engine.startEngine()
        await waitFor('a retry after a restart', () => started > before)
        await engine.killEngine()
      } finally {
        global.setTimeout = setTimeout
        global.clearTimeout = clearTimeout
      }
      expect(retries.size).to.equal(0)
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
  })
})
