import secp256k1 from '@bitcoinerlab/secp256k1'
import { payments, script as bitcoinScript, Transaction } from 'altcoin-js'
import { expect } from 'chai'
import { randomBytes } from 'crypto'
import { Disklet, makeMemoryDisklet } from 'disklet'
import { ECPairFactory } from 'ecpair'
import { makeMemoryTxDatabase } from 'edge-core-js'
import {
  asMaybeDustSpendError,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeFetchResponse,
  EdgeLog,
  EdgeMemo,
  EdgeTransaction,
  EdgeTransactionEvent,
  EdgeTxDatabase,
  JsonObject
} from 'edge-core-js/types'
import WS from 'ws'

import { EngineEvent } from '../../../../src/common/plugin/EngineEmitter'
import {
  AddressPath,
  asLocalWalletMetadata
} from '../../../../src/common/plugin/types'
import {
  DataLayer,
  dataLayerTables,
  makeDataLayer,
  WALLET_META_KEY
} from '../../../../src/common/utxobased/db/DataLayer'
import {
  TransactionData,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import AwaitLock from '../../../../src/common/utxobased/engine/await-lock'
import { makeSendLog } from '../../../../src/common/utxobased/engine/util/sendLog'
import { processAddressForTransactions } from '../../../../src/common/utxobased/engine/UtxoEngineProcessor'
import {
  makeUtxoWalletTools,
  UtxoWalletTools
} from '../../../../src/common/utxobased/engine/UtxoWalletTools'
import { info as bitcoin } from '../../../../src/common/utxobased/info/bitcoin'
import {
  BIP43PurposeTypeEnum,
  makeTx,
  ScriptTypeEnum,
  seedOrMnemonicToXPriv,
  signTx,
  xprivToPrivateKey
} from '../../../../src/common/utxobased/keymanager/keymanager'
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
  makeReadOnlyDisklet,
  makeRecordingLog,
  makeWalletTables
} from '../../../utils'

const ECPair = ECPairFactory(secp256k1)

const WALLET_TYPE = 'wallet:bitcoin'
const WALLET_ID = '!'
// The id the wallet's in-memory database is opened under:
const WALLET_DATABASE_ID = Buffer.alloc(32, 0x44).toString('base64')

// An address this wallet does not control; the recipient of the spends below.
const RECIPIENT_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const PREV_TXID =
  '8b26fa4d0238788ffc3a7d96e4169acf6fe993a28791e9e748819ac216ee85b3'
const OTHER_PREV_TXID =
  '9c26fa4d0238788ffc3a7d96e4169acf6fe993a28791e9e748819ac216ee85b3'
const RBF_SEQUENCE = 0xfffffffd
const UTXO_VALUE = 100000
const SMALL_UTXO_VALUE = 9000
const SEND_VALUE = 40000

// The wallet's first receive and change addresses:
const RECEIVE_PATH: AddressPath = {
  format: 'bip84',
  changeIndex: 0,
  addressIndex: 0
}
const SECOND_RECEIVE_PATH: AddressPath = {
  format: 'bip84',
  changeIndex: 0,
  addressIndex: 1
}
const CHANGE_PATH: AddressPath = {
  format: 'bip84',
  changeIndex: 1,
  addressIndex: 0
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

/** The stored record a sync would build from a reported transaction */
const recordFromHex = (
  hex: string,
  inputs: Array<{ scriptPubkey: string; amount: string }>,
  fees: string = '0'
): TransactionData => {
  const tx = Transaction.fromHex(hex)
  return {
    txid: tx.getId(),
    hex,
    blockHeight: 0,
    date: 0,
    fees,
    inputs: tx.ins.map((input, n) => ({
      n,
      txId: Buffer.from(input.hash).reverse().toString('hex'),
      outputIndex: input.index,
      sequence: input.sequence,
      scriptPubkey: inputs[n].scriptPubkey,
      amount: inputs[n].amount
    })),
    outputs: tx.outs.map((output, n) => ({
      n,
      scriptPubkey: output.script.toString('hex'),
      amount: String(output.value)
    })),
    ourIns: [],
    ourOuts: [],
    ourAmount: '0'
  }
}

/** The transaction an engine is asked to accelerate */
const edgeTxFor = (record: TransactionData): EdgeTransaction => ({
  blockHeight: 0,
  currencyCode: 'BTC',
  date: 0,
  isSend: true,
  memos: [],
  nativeAmount: '0',
  networkFee: record.fees,
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: record.hex,
  tokenId: null,
  txid: record.txid,
  walletId: WALLET_ID
})

describe('own-spend guards in the engine', function () {
  this.timeout(20000)

  const pluginDatabase = makeMemoryPluginStore()
  let plugin: EdgeCurrencyPlugin
  let keys: JsonObject
  let walletTools: UtxoWalletTools
  let privateKey: string
  let secondPrivateKey: string
  let receiveScript: string
  let secondReceiveScript: string
  let recipientScript: string
  let server: FakeBlockbook
  // What every server says to a broadcast over HTTP:
  let refusal = 'offline'

  before(async function () {
    server = await makeFakeBlockbook()
    const factory = edgeCorePlugins.bitcoin
    if (typeof factory !== 'function') {
      throw new Error('Missing the bitcoin plugin factory')
    }
    const corePlugin = factory({
      initOptions: {},
      io: {
        ...makeFakeIo(),
        // The fake one repeats itself, and each sweep needs its own secret:
        random: bytes => Uint8Array.from(randomBytes(bytes)),
        fetchCors: async () => {
          // Only the parts a refused broadcast reads:
          const response: unknown = {
            ok: false,
            status: 400,
            text: async () => refusal
          }
          return response as EdgeFetchResponse
        }
      },
      log: testLog,
      infoPayload: {},
      nativeIo: makeFakeNativeIo(),
      pluginDatabase,
      pluginDisklet: makeMemoryDisklet()
    })
    // The plugin factory returns the generic core plugin type:
    plugin = corePlugin as EdgeCurrencyPlugin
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
    receiveScript = walletTools.getScriptPubkey(RECEIVE_PATH).scriptPubkey
    recipientScript = walletTools.addressToScriptPubkey(RECIPIENT_ADDRESS)
    const xpriv = seedOrMnemonicToXPriv({
      seed: privateKeys.bitcoinKey,
      type: BIP43PurposeTypeEnum.Segwit,
      coinType: privateKeys.coinType,
      coin: 'bitcoin'
    })
    const privateKeyFor = (path: AddressPath): string =>
      xprivToPrivateKey({
        xpriv,
        type: BIP43PurposeTypeEnum.Segwit,
        bip44ChangeIndex: path.changeIndex,
        bip44AddressIndex: path.addressIndex,
        coin: 'bitcoin'
      })
    privateKey = privateKeyFor(RECEIVE_PATH)
    secondPrivateKey = privateKeyFor(SECOND_RECEIVE_PATH)
    secondReceiveScript = walletTools.getScriptPubkey(SECOND_RECEIVE_PATH)
      .scriptPubkey
    // The key derived here must be the one the engine's own address uses:
    expect(
      ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).publicKey.toString(
        'hex'
      )
    ).to.equal(walletTools.getPubkey(RECEIVE_PATH))
  })

  after(async function () {
    await server.close()
  })

  afterEach(function () {
    server.answer = undefined
    server.requests.length = 0
  })

  const makeEngine = async (
    txDatabase: EdgeTxDatabase,
    log: EdgeLog = testLog,
    overrides: Partial<EdgeCurrencyEngineCallbacks> = {},
    files: Disklet = makeMemoryDisklet()
  ): Promise<EdgeCurrencyEngine> =>
    await plugin.makeCurrencyEngine(
      { type: WALLET_TYPE, keys, id: WALLET_ID },
      {
        callbacks: { ...callbacks, ...overrides },
        log,
        legacyDisklet: makeReadOnlyDisklet(files),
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

  /** A wallet database whose engine has derived its first addresses */
  const makeWalletDatabase = async (): Promise<EdgeTxDatabase> => {
    const txDatabase = await makeMemoryTxDatabase({
      walletId: WALLET_DATABASE_ID,
      pluginId: 'bitcoin'
    })
    const engine = await makeEngine(txDatabase)
    // The same initialization the core triggers when it loads a wallet:
    await engine.addGapLimitAddresses([])
    return txDatabase
  }

  /** The wallet's rows, as a second DataLayer over the engine's database */
  const openDataLayer = async (
    txDatabase: EdgeTxDatabase
  ): Promise<DataLayer> =>
    await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId: WALLET_DATABASE_ID,
      pluginId: 'bitcoin'
    })

  /** The UTXO the wallet holds on its first receive address */
  const ownUtxo = (): UtxoData => ({
    id: `${PREV_TXID}_0`,
    txid: PREV_TXID,
    vout: 0,
    value: String(UTXO_VALUE),
    scriptPubkey: receiveScript,
    script: receiveScript,
    scriptType: ScriptTypeEnum.p2wpkh,
    blockHeight: 1,
    spent: false
  })

  /** A spend of that UTXO the wallet made and signed itself */
  const makeOwnSpendHex = async (): Promise<string> => {
    const { psbtBase64 } = makeTx({
      forceUseUtxo: [ownUtxo()],
      utxos: [],
      targets: [{ address: RECIPIENT_ADDRESS, value: SEND_VALUE }],
      memos: [],
      feeRate: 1,
      enableRbf: true,
      coin: 'bitcoin',
      currencyCode: 'BTC',
      freshChangeAddress: walletTools.getAddress(CHANGE_PATH).address,
      outputSort: 'bip69'
    })
    const { hex } = await signTx({
      coin: 'bitcoin',
      feeInfo: bitcoin.engineInfo.defaultFeeInfo,
      privateKeyEncodings: [{ hex: privateKey, compressed: true }],
      psbtBase64
    })
    return hex
  }

  /**
   * A spend of that UTXO to the recipient with change back to the wallet,
   * and optionally a second input from elsewhere. The wallet's input is
   * signed by the wallet when `signed` is true and left bare otherwise.
   */
  const makeSpendHex = (opts: {
    signed: boolean
    extraInput?: boolean
  }): string => {
    const tx = new Transaction()
    tx.version = 2
    tx.addInput(Buffer.from(PREV_TXID, 'hex').reverse(), 0, RBF_SEQUENCE)
    if (opts.extraInput === true) {
      tx.addInput(
        Buffer.from(OTHER_PREV_TXID, 'hex').reverse(),
        0,
        RBF_SEQUENCE
      )
    }
    tx.addOutput(Buffer.from(recipientScript, 'hex'), SEND_VALUE)
    tx.addOutput(
      Buffer.from(walletTools.getScriptPubkey(CHANGE_PATH).scriptPubkey, 'hex'),
      UTXO_VALUE - SEND_VALUE - 200
    )
    if (opts.signed) {
      const key = ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex'))
      const p2wpkh = payments.p2wpkh({ pubkey: key.publicKey })
      const scriptCode = payments.p2pkh({ hash: p2wpkh.hash }).output
      if (scriptCode == null) throw new Error('no script code')
      const sighash = tx.hashForWitnessV0(
        0,
        scriptCode,
        UTXO_VALUE,
        Transaction.SIGHASH_ALL
      )
      tx.setWitness(0, [
        bitcoinScript.signature.encode(
          key.sign(sighash),
          Transaction.SIGHASH_ALL
        ),
        key.publicKey
      ])
    }
    return tx.toHex()
  }

  /** A smaller UTXO the wallet holds on its second receive address */
  const secondOwnUtxo = (): UtxoData => ({
    ...ownUtxo(),
    id: `${OTHER_PREV_TXID}_0`,
    txid: OTHER_PREV_TXID,
    value: String(SMALL_UTXO_VALUE),
    scriptPubkey: secondReceiveScript,
    script: secondReceiveScript
  })

  /** A spend of both of the wallet's UTXOs, signed by the wallet */
  const makeTwoInputSpendHex = (): string => {
    const tx = new Transaction()
    tx.version = 2
    tx.addInput(Buffer.from(PREV_TXID, 'hex').reverse(), 0, RBF_SEQUENCE)
    tx.addInput(Buffer.from(OTHER_PREV_TXID, 'hex').reverse(), 0, RBF_SEQUENCE)
    tx.addOutput(Buffer.from(recipientScript, 'hex'), SEND_VALUE)
    tx.addOutput(
      Buffer.from(walletTools.getScriptPubkey(CHANGE_PATH).scriptPubkey, 'hex'),
      UTXO_VALUE + SMALL_UTXO_VALUE - SEND_VALUE - 300
    )
    const signers = [
      { key: privateKey, value: UTXO_VALUE },
      { key: secondPrivateKey, value: SMALL_UTXO_VALUE }
    ]
    signers.forEach(({ key: keyHex, value }, index) => {
      const key = ECPair.fromPrivateKey(Buffer.from(keyHex, 'hex'))
      const p2wpkh = payments.p2wpkh({ pubkey: key.publicKey })
      const scriptCode = payments.p2pkh({ hash: p2wpkh.hash }).output
      if (scriptCode == null) throw new Error('no script code')
      const sighash = tx.hashForWitnessV0(
        index,
        scriptCode,
        value,
        Transaction.SIGHASH_ALL
      )
      tx.setWitness(index, [
        bitcoinScript.signature.encode(
          key.sign(sighash),
          Transaction.SIGHASH_ALL
        ),
        key.publicKey
      ])
    })
    return tx.toHex()
  }

  /** The send as the engine made it, with its inputs and outputs. */
  const makeSentTx = (record: TransactionData): EdgeTransaction => ({
    ...edgeTxFor(record),
    otherParams: {
      unsignedTx: '',
      ourScriptPubkeys: [
        receiveScript,
        walletTools.getScriptPubkey(CHANGE_PATH).scriptPubkey
      ],
      psbt: {
        base64: '',
        inputs: record.inputs.map(input => ({
          hash: Buffer.from(input.txId, 'hex').reverse(),
          index: input.outputIndex,
          scriptPubkey: Buffer.from(input.scriptPubkey, 'hex'),
          sequence: input.sequence,
          value: Number(input.amount)
        })),
        outputs: record.outputs.map(output => ({
          scriptPubkey: Buffer.from(output.scriptPubkey, 'hex'),
          value: Number(output.amount)
        }))
      }
    }
  })

  /** What a server reports for a transaction, built from its hex */
  const serverTx = (hex: string, opts: { blockHeight: number }): JsonObject => {
    const tx = Transaction.fromHex(hex)
    return {
      txid: tx.getId(),
      hex,
      blockHeight: opts.blockHeight,
      confirmations: opts.blockHeight > 0 ? 1 : 0,
      blockTime: 0,
      fees: '0',
      vin: tx.ins.map((input, n) => ({
        addresses: [walletTools.getAddress(RECEIVE_PATH).address],
        n,
        sequence: input.sequence,
        txid: Buffer.from(input.hash).reverse().toString('hex'),
        value: String(UTXO_VALUE),
        vout: input.index
      })),
      vout: tx.outs.map((output, n) => ({
        n,
        value: String(output.value),
        addresses: [],
        hex: output.script.toString('hex')
      }))
    }
  }

  const ownInput = { scriptPubkey: '', amount: String(UTXO_VALUE) }
  before(function () {
    ownInput.scriptPubkey = receiveScript
  })

  describe('accelerate()', function () {
    /**
     * Stores a record in a wallet and asks a fresh engine to accelerate it.
     * Returns the replacement along with the warnings the engine logged.
     */
    const accelerateStored = async (
      record: TransactionData,
      utxos: UtxoData[] = [ownUtxo()]
    ): Promise<{ replacement: EdgeTransaction | null; warnings: string[] }> => {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      for (const utxo of utxos)
        await dataLayer.updateUtxos({ remove: [], save: [utxo] })
      await dataLayer.saveTransaction({
        tx: record,
        scriptPubkeys: [receiveScript]
      })

      const warnings: string[] = []
      const log: EdgeLog = Object.assign(noOp, {
        breadcrumb: noOp,
        crash: noOp,
        error: noOp,
        warn: (message: string) => {
          warnings.push(message)
        }
      })
      const engine = await makeEngine(txDatabase, log)
      if (engine.accelerate == null) throw new Error('accelerate is missing')
      const replacement = await engine.accelerate(edgeTxFor(record))
      return { replacement, warnings }
    }

    it('builds a replacement for a spend the wallet signed', async function () {
      const record = recordFromHex(await makeOwnSpendHex(), [ownInput])

      const { replacement, warnings } = await accelerateStored(record)

      if (replacement == null) throw new Error('expected a replacement')
      expect(warnings).to.deep.equal([])
      expect(replacement.otherParams?.replacedTxid).to.equal(record.txid)
      expect(replacement.spendTargets).to.deep.equal([
        {
          currencyCode: 'BTC',
          nativeAmount: String(SEND_VALUE),
          publicAddress: RECIPIENT_ADDRESS,
          memo: undefined,
          uniqueIdentifier: undefined
        }
      ])
    })

    it('takes the replaced fee from the transaction, not the stored figure', async function () {
      const hex = await makeOwnSpendHex()
      const actualFee =
        UTXO_VALUE -
        Transaction.fromHex(hex).outs.reduce(
          (sum, output) => sum + output.value,
          0
        )
      // The stored fee is far above what the transaction really paid:
      const record = recordFromHex(hex, [ownInput], '50000')

      const { replacement } = await accelerateStored(record)

      if (replacement == null) throw new Error('expected a replacement')
      const newFee = parseInt(replacement.networkFee)
      expect(newFee).to.be.greaterThan(actualFee)
      expect(newFee).to.be.lessThan(actualFee * 4)
    })

    it('re-uses the largest input of the replaced transaction', async function () {
      // The smaller value sorts higher as text ("9000" after "100000"), so
      // the two must be compared by amount:
      const record = recordFromHex(makeTwoInputSpendHex(), [
        ownInput,
        { scriptPubkey: secondReceiveScript, amount: String(SMALL_UTXO_VALUE) }
      ])

      const { replacement } = await accelerateStored(record, [
        ownUtxo(),
        secondOwnUtxo()
      ])

      if (replacement == null) throw new Error('expected a replacement')
      // The larger input alone covers the payment and the higher fee:
      const { inputs } = replacement.otherParams?.psbt ?? { inputs: [] }
      expect(
        inputs.map((input: { value: number }) => input.value)
      ).to.deep.equal([UTXO_VALUE])
    })

    it('refuses a stored spend the wallet did not sign', async function () {
      const record = recordFromHex(makeSpendHex({ signed: false }), [ownInput])
      const { replacement, warnings } = await accelerateStored(record)
      expect(replacement).to.equal(null)
      expect(warnings).to.deep.equal([
        `accelerate: refusing ${record.txid}: invalid (input 0 is not signed by this wallet)`
      ])
    })

    it('refuses a stored spend it cannot verify', async function () {
      const record = recordFromHex(await makeOwnSpendHex(), [ownInput])
      // The record lost its hex, so there are no signatures to check:
      record.hex = ''
      const { replacement, warnings } = await accelerateStored(record)
      expect(replacement).to.equal(null)
      expect(warnings).to.deep.equal([
        `accelerate: refusing ${record.txid}: unsupported (transaction hex is missing)`
      ])
    })

    it("refuses a spend with an input that is not the wallet's", async function () {
      const record = recordFromHex(
        makeSpendHex({ signed: true, extraInput: true }),
        [ownInput, { scriptPubkey: recipientScript, amount: '50000' }]
      )
      const { replacement, warnings } = await accelerateStored(record)
      expect(replacement).to.equal(null)
      expect(warnings).to.deep.equal([
        `accelerate: refusing ${record.txid}: foreign inputs`
      ])
    })
  })

  describe('broadcastTx()', function () {
    afterEach(function () {
      refusal = 'offline'
    })

    const broadcast = async (): Promise<unknown> => {
      const engine = await makeEngine(await makeWalletDatabase())
      const record = recordFromHex(makeSpendHex({ signed: true }), [
        { scriptPubkey: receiveScript, amount: String(UTXO_VALUE) }
      ])
      return await engine.broadcastTx(edgeTxFor(record)).then(
        () => undefined,
        (error: unknown) => error
      )
    }

    it('reports dust as its own error', async function () {
      refusal = '{"error":"-26: dust"}'
      expect(asMaybeDustSpendError(await broadcast())).to.not.equal(undefined)
    })

    it('passes on any other refusal', async function () {
      refusal = '{"error":"-26: min relay fee not met"}'
      const error = await broadcast()
      expect(asMaybeDustSpendError(error)).to.equal(undefined)
      expect(String(error)).to.include('-26: min relay fee not met')
    })
  })

  describe('saveTx()', function () {
    it('reports the balance a send leaves behind, once', async function () {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      const record = recordFromHex(await makeOwnSpendHex(), [ownInput])
      const changeScript = walletTools.getScriptPubkey(CHANGE_PATH).scriptPubkey
      const change = record.outputs.find(
        output => output.scriptPubkey === changeScript
      )
      if (change == null) throw new Error('No change output')

      const balances: string[] = []
      const engine = await makeEngine(txDatabase, testLog, {
        onBalanceChanged: (_currencyCode, balance) => {
          balances.push(balance)
        }
      })
      const edgeTx = makeSentTx(record)
      // The core initializes an engine before anything can be sent from it:
      await engine.addGapLimitAddresses([])
      balances.length = 0

      await engine.saveTx(edgeTx)
      expect(balances).to.deep.equal([change.amount])
      expect(engine.getBalance({ tokenId: null })).to.equal(change.amount)
      const address = await dataLayer.fetchAddress(changeScript)
      expect(address?.balance).to.equal(change.amount)

      await engine.saveTx(edgeTx)
      expect(balances).to.deep.equal([change.amount])
    })

    it('keeps the memos of a send when a server reports it', async function () {
      this.timeout(60000)
      const txDatabase = await makeWalletDatabase()
      const hex = await makeOwnSpendHex()
      const { txid, ...sentTx } = makeSentTx(recordFromHex(hex, [ownInput]))
      const memos: EdgeMemo[] = [
        { type: 'hex', value: 'c0ffee', hidden: undefined, memoName: undefined }
      ]
      const { address } = walletTools.getAddress(RECEIVE_PATH)

      let onReport: (tx: EdgeTransaction) => void = noOp
      const engine = await makeEngine(txDatabase, testLog, {
        onTransactions: events => {
          for (const { transaction } of events) onReport(transaction)
        }
      })
      await engine.addGapLimitAddresses([])
      await engine.saveTx({ ...sentTx, txid, memos })

      for (const blockHeight of [0, 800000]) {
        server.answer = ({ method, params }) =>
          method === 'getAccountInfo' && params.descriptor === address
            ? accountInfo(address, [serverTx(hex, { blockHeight })])
            : undefined
        const reporting = new Promise<EdgeTransaction>(resolve => {
          onReport = resolve
        })
        await engine.startEngine()
        const report = await reporting
        await engine.killEngine()
        expect(report.txid).to.equal(txid)
        expect(report.blockHeight).to.equal(blockHeight)
        expect(report.memos).to.deep.equal(memos)

        // The core writes the memos of each report over the stored ones:
        await txDatabase.batchWrite({
          patchTxs: [{ txid, memos: report.memos }]
        })
        const [stored] = await txDatabase.getTxs({ txids: [txid] })
        expect(stored.memos).to.deep.equal(memos)
      }
    })

    it('drops the send that an accelerated one replaces', async function () {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      const events: EdgeTransactionEvent[] = []
      const engine = await makeEngine(txDatabase, testLog, {
        onTransactions: reported => events.push(...reported)
      })
      await engine.addGapLimitAddresses([])
      const memos: EdgeMemo[] = [{ type: 'text', value: 'rent' }]
      const sent = makeSentTx(
        recordFromHex(await makeOwnSpendHex(), [ownInput])
      )
      await engine.saveTx({ ...sent, memos })
      if (engine.accelerate == null) throw new Error('accelerate is missing')
      const replacement = await engine.accelerate(sent)
      if (replacement == null) throw new Error('expected a replacement')
      events.length = 0

      const txid = 'ab'.repeat(32)
      await engine.saveTx({ ...replacement, txid })

      const report = events.find(
        ({ transaction }) => transaction.txid === sent.txid
      )
      expect(report?.isNew).to.equal(false)
      expect(report?.transaction.blockHeight).to.equal(-1)
      expect(report?.transaction.memos.map(memo => memo.value)).to.deep.equal([
        'rent'
      ])
      const [dropped] = await txDatabase.getTxs({ txids: [sent.txid] })
      expect(dropped.blockHeight).to.equal(-1)
      expect(dropped.memos.map(memo => memo.value)).to.deep.equal(['rent'])
      const [saved] = await txDatabase.getTxs({ txids: [txid] })
      expect(saved.blockHeight).to.equal(0)
      await engine.killEngine()
    })

    it('reconciles the coins of one send at a time', async function () {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      const engine = await makeEngine(txDatabase)
      const edgeTx = makeSentTx(
        recordFromHex(await makeOwnSpendHex(), [ownInput])
      )
      await engine.addGapLimitAddresses([])

      // Two sends that touch one address, with the first held in its write:
      const { batchWrite } = txDatabase
      let active = 0
      let coinWrites = 0
      let overlaps = 0
      txDatabase.batchWrite = async ops => {
        const isCoinWrite =
          ops.putRows?.length === 1 && ops.putRows[0].table === 'utxo'
        if (!isCoinWrite) return await batchWrite(ops)
        if (++active > 1) ++overlaps
        await new Promise(resolve => setTimeout(resolve, 50))
        await batchWrite(ops)
        --active
        ++coinWrites
      }
      await Promise.all([engine.saveTx(edgeTx), engine.saveTx(edgeTx)])
      expect(coinWrites).to.be.greaterThan(1)
      expect(overlaps).to.equal(0)
      await engine.killEngine()
    })

    describe('when a second send spends the change of the first', function () {
      interface TwoSends {
        engine: EdgeCurrencyEngine
        first: EdgeTransaction
        second: EdgeTransaction
        readChange: () => Promise<UtxoData | undefined>
        txDatabase: EdgeTxDatabase
      }

      const makeTwoSends = async (): Promise<TwoSends> => {
        const txDatabase = await makeWalletDatabase()
        const dataLayer = await openDataLayer(txDatabase)
        await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
        const engine = await makeEngine(txDatabase)
        await engine.addGapLimitAddresses([])

        const firstRecord = recordFromHex(await makeOwnSpendHex(), [ownInput])
        const { scriptPubkey } = walletTools.getScriptPubkey(CHANGE_PATH)
        const change = firstRecord.outputs.find(
          output => output.scriptPubkey === scriptPubkey
        )
        if (change == null) throw new Error('No change output')

        // The second send leaves nothing in the wallet:
        const tx = new Transaction()
        tx.version = 2
        tx.addInput(
          Buffer.from(firstRecord.txid, 'hex').reverse(),
          change.n,
          RBF_SEQUENCE
        )
        tx.addOutput(
          Buffer.from(recipientScript, 'hex'),
          Number(change.amount) - 200
        )
        const secondRecord = recordFromHex(tx.toHex(), [change])
        return {
          engine,
          first: makeSentTx(firstRecord),
          second: makeSentTx(secondRecord),
          readChange: async () => {
            const [utxo] = await dataLayer.fetchUtxos({
              utxoIds: [`${firstRecord.txid}_${change.n}`]
            })
            return utxo
          },
          txDatabase
        }
      }

      it('keeps the change spent while the two overlap', async function () {
        const {
          engine,
          first,
          second,
          readChange,
          txDatabase
        } = await makeTwoSends()
        // Hold each write that only touches coins, so that the second send
        // begins during the first one's:
        const { batchWrite } = txDatabase
        let onCoinWrite: () => void = noOp
        const writingCoins = new Promise<void>(resolve => {
          onCoinWrite = resolve
        })
        txDatabase.batchWrite = async ops => {
          if (ops.putRows?.length === 1 && ops.putRows[0].table === 'utxo') {
            onCoinWrite()
            await new Promise(resolve => setTimeout(resolve, 50))
          }
          await batchWrite(ops)
        }
        const savingFirst = engine.saveTx(first)
        await writingCoins
        expect((await readChange())?.spent).to.equal(false)
        await Promise.all([savingFirst, engine.saveTx(second)])

        expect((await readChange())?.spent).to.equal(true)
        expect(engine.getBalance({ tokenId: null })).to.equal('0')
        await engine.killEngine()
      })

      it('keeps the change spent when the first is saved again', async function () {
        const { engine, first, second, readChange } = await makeTwoSends()
        await engine.saveTx(first)
        await engine.saveTx(second)
        await engine.saveTx(first)
        expect((await readChange())?.spent).to.equal(true)
        expect(engine.getBalance({ tokenId: null })).to.equal('0')
        await engine.killEngine()
      })

      it('releases the change when a server still has it unspent', async function () {
        const { engine, first, second, readChange } = await makeTwoSends()
        await engine.saveTx(first)
        await engine.saveTx(second)
        const change = await readChange()
        if (change == null) throw new Error('No change coin')

        const { address } = walletTools.getAddress(CHANGE_PATH)
        server.answer = ({ method, params }) =>
          method === 'getAccountUtxo' && params.descriptor === address
            ? [{ txid: change.txid, vout: change.vout, value: change.value }]
            : undefined
        await engine.startEngine()
        for (let tries = 0; tries < 200; ++tries) {
          if (engine.getBalance({ tokenId: null }) !== '0') break
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        await engine.killEngine()
        expect((await readChange())?.spent).to.equal(false)
        expect(engine.getBalance({ tokenId: null })).to.equal(change.value)
      })
    })
  })

  describe('saveTx() with a failing disk', function () {
    it('saves neither the send nor its change', async function () {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      const engine = await makeEngine(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      const record = recordFromHex(await makeOwnSpendHex(), [
        { scriptPubkey: receiveScript, amount: String(UTXO_VALUE) }
      ])
      const edgeTx: EdgeTransaction = {
        ...makeSentTx(record),
        memos: [{ type: 'text', value: 'rent' }],
        ourReceiveAddresses: ['our address']
      }

      // The core initializes an engine before anything can be sent from it:
      await engine.addGapLimitAddresses([])
      const { batchWrite } = txDatabase
      txDatabase.batchWrite = async ops => {
        // The disk fails part way, on the last of the coins:
        const hasUtxos = ops.putRows?.some(rows => rows.table === 'utxo')
        const badRows = [{ table: 'utxo', rows: [{}] }]
        await batchWrite({
          ...ops,
          putRows: [
            ...(ops.putRows ?? []),
            ...(hasUtxos === true ? badRows : [])
          ]
        })
      }
      let error: unknown
      await engine.saveTx(edgeTx).catch((e: unknown) => (error = e))
      expect(error).to.not.equal(undefined)
      expect(await txDatabase.getTxs({ txids: [record.txid] })).to.deep.equal(
        []
      )
      const utxoIds = async (): Promise<Array<string | undefined>> =>
        (await dataLayer.fetchUtxos({})).map(utxo => utxo?.id)
      expect(await utxoIds()).to.deep.equal([`${PREV_TXID}_0`])

      // The same send goes in once the disk works, with all it knows:
      txDatabase.batchWrite = batchWrite
      await engine.saveTx(edgeTx)
      const [saved] = await txDatabase.getTxs({ txids: [record.txid] })
      expect(saved.memos.map(memo => memo.value)).to.deep.equal(['rent'])
      expect(saved.ourReceiveAddresses).to.deep.equal(['our address'])
      await engine.killEngine()
    })
  })

  describe('resyncBlockchain()', function () {
    const OLD_SCRIPT = '0014' + '77'.repeat(20)

    /** A wallet with a row in every table and an old file on its disk. */
    const makeUsedWallet = async (): Promise<{
      files: Disklet
      txDatabase: EdgeTxDatabase
    }> => {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.saveAddress({
        scriptPubkey: OLD_SCRIPT,
        used: true,
        lastQueriedBlockHeight: 500,
        lastQuery: 0,
        lastTouched: 0,
        balance: '5'
      })
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      await dataLayer.saveTransaction({
        tx: recordFromHex(await makeOwnSpendHex(), [
          { scriptPubkey: receiveScript, amount: String(UTXO_VALUE) }
        ])
      })
      const files = makeMemoryDisklet()
      return { files, txDatabase }
    }

    /** Another database with the same rows, which costs no derivation. */
    const copyWallet = async (
      txDatabase: EdgeTxDatabase
    ): Promise<EdgeTxDatabase> => {
      const copy = await makeWalletTables({
        walletId: WALLET_DATABASE_ID,
        pluginId: 'bitcoin'
      })
      const putRows = await Promise.all(
        Object.keys(dataLayerTables.tables).map(async table => ({
          table,
          rows: await txDatabase.findRows(table, {})
        }))
      )
      await copy.batchWrite({ putRows, saveTxs: await txDatabase.getTxs() })
      return copy
    }

    const expectEmpty = async (txDatabase: EdgeTxDatabase): Promise<void> => {
      const dataLayer = await openDataLayer(txDatabase)
      expect(await dataLayer.fetchAddress(OLD_SCRIPT)).to.equal(undefined)
      expect(await txDatabase.findRows('utxo', {})).to.deep.equal([])
      expect(await txDatabase.findRows('txDetail', {})).to.deep.equal([])
      expect(await txDatabase.getTxs({})).to.deep.equal([])
    }

    it('empties every table, deletes the old files and starts again', async function () {
      const { files, txDatabase } = await makeUsedWallet()
      const engine = await makeEngine(txDatabase, testLog, {}, files)
      await files.setText('tables/utxoById/ab.json', '{}')
      await files.setText('metadata.json', '{}')
      await engine.resyncBlockchain()
      await engine.killEngine()

      await expectEmpty(txDatabase)
      expect(await files.list()).to.deep.equal({})
      // Starting derived the wallet's own addresses again:
      const dataLayer = await openDataLayer(txDatabase)
      const address = await dataLayer.fetchAddress(receiveScript)
      expect(address?.lastQueriedBlockHeight).to.equal(0)
    })

    it('starts again when the caches and files cannot be cleared', async function () {
      const { files, txDatabase } = await makeUsedWallet()
      const { log, lines } = makeRecordingLog()
      const engine = await makeEngine(
        txDatabase,
        log,
        {},
        {
          ...files,
          delete: async () => {
            throw new Error('EBUSY')
          }
        }
      )
      const { removeRows, runSql } = pluginDatabase
      const fail = async (): Promise<never> => {
        throw new Error('disk failed')
      }
      pluginDatabase.removeRows = fail
      pluginDatabase.runSql = fail
      try {
        await engine.resyncBlockchain()
      } finally {
        pluginDatabase.removeRows = removeRows
        pluginDatabase.runSql = runSql
      }
      await engine.killEngine()

      await expectEmpty(txDatabase)
      const dataLayer = await openDataLayer(txDatabase)
      expect(await dataLayer.fetchAddress(receiveScript)).to.not.equal(
        undefined
      )
      const errors = lines
        .filter(line => line.level === 'error')
        .map(line => line.text)
        .join('\n')
      expect(errors).to.include('Resync: cannot clear the server cache')
      expect(errors).to.include('Resync: cannot clear the fee cache')
      expect(errors).to.include('Resync: cannot delete the old files')
    })

    it('never keeps a balance without the addresses it adds up', async function () {
      const { txDatabase: usedDatabase } = await makeUsedWallet()
      // What the wallet's one address adds up to:
      await usedDatabase.putRows([
        {
          table: 'meta',
          rows: [
            {
              id: WALLET_META_KEY,
              balance: '5',
              addressBalances: { [OLD_SCRIPT]: '5' },
              lastSeenBlockHeight: 500
            }
          ]
        }
      ])
      // The write that clears both, then each delete that follows it:
      for (const failAt of [0, 1, 2, 3]) {
        const txDatabase = await copyWallet(usedDatabase)
        const balances: string[] = []
        const engine = await makeEngine(txDatabase, testLog, {
          onBalanceChanged: (_code, balance) => balances.push(balance),
          onTokenBalanceChanged: (_tokenId, balance) => balances.push(balance)
        })
        const readBalance = async (): Promise<string> => {
          const [{ rows }] = await txDatabase.getRows([
            { table: 'meta', keys: [WALLET_META_KEY] }
          ])
          return asLocalWalletMetadata(rows[0]).balance
        }
        const { batchWrite, runSql } = txDatabase
        let failed = false
        const fail = (): void => {
          failed = true
          throw new Error('disk failed')
        }
        let deletes = 0
        txDatabase.batchWrite = async ops => {
          if (failAt === 0 && !failed) fail()
          await batchWrite(ops)
        }
        const failingSql: typeof runSql = async (...args) => {
          if (++deletes === failAt) fail()
          return await runSql(...args)
        }
        txDatabase.runSql = failingSql

        let error: unknown
        await engine.resyncBlockchain().catch((e: unknown) => (error = e))
        await engine.killEngine()
        expect(String(error), `step ${failAt}`).to.include('disk failed')

        const dataLayer = await openDataLayer(txDatabase)
        const address = await dataLayer.fetchAddress(OLD_SCRIPT)
        if (failAt === 0) {
          expect(address?.balance).to.equal('5')
          expect(await readBalance()).to.equal('5')
        } else {
          expect(address, `step ${failAt}`).to.equal(undefined)
          expect(await readBalance(), `step ${failAt}`).to.equal('0')
          expect(balances.pop(), `step ${failAt}`).to.equal('0')
        }
      }
    })

    it('starts again and rejects when the wallet cannot be cleared', async function () {
      const { files, txDatabase } = await makeUsedWallet()
      let reportedBalance = false
      const engine = await makeEngine(
        txDatabase,
        testLog,
        {
          onBalanceChanged: () => (reportedBalance = true),
          onTokenBalanceChanged: () => (reportedBalance = true)
        },
        files
      )
      txDatabase.runSql = async () => {
        throw new Error('disk failed')
      }
      let error: unknown
      await engine.resyncBlockchain().catch((e: unknown) => (error = e))
      await engine.killEngine()
      expect(String(error)).to.include('disk failed')
      // Starting reports the balance:
      expect(reportedBalance).to.equal(true)
    })

    it('stays off when it is killed during a resync', async function () {
      const { files, txDatabase } = await makeUsedWallet()
      const engine = await makeEngine(txDatabase, testLog, {}, files)
      const { runSql } = txDatabase
      let killing: Promise<void> | undefined
      const killThenRun: typeof runSql = async (...args) => {
        killing = killing ?? engine.killEngine()
        return await runSql(...args)
      }
      txDatabase.runSql = killThenRun
      const before = server.connections()
      await engine.resyncBlockchain()
      await killing
      await new Promise(resolve => setTimeout(resolve, 200))
      const after = server.connections()
      await engine.killEngine()
      expect(killing).to.not.equal(undefined)
      expect(after).to.equal(before)
    })

    const resyncDuringWrite = async (heldWrite: number): Promise<void> => {
      const { files, txDatabase } = await makeUsedWallet()
      const engine = await makeEngine(txDatabase, testLog, {}, files)
      await engine.addGapLimitAddresses([])
      const { batchWrite } = txDatabase
      const saving = new Promise<void>(resolve => {
        let writes = 0
        txDatabase.batchWrite = async ops => {
          if (++writes === heldWrite) {
            resolve()
            await new Promise(resolve => setTimeout(resolve, 300))
          }
          await batchWrite(ops)
        }
      })
      const record = recordFromHex(await makeOwnSpendHex(), [
        { scriptPubkey: receiveScript, amount: String(UTXO_VALUE) }
      ])
      const saveTx = engine.saveTx(makeSentTx(record))
      const isHeld = await Promise.race([
        saving.then(() => true),
        saveTx.then(() => false)
      ])
      expect(isHeld).to.equal(true)
      await engine.resyncBlockchain()
      await saveTx
      await engine.killEngine()
      await expectEmpty(txDatabase)
    }

    it('waits for a write still under way before it clears', async function () {
      // The second write reconciles the coins, after the send is saved:
      await resyncDuringWrite(2)
    })

    it('waits for the whole of a send, not only its current write', async function () {
      await resyncDuringWrite(1)
    })
  })

  describe('private keys of a sweep', function () {
    it('sign the transaction without entering it', async function () {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      const { log, lines } = makeRecordingLog()
      const engine = await makeEngine(txDatabase, log)
      const wif = ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).toWIF()

      const unsigned = await engine.makeSpend({
        tokenId: null,
        privateKeys: [wif],
        spendTargets: [
          { publicAddress: RECIPIENT_ADDRESS, nativeAmount: '40000' }
        ]
      })
      expect(unsigned.otherParams?.edgeSpendInfo).to.not.equal(undefined)
      expect(JSON.stringify(unsigned)).to.not.include(wif)

      // The bridge hands back a copy. The previous transaction is not stored,
      // so only the sweep's own key can sign:
      const copy: EdgeTransaction = {
        ...unsigned,
        otherParams: { ...unsigned.otherParams }
      }
      const signed = await engine.signTx(copy, keys)
      expect(signed.signedTx).to.not.equal('')
      expect(JSON.stringify(signed)).to.not.include(wif)
      expect(lines.map(line => line.text).join()).to.not.include(wif)
      await engine.killEngine()
    })

    it('still sign after the wallet pauses', async function () {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      const engine = await makeEngine(txDatabase)
      const wif = ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).toWIF()
      const unsigned = await engine.makeSpend({
        tokenId: null,
        privateKeys: [wif],
        spendTargets: [
          { publicAddress: RECIPIENT_ADDRESS, nativeAmount: '40000' }
        ]
      })
      await engine.killEngine()
      const signed = await engine.signTx(unsigned, keys)
      expect(signed.signedTx).to.not.equal('')
    })

    /** Makes the same sweep twice, as a user does who cancels the first. */
    const makeTwoSweeps = async (): Promise<{
      engine: EdgeCurrencyEngine
      sweeps: EdgeTransaction[]
    }> => {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })
      const engine = await makeEngine(txDatabase)
      const wif = ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).toWIF()
      const sweeps: EdgeTransaction[] = []
      for (let i = 0; i < 2; ++i) {
        sweeps.push(
          await engine.makeSpend({
            tokenId: null,
            privateKeys: [wif],
            spendTargets: [
              { publicAddress: RECIPIENT_ADDRESS, nativeAmount: '40000' }
            ]
          })
        )
      }
      return { engine, sweeps }
    }

    it('cannot be read from the engine without the transaction', async function () {
      const { engine, sweeps } = await makeTwoSweeps()
      const [cancelled, other] = sweeps
      // Everything about the cancelled sweep but the secret it carried. The
      // engine finds no key of its own for the coin:
      const { sweepKeyTicket, ...otherParams } = cancelled.otherParams ?? {}
      const signWith = async (ticket?: JsonObject): Promise<string> =>
        await engine
          .signTx(
            {
              ...cancelled,
              otherParams: { ...otherParams, sweepKeyTicket: ticket }
            },
            keys
          )
          .then(
            () => 'signed',
            (error: unknown) => String(error)
          )
      expect(await signWith()).to.include('Unable to find previous transaction')
      // Nor does another sweep of the same key open it:
      expect(
        await signWith({
          id: sweepKeyTicket?.id,
          pad: other.otherParams?.sweepKeyTicket?.pad
        })
      ).to.not.equal('signed')
      expect(await signWith(sweepKeyTicket)).to.equal('signed')
      await engine.killEngine()
    })

    it('sign each of two sweeps that are the same', async function () {
      const { engine, sweeps } = await makeTwoSweeps()
      const [first, second] = sweeps
      expect(first.otherParams?.unsignedTx).to.equal(
        second.otherParams?.unsignedTx
      )
      for (const sweep of sweeps) {
        // A failed broadcast signs again:
        for (let tries = 0; tries < 2; ++tries) {
          const signed = await engine.signTx(sweep, keys)
          expect(signed.signedTx).to.not.equal('')
        }
      }
      await engine.killEngine()
    })

    it('are gone once the sweep is saved', async function () {
      const { engine, sweeps } = await makeTwoSweeps()
      await engine.addGapLimitAddresses([])
      const signed = await engine.signTx(sweeps[0], keys)
      await engine.saveTx(signed)
      const outcome = await engine.signTx(signed, keys).then(
        () => 'signed',
        (error: unknown) => String(error)
      )
      expect(outcome).to.include('Unable to find previous transaction')
      await engine.killEngine()
    })
  })

  describe('sweepPrivateKeys()', function () {
    type MakeScratch = NonNullable<EdgeTxDatabase['makeScratch']>

    /** Runs a sweep of an empty key, and stops the engine during it. */
    const stopDuringSweep = async (
      wrap: (makeScratch: MakeScratch, stop: () => void) => MakeScratch
    ): Promise<{ closed: number; outcome: string }> => {
      const txDatabase = await makeWalletDatabase()
      const { makeScratch } = txDatabase
      if (makeScratch == null) throw new Error('No scratch database')
      let closed = 0
      let stop = (): void => undefined
      const stopped = new Promise<void>(resolve => (stop = resolve))
      const countingScratch: MakeScratch = async () => {
        const scratch = await makeScratch()
        const { close } = scratch
        scratch.close = async () => {
          ++closed
          await close()
        }
        return scratch
      }
      txDatabase.makeScratch = wrap(countingScratch, () => stop())
      const engine = await makeEngine(txDatabase)
      if (engine.sweepPrivateKeys == null) throw new Error('No sweep')
      const sweep = engine
        .sweepPrivateKeys({
          tokenId: null,
          privateKeys: [
            ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).toWIF()
          ],
          spendTargets: []
        })
        .then(
          () => 'swept',
          (error: unknown) => String(error)
        )
      await stopped
      await engine.killEngine()
      return { outcome: await sweep, closed }
    }

    it('ends when the engine stops during it', async function () {
      const { closed, outcome } = await stopDuringSweep(
        (makeScratch, stop) => async () => {
          const scratch = await makeScratch()
          server.answer = () => NO_ANSWER
          // Long enough for the sweep to be waiting on the network:
          setTimeout(stop, 200)
          return scratch
        }
      )
      expect(outcome).to.include('Sweep: cancelled')
      expect(closed).to.equal(1)
    })

    it('closes a scratch database that opens after the engine stops', async function () {
      const { closed, outcome } = await stopDuringSweep(
        (makeScratch, stop) => async () => {
          stop()
          await new Promise(resolve => setTimeout(resolve, 50))
          return await makeScratch()
        }
      )
      expect(outcome).to.include('Sweep: cancelled')
      expect(closed).to.equal(1)
    })

    it('refuses on a platform with no scratch database', async function () {
      const txDatabase = await makeWalletDatabase()
      txDatabase.makeScratch = undefined
      const engine = await makeEngine(txDatabase)
      let error: unknown
      await engine
        .sweepPrivateKeys?.({
          tokenId: null,
          privateKeys: ['any key'],
          spendTargets: []
        })
        .catch((e: unknown) => (error = e))
      expect(String(error)).to.include('cannot sweep a private key')
      await engine.killEngine()
    })

    it('closes its scratch database when the sweep fails', async function () {
      const txDatabase = await makeWalletDatabase()
      const { makeScratch } = txDatabase
      if (makeScratch == null) throw new Error('No scratch database')
      let opened = 0
      let closed = 0
      txDatabase.makeScratch = async () => {
        const scratch = await makeScratch()
        const { close } = scratch
        ++opened
        scratch.close = async () => {
          ++closed
          await close()
        }
        return scratch
      }
      const engine = await makeEngine(txDatabase)
      if (engine.sweepPrivateKeys == null) throw new Error('No sweep')
      const outcome = await engine
        .sweepPrivateKeys({
          tokenId: null,
          privateKeys: ['not a key'],
          spendTargets: []
        })
        .then(
          () => 'swept',
          (error: unknown) => String(error)
        )
      // The key is what stopped it, so the scratch database was in use:
      expect(outcome).to.match(/base58/i)
      expect({ opened, closed }).to.deep.equal({ opened: 1, closed: 1 })

      // Stopping the engine does not close it a second time:
      await engine.killEngine()
      expect(closed).to.equal(1)
    })
  })

  describe('makeSpend() with CPFP', function () {
    const PARENT_TXID = 'aa'.repeat(32)

    /** A wallet with an unrelated coin, and a parent paying it `ourOuts`. */
    const makeChild = async (
      ourOuts: string[],
      coins: UtxoData[]
    ): Promise<string[]> => {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({
        remove: [],
        save: [{ ...ownUtxo(), value: '900000' }]
      })
      for (const coin of coins)
        await dataLayer.updateUtxos({ remove: [], save: [coin] })
      const outputs = [
        { n: 0, scriptPubkey: receiveScript, amount: '30000' },
        { n: 1, scriptPubkey: secondReceiveScript, amount: '50000' }
      ]
      await dataLayer.saveTransaction({
        tx: {
          txid: PARENT_TXID,
          hex: '',
          blockHeight: 0,
          date: 0,
          fees: '100',
          inputs: [],
          outputs,
          ourIns: [],
          ourOuts: [],
          ourAmount: '0'
        },
        scriptPubkeys: ourOuts.map(n => outputs[Number(n)].scriptPubkey)
      })
      const engine = await makeEngine(txDatabase)
      const child = await engine.makeSpend({
        tokenId: null,
        spendTargets: [
          { publicAddress: RECIPIENT_ADDRESS, nativeAmount: '1000' }
        ],
        otherParams: { txOptions: { CPFP: PARENT_TXID } }
      })
      const inputs: Array<{ hash: Uint8Array; index: number }> =
        child.otherParams?.psbt.inputs
      return inputs.map(
        ({ hash, index }) =>
          `${Buffer.from(hash).reverse().toString('hex')}_${index}`
      )
    }

    const parentCoins = (): UtxoData[] => [
      {
        ...ownUtxo(),
        id: `${PARENT_TXID}_0`,
        txid: PARENT_TXID,
        value: '30000'
      },
      {
        ...secondOwnUtxo(),
        id: `${PARENT_TXID}_1`,
        txid: PARENT_TXID,
        vout: 1,
        value: '50000'
      }
    ]

    it("spends the parent's largest output to the wallet", async function () {
      const inputs = await makeChild(['0', '1'], parentCoins())
      expect(inputs).to.include(`${PARENT_TXID}_1`)
    })

    it('skips an output of the parent that is already spent', async function () {
      const [small, large] = parentCoins()
      const inputs = await makeChild(
        ['0', '1'],
        [small, { ...large, spent: true }]
      )
      expect(inputs).to.include(`${PARENT_TXID}_0`)
      expect(inputs).to.not.include(`${PARENT_TXID}_1`)
    })

    it('refuses a parent with no output left to spend', async function () {
      const [small] = parentCoins()
      const cases: Array<[string[], UtxoData[]]> = [
        [[], []],
        [['0'], []],
        [['0'], [{ ...small, spent: true }]]
      ]
      for (const [ourOuts, coins] of cases) {
        const outcome = await makeChild(ourOuts, coins).then(
          () => 'made',
          (error: unknown) => String(error)
        )
        expect(outcome).to.include('no unspent output')
      }
    })
  })

  describe('with a server', function () {
    // Sockets pick up new work every five seconds:
    this.timeout(60000)

    const wait = async (ms: number): Promise<void> =>
      await new Promise(resolve => setTimeout(resolve, ms))

    const waitFor = async (check: () => boolean): Promise<void> => {
      for (let tries = 0; tries < 200 && !check(); ++tries) await wait(20)
      expect(check()).to.equal(true)
    }

    const { WebSocket, window } = global as JsonObject
    const savedGlobals = { WebSocket, window }

    it('ignores a reply that arrives after the engine stops', async function () {
      const hex = makeSpendHex({ signed: true })
      const { address } = walletTools.getAddress(RECEIVE_PATH)
      let sendReply: (() => void) | undefined
      server.answer = (request, reply) => {
        if (
          request.method !== 'getAccountInfo' ||
          request.params.descriptor !== address
        ) {
          return undefined
        }
        sendReply = () =>
          reply(accountInfo(address, [serverTx(hex, { blockHeight: 800000 })]))
        return NO_ANSWER
      }
      const sync = async (stop: boolean): Promise<number> => {
        sendReply = undefined
        const txDatabase = await makeWalletDatabase()
        const engine = await makeEngine(txDatabase)
        await engine.startEngine()
        await waitFor(() => sendReply != null)
        // The socket is closing but not closed, so the reply still lands:
        const killing = stop ? engine.killEngine() : undefined
        if (sendReply != null) (sendReply as () => void)()
        await killing
        await wait(300)
        const count = (await txDatabase.getTxs({})).length
        await engine.killEngine()
        return count
      }
      // The app's sockets come from the browser, and still deliver what
      // arrives while they close. The Node.js ones drop it:
      const browser = { WebSocket: WS }
      Object.assign(global, { ...browser, window: browser })
      try {
        // A running engine stores the same reply:
        expect(await sync(false)).to.equal(1)
        expect(await sync(true)).to.equal(0)
      } finally {
        Object.assign(global, savedGlobals)
      }
    })

    it('stays off when it is stopped while it starts', async function () {
      const engine = await makeEngine(await makeWalletDatabase())
      await wait(100)
      const before = server.connections()
      const starting = engine.startEngine()
      await engine.killEngine()
      await starting
      await wait(200)
      expect(server.connections()).to.equal(before)
    })

    const sweep = async (): Promise<EdgeTransaction> => {
      const engine = await makeEngine(await makeWalletDatabase())
      if (engine.sweepPrivateKeys == null) throw new Error('No sweep')
      try {
        return await engine.sweepPrivateKeys({
          tokenId: null,
          privateKeys: [
            ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).toWIF()
          ],
          spendTargets: []
        })
      } finally {
        await engine.killEngine()
      }
    }

    it('sweeps the coins of a private key', async function () {
      const { address } = walletTools.getAddress(RECEIVE_PATH)
      server.answer = ({ method, params }) =>
        method === 'getAccountUtxo' && params.descriptor === address
          ? [
              {
                txid: PREV_TXID,
                vout: 0,
                value: String(UTXO_VALUE),
                height: 700000,
                confirmations: 100
              }
            ]
          : undefined
      const tx = await sweep()
      const { inputs, outputs } = tx.otherParams?.psbt
      expect(inputs.length).to.equal(1)
      expect(Buffer.from(inputs[0].hash).reverse().toString('hex')).to.equal(
        PREV_TXID
      )
      expect(outputs.length).to.equal(1)
      expect(Number(outputs[0].value) + Number(tx.networkFee)).to.equal(
        UTXO_VALUE
      )
    })

    it('refuses to sweep a private key with no coins', async function () {
      const outcome = await sweep().then(
        () => 'swept',
        (error: unknown) => String(error)
      )
      expect(outcome).to.include('Private key has no funds')
    })

    it('fails a sweep whose answers cannot be saved', async function () {
      const { address } = walletTools.getAddress(RECEIVE_PATH)
      server.answer = ({ method, params }) =>
        method === 'getAccountUtxo' && params.descriptor === address
          ? [{ txid: PREV_TXID, vout: 0, value: '5000', height: 700000 }]
          : undefined
      const txDatabase = await makeWalletDatabase()
      const { makeScratch } = txDatabase
      if (makeScratch == null) throw new Error('No scratch database')
      txDatabase.makeScratch = async () => {
        const scratch = await makeScratch()
        const { batchWrite } = scratch
        scratch.batchWrite = async ops => {
          if (ops.putRows?.some(({ table }) => table === 'utxo') === true) {
            throw new Error('disk full')
          }
          await batchWrite(ops)
        }
        return scratch
      }
      const engine = await makeEngine(txDatabase)
      const outcome = await engine
        .sweepPrivateKeys?.({
          tokenId: null,
          privateKeys: [
            ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex')).toWIF()
          ],
          spendTargets: []
        })
        .then(
          () => 'swept',
          (error: unknown) => String(error)
        )
      expect(outcome).to.include('disk full')
      await engine.killEngine()
    })
  })

  describe('address sync', function () {
    type CommonParams = Parameters<typeof processAddressForTransactions>[0]

    /** Runs one address query that reports the given transactions */
    const syncAddress = async (
      reports: JsonObject[],
      opts: {
        totalPages?: number
        duringQuery?: (dataLayer: DataLayer) => Promise<void>
        /** How many queries to run at the same time. */
        queries?: number
      } = {}
    ): Promise<{
      dataLayer: DataLayer
      events: EdgeTransactionEvent[]
      warnings: string[]
    }> => {
      const txDatabase = await makeWalletDatabase()
      const dataLayer = await openDataLayer(txDatabase)
      await dataLayer.updateUtxos({ remove: [], save: [ownUtxo()] })

      const events: EdgeTransactionEvent[] = []
      const warnings: string[] = []
      const address = walletTools.getAddress(RECEIVE_PATH).address
      const fakeCommon = {
        dataLayer,
        emitter: {
          emit: (event: string, payload: EdgeTransactionEvent[]) => {
            if (event === EngineEvent.TRANSACTIONS) events.push(...payload)
          }
        },
        log: Object.assign(noOp, {
          warn: (message: string) => warnings.push(message),
          error: noOp
        }),
        maxSeenTxBlockHeight: 0,
        pluginInfo: bitcoin,
        seenTxCheckpoint: () => '0',
        serverStates: {
          // The query resolves at once with the report:
          addressQueryTask: async function* () {
            await opts.duringQuery?.(dataLayer)
            return {
              transactions: reports,
              txs: reports.length,
              unconfirmedTxs: reports.length,
              // More pages to come, so the pass stops after saving this one:
              totalPages: opts.totalPages ?? 2
            }
          }
        },
        taskCache: { addressForTransactionsCache: {} },
        electrumHistoryAddresses: new Set(),
        lock: new AwaitLock(),
        sendLog: makeSendLog(),
        txLock: new AwaitLock(),
        utxoLock: new AwaitLock(),
        reportFailure: noOp,
        updateProgressRatio: noOp,
        updateSeenTxCheckpoint: noOp,
        walletFormats: [],
        walletInfo: { id: WALLET_ID },
        walletTools
      }
      // Only the parts processAddressForTransactions reads for one page:
      const common = (fakeCommon as unknown) as CommonParams
      const args = {
        address,
        cacheItem: { processing: true, path: RECEIVE_PATH, blockHeight: 0 },
        serverState: { blockHeight: 0, addresses: new Set<string>() },
        serverUri: 'wss://blockbook.example.com/websocket'
      }
      const query = async (): Promise<void> => {
        const task = processAddressForTransactions(
          common,
          (args as unknown) as Parameters<
            typeof processAddressForTransactions
          >[1]
        )
        let step = await task.next()
        while (step.done !== true) step = await task.next()
        expect(step.value).to.equal(true)
      }
      await Promise.all(Array.from({ length: opts.queries ?? 1 }, query))
      return { dataLayer, events, warnings }
    }

    const isStored = async (
      dataLayer: DataLayer,
      hex: string
    ): Promise<boolean> => {
      const [stored] = await dataLayer.fetchTransactions({
        txId: Transaction.fromHex(hex).getId()
      })
      return stored != null
    }

    it('keeps a balance that changed during the query', async function () {
      const { dataLayer } = await syncAddress([], {
        totalPages: 1,
        duringQuery: async dataLayer => {
          const address = await dataLayer.fetchAddress(receiveScript)
          if (address == null) throw new Error('No address')
          await dataLayer.saveAddress({ ...address, balance: '777' })
        }
      })
      const address = await dataLayer.fetchAddress(receiveScript)
      expect(address?.balance).to.equal('777')
    })

    it('records an unconfirmed spend the wallet signed', async function () {
      const hex = await makeOwnSpendHex()
      const { dataLayer, warnings } = await syncAddress([
        serverTx(hex, { blockHeight: 0 })
      ])
      expect(await isStored(dataLayer, hex)).to.equal(true)
      expect(warnings).to.deep.equal([])
    })

    it('reports a transaction as new once when two addresses share it', async function () {
      const hex = await makeOwnSpendHex()
      const { events } = await syncAddress(
        [serverTx(hex, { blockHeight: 0 })],
        {
          queries: 2
        }
      )
      expect(events.map(({ isNew }) => isNew)).to.deep.equal([true, false])
    })

    it('does not record an unconfirmed spend the wallet did not sign', async function () {
      const hex = makeSpendHex({ signed: false })
      const { dataLayer, warnings } = await syncAddress([
        serverTx(hex, { blockHeight: 0 })
      ])
      expect(await isStored(dataLayer, hex)).to.equal(false)
      expect(warnings.length).to.equal(1)
      expect(warnings[0]).to.match(/Ignoring unconfirmed transaction/)
    })

    it('records a confirmed spend without checking it', async function () {
      const hex = makeSpendHex({ signed: false })
      const { dataLayer, warnings } = await syncAddress([
        serverTx(hex, { blockHeight: 800000 })
      ])
      expect(await isStored(dataLayer, hex)).to.equal(true)
      expect(warnings).to.deep.equal([])
    })
  })
})
