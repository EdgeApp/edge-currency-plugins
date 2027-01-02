import * as bn from 'biggystring'
import * as bip39 from 'bip39'
import { asMaybe, uncleaner } from 'cleaners'
import {
  EdgeCurrencyTools,
  EdgeEncodeUri,
  EdgeIo,
  EdgeMetaToken,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js/types'
import * as uri from 'uri-js'
import urlParse from 'url-parse'

import { parsePathname } from '../utxobased/engine/utils'
import {
  asPrivateKey,
  asPrivateKeyFormat,
  asPublicKey,
  asSafeWalletInfo,
  getSupportedFormats,
  inferPrivateKeyFormat,
  PrivateKey,
  PublicKey
} from '../utxobased/keymanager/cleaners'
import { EncodeUriMetadata, ExtendedParseUri, PluginInfo } from './types'
import { canSharePublicKeys, getFormatsForNetwork } from './utils'

/**
 * Reads a public key, unless it has no xpub for any format.
 * The cleaner alone accepts those, since every format is optional.
 */
function findPublicKey(raw: unknown): PublicKey | undefined {
  const publicKey = asMaybe(asPublicKey)(raw)
  if (publicKey == null) return
  if (Object.values(publicKey.publicKeys).every(xpub => xpub == null)) return
  return publicKey
}

/**
 * The core currency plugin.
 * Provides information about the currency,
 * as well as generic (non-wallet) functionality.
 */
export function makeCurrencyTools(
  io: EdgeIo,
  pluginInfo: PluginInfo
): EdgeCurrencyTools {
  const { currencyInfo, engineInfo, coinInfo } = pluginInfo

  const asCurrencyPrivateKey = asPrivateKey(coinInfo.name, coinInfo.coinType)
  const wasCurrencyPrivateKey = uncleaner(asCurrencyPrivateKey)
  const asCurrencySafeWalletInfo = asSafeWalletInfo(pluginInfo)

  const fns: EdgeCurrencyTools = {
    async checkPublicKey(publicKeyData: JsonObject): Promise<boolean> {
      const publicKey = asMaybe(asPublicKey)(publicKeyData)

      if (publicKey == null) return false

      const privateKeyFormat = inferPrivateKeyFormat(publicKey)
      const supportedFormats = getSupportedFormats(engineInfo, privateKeyFormat)

      // Public must have an defined xpub for every supported format
      return supportedFormats.every(
        format => publicKey.publicKeys[format] != null
      )
    },

    async createPrivateKey(
      _walletType: string,
      opts?: JsonObject
    ): Promise<JsonObject> {
      const mnemonic = bip39.entropyToMnemonic(Buffer.from(io.random(32)))

      const privateKey: PrivateKey = {
        imported: false,
        seed: mnemonic,
        format: opts?.format ?? engineInfo.formats[0] ?? 'bip44',
        coinType: opts?.coinType ?? coinInfo.coinType ?? 0
      }

      return wasCurrencyPrivateKey(privateKey)
    },

    async importPrivateKey(
      entropy: string,
      opts?: JsonObject
    ): Promise<JsonObject> {
      const isMnemonic = bip39.validateMnemonic(entropy)

      // Handle error case(s) if not a valid form of entropy
      if (!isMnemonic) {
        // An Airbitz seed is a 256 bit base64 encoded string. Convert the string
        // to a buffer and then count the bytes (32 bytes is 256 bits).
        const isAirbitzSeed = Buffer.from(entropy, 'base64').length === 32
        if (isAirbitzSeed) {
          throw new Error('Import for Airbitz seeds is unsupported.')
        }
        throw new Error('Invalid mnemonic')
      }

      const privateKey: PrivateKey = {
        imported: true,
        seed: entropy,
        format: opts?.format ?? engineInfo.formats?.[0] ?? 'bip44',
        coinType: opts?.coinType ?? coinInfo.coinType ?? 0
      }

      return wasCurrencyPrivateKey(privateKey)
    },

    async derivePublicKey(
      unsafeWalletInfo: EdgeWalletInfo
    ): Promise<JsonObject> {
      // Use the safety cleaner to derive the public keys from the
      // unsafeWalletInfo which contains the private key.
      const safeWalletInfo = asCurrencySafeWalletInfo(unsafeWalletInfo)
      return safeWalletInfo.keys.publicKey
    },

    async parseUri(uri: string): Promise<ExtendedParseUri> {
      // CashStamps and similar paper-wallet tools prefix a WIF private key with
      // a "<code>-wif:" protohandler (e.g. "bch-wif:<WIF>"). Strip it so the
      // bare WIF is handled by the private-key detection in parsePathname. The
      // prefix is derived from the wallet's own currency code, so it can only
      // ever match this coin.
      const wifPrefix = `${currencyInfo.currencyCode.toLowerCase()}-wif:`
      if (uri.toLowerCase().startsWith(wifPrefix)) {
        uri = uri.slice(wifPrefix.length)
      }

      const isGateway = uri
        .toLocaleLowerCase()
        .startsWith(`${coinInfo.name}://`)
      if (isGateway) uri = uri.replace('//', '')

      const uriObj = urlParse(uri, {}, true)
      const protocol = uriObj.protocol.replace(':', '').toLowerCase()

      // If the currency URI belongs to the wrong network then error
      if (
        protocol !== '' &&
        protocol !== currencyInfo.pluginId &&
        protocol !== engineInfo.uriPrefix &&
        protocol !== 'pay'
      ) {
        throw new Error('InvalidUriError')
      }

      // Get all possible query params
      const { pathname, query } = uriObj
      // If we don't have a pathname or a paymentProtocolURL uri then we bail
      if (pathname === '' && query.r == null) throw new Error('InvalidUriError')

      // Create the returned object
      const parsedUri: ExtendedParseUri = {}
      // Parse the pathname and add it to the result object
      if (pathname !== '') {
        const parsedPath = parsePathname({
          pathname: uriObj.pathname,
          coin: coinInfo.name
        })
        if (parsedPath == null) throw new Error('InvalidUriError')

        Object.assign(parsedUri, parsedPath)
      }

      // Assign the query params to the parsedUri object
      const metadata: ExtendedParseUri['metadata'] = {}
      if (query.label != null) metadata.name = query.label
      if (query.message != null) metadata.notes = query.message
      if (query.category != null) metadata.category = query.category
      if (query.r != null) parsedUri.paymentProtocolUrl = query.r
      if (isGateway) metadata.gateway = true
      Object.assign(parsedUri, { metadata })

      // Get amount in native denomination if exists
      const denomination = currencyInfo.denominations.find(
        ({ name }) => name === currencyInfo.currencyCode
      )
      if (denomination != null && query.amount != null) {
        const { multiplier = '1' } = denomination
        const t = bn.mul(query.amount, multiplier.toString())
        parsedUri.currencyCode = currencyInfo.currencyCode
        parsedUri.nativeAmount = bn.toFixed(t, 0, 0)
      }
      return parsedUri
    },

    async encodeUri(
      obj: EdgeEncodeUri & EncodeUriMetadata,
      _customTokens?: EdgeMetaToken[]
    ): Promise<string> {
      let publicAddress = obj.publicAddress
      if (publicAddress === '') {
        throw new Error('InvalidPublicAddressError')
      }

      // Remove any cashaddr prefixes from the public address if they exist.
      if (
        coinInfo.prefixes.cashaddr?.some(prefix =>
          publicAddress.startsWith(`${prefix}:`)
        ) === true
      ) {
        publicAddress = publicAddress.split(':')[1]
      }

      // TODO: validate network address

      const query: string[] = []

      if (obj.nativeAmount != null) {
        const currencyCode = obj.currencyCode ?? currencyInfo.currencyCode
        const denomination = currencyInfo.denominations.find(
          ({ name }) => name === currencyCode
        )
        if (denomination == null) {
          throw new Error('InvalidDenominationError')
        }

        const amount = bn.div(obj.nativeAmount, denomination.multiplier, 8)
        query.push(`amount=${amount}`)
      }

      if (obj.label != null) {
        query.push(`label=${obj.label}`)
      }

      if (obj.message != null) {
        query.push(`message=${obj.message}`)
      }

      const metadata = obj.metadata
      if (metadata != null) {
        if (metadata.name != null) {
          query.push(`label=${metadata.name}`)
        }
        if (metadata.notes != null) {
          query.push(`message=${metadata.notes}`)
        }
      }

      return query.length > 0
        ? uri.serialize({
            scheme: engineInfo.uriPrefix ?? currencyInfo.pluginId,
            path: publicAddress,
            query: query.join('&')
          })
        : publicAddress
    },

    getSplittableTypes(walletInfo: EdgeWalletInfo): string[] {
      const { keys = {} } = walletInfo
      const forks = engineInfo.forks ?? []

      // View-only wallets nest their public key one level deeper than the
      // public wallet info does:
      const nestedKey = findPublicKey(keys.publicKeys)
      const publicKey = nestedKey ?? findPublicKey(keys)

      // The new wallet derives its own public keys if it can:
      if (keys[`${coinInfo.name}Key`] != null || publicKey == null) {
        const { format = 'bip32' } = keys
        return forks
          .filter(network => getFormatsForNetwork(network).includes(format))
          .map(network => `wallet:${network}`)
      }

      // The core fills in a missing format with a default,
      // so trust the nested keys more than the stored format:
      const storedFormat =
        nestedKey == null ? asMaybe(asPrivateKeyFormat)(keys.format) : undefined
      const format = storedFormat ?? inferPrivateKeyFormat(publicKey)

      // The new wallet gets the same public keys, so it has to read them:
      const formats = getSupportedFormats(engineInfo, format)
      return forks
        .filter(
          network =>
            getFormatsForNetwork(network).includes(format) &&
            canSharePublicKeys(pluginInfo, network, formats)
        )
        .map(network => `wallet:${network}`)
    }
  }

  return fns
}
