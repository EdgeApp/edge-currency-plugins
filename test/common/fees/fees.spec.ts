import * as chai from 'chai'
import chaiAsPromised from 'chai-as-promised'
import { makeMemoryDisklet } from 'disklet'
import { MemoryStorage } from 'disklet/lib/src/backends/memory'
import { EdgeFetchResponse } from 'edge-core-js/types'

import { FEES_PATH } from '../../../src/common/constants'
import { Fees, makeFees } from '../../../src/common/fees/makeFees'
import { FeeInfo } from '../../../src/common/plugin/types'
import { delay } from '../../../src/util/delay'
import {
  makeCaptureLog,
  makeFakeIo,
  makeFakeLog,
  makeFakePluginInfo
} from '../../utils'

chai.should()
chai.use(chaiAsPromised)
const { expect } = chai

describe('fees', function () {
  const fakeIo = makeFakeIo()
  const fakeLog = makeFakeLog()
  const fakeMakePluginInfo = makeFakePluginInfo()
  const memory: MemoryStorage = {}
  const disklet = makeMemoryDisklet(memory)
  let fees: Fees

  const testJson = (expected?: FeeInfo): void => {
    const str = memory[`/${FEES_PATH}`]
    if (typeof str === 'string') {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      expected == null
        ? expect(str).to.be.undefined
        : expect(JSON.parse(str)).to.eql(expected)
    }
  }

  describe('makeFees', () => {
    it('should load fees from the currency info file on wallet first load', async () => {
      fees = await makeFees({
        disklet,
        pluginInfo: fakeMakePluginInfo,
        io: fakeIo,
        log: fakeLog
      })

      fees.feeInfo.should.eql(fakeMakePluginInfo.engineInfo.defaultFeeInfo)

      testJson()
    })

    it('should cache fees after started', async () => {
      await fees.start()

      testJson(fakeMakePluginInfo.engineInfo.defaultFeeInfo)

      // be sure to stop after start, test will hang otherwise
      fees.stop()
    })

    it('starts without a fee server that never answers', async () => {
      const stalled = await makeFees({
        disklet: makeMemoryDisklet(),
        pluginInfo: fakeMakePluginInfo,
        io: {
          ...fakeIo,
          fetch: async () => await new Promise<never>(() => {})
        },
        log: fakeLog,
        fetchTimeoutMs: 50
      })

      await stalled.start()
      stalled.stop()

      stalled.feeInfo.should.eql(fakeMakePluginInfo.engineInfo.defaultFeeInfo)
    })

    it('leaves no update running after a stop and a second start', async () => {
      const pluginInfo = makeFakePluginInfo()
      pluginInfo.engineInfo.feeUpdateInterval = 10
      pluginInfo.engineInfo.mempoolSpaceFeeInfoServer = 'https://fees.test'
      let fetches = 0
      const restarted = await makeFees({
        disklet: makeMemoryDisklet(),
        pluginInfo,
        io: {
          ...fakeIo,
          fetch: async (uri, opts) => {
            fetches++
            return await fakeIo.fetch(uri, opts)
          }
        },
        log: fakeLog
      })

      // A logout and a login while the first start is still fetching:
      const first = restarted.start()
      restarted.stop()
      const second = restarted.start()
      await Promise.all([first, second])
      restarted.stop()
      await delay(30)
      const settled = fetches
      await delay(100)

      expect(fetches).to.equal(settled)
    })

    it('leaves no update running when stopped while it starts', async () => {
      const pluginInfo = makeFakePluginInfo()
      pluginInfo.engineInfo.feeUpdateInterval = 10
      pluginInfo.engineInfo.mempoolSpaceFeeInfoServer = 'https://fees.test'
      let fetches = 0
      const stopped = await makeFees({
        disklet: makeMemoryDisklet(),
        pluginInfo,
        io: {
          ...fakeIo,
          fetch: async (uri, opts) => {
            fetches++
            return await fakeIo.fetch(uri, opts)
          }
        },
        log: fakeLog
      })

      const started = stopped.start()
      stopped.stop()
      await started
      await delay(100)

      // The info server request that was already on its way:
      expect(fetches).to.equal(1)
    })

    it('leaves the fees alone when stopped during a vendor request', async () => {
      const pluginInfo = makeFakePluginInfo()
      pluginInfo.engineInfo.feeUpdateInterval = 10
      pluginInfo.engineInfo.mempoolSpaceFeeInfoServer = 'https://fees.test'
      const cache: MemoryStorage = {}
      let fetches = 0
      let answerVendor = (): void => {}
      const vendorAsked = new Promise<void>(resolve => {
        answerVendor = resolve
      })
      let releaseVendor = (): void => {}
      const vendorReleased = new Promise<void>(resolve => {
        releaseVendor = resolve
      })
      const stopped = await makeFees({
        disklet: makeMemoryDisklet(cache),
        pluginInfo,
        io: {
          ...fakeIo,
          fetch: async (uri, opts) => {
            fetches++
            if (!uri.startsWith('https://fees.test')) {
              return await fakeIo.fetch(uri, opts)
            }
            answerVendor()
            await vendorReleased
            return ({
              ok: true,
              status: 200,
              json: async () => ({
                fastestFee: 91,
                halfHourFee: 81,
                hourFee: 71
              })
            } as unknown) as EdgeFetchResponse
          }
        },
        log: fakeLog
      })

      const before = JSON.stringify(stopped.feeInfo)
      const started = stopped.start()
      await vendorAsked
      stopped.stop()
      releaseVendor()
      await started
      const settled = fetches
      await delay(100)

      expect(JSON.stringify(stopped.feeInfo)).to.equal(before)
      expect(cache).to.deep.equal({})
      expect(fetches).to.equal(settled)
    })

    it('logs a fee server outage once, and its end', async () => {
      const { log, lines } = makeCaptureLog()
      let isDown = true
      const flaky = await makeFees({
        disklet: makeMemoryDisklet(),
        pluginInfo: fakeMakePluginInfo,
        io: {
          ...fakeIo,
          fetch: async () => {
            if (isDown) throw new Error('offline')
            return ({
              ok: true,
              status: 200,
              json: async () => ({})
            } as unknown) as EdgeFetchResponse
          }
        },
        log
      })
      const restart = async (): Promise<void> => {
        await flaky.start()
        flaky.stop()
      }

      await restart()
      await restart()
      expect(lines.filter(line => line.includes('offline'))).to.have.lengthOf(1)

      isDown = false
      await restart()
      await restart()
      const recoveries = lines.filter(line => line.includes('answers again'))
      expect(recoveries).to.have.lengthOf(1)

      isDown = true
      await restart()
      expect(lines.filter(line => line.includes('offline'))).to.have.lengthOf(2)
    })

    it('logs why a fee server refused', async () => {
      const { log, lines } = makeCaptureLog()
      const refused = await makeFees({
        disklet: makeMemoryDisklet(),
        pluginInfo: fakeMakePluginInfo,
        io: {
          ...fakeIo,
          fetch: async () =>
            (({
              ok: false,
              status: 429,
              text: async () => 'slow down'
            } as unknown) as EdgeFetchResponse)
        },
        log
      })

      await refused.start()
      refused.stop()

      expect(lines.join('\n')).to.include('HTTP 429 slow down')
    })
  })
})
