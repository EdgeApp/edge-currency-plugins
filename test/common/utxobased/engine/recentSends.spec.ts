import { expect } from 'chai'

import { DataLayer } from '../../../../src/common/utxobased/db/DataLayer'
import {
  makeAddressData,
  TransactionData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import { getOutpoint } from '../../../../src/common/utxobased/engine/util/findOwnInputs'
import {
  contradictsRecentSends,
  LAGGING_SERVER_SECONDS,
  readRecentSends
} from '../../../../src/common/utxobased/engine/util/recentSends'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'

// Compares what a refresh keeps and applies with a model of the network, over
// random histories that are the same on each run.

const HISTORY_COUNT = 6000
const EVENTS_PER_HISTORY = 12
const OWN_SCRIPTS = ['own 0', 'own 1']
const FOREIGN_SCRIPT = 'foreign'

/** Small random numbers that repeat on each run (mulberry32) */
const makeRandom = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

interface ModelTx {
  /** As a server reports it at first */
  data: TransactionData
  /** Whether it spends from this wallet, or was made here */
  isOwn: boolean
  isMadeHere: boolean
}

interface ModelEvent {
  type: 'send' | 'confirm'
  tx: ModelTx
}

const getOutpoints = ({ data }: ModelTx): string[] =>
  data.inputs.map(getOutpoint)

const isConflict = (a: ModelTx, b: ModelTx): boolean =>
  a !== b && getOutpoints(a).some(id => getOutpoints(b).includes(id))

const isChildOf = (a: ModelTx, b: ModelTx): boolean =>
  a.data.inputs.some(input => input.txId === b.data.txid)

/** What a node knows once it has seen these events, in this order */
class ModelNode {
  /** In the mempool or in a block */
  live = new Set<ModelTx>()
  confirmed = new Set<ModelTx>()

  constructor(events: ModelEvent[] = []) {
    for (const event of events) this.see(event)
  }

  see({ type, tx }: ModelEvent): void {
    for (const other of [...this.live]) {
      if (isConflict(tx, other)) this.evict(other)
    }
    this.live.add(tx)
    if (type === 'confirm') this.confirmed.add(tx)
  }

  private evict(tx: ModelTx): void {
    this.live.delete(tx)
    for (const other of [...this.live]) {
      if (isChildOf(other, tx)) this.evict(other)
    }
  }

  getUtxos(): UtxoData[] {
    const spentIds = new Set([...this.live].flatMap(getOutpoints))
    return [...this.live].flatMap(tx =>
      makeUtxos(tx, this.confirmed.has(tx) ? 100 : -1).filter(
        utxo => !spentIds.has(utxo.id)
      )
    )
  }
}

/** The wallet's UTXOs that a transaction creates */
const makeUtxos = ({ data }: ModelTx, blockHeight: number): UtxoData[] =>
  data.outputs
    .filter(output => output.scriptPubkey !== FOREIGN_SCRIPT)
    .map(output => ({
      id: `${data.txid}_${output.n}`,
      txid: data.txid,
      vout: output.n,
      value: output.amount,
      scriptPubkey: output.scriptPubkey,
      script: '',
      scriptType: ScriptTypeEnum.p2wpkh,
      blockHeight,
      spent: false
    }))

/** What a refresh did with one address. The lists hold the unspent ids. */
interface AddressResult {
  isContradiction: boolean
  listed: string[]
  stored: string[]
  result: string[]
}

const getUnspentIds = (utxos: UtxoData[]): string[] =>
  utxos
    .filter(utxo => !utxo.spent)
    .map(utxo => utxo.id)
    .sort((a, b) => a.localeCompare(b))

/** One random history, and what this device has stored of it */
class ModelWallet {
  readonly random: () => number
  now = 1700000000
  txCount = 0
  events: ModelEvent[] = []
  network = new ModelNode()
  storedTxs = new Map<string, TransactionData>()
  storedUtxos = new Map<string, UtxoData>()
  acceleratedTxids = new Set<string>()

  readonly hasClockSkew: boolean

  constructor(seed: number) {
    this.random = makeRandom(seed)
    this.hasClockSkew = this.chance(0.3)
    for (let i = 0; i < 3; i++) this.receive()
    for (const tx of [...this.network.live]) this.confirm(tx)
    this.hear()
  }

  async run(): Promise<void> {
    for (let i = 0; i < EVENTS_PER_HISTORY; i++) await this.step()
  }

  chance(probability: number): boolean {
    return this.random() < probability
  }

  pick<T>(list: T[]): T | undefined {
    return list[Math.floor(this.random() * list.length)]
  }

  /** Lets some time pass, often less than a second, and something happen */
  async step(): Promise<void> {
    if (this.chance(0.5)) this.now += Math.floor(this.random() * 240)
    const eventCount = this.events.length
    const kind = this.random()
    if (kind < 0.4) this.send()
    else if (kind < 0.6) this.replace()
    else if (kind < 0.67) this.sweep()
    else if (kind < 0.75) this.receive()
    else this.confirmAny()

    // Notifications, from a server that has seen everything or lags behind:
    if (this.events.length > eventCount && this.chance(0.6)) this.hear()
    if (this.chance(0.1)) this.hear(this.pickSeenCount())
    if (this.chance(0.2)) await this.refresh(this.pickSeenCount())
  }

  receive(): void {
    this.add([this.makeCoinId()], this.makeOutputs(0), false, false)
  }

  sweep(): void {
    this.add([this.makeCoinId()], this.makeOutputs(0), true, true)
  }

  send(): void {
    const isMadeHere = this.chance(0.6)
    const coinIds = this.network
      .getUtxos()
      .map(utxo => utxo.id)
      .filter(id => !isMadeHere || this.storedUtxos.get(id)?.spent === false)
      .filter(() => this.chance(0.5))
      .slice(0, 2)
    if (coinIds.length === 0) return
    this.add(coinIds, this.makeOutputs(0.8), true, isMadeHere)
  }

  /** Replaces a transaction, and so drops the ones that descend from it */
  replace(): void {
    const { live, confirmed } = this.network
    const tx = this.pick([...live].filter(tx => !confirmed.has(tx)))
    if (tx == null) return
    const { txid } = tx.data
    const storedTx = this.storedTxs.get(txid)
    if (tx.isOwn && storedTx?.blockHeight === 0 && this.chance(0.5)) {
      this.accelerate(tx, storedTx)
      return
    }
    // Another device or the sender may keep only some of the inputs. A sweep
    // from another device looks like a payment from someone else:
    const coinIds = getOutpoints(tx).slice(0, this.chance(0.5) ? 1 : 2)
    const isSweep = coinIds.every(id => id.includes('coin'))
    this.add(coinIds, this.makeOutputs(0.5), tx.isOwn && !isSweep, false)
  }

  /**
   * Marks the row as `saveTx` does. The replacement is only sure to keep one
   * input: it can leave others out and add a coin.
   */
  accelerate(tx: ModelTx, storedTx: TransactionData): void {
    const { txid, outputs } = tx.data
    this.storedTxs.set(txid, { ...storedTx, blockHeight: -1 })
    this.acceleratedTxids.add(txid)
    const coinIds = getOutpoints(tx).filter(
      (_, i) => i === 0 || this.chance(0.5)
    )
    const addedCoin = this.pick(
      this.network
        .getUtxos()
        .filter(
          utxo =>
            this.storedUtxos.get(utxo.id)?.spent === false &&
            !this.isDescendant(utxo.txid, txid)
        )
    )
    if (addedCoin != null && this.chance(0.3)) coinIds.push(addedCoin.id)
    this.add(
      coinIds,
      this.chance(0.7) ? outputs : this.makeOutputs(0.8),
      true,
      true
    )
  }

  isDescendant(txid: string, ancestorTxid: string): boolean {
    if (txid === ancestorTxid) return true
    const tx = this.getSentTxs().find(tx => tx.data.txid === txid)
    const parentTxids = tx?.data.inputs.map(input => input.txId) ?? []
    return parentTxids.some(txid => this.isDescendant(txid, ancestorTxid))
  }

  /** Mines a transaction, and now and then one that was replaced */
  confirmAny(): void {
    const { live, confirmed } = this.network
    const isMinable = (tx: ModelTx): boolean =>
      !confirmed.has(tx) &&
      ![...confirmed].some(other => isConflict(tx, other)) &&
      this.getSentTxs().every(
        other => !isChildOf(tx, other) || confirmed.has(other)
      )
    const tx = this.pick(
      this.getSentTxs().filter(
        tx => isMinable(tx) && (live.has(tx) || this.chance(0.3))
      )
    )
    if (tx != null) this.confirm(tx)
  }

  confirm(tx: ModelTx): void {
    this.addEvent({ type: 'confirm', tx })
  }

  getSentTxs(): ModelTx[] {
    return [...new Set(this.events.map(({ tx }) => tx))]
  }

  makeCoinId(): string {
    return `${String(this.txCount)} coin_0`
  }

  makeOutputs(foreignChance: number): TransactionData['outputs'] {
    const scripts = [this.pick(OWN_SCRIPTS) ?? '']
    if (this.chance(foreignChance)) scripts.push(FOREIGN_SCRIPT)
    if (this.chance(foreignChance * 0.2)) scripts.shift()
    return scripts.map((scriptPubkey, n) => ({
      amount: '100',
      n,
      scriptPubkey
    }))
  }

  add(
    coinIds: string[],
    outputs: TransactionData['outputs'],
    isOwn: boolean,
    isMadeHere: boolean
  ): void {
    const inputs = coinIds.map((id, n) => {
      const [txId, outputIndex] = id.split('_')
      return {
        amount: '0',
        n,
        outputIndex: Number(outputIndex),
        scriptPubkey: this.getCoinScript(id),
        sequence: 0,
        txId
      }
    })
    // The other dates come from a server, whose clock may not be ours:
    const skew = this.hasClockSkew ? Math.floor(this.random() * 60) - 30 : 0
    const tx: ModelTx = {
      data: {
        txid: `tx ${Math.floor(this.random() * 1000)}.${this.txCount++}`,
        hex: '',
        blockHeight: 0,
        date: this.now + (isMadeHere ? 0 : skew),
        fees: '0',
        inputs,
        outputs,
        // `saveTx` names every input:
        ourIns: isMadeHere ? inputs.map(input => String(input.n)) : [],
        ourOuts: [],
        ourAmount: '0'
      },
      isOwn,
      isMadeHere
    }
    this.addEvent({ type: 'send', tx })
    if (!isMadeHere) return

    // As `saveTx` does:
    this.storedTxs.set(tx.data.txid, { ...tx.data })
    for (const id of coinIds) {
      const utxo = this.storedUtxos.get(id)
      if (utxo != null) this.storedUtxos.set(id, { ...utxo, spent: true })
    }
    for (const utxo of makeUtxos(tx, 0)) this.storedUtxos.set(utxo.id, utxo)
  }

  getCoinScript(id: string): string {
    const coin = this.getSentTxs()
      .flatMap(tx => makeUtxos(tx, 0))
      .find(utxo => utxo.id === id)
    return coin?.scriptPubkey ?? FOREIGN_SCRIPT
  }

  addEvent(event: ModelEvent): void {
    this.events.push(event)
    this.network.see(event)
  }

  /**
   * Takes the list and the history of a server that has seen the first events,
   * without a check, because no refresh asked for them
   */
  hear(seenCount: number = this.events.length): void {
    const server = new ModelNode(this.events.slice(0, seenCount))
    this.storeUtxos(server.getUtxos())
    this.storeHistory(server)
  }

  storeUtxos(utxos: UtxoData[]): void {
    this.storedUtxos = new Map(utxos.map(utxo => [utxo.id, utxo]))
  }

  storeHistory(node: ModelNode): void {
    for (const tx of node.live) {
      const blockHeight = node.confirmed.has(tx) ? 100 : 0
      this.storedTxs.set(tx.data.txid, { ...tx.data, blockHeight })
    }
  }

  /** How many events a server has seen, which is often all of them */
  pickSeenCount(): number {
    const { length } = this.events
    if (this.chance(0.3)) return length
    return Math.max(6, length - Math.floor(this.random() * 6))
  }

  /** The stored rows, as the DataLayer returns them */
  makeDataLayer(): DataLayer {
    const dataLayer: Pick<
      DataLayer,
      'fetchAddress' | 'fetchTransactions' | 'fetchUtxos'
    > = {
      fetchAddress: async scriptPubkey =>
        typeof scriptPubkey === 'string' && OWN_SCRIPTS.includes(scriptPubkey)
          ? makeAddressData({
              scriptPubkey,
              path: { format: 'bip84', changeIndex: 0, addressIndex: 0 }
            })
          : undefined,
      fetchTransactions: async ({ txIds, options }) => {
        if (txIds != null) return txIds.map(txid => this.storedTxs.get(txid))
        const startTime = Number(options?.startDate) / 1000
        const endTime = Number(options?.endDate) / 1000
        return [...this.storedTxs.values()].filter(
          ({ date }) => date >= startTime && date <= endTime
        )
      },
      fetchUtxos: async ({ utxoIds = [] }) =>
        utxoIds.map(id => this.storedUtxos.get(id))
    }
    // The code under test calls nothing else:
    return (dataLayer as unknown) as DataLayer
  }

  /** Refreshes from a server that has seen only the first events */
  async refresh(seenCount: number): Promise<AddressResult[]> {
    const server = new ModelNode(this.events.slice(0, seenCount))
    const dataLayer = this.makeDataLayer()
    const recentSends = await readRecentSends(dataLayer, this.now)
    const results: AddressResult[] = []
    const newUtxos: UtxoData[] = []
    for (const script of OWN_SCRIPTS) {
      const serverUtxos = server
        .getUtxos()
        .filter(utxo => utxo.scriptPubkey === script)
      const storedUtxos = [...this.storedUtxos.values()].filter(
        utxo => utxo.scriptPubkey === script
      )
      const isContradiction = await contradictsRecentSends(
        dataLayer,
        recentSends,
        serverUtxos,
        storedUtxos
      )
      const utxos = isContradiction ? storedUtxos : serverUtxos
      newUtxos.push(...utxos)
      results.push({
        isContradiction,
        listed: getUnspentIds(serverUtxos),
        stored: getUnspentIds(storedUtxos),
        result: getUnspentIds(utxos)
      })
    }
    this.storeUtxos(newUtxos)
    if (newUtxos.some(utxo => !this.storedTxs.has(utxo.txid))) {
      this.storeHistory(server)
    }
    return results
  }
}

describe('a refresh beside a model of the network', function () {
  this.timeout(120000)

  interface ModelCase {
    seed: number
    wallet: ModelWallet
    /** What this device had stored before the last refresh */
    storedTxs: Map<string, TransactionData>
    /** What the last refresh's server had not seen */
    unseen: ModelEvent[]
    results: AddressResult[]
    /** The unspent ids that are right, for each address */
    truth: string[][]
  }

  const cases: ModelCase[] = []

  before(async function () {
    for (let seed = 0; seed < HISTORY_COUNT; seed++) {
      const wallet = new ModelWallet(seed)
      await wallet.run()
      const seenCount = wallet.pickSeenCount()
      const storedTxs = new Map(wallet.storedTxs)
      const trueUtxos = wallet.network.getUtxos()
      cases.push({
        seed,
        wallet,
        storedTxs,
        unseen: wallet.events.slice(seenCount),
        results: await wallet.refresh(seenCount),
        truth: OWN_SCRIPTS.map(script =>
          getUnspentIds(trueUtxos.filter(utxo => utxo.scriptPubkey === script))
        )
      })
    }
  })

  const getHeight = (
    { storedTxs }: ModelCase,
    tx: ModelTx
  ): number | undefined => storedTxs.get(tx.data.txid)?.blockHeight

  /** Transactions that are gone, though this device has them as pending */
  const getUnknownDead = (modelCase: ModelCase): ModelTx[] => {
    const { wallet } = modelCase
    return wallet
      .getSentTxs()
      .filter(
        tx => getHeight(modelCase, tx) === 0 && !wallet.network.live.has(tx)
      )
  }

  /**
   * The histories where a refresh can be wrong for a while. Nothing stored
   * says which of two transactions is the live one, or that a coin is gone.
   */
  const LIMITS: { [name: string]: (modelCase: ModelCase) => boolean } = {
    'a payment that its sender replaced': modelCase =>
      getUnknownDead(modelCase).some(tx => !tx.isOwn),

    "another device's replacement": modelCase =>
      getUnknownDead(modelCase).some(tx =>
        modelCase.wallet
          .getSentTxs()
          .some(other => !other.isMadeHere && isConflict(tx, other))
      ),

    "another device's spend of a coin that is stored as unspent": ({
      wallet,
      results
    }) => {
      const storedIds = results.flatMap(({ stored }) => stored)
      return [...wallet.network.live].some(
        tx =>
          !tx.isMadeHere && getOutpoints(tx).some(id => storedIds.includes(id))
      )
    },

    // The sends that count as recent do not include a confirmed one:
    'a coin that a confirmed send spent, from a lagging notification': ({
      storedTxs,
      results
    }) => {
      const storedIds = results.flatMap(({ stored }) => stored)
      return [...storedTxs.values()].some(
        ({ blockHeight, inputs }) =>
          blockHeight > 0 &&
          inputs.some(input => storedIds.includes(getOutpoint(input)))
      )
    },

    // Its history sets the stored height back to 0:
    'a replaced send that a lagging server reported again': modelCase =>
      getUnknownDead(modelCase).some(tx =>
        modelCase.wallet.acceleratedTxids.has(tx.data.txid)
      ),

    'a replaced send that was mined after all': ({ wallet: { events } }) =>
      events.some(
        ({ type, tx }, i) =>
          type === 'confirm' && !new ModelNode(events.slice(0, i)).live.has(tx)
      )
  }

  const LAGGING_LIMITS: typeof LIMITS = {
    ...LIMITS,

    "another device's send that was replaced before this one heard of it": modelCase =>
      modelCase.wallet
        .getSentTxs()
        .some(
          tx =>
            !modelCase.wallet.network.live.has(tx) &&
            getHeight(modelCase, tx) == null
        ),

    'a replacement that leaves a coin out': ({ wallet, truth }) =>
      wallet
        .getSentTxs()
        .some(
          tx =>
            !wallet.network.live.has(tx) &&
            getOutpoints(tx).some(id => truth.flat().includes(id))
        )
  }

  /**
   * Runs a check on the histories it is about, except for the ones within a
   * limit, and reports how many each limit skips.
   */
  const check = (
    limits: typeof LIMITS,
    isIncluded: (modelCase: ModelCase) => boolean,
    isRight: (modelCase: ModelCase) => boolean
  ): void => {
    const included = cases.filter(isIncluded)
    const checked = included.filter(
      modelCase => !Object.values(limits).some(isLimit => isLimit(modelCase))
    )
    const wrong = checked.filter(modelCase => !isRight(modelCase))
    console.log(`      ${checked.length} of ${included.length} histories`)
    for (const [name, isLimit] of Object.entries(limits)) {
      const skipped = included.filter(isLimit)
      const wrongCount = skipped.filter(modelCase => !isRight(modelCase)).length
      console.log(
        `      skipped ${skipped.length}, ${wrongCount} of them wrong: ${name}`
      )
    }
    expect(checked.length).to.be.greaterThan(HISTORY_COUNT / 50)
    expect(wrong.map(({ seed }) => seed)).to.deep.equal([])
  }

  it('keeps the stored rows exactly when the list contradicts', function () {
    check(
      {},
      () => true,
      modelCase => {
        const { wallet, storedTxs, results } = modelCase
        const getStored = (txid: string): TransactionData | undefined =>
          storedTxs.get(txid)
        const isReplaced = (txid: string): boolean => {
          const tx = getStored(txid)
          if (tx == null || tx.blockHeight > 0) return false
          return (
            tx.blockHeight === -1 ||
            tx.inputs.some(input => isReplaced(input.txId))
          )
        }
        const chain = new Set<TransactionData>()
        const addChain = (txid: string): void => {
          const tx = getStored(txid)
          if (tx == null || chain.has(tx)) return
          chain.add(tx)
          if (tx.blockHeight > 0) return
          for (const input of tx.inputs) addChain(input.txId)
        }
        for (const { isOwn, data } of wallet.getSentTxs()) {
          const isRecent =
            Math.abs(wallet.now - data.date) <= LAGGING_SERVER_SECONDS
          const isPending = getStored(data.txid)?.blockHeight === 0
          if (isOwn && isRecent && isPending && !isReplaced(data.txid)) {
            addChain(data.txid)
          }
        }
        const spentIds = [...chain].flatMap(tx => tx.inputs.map(getOutpoint))
        const txids = [...chain].map(tx => tx.txid)
        const getTxid = (id: string): string => id.split('_')[0]
        const server = new ModelNode(
          wallet.events.slice(0, wallet.events.length - modelCase.unseen.length)
        )
        const confirmedTxids = [...server.confirmed].map(tx => tx.data.txid)
        return results.every(({ isContradiction, listed, stored, result }) => {
          const isExpected =
            chain.size > 0 &&
            (listed.some(id => spentIds.includes(id)) ||
              stored.some(
                id =>
                  txids.includes(getTxid(id)) &&
                  !spentIds.includes(id) &&
                  !listed.includes(id)
              ) ||
              listed.some(
                id =>
                  !confirmedTxids.includes(getTxid(id)) &&
                  isReplaced(getTxid(id))
              ))
          return (
            isContradiction === isExpected &&
            result.join() === (isExpected ? stored : listed).join()
          )
        })
      }
    )
  })

  it('takes the list of a server that has seen everything the wallet knows', function () {
    check(
      LIMITS,
      modelCase =>
        modelCase.unseen.every(({ type, tx }) => {
          const height = getHeight(modelCase, tx)
          return height == null || (type === 'confirm' && height <= 0)
        }),
      ({ results }) =>
        results.every(({ result, listed }) => result.join() === listed.join())
    )
  })

  it("keeps right rows on a server that lacks only the wallet's recent sends", function () {
    check(
      LAGGING_LIMITS,
      modelCase =>
        modelCase.unseen.length > 0 &&
        modelCase.unseen.every(({ type, tx }) => {
          const height = getHeight(modelCase, tx)
          return (
            type === 'send' &&
            tx.isOwn &&
            height != null &&
            height <= 0 &&
            tx.data.date >= modelCase.wallet.now - LAGGING_SERVER_SECONDS
          )
        }) &&
        modelCase.results.every(
          ({ stored }, i) => stored.join() === modelCase.truth[i].join()
        ),
      ({ results, truth }) =>
        results.every(({ result }, i) => result.join() === truth[i].join())
    )
  })
})
