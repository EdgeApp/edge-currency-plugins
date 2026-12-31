import { Transaction } from 'altcoin-js'
import * as bs from 'biggystring'
import { asMaybe } from 'cleaners'
import { makeMemoryDisklet } from 'disklet'
import {
  DustSpendError,
  EdgeCurrencyEngine,
  EdgeDataDump,
  EdgeFreshAddress,
  EdgeGetReceiveAddressOptions,
  EdgeGetTransactionsOptions,
  EdgePaymentProtocolInfo,
  EdgeScratchDatabase,
  EdgeSignMessageOptions,
  EdgeSpendInfo,
  EdgeTokenIdOptions,
  EdgeTokenInfo,
  EdgeTransaction,
  InsufficientFundsError,
  JsonObject
} from 'edge-core-js'

import { filterUndefined } from '../../../util/filterUndefined'
import { unixTime } from '../../../util/unixTime'
import { calcReplacementFeeRate } from '../../fees/calcReplacementFeeRate'
import { makeFees } from '../../fees/makeFees'
import { EngineEmitter, EngineEvent } from '../../plugin/EngineEmitter'
import { makeMetadata } from '../../plugin/Metadata'
import { EngineConfig, TxOptions } from '../../plugin/types'
import { upgradeMemos } from '../../upgradeMemos'
import { DataLayer, dataLayerTables, makeDataLayer } from '../db/DataLayer'
import { deleteBaselets, migrateBaselets } from '../db/migrateBaselets'
import {
  fromEdgeTransaction,
  toEdgeTransaction
} from '../db/Models/TransactionData'
import { TransactionData, UtxoData } from '../db/types'
import { utxoFromTransactionDataInput } from '../db/util/utxo'
import {
  asPrivateKey,
  asSafeWalletInfo,
  SafeWalletInfo
} from '../keymanager/cleaners'
import {
  makeTx,
  MakeTxArgs,
  MakeTxTarget,
  PrivateKeyEncoding,
  scriptPubkeyToAddress,
  signTx
} from '../keymanager/keymanager'
import {
  AddressNotOwnedError,
  asMaybeInsufficientFundsErrorPlus
} from '../keymanager/types'
import { transactionSizeFromHex } from '../keymanager/utxopicker/utils'
import { createPayment, getPaymentDetails, sendPayment } from './paymentRequest'
import {
  asUtxoSignMessageOtherParams,
  asUtxoSpendInfoOtherParams,
  asUtxoUserSettings,
  UtxoTxOtherParams
} from './types'
import { getOwnUtxosFromTx } from './util/getOwnUtxosFromTx'
import {
  findReplacedTxs,
  getDroppedUtxos,
  getReleasedInputs,
  getReplacedUtxos,
  isRuledOut,
  listScriptPubkeys
} from './util/getReplacedUtxos'
import { makeSweepKeyStore } from './util/makeSweepKeyStore'
import { verifyOwnInputSignatures } from './util/verifyOwnInputSignatures'
import {
  addressFromScriptPubkey,
  fetchOrDeriveXprivFromKeys,
  getAddressTypeFromPurposeType,
  pathToPurposeType,
  sumUtxos
} from './utils'
import {
  makeUtxoEngineProcessor,
  UtxoEngineProcessor
} from './UtxoEngineProcessor'
import { makeUtxoWalletTools } from './UtxoWalletTools'

export async function makeUtxoEngine(
  config: EngineConfig
): Promise<EdgeCurrencyEngine> {
  const {
    pluginInfo,
    pluginStore,
    emitter,
    engineOptions,
    io,
    pluginState
  } = config
  // The engine's storage is the transaction database. `legacyDisklet` can be
  // read and deleted from but not written, and reaches exactly two places: the
  // one-shot baselet import, which deletes the files once their rows are in,
  // and the resync, which deletes any that are left. The extended private keys
  // stay out of the database: they are cached on the encrypted disklet.
  const {
    legacyDisklet,
    log,
    txDatabase,
    walletLocalEncryptedDisklet
  } = engineOptions
  const { currencyInfo, engineInfo, coinInfo } = pluginInfo
  const userSettings = asUtxoUserSettings(engineOptions.userSettings)

  // We should move the active server list to the engine state,
  // since multiple accounts can be logged in at once,
  // each with a different list of custom servers.
  // The Edge UI only allows for one active login, though,
  // so this is OK for now:
  pluginState.updateServers(userSettings).catch(err => {
    log.error(err)
  })

  const asCurrencyPrivateKey = asPrivateKey(coinInfo.name, coinInfo.coinType)
  // Private key may be missing for read-only wallets
  const asMaybeCurrencyPrivateKey = asMaybe(asCurrencyPrivateKey)

  // This walletInfo will not contain private keys and should only contain the
  // public keys and so can be passed around the plugin safely.
  const walletInfo = asSafeWalletInfo(pluginInfo)(config.walletInfo)
  const { privateKeyFormat, publicKey, walletFormats } = walletInfo.keys

  if (!engineInfo.formats.includes(privateKeyFormat)) {
    const message = `Wallet format is not supported: ${privateKeyFormat}`
    log.error(message)
    throw new Error(message)
  }

  const walletTools = makeUtxoWalletTools({
    pluginInfo,
    publicKey
  })

  const fees = await makeFees({
    pluginStore,
    pluginInfo,
    io,
    log: config.engineOptions.log
  })

  if (txDatabase == null) {
    throw new Error(
      'This wallet needs a transaction database, and the core gave it none.'
    )
  }

  // Before the metadata, which writes a zero balance on a miss and reads its
  // row only once: the imported balance has to be the row it finds.
  await txDatabase.defineTables(dataLayerTables)
  await migrateBaselets({
    txDatabase,
    legacyDisklet,
    log,
    walletId: walletInfo.id,
    pluginId: pluginInfo.currencyInfo.pluginId,
    walletTools
  })
  const metadata = await makeMetadata({ txDatabase, emitter, log })

  const dataLayer = await makeDataLayer({
    txDatabase,
    log,
    walletId: walletInfo.id,
    pluginId: pluginInfo.currencyInfo.pluginId
  })
  // This is a temporary data layer used only once (i.e. nonce) for sweeping
  // private keys.
  let nonceDataLayer: DataLayer | undefined

  // Sweeps in progress, by the function that cancels each. Stopping the engine
  // cancels them all.
  const activeSweeps = new Set<() => Promise<void>>()

  // The private keys (WIFs) that sign a sweep. The core logs and saves an
  // `EdgeTransaction`, so keys stay out of it. They stay here until the sweep
  // is saved, because a wallet can pause or resync before the user confirms,
  // and a failed broadcast signs again.
  const sweepKeyStore = makeSweepKeyStore(io)

  // Counts the kills, so a start can tell that the engine was killed since:
  let killCount = 0

  /**
   * This is a stateful function, which means it is both a setter and a getter.
   * The state is the cached seenTxCheckpoint for the engine during runtime.
   * It is initialized with the seenTxCheckpoint state from the core via
   * `EdgeCurrencyEngineOptions`.
   * It is updated by the engine's processor as the wallet syncs.
   * Once the wallet fully syncs, the seenTxCheckpoint value is emitted to the
   * `onSeenTxCheckpoint` callback so the core can persist this state to disk.
   */
  const seenTxCheckpoint = ((state?: string) => (
    value?: string
  ): string | undefined => {
    if (value != null) state = value
    return state
  })()

  // Initialize the seenTxCheckpoint with the value from the core.
  seenTxCheckpoint(config.engineOptions.seenTxCheckpoint)

  emitter.on(EngineEvent.SEEN_TX_CHECKPOINT, checkpoint => {
    seenTxCheckpoint(checkpoint)
  })

  const engineProcessor = makeUtxoEngineProcessor({
    ...config,
    dataLayer,
    pluginState,
    seenTxCheckpoint,
    walletTools,
    walletInfo
  })

  const engine: EdgeCurrencyEngine = {
    async accelerate(edgeTx: EdgeTransaction): Promise<EdgeTransaction | null> {
      const { canReplaceByFee = false } = currencyInfo
      if (!canReplaceByFee) return null

      // Accelerate for non-segwit wallets is not supported
      if (privateKeyFormat === 'bip32' || privateKeyFormat === 'bip44')
        return null

      // Get the replaced transaction from the DataLayer:
      const replacedTxid = edgeTx.txid
      const [replacedTx] = await dataLayer.fetchTransactions({
        txId: replacedTxid
      })

      // Transaction checks:
      // Must be found
      if (replacedTx == null) return null
      // Must have at least one input with the sequence enabling RBF policy
      if (replacedTx.inputs.every(input => input.sequence > 0xfffffffd))
        return null
      // Must not be confirmed or dropped.
      if (replacedTx.blockHeight !== 0) return null
      // Must carry this wallet's signatures. The replacement is rebuilt from
      // the stored inputs and outputs, so the record must first be shown to
      // be a transaction this wallet signed, with stored data that matches
      // the signed hex. A transaction that cannot be verified is not offered
      // for acceleration.
      const verification = await verifyOwnInputSignatures({
        dataLayer,
        pluginInfo,
        walletTools,
        tx: replacedTx
      })
      if (verification.status !== 'valid') {
        log.warn(
          `accelerate: refusing ${replacedTxid}: ${verification.status}` +
            (verification.status === 'none' ? '' : ` (${verification.reason})`)
        )
        return null
      }
      // Every input must be ours, since the replacement re-signs them all,
      // and its value must be the verified one, since the stored amounts and
      // fee are reported values that nothing has checked:
      const replacedTxInputValues: number[] = []
      for (const input of replacedTx.inputs) {
        const value = verification.ownInputValues.get(input.n)
        if (value == null) {
          log.warn(`accelerate: refusing ${replacedTxid}: foreign inputs`)
          return null
        }
        replacedTxInputValues.push(value)
      }
      let replacedTxFee = 0
      for (const value of replacedTxInputValues) replacedTxFee += value
      for (const output of replacedTx.outputs) {
        replacedTxFee -= parseInt(output.amount)
      }
      // The verified hex supplies each output's script. The stored record
      // holds 'unknown' for a script the engine could not derive from the
      // reported address, which would rebuild as an empty script.
      const replacedTxOuts = Transaction.fromHex(replacedTx.hex).outs

      // Double the fee rate used by the replaced transaction:
      const vBytes = transactionSizeFromHex(replacedTx.hex)
      const newFeeRate = calcReplacementFeeRate(replacedTxFee, vBytes)

      const replacedTxInputs = replacedTx.inputs
      // Recreate UTXOs from DataLayer transaction and mark them as unspent:
      const replacedTxUtxos = await Promise.all(
        replacedTxInputs.map(async (_, index) => {
          const utxo = await utxoFromTransactionDataInput(
            dataLayer,
            replacedTx,
            index
          )
          // Mark as unspent because we're going to reuse replaced tx's UTXOs
          utxo.spent = false
          utxo.value = String(replacedTxInputValues[index])
          return utxo
        })
      )
      // Get the largest input from the transaction to re-use:
      const replacedTxMaxUtxo = replacedTxUtxos.reduce((maxUtxo, utxo) => {
        // The values are decimal strings, so compare amounts, not text:
        if (bs.gt(utxo.value, maxUtxo.value)) return utxo
        return maxUtxo
      })

      const targets: MakeTxTarget[] = []
      const newOurReceiveAddresses: string[] = []
      let foundChangeAddress: string | undefined

      // Ownership for every output in one call. Each lookup is a bridge round
      // trip, so asking per output made the cost of accelerating a
      // transaction scale with how many outputs it had.
      const outputScripts = replacedTx.outputs.map(output =>
        replacedTxOuts[output.n].script.toString('hex')
      )
      const outputAddresses = await dataLayer.fetchAddresses(outputScripts)

      for (let i = 0; i < replacedTx.outputs.length; ++i) {
        const output = replacedTx.outputs[i]
        const scriptPubkey = outputScripts[i]
        const ourAddress = outputAddresses[i]

        // This isn't our output, so include it as a target
        if (ourAddress == null) {
          targets.push({
            scriptPubkey,
            value: parseInt(output.amount)
          })
          continue
        }

        // Addresses from database should include a path; this is a type assert
        if (ourAddress.path == null)
          throw new Error('Expecting path for address')

        // The output is ours:
        const purposeType = pathToPurposeType(
          ourAddress.path,
          engineInfo.scriptTemplates
        )
        const addressType = getAddressTypeFromPurposeType(purposeType)
        const { address } = scriptPubkeyToAddress({
          scriptPubkey: ourAddress.scriptPubkey,
          addressType,
          coin: coinInfo.name,
          redeemScript: ourAddress.redeemScript
        })

        newOurReceiveAddresses.push(address)

        // Detect if it's the change address:
        if (ourAddress.path.changeIndex === 1) {
          foundChangeAddress = address
        } else {
          // This isn't our change address, so include it as a target.
          // The transaction must have been a spend-to-self.
          targets.push({
            scriptPubkey,
            value: parseInt(output.amount)
          })
        }
      }

      // Use the found change address or generate a new one:
      const freshAddress =
        foundChangeAddress == null
          ? await engineProcessor.getFreshAddress({ branch: 1 })
          : { publicAddress: foundChangeAddress }
      const freshChangeAddress =
        freshAddress.segwitAddress ?? freshAddress.publicAddress

      // Get all current UTXOs:
      const { replacedTxs } = await findReplacedTxs(dataLayer, replacedTx)
      const replacedTxids = new Set(replacedTxs.map(tx => tx.txid))
      const currentUtxos = filterUndefined(await dataLayer.fetchUtxos({}))
        // Exclude all UTXOs which are from the replaced tx, or from any that
        // spends from it, because they wont be valid.
        .filter(utxo => !replacedTxids.has(utxo.txid))

      // Combine replaced transaction's inputs as UTXOs with the current UTXO set
      const utxos = [...replacedTxUtxos, ...currentUtxos]

      // New transaction to be the replacement transaction
      const makeTxArgs: MakeTxArgs = {
        utxos,
        forceUseUtxo: [replacedTxMaxUtxo],
        targets,
        memos: edgeTx.memos,
        feeRate: newFeeRate,
        coin: coinInfo.name,
        currencyCode: currencyInfo.currencyCode,
        enableRbf: true,
        freshChangeAddress,
        subtractFee: false,
        log,
        outputSort: 'bip69'
      }
      const newTx = (() => {
        try {
          return makeTx(makeTxArgs)
        } catch (error) {
          const cleanError = asMaybeInsufficientFundsErrorPlus(error)
          if (cleanError?.networkFeeShortage != null) {
            let feeDelta = parseInt(cleanError.networkFeeShortage)
            // Adjust target values until we diminish the fee delta completely
            for (const target of targets) {
              if (target.value == null) continue
              // The term is how much value to subtract from the target's value.
              // The term's maximum value is the target's value.
              // The term's minimum value is the fee delta.
              const term = Math.min(target.value, feeDelta)
              target.value -= term // Either decrement or zero out
              feeDelta -= term // Ether decrement or zero out
            }
            // Retry making the transaction
            return makeTx(makeTxArgs)
          }
          throw error
        }
      })()

      if (newTx.changeUsed) {
        newOurReceiveAddresses.push(freshChangeAddress)
      }

      // Generate new tracking of our scripts:
      const newOurScriptPubkeys: string[] = newTx.inputs.map(input =>
        input.scriptPubkey.toString('hex')
      )

      // Calculate transaction spend amount, and name every payee so the
      // confirmation can show the user where the accelerated funds go:
      let nativeAmount = '0'
      const spendTargets: EdgeTransaction['spendTargets'] = []
      const newScriptPubkeys = newTx.outputs.map(output =>
        output.scriptPubkey.toString('hex')
      )
      const newAddresses = await dataLayer.fetchAddresses(newScriptPubkeys)
      for (const [index, output] of newTx.outputs.entries()) {
        const scriptPubkey = newScriptPubkeys[index]
        if (newAddresses[index] == null) {
          // Not our output
          nativeAmount = bs.sub(nativeAmount, output.value.toString())
          // A memo output (OP_RETURN) pays nobody, so it names no payee:
          if (scriptPubkey.startsWith('6a')) continue
          spendTargets.push({
            currencyCode: currencyInfo.currencyCode,
            nativeAmount: output.value.toString(),
            publicAddress:
              addressFromScriptPubkey({
                scriptPubkey,
                coin: coinInfo.name,
                includeCashaddrPrefix: coinInfo.includeCashaddrPrefix
              }) ?? scriptPubkey,
            memo: undefined,
            uniqueIdentifier: undefined
          })
        } else {
          // Our output
          newOurScriptPubkeys.push(scriptPubkey)
        }
      }

      const networkFee = newTx.fee.toString()
      nativeAmount = bs.sub(nativeAmount, networkFee)

      const newTxOtherParams: UtxoTxOtherParams = {
        unsignedTx: newTx.hex,
        psbt: {
          base64: newTx.psbtBase64,
          inputs: newTx.inputs,
          outputs: newTx.outputs
        },
        ourScriptPubkeys: newOurScriptPubkeys,
        replacedTxid: replacedTxid
      }

      // Return a EdgeTransaction object with the updates
      return {
        ...edgeTx,
        blockHeight: 0,
        currencyCode: currencyInfo.currencyCode,
        date: unixTime(),
        feeRateUsed: {
          satPerVByte: newFeeRate
        },
        isSend: true,
        nativeAmount,
        networkFee,
        otherParams: newTxOtherParams,
        ourReceiveAddresses: newOurReceiveAddresses,
        parentNetworkFee: undefined,
        signedTx: '',
        spendTargets,
        txid: '',
        walletId: walletInfo.id
      }
    },

    async startEngine(): Promise<void> {
      emitter.emit(
        EngineEvent.WALLET_BALANCE_CHANGED,
        currencyInfo.currencyCode,
        metadata.state.balance
      )

      const startKillCount = killCount
      pluginState.addEngine(engineProcessor)
      await fees.start()
      if (killCount !== startKillCount) return
      await engineProcessor.start()
    },

    async killEngine(): Promise<void> {
      // Before anything waits, so nothing restarts the engine meanwhile:
      ++killCount
      pluginState.removeEngine(engineProcessor)
      fees.stop()
      await engineProcessor.stop()

      await Promise.all([...activeSweeps].map(async cancel => await cancel()))
    },

    getBalance(_opts: EdgeTokenIdOptions): string {
      return metadata.state.balance
    },

    getBlockHeight(): number {
      return metadata.state.lastSeenBlockHeight
    },

    async addCustomToken(_token: EdgeTokenInfo): Promise<void> {
      return await Promise.resolve(undefined)
    },

    async addGapLimitAddresses(addresses: string[]): Promise<void> {
      return await engineProcessor.addGapLimitAddresses(addresses)
    },

    async broadcastTx(transaction: EdgeTransaction): Promise<EdgeTransaction> {
      const { otherParams } = transaction
      if (
        otherParams?.paymentProtocolInfo?.payment != null &&
        otherParams?.paymentProtocolInfo?.paymentUrl != null
      ) {
        const paymentAck = await sendPayment(
          io.fetch,
          otherParams.paymentProtocolInfo.paymentUrl,
          otherParams.paymentProtocolInfo.payment
        )
        if (typeof paymentAck === 'undefined') {
          throw new Error(
            `Error when sending to ${otherParams.paymentProtocolInfo.paymentUrl}`
          )
        }
      }
      const id = await engineProcessor
        .broadcastTx(transaction)
        .catch((error: unknown) => {
          if (String(error).includes('-26: dust')) {
            throw new DustSpendError()
          }
          throw error
        })
      if (id !== transaction.txid) {
        throw new Error('broadcast response txid does not match original')
      }
      return transaction
    },

    async changeUserSettings(userSettings: JsonObject): Promise<void> {
      await pluginState.updateServers(asUtxoUserSettings(userSettings))
    },

    async disableTokens(_tokens: string[]): Promise<void> {
      return await Promise.resolve(undefined)
    },

    async dumpData(): Promise<EdgeDataDump> {
      return {
        walletId: walletInfo.id.split(' - ')[0],
        walletType: walletInfo.type,
        data: {
          walletInfo: {
            pluginType: currencyInfo.pluginId,
            privateKeyFormat,
            walletFormats
          },
          metadataState: metadata.state,
          storageState: await dataLayer.dumpData(),
          pluginState: pluginState.dumpData()
        }
      }
    },

    async enableTokens(_tokens: string[]): Promise<void> {
      return await Promise.resolve(undefined)
    },

    getDisplayPrivateSeed(privateKeys: JsonObject): string | null {
      const privateKey = asMaybeCurrencyPrivateKey(privateKeys)
      if (privateKey == null) return null
      return privateKey.format === 'bip32'
        ? Buffer.from(privateKey.seed, 'base64').toString('hex')
        : privateKey.seed
    },

    getDisplayPublicSeed(): string | null {
      const xpubs = publicKey.publicKeys
      return Object.values(xpubs)
        .filter(xpub => xpub != null)
        .join('\n')
    },

    async getFreshAddress(
      opts: EdgeGetReceiveAddressOptions
    ): Promise<EdgeFreshAddress> {
      const { forceIndex } = opts
      return await engineProcessor.getFreshAddress({ forceIndex })
    },

    getNumTransactions(_opts: EdgeTokenIdOptions): number {
      return dataLayer.numTransactions()
    },

    async getPaymentProtocolInfo(
      paymentProtocolUrl: string
    ): Promise<EdgePaymentProtocolInfo> {
      return await getPaymentDetails(
        paymentProtocolUrl,
        currencyInfo.currencyCode,
        io.fetch
      )
    },

    async getTransactions(
      options: EdgeGetTransactionsOptions
    ): Promise<EdgeTransaction[]> {
      const txs = filterUndefined(
        await dataLayer.fetchTransactions({ options })
      )
      return await Promise.all(
        txs.map(
          async (tx: TransactionData) =>
            await toEdgeTransaction({
              walletId: walletInfo.id,
              tx,
              walletTools,
              dataLayer,
              pluginInfo
            })
        )
      )
    },

    async isAddressUsed(address: string): Promise<boolean> {
      const scriptPubkey = walletTools.addressToScriptPubkey(address)
      const addressData = await dataLayer.fetchAddress(scriptPubkey)
      if (addressData == null) throw new Error('Address not found in wallet')
      return addressData.used
    },

    async makeSpend(edgeSpendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      // Define which DatLayer is used for the spend:
      const makeSpendDataLayer = nonceDataLayer ?? dataLayer
      if (nonceDataLayer != null) nonceDataLayer = undefined

      edgeSpendInfo = upgradeMemos(edgeSpendInfo, currencyInfo)
      const { memos = [], spendTargets } = edgeSpendInfo
      const spendInfoOtherParams = asUtxoSpendInfoOtherParams(
        edgeSpendInfo.otherParams ?? {}
      )
      const txOptions = spendInfoOtherParams.txOptions ?? {}
      const {
        memoIndex,
        outputSort,
        utxoSourceAddress,
        forceChangeAddress
      } = spendInfoOtherParams

      let utxoScriptPubkey: string | undefined
      if (utxoSourceAddress != null) {
        utxoScriptPubkey = walletTools.addressToScriptPubkey(utxoSourceAddress)
      }

      if (txOptions.CPFP == null && spendTargets.length < 1) {
        throw new Error('Need to provide Spend Targets')
      }
      // Calculate the total amount to send
      const totalAmountToSend = spendTargets.reduce(
        (sum, { nativeAmount }) => bs.add(sum, nativeAmount ?? '0'),
        '0'
      )
      const utxos =
        txOptions.utxos ??
        filterUndefined(
          (await makeSpendDataLayer.fetchUtxos({
            scriptPubkey: utxoScriptPubkey
          })) as UtxoData[]
        )

      if (
        bs.gt(totalAmountToSend, `${sumUtxos(utxos)}`) ||
        utxos.length === 0
      ) {
        throw new InsufficientFundsError({ tokenId: null })
      }

      let targets: MakeTxTarget[] = []
      const ourReceiveAddresses: string[] = []
      for (const target of spendTargets) {
        if (target.publicAddress == null || target.nativeAmount == null) {
          throw new Error('Invalid spend target')
        }

        // if script exists construct address from script
        if (target.otherParams?.script != null) {
          const { script } = target.otherParams
          if (script.type === 'replayProtection') {
            // construct a replay protection p2sh address
            const { publicAddress } = await engineProcessor.deriveScriptAddress(
              script.type
            )
            targets.push({
              address: publicAddress,
              value:
                target.nativeAmount == null
                  ? undefined
                  : parseInt(target.nativeAmount)
            })
          }
        } else {
          if (target.publicAddress != null) {
            const scriptPubkey = walletTools.addressToScriptPubkey(
              target.publicAddress
            )
            if ((await makeSpendDataLayer.fetchAddress(scriptPubkey)) != null) {
              ourReceiveAddresses.push(target.publicAddress)
            }
          }
          targets.push({
            address: target.publicAddress,
            value:
              target.nativeAmount == null
                ? undefined
                : parseInt(target.nativeAmount)
          })
        }
      }

      if (targets.length + memos.length < 1) {
        throw new Error('Need to provide Spend Targets')
      }

      const freshAddress = await engineProcessor.getFreshAddress({ branch: 1 })
      const freshChangeAddress =
        forceChangeAddress ??
        freshAddress.segwitAddress ??
        freshAddress.publicAddress

      // Fee rates may be fractional (e.g. a 1.8 sat/vB custom fee), so this
      // must not be truncated to an integer. The picker rounds the satoshi
      // amounts it derives from this rate up to whole satoshis. Number rejects
      // any string that is not entirely a number, where parseFloat would read a
      // comma-decimal '1,8' as 1 and charge the wrong rate without an error.
      const feeRateString = await fees.getRate(edgeSpendInfo)
      const feeRate = Number(feeRateString)
      if (!isFinite(feeRate) || feeRate <= 0) {
        throw new Error(`Invalid fee rate: ${feeRateString}`)
      }

      let maxUtxo: undefined | UtxoData
      if (txOptions.CPFP != null) {
        const [childTx] = await makeSpendDataLayer.fetchTransactions({
          txId: txOptions.CPFP
        })
        if (childTx == null) throw new Error('transaction not found')
        const ownOutputs = await makeSpendDataLayer.fetchUtxos({
          utxoIds: childTx.ourOuts.map(n => `${childTx.txid}_${n}`)
        })
        const unspentOutputs = ownOutputs.filter(
          (utxo): utxo is UtxoData => utxo != null && !utxo.spent
        )
        if (unspentOutputs.length === 0) {
          throw new Error('CPFP: the transaction has no unspent output to use')
        }
        maxUtxo = unspentOutputs.reduce((a, b) =>
          bs.gt(a.value, b.value) ? a : b
        )
        // cpfp just sends to change, no target addresses are required
        targets = []
      }

      // Determine whether the transaction should enable RBF given that the
      // currency supports RBF.
      const enableRbf =
        currencyInfo.canReplaceByFee === true
          ? edgeSpendInfo.enableRbf ?? spendInfoOtherParams.enableRbf ?? true
          : false

      log(`spend: Using fee rate ${feeRate} sat/B`)
      const subtractFee =
        txOptions.subtractFee != null ? txOptions.subtractFee : false
      const tx = makeTx({
        utxos,
        forceUseUtxo: maxUtxo != null ? [maxUtxo] : [],
        targets,
        memos,
        feeRate,
        coin: coinInfo.name,
        currencyCode: currencyInfo.currencyCode,
        enableRbf,
        freshChangeAddress,
        subtractFee,
        log,
        memoIndex,
        outputSort
      })
      if (tx.changeUsed) {
        ourReceiveAddresses.push(freshChangeAddress)
      }

      let nativeAmount = '0'
      const ourScriptPubkeys: string[] = tx.inputs.map(input =>
        input.scriptPubkey.toString('hex')
      )
      const scriptPubkeys = tx.outputs.map(output =>
        output.scriptPubkey.toString('hex')
      )
      const addresses = await makeSpendDataLayer.fetchAddresses(scriptPubkeys)
      for (const [index, output] of tx.outputs.entries()) {
        const scriptPubkey = scriptPubkeys[index]
        if (addresses[index] == null) {
          // Not our output
          nativeAmount = bs.sub(nativeAmount, output.value.toString())
        } else {
          // Our output
          ourScriptPubkeys.push(scriptPubkey)
        }
      }

      const networkFee = tx.fee.toString()
      nativeAmount = bs.sub(nativeAmount, networkFee)

      const { privateKeys, ...safeSpendInfo } = edgeSpendInfo
      const otherParams: UtxoTxOtherParams = {
        unsignedTx: tx.hex,
        psbt: {
          base64: tx.psbtBase64,
          inputs: tx.inputs,
          outputs: tx.outputs
        },
        edgeSpendInfo: safeSpendInfo,
        ourScriptPubkeys
      }
      if (privateKeys != null) {
        otherParams.sweepKeyTicket = sweepKeyStore.add(privateKeys)
      }

      const transaction: EdgeTransaction = {
        blockHeight: 0,
        currencyCode: currencyInfo.currencyCode,
        date: unixTime(),
        feeRateUsed: {
          satPerVByte: feeRate
        },
        isSend: true,
        memos,
        nativeAmount,
        networkFee,
        networkFees: [
          {
            tokenId: null,
            nativeAmount: networkFee
          }
        ],
        otherParams,
        ourReceiveAddresses,
        signedTx: '',
        tokenId: null,
        txid: '',
        walletId: walletInfo.id
      }

      return transaction
    },

    async resyncBlockchain(): Promise<void> {
      // Stops the engine
      const killing = engine.killEngine()
      const resyncKillCount = killCount
      await killing

      try {
        await dataLayer.clearAll(metadata.clear)
      } finally {
        // The wallet syncs without these, so none of them can keep the engine
        // from starting again:
        const tolerate = async (
          work: Promise<unknown>,
          name: string
        ): Promise<void> => {
          await work.catch((error: unknown) => {
            log.error(`Resync: cannot ${name}`, error)
          })
        }
        await tolerate(pluginState.clearCache(), 'clear the server cache')
        await tolerate(fees.clearCache(), 'clear the fee cache')
        // A lost import marker would read the old files straight back in:
        await tolerate(deleteBaselets(legacyDisklet), 'delete the old files')
        await tolerate(pluginState.refreshServers(), 'refresh the servers')

        // Restart the engine, unless the core has killed it meanwhile
        if (killCount === resyncKillCount) await engine.startEngine()
      }
    },

    async saveTx(edgeTx: EdgeTransaction): Promise<void> {
      // As one piece of work, so a resync cannot clear the wallet partway:
      await engineProcessor.runBeforeStop(async () => {
        const tx = fromEdgeTransaction(edgeTx)
        const replacedTxid: string | undefined =
          edgeTx.otherParams?.replacedTxid
        let replacedTxs: TransactionData[] = []
        let isDropped = false
        let missingCoinScripts: string[] = []
        const reportTx = async (txid: string): Promise<void> => {
          // Read back, since the core stores the notes in a report:
          const [tx] = await dataLayer.fetchTransactions({ txId: txid })
          if (tx == null) return
          const transaction = await toEdgeTransaction({
            dataLayer,
            pluginInfo,
            tx,
            walletId: walletInfo.id,
            walletTools
          })
          emitter.emit(EngineEvent.TRANSACTIONS, [
            { isNew: false, transaction }
          ])
        }

        // Reconcile the wider UTXO set and emit the balance change, which is
        // measured against the balance each address last reported.
        await engineProcessor.processSend(async () => {
          // A server can have reported the send in a block already, which the
          // caller does not know:
          const [storedTx] = await dataLayer.fetchTransactions({
            txId: tx.txid
          })
          if (storedTx != null && storedTx.blockHeight > 0) {
            tx.blockHeight = storedTx.blockHeight
            tx.confirmations = storedTx.confirmations
          }

          const [replacedTx] =
            replacedTxid == null
              ? []
              : await dataLayer.fetchTransactions({ txId: replacedTxid })
          // A send that cannot confirm creates no coins, and leaves those it
          // would spend alone. One stored as pending has passed this before,
          // and its coins are spent since:
          isDropped =
            tx.blockHeight <= 0 &&
            storedTx?.blockHeight !== 0 &&
            (await isRuledOut(
              dataLayer,
              tx,
              replacedTx,
              metadata.state.lastSeenBlockHeight
            ))
          if (isDropped) tx.blockHeight = -1

          const ownUtxos = isDropped
            ? await getDroppedUtxos(dataLayer, tx)
            : await getOwnUtxosFromTx(engineInfo, dataLayer, tx)
          // Saving the same replacement again must not free coins that a later
          // send has spent, so this is only for one still pending:
          if (!isDropped && replacedTx?.blockHeight === 0) {
            const replaced = await findReplacedTxs(dataLayer, replacedTx)
            replacedTxs = replaced.replacedTxs
            ownUtxos.push(
              ...(await getReplacedUtxos(dataLayer, replaced, [tx]))
            )
          }
          const droppedTxids = replacedTxs.map(tx => tx.txid)
          const changedIds = new Set(ownUtxos.map(utxo => utxo.id))
          missingCoinScripts = getReleasedInputs(replacedTxs, [tx])
            .filter(
              input => !changedIds.has(`${input.txId}_${input.outputIndex}`)
            )
            .map(input => input.scriptPubkey)
          // One write, so no crash can record a send without its change output,
          // or leave what it replaces pending. Notes on those stay with them:
          await dataLayer.saveTransactionWithUtxos({
            tx,
            scriptPubkeys: edgeTx.otherParams?.ourScriptPubkeys,
            utxos: ownUtxos,
            droppedTxids,
            known: {
              feeRateUsed: edgeTx.feeRateUsed,
              memos: edgeTx.memos,
              ourReceiveAddresses: edgeTx.ourReceiveAddresses
            }
          })
          return {
            utxos: ownUtxos,
            droppedTxids: isDropped ? [tx.txid] : droppedTxids,
            scriptPubkeys: listScriptPubkeys([tx, ...replacedTxs])
          }
        })

        // A server can know better than the wallet:
        if (isDropped) {
          await reportTx(tx.txid)
          await engineProcessor.queryUtxos(listScriptPubkeys([tx]))
          engineProcessor.queryDroppedTx(tx.txid)
        }

        // Tell the core about the transactions that this one replaces.
        if (replacedTxs.length > 0) {
          for (const { txid } of replacedTxs) await reportTx(txid)
          // A server's answer can have removed a freed coin already, and no
          // server reports a change to an address the replacement leaves out.
          // For one still stored, asking could only remove it, if that server
          // has not seen the replacement yet:
          await engineProcessor.queryUtxos(missingCoinScripts)
        }

        const sweepKeyTicket = edgeTx.otherParams?.sweepKeyTicket
        if (sweepKeyTicket != null) sweepKeyStore.remove(sweepKeyTicket)
      })
    },

    async signMessage(
      message: string,
      privateKeys: JsonObject,
      opts: EdgeSignMessageOptions
    ): Promise<string> {
      const otherParams = asUtxoSignMessageOtherParams(opts.otherParams)
      const { publicAddress, signatureFormat } = otherParams
      // An address the wallet cannot sign for reaches us two ways: it parses
      // but is not ours, or it is not an address of this chain at all and
      // `addressToScriptPubkey` throws. Both are the same thing to a caller,
      // so give them one named error rather than assorted parser prose.
      let scriptPubkey: string
      try {
        scriptPubkey = walletTools.addressToScriptPubkey(publicAddress)
      } catch {
        throw new AddressNotOwnedError()
      }
      const addressData = await dataLayer.fetchAddress(scriptPubkey)
      if (addressData?.path == null) {
        throw new AddressNotOwnedError()
      }
      const privateKey = asMaybeCurrencyPrivateKey(privateKeys)

      if (privateKey == null)
        throw new Error('Cannot sign a message for a read-only wallet')

      // Read the xprivs from the cache on the encrypted disklet, or derive and
      // cache them. They are never stored in the database:
      const xprivKeys = await fetchOrDeriveXprivFromKeys({
        privateKey,
        walletLocalEncryptedDisklet,
        coin: coinInfo.name,
        log
      })

      const signature = await walletTools.signMessageBase64({
        path: addressData?.path,
        message,
        xprivKeys,
        signatureFormat
      })
      return signature
    },

    async signTx(
      transaction: EdgeTransaction,
      privateKeys: JsonObject
    ): Promise<EdgeTransaction> {
      const otherParams = transaction.otherParams as UtxoTxOtherParams
      if (otherParams == null) throw new Error('Invalid transaction data')

      const { psbt, sweepKeyTicket }: UtxoTxOtherParams = otherParams
      if (psbt == null) throw new Error('Invalid transaction data')

      const privateKey = asMaybeCurrencyPrivateKey(privateKeys)

      if (privateKey == null)
        throw new Error('Cannot sign a transaction for a read-only wallet')

      // Read the xprivs from the cache on the encrypted disklet, or derive and
      // cache them. They are never stored in the database:
      const xprivKeys = await fetchOrDeriveXprivFromKeys({
        privateKey,
        walletLocalEncryptedDisklet,
        coin: coinInfo.name,
        log
      })

      // Use the private keys (WIFs) of a sweep, otherwise get them from the
      // PSBT inputs.
      const sweepWifs =
        sweepKeyTicket == null ? undefined : sweepKeyStore.get(sweepKeyTicket)
      const privateKeyEncodings = await (async (): Promise<
        PrivateKeyEncoding[]
      > => {
        if (sweepWifs != null) {
          return sweepWifs.map(wif =>
            walletTools.getPrivateKeyEncodingFromWif(wif)
          )
        } else {
          return await Promise.all(
            psbt.inputs.map(async ({ hash, index: vout }) => {
              const txId = Buffer.from(hash).reverse().toString('hex')

              const [transaction] = await dataLayer.fetchTransactions({ txId })
              if (transaction == null)
                throw new Error(
                  'Unable to find previous transaction data for input'
                )
              const prevout = transaction.outputs.find(
                input => input.n === vout
              )
              if (prevout == null)
                throw new Error('Unable to find prevout in transaction')
              const { scriptPubkey } = prevout

              // Use the scriptPubkey to find the private key from the address
              // derivation path
              const address = await dataLayer.fetchAddress(scriptPubkey)
              if (address == null) {
                throw new Error(
                  `Address for scriptPubkey '${scriptPubkey}' not found`
                )
              }
              if (address.path == null)
                throw new Error(
                  `Invalid scriptPubkey ${address.scriptPubkey}; Missing path`
                )

              const privateKey = walletTools.getPrivateKey({
                path: address.path,
                xprivKeys
              })
              return {
                hex: privateKey,
                compressed: true // We shouldn't ever be storing/deriving uncompressed keys
              }
            })
          )
        }
      })()
      const signedTx = await signTx({
        coin: coinInfo.name,
        feeInfo: fees.feeInfo,
        privateKeyEncodings: privateKeyEncodings,
        psbtBase64: psbt.base64
      })
      transaction.txid = signedTx.id
      transaction.signedTx = signedTx.hex

      const { paymentProtocolInfo } =
        transaction.otherParams?.edgeSpendInfo?.otherParams ?? {}
      if (paymentProtocolInfo != null) {
        const payment = createPayment(
          transaction.signedTx,
          transaction.currencyCode
        )
        if (transaction.otherParams == null) transaction.otherParams = {}
        Object.assign(transaction.otherParams, {
          paymentProtocolInfo: {
            ...paymentProtocolInfo,
            payment
          }
        })
      }

      // Update the transaction's date because it's has been modified
      transaction.date = unixTime()

      return transaction
    },

    async sweepPrivateKeys(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      // The temporary wallet info should include all formats for the currency
      const allFormats = engineInfo.formats

      const tmpWalletInfo: SafeWalletInfo = {
        id: walletInfo.id,
        type: walletInfo.type,
        keys: {
          privateKeyFormat: walletInfo.keys.privateKeyFormat,
          walletFormats: allFormats,
          publicKey: {
            publicKeys: {}
          }
        }
      }

      const privateKeys = spendInfo.privateKeys ?? []
      if (privateKeys.length < 1) throw new Error('No private keys given')

      // A throwaway wallet, on throwaway storage. It cannot share the real
      // wallet's database: the imported key's transactions would land in the
      // user's own history.
      if (txDatabase.makeScratch == null) {
        throw new Error('This platform cannot sweep a private key')
      }

      let cancelled = false
      let tmpEngineProcessor: UtxoEngineProcessor | undefined
      let rejectSweep: ((error: Error) => void) | undefined
      const makeCancelError = (): Error =>
        new Error('Sweep: cancelled, because the wallet stopped')
      const throwIfCancelled = (): void => {
        if (cancelled) throw makeCancelError()
      }
      const cancelSweep = async (): Promise<void> => {
        cancelled = true
        rejectSweep?.(makeCancelError())
        await tmpEngineProcessor?.stop()
        await closeScratch()
      }
      activeSweeps.add(cancelSweep)

      // Closing deletes the scratch database. Leaving one behind would leave
      // an imported key's transaction history on the device.
      let tmpTxDatabase: EdgeScratchDatabase | undefined
      const closeScratch = async (): Promise<void> => {
        const scratch = tmpTxDatabase
        tmpTxDatabase = undefined
        await scratch?.close().catch((error: unknown) => {
          log.error('Sweep: cannot close the scratch database', error)
        })
      }

      try {
        const scratch = await txDatabase.makeScratch()
        tmpTxDatabase = scratch
        throwIfCancelled()
        await scratch.defineTables(dataLayerTables)
        const tmpDisklet = makeMemoryDisklet()
        const tmpEncryptedDisklet = makeMemoryDisklet()
        const tmpEmitter = new EngineEmitter()
        const tmpMetadata = await makeMetadata({
          txDatabase: scratch,
          emitter: tmpEmitter,
          log
        })
        const tmpDataLayer = await makeDataLayer({
          txDatabase: scratch,
          log,
          walletId: tmpWalletInfo.id,
          pluginId: pluginInfo.currencyInfo.pluginId
        })
        const tmpWalletTools = makeUtxoWalletTools({
          pluginInfo,
          publicKey: tmpWalletInfo.keys.publicKey
        })

        // Wait for the imported wallet to finish syncing then create an
        // EdgeTransaction using the imported wallet's balance.
        const sweepTxPromise = new Promise<EdgeTransaction>(
          (resolve, reject) => {
            rejectSweep = reject
            // Max spend after imported wallet finishes sync
            tmpEmitter.on(
              EngineEvent.ADDRESSES_CHECKED,
              async (ratio: number) => {
                if (ratio === 1) {
                  try {
                    await processor.stop()

                    const tmpUtxos = (await tmpDataLayer.fetchUtxos(
                      {}
                    )) as UtxoData[]
                    if (tmpUtxos === null || tmpUtxos.length < 1) {
                      throw new Error('Private key has no funds')
                    }
                    const destAddress = await this.getFreshAddress({
                      tokenId: null
                    })
                    const nativeAmount = tmpMetadata.state.balance
                    const txOptions: TxOptions = {
                      utxos: tmpUtxos,
                      subtractFee: true
                    }
                    spendInfo.spendTargets = [
                      { publicAddress: destAddress.publicAddress, nativeAmount }
                    ]
                    spendInfo.otherParams = {
                      ...spendInfo.otherParams,
                      txOptions
                    }
                    nonceDataLayer = tmpDataLayer
                    const tx = await engine.makeSpend(spendInfo)
                    resolve(tx)
                  } catch (error: unknown) {
                    reject(error)
                  }
                }
              }
            )
          }
        )

        const processor = makeUtxoEngineProcessor({
          ...config,
          // Nothing else tells the caller that the sweep cannot finish:
          onSaveError: (error: unknown) => {
            rejectSweep?.(
              error instanceof Error ? error : new Error(String(error))
            )
          },
          dataLayer: tmpDataLayer,
          emitter: tmpEmitter,
          engineOptions: {
            ...config.engineOptions,
            // Required by the type, and unused: the throwaway engine stores
            // everything in the scratch database above.
            legacyDisklet: tmpDisklet,
            walletLocalEncryptedDisklet: tmpEncryptedDisklet
          },
          pluginInfo: {
            ...pluginInfo,
            engineInfo: {
              ...engineInfo,
              // Disables setLookAhead because we're gonna load from WIFs
              gapLimit: 0
            }
          },
          seenTxCheckpoint: () => '0',
          walletTools: tmpWalletTools,
          walletInfo: tmpWalletInfo
        })
        tmpEngineProcessor = processor
        const startSweep = async (): Promise<void> => {
          throwIfCancelled()
          await processor.loadWifs(privateKeys)
          throwIfCancelled()
          await processor.start()
        }
        const [sweepTx] = await Promise.all([sweepTxPromise, startSweep()])
        return sweepTx
      } finally {
        activeSweeps.delete(cancelSweep)
        await tmpEngineProcessor?.stop()
        await closeScratch()
      }
    },

    otherMethods: {}
  }

  return engine
}
