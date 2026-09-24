import * as bs from 'biggystring'
import { asMaybe, Cleaner } from 'cleaners'
import {
  EdgeIo,
  EdgeLog,
  EdgeSpendInfo,
  EdgeSpendTarget
} from 'edge-core-js/types'

import {
  FailureReporter,
  makeFailureReporter
} from '../../util/failureReporter'
import { removeUndefined } from '../../util/filterUndefined'
import { makeResponseError } from '../../util/responseError'
import { sanitizeServerUri } from '../../util/sanitizeServerUri'
import { INFO_SERVER_URI } from '../constants'
import { PluginStore } from '../plugin/pluginStore'
import { asFeeInfo, FeeInfo, PluginInfo } from '../plugin/types'
import { calcMinerFeePerByte } from './calcMinerFeePerByte'
import { processMempoolSpaceFees } from './processMempoolSpaceFees'

interface MakeFeesConfig extends Common {
  pluginStore: PluginStore
  pluginInfo: PluginInfo
}

interface Common {
  io: EdgeIo
  log: EdgeLog
}

interface FetchCommon extends Common {
  reportFailure: FailureReporter
}

export interface Fees {
  start: () => Promise<void>
  stop: () => void
  clearCache: () => Promise<void>
  getRate: (edgeSpendInfo: EdgeSpendInfo) => Promise<string>
  feeInfo: FeeInfo
}

export const makeFees = async (config: MakeFeesConfig): Promise<Fees> => {
  const { pluginStore, pluginInfo, io, log } = config
  // Every fee request repeats on a timer, in every wallet:
  const reportFailure = makeFailureReporter(log)
  const common: FetchCommon = { io, log, reportFailure }
  const { currencyInfo, engineInfo } = pluginInfo

  const feeInfo: FeeInfo = await pluginStore
    .loadFees(engineInfo.defaultFeeInfo)
    .catch((error: unknown) => {
      log.error('Fees: cannot load the cached fees', error)
      return engineInfo.defaultFeeInfo
    })
  // The last time the fees were updated
  let timestamp = 0
  let vendorIntervalId: NodeJS.Timeout | undefined
  // Counts the starts and stops, so a start can tell that it was superseded:
  let generation = 0

  const clearVendorInterval = (): void => {
    if (vendorIntervalId != null) clearInterval(vendorIntervalId)
    vendorIntervalId = undefined
  }

  const updateVendorFees = async (): Promise<void> => {
    if (Date.now() - timestamp <= engineInfo.feeUpdateInterval) return

    const vendorFees = await fetchFeesFromVendor({
      ...common,
      mempoolSpaceFeeInfoServer: engineInfo.mempoolSpaceFeeInfoServer
    })
    const cleanedVendorFees = removeUndefined(vendorFees ?? {})
    Object.assign(feeInfo, cleanedVendorFees)
    timestamp = Date.now()

    // The estimate in memory is what sends use, so a failed save is not a
    // failed update:
    await pluginStore.saveFees(feeInfo).catch((error: unknown) => {
      reportFailure('Fees: cannot save the fee cache', error)
    })
  }

  return {
    async start(): Promise<void> {
      const startGeneration = ++generation
      const edgeFees = await fetchFees({
        ...common,
        uri: `${INFO_SERVER_URI}/v1/networkFees/${currencyInfo.pluginId}`,
        cleaner: asMaybe(asFeeInfo(feeInfo), null)
      })
      Object.assign(feeInfo, edgeFees)
      await updateVendorFees()
      if (generation !== startGeneration) return
      clearVendorInterval()
      vendorIntervalId = setInterval(() => {
        updateVendorFees().catch((error: unknown) => {
          reportFailure('Fees: cannot update the vendor fees', error)
        })
      }, engineInfo.feeUpdateInterval)
    },

    stop(): void {
      ++generation
      clearVendorInterval()
    },

    async clearCache(): Promise<void> {
      await pluginStore.clearFees()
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
  const { uri, cleaner, io, reportFailure } = args
  const failure = `Fees: cannot fetch from ${sanitizeServerUri(uri)}`

  try {
    const response = await io.fetch(uri)
    if (!response.ok) throw await makeResponseError(response)

    const fees = await response.json()
    return cleaner(fees)
  } catch (error: unknown) {
    reportFailure(failure, error)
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
