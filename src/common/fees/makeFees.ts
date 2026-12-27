import * as bs from 'biggystring'
import { asMaybe, Cleaner } from 'cleaners'
import { Disklet } from 'disklet'
import {
  EdgeIo,
  EdgeLog,
  EdgeSpendInfo,
  EdgeSpendTarget
} from 'edge-core-js/types'
import { makeMemlet, Memlet } from 'memlet'

import { removeUndefined } from '../../util/filterUndefined'
import { readErrorText } from '../../util/readErrorText'
import { withTimeout } from '../../util/withTimeout'
import { FEES_PATH, INFO_SERVER_URI } from '../constants'
import { asFeeInfo, FeeInfo, PluginInfo } from '../plugin/types'
import { calcMinerFeePerByte } from './calcMinerFeePerByte'
import { processMempoolSpaceFees } from './processMempoolSpaceFees'

/**
 * Upper bound on one fee request. The engine waits for the first round before
 * it connects to its servers, so a stalled fee server must not hold it.
 */
const FEE_FETCH_TIMEOUT_MS = 10000

interface MakeFeesConfig extends Common {
  disklet: Disklet
  pluginInfo: PluginInfo
}

interface FetchCommon extends Common {
  /** Fee servers whose last request failed. Each logs its first failure. */
  failingUris: Set<string>
}

interface Common {
  io: EdgeIo
  log: EdgeLog
  /** Bound on each fee request. Exposed for tests. */
  fetchTimeoutMs?: number
}

export interface Fees {
  start: () => Promise<void>
  stop: () => void
  clearCache: () => Promise<void>
  getRate: (edgeSpendInfo: EdgeSpendInfo) => Promise<string>
  feeInfo: FeeInfo
}

export const makeFees = async (config: MakeFeesConfig): Promise<Fees> => {
  const { disklet, pluginInfo, ...rest } = config
  const common: FetchCommon = { ...rest, failingUris: new Set() }
  const { log } = common
  const { currencyInfo, engineInfo } = pluginInfo

  const memlet = makeMemlet(disklet)
  const feeInfo: FeeInfo = await fetchCachedFees(
    memlet,
    engineInfo.defaultFeeInfo
  )
  // The last time the fees were updated
  let timestamp = 0
  let vendorIntervalId: NodeJS.Timeout | undefined
  // Moves on every start and stop, so a fetch that was still running when
  // either happened leaves the fees, their cache and the interval alone:
  let generation = 0

  const updateVendorFees = async (isStale: () => boolean): Promise<void> => {
    if (Date.now() - timestamp <= engineInfo.feeUpdateInterval) return

    const vendorFees = await fetchFeesFromVendor({
      ...common,
      mempoolSpaceFeeInfoServer: engineInfo.mempoolSpaceFeeInfoServer
    })
    if (isStale()) return
    const cleanedVendorFees = removeUndefined(vendorFees ?? {})
    Object.assign(feeInfo, cleanedVendorFees)
    timestamp = Date.now()

    await cacheFees(memlet, feeInfo)
  }

  return {
    async start(): Promise<void> {
      const startGeneration = ++generation
      const isStale = (): boolean => startGeneration !== generation
      const edgeFees = await fetchFees({
        ...common,
        uri: `${INFO_SERVER_URI}/v1/networkFees/${currencyInfo.pluginId}`,
        cleaner: asMaybe(asFeeInfo(feeInfo), null)
      })
      if (isStale()) return
      Object.assign(feeInfo, edgeFees)
      await updateVendorFees(isStale)
      if (isStale()) return
      if (vendorIntervalId != null) clearInterval(vendorIntervalId)
      vendorIntervalId = setInterval(() => {
        updateVendorFees(isStale).catch((error: unknown) => {
          log.warn('Fee update failed:', error)
        })
      }, engineInfo.feeUpdateInterval)
    },

    stop(): void {
      generation++
      if (vendorIntervalId != null) clearInterval(vendorIntervalId)
      vendorIntervalId = undefined
    },

    async clearCache(): Promise<void> {
      await memlet.delete(FEES_PATH)
    },

    async getRate(edgeSpendInfo: EdgeSpendInfo): Promise<string> {
      const {
        spendTargets,
        networkFeeOption = 'standard',
        customNetworkFee = {},
        otherParams = {}
      } = edgeSpendInfo

      const requiredFeeRate =
        otherParams.paymentProtocolInfo?.merchant?.requiredFeeRate
      if (requiredFeeRate != null) {
        const rate = bs.add(bs.mul(`${requiredFeeRate}`, '1.5'), '1')
        return bs.toFixed(rate, 0, 0)
      }

      const customFeeTemplate = (currencyInfo.customFeeTemplate ?? [])[0]
      if (customFeeTemplate == null) throw new Error('No custom fee template')

      const rate = calcMinerFeePerByte(
        sumSpendTargets(spendTargets),
        feeInfo,
        networkFeeOption,
        customNetworkFee[customFeeTemplate.key]
      )
      return rate
    },

    get feeInfo(): FeeInfo {
      return feeInfo
    }
  }
}

const fetchCachedFees = async (
  memlet: Memlet,
  fallback: FeeInfo
): Promise<FeeInfo> => {
  const data = await memlet.getJson(FEES_PATH).catch(() => undefined)
  const feeSettings = asMaybe(asFeeInfo(fallback), fallback)(data)
  return feeSettings
}

const cacheFees = async (memlet: Memlet, feeInfo: FeeInfo): Promise<void> =>
  await memlet.setJson(FEES_PATH, feeInfo)

const sumSpendTargets = (spendTargets: EdgeSpendTarget[]): string =>
  spendTargets.reduce((amount, { nativeAmount }) => {
    if (nativeAmount == null)
      throw new Error(`Invalid spend target amount: ${nativeAmount}`)
    return bs.add(amount, nativeAmount)
  }, '0')

interface FetchFeesArgs<T> extends FetchCommon {
  uri: string
  cleaner: Cleaner<T>
}
const fetchFees = async <T>(args: FetchFeesArgs<T>): Promise<T | null> => {
  const {
    uri,
    cleaner,
    failingUris,
    fetchTimeoutMs = FEE_FETCH_TIMEOUT_MS,
    io,
    log
  } = args

  const fetchJson = async (): Promise<unknown> => {
    const response = await io.fetch(uri)
    if (!response.ok) {
      const text = await readErrorText(response)
      throw new Error(`HTTP ${response.status} ${text}`)
    }
    return await response.json()
  }

  try {
    // The bound covers the body too, which can stall after the headers:
    const fees = await withTimeout(
      fetchJson(),
      fetchTimeoutMs,
      'Timeout for fee request'
    )
    const out = cleaner(fees)
    if (failingUris.delete(uri)) log(`Fee server ${uri} answers again`)
    return out
  } catch (error: unknown) {
    if (!failingUris.has(uri)) {
      failingUris.add(uri)
      log.warn(`Error fetching fees from ${uri}:`, error)
    }
    return null
  }
}

interface FetchFeesFromVendorArgs extends FetchCommon {
  mempoolSpaceFeeInfoServer?: string
}

const fetchFeesFromVendor = async (
  args: FetchFeesFromVendorArgs
): Promise<Partial<FeeInfo>> => {
  if (args.mempoolSpaceFeeInfoServer != null) {
    const mempoolFees = await fetchFees({
      ...args,
      uri: args.mempoolSpaceFeeInfoServer,
      cleaner: processMempoolSpaceFees
    })
    if (mempoolFees != null) {
      return mempoolFees
    }
  }

  return {}
}
