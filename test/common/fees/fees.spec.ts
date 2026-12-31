import * as chai from 'chai'
import chaiAsPromised from 'chai-as-promised'
import { EdgeFetchResponse } from 'edge-core-js/types'

import { Fees, makeFees } from '../../../src/common/fees/makeFees'
import { makePluginStore } from '../../../src/common/plugin/pluginStore'
import { FeeInfo } from '../../../src/common/plugin/types'
import { testLog } from '../../util/testLog'
import {
  makeFakeIo,
  makeFakeLog,
  makeFakePluginInfo,
  makeMemoryPluginStore,
  makeRecordingLog
} from '../../utils'

chai.should()
chai.use(chaiAsPromised)
const { expect } = chai

describe('fees', function () {
  const fakeIo = makeFakeIo()
  const fakeLog = makeFakeLog()
  const fakeMakePluginInfo = makeFakePluginInfo()
  const store = makeMemoryPluginStore()
  const pluginStore = makePluginStore(store, testLog)
  let fees: Fees

  const storedFees = async (): Promise<FeeInfo | undefined> => {
    const [result] = await store.getRows([{ table: 'fee', keys: ['fees'] }])
    const row = result.rows[0] as { doc: FeeInfo } | undefined
    return row?.doc
  }

  describe('makeFees', () => {
    it('should load fees from the currency info file on wallet first load', async () => {
      fees = await makeFees({
        pluginStore,
        pluginInfo: fakeMakePluginInfo,
        io: fakeIo,
        log: fakeLog
      })

      fees.feeInfo.should.eql(fakeMakePluginInfo.engineInfo.defaultFeeInfo)
      expect(await storedFees()).equals(undefined)
    })

    it('should cache fees after started', async () => {
      await fees.start()

      // Whatever the servers answered, merged over the defaults, as JSON
      // stores it:
      expect(await storedFees()).eql(JSON.parse(JSON.stringify(fees.feeInfo)))

      // be sure to stop after start, test will hang otherwise
      fees.stop()
    })

    it('should forget the cached fees when cleared', async () => {
      await fees.clearCache()
      expect(await storedFees()).equals(undefined)
    })

    it('should start on the default fees when the cache cannot be read', async () => {
      const { log, lines } = makeRecordingLog()
      const broken = await makeFees({
        pluginStore: {
          ...pluginStore,
          loadFees: async () => {
            throw new Error('disk failed')
          }
        },
        pluginInfo: fakeMakePluginInfo,
        io: fakeIo,
        log
      })
      broken.feeInfo.should.eql(fakeMakePluginInfo.engineInfo.defaultFeeInfo)
      expect(lines.length).equals(1)
      expect(lines[0].level).equals('error')
      expect(lines[0].text).includes('Fees: cannot load the cached fees')
      expect(lines[0].text).includes('disk failed')
    })

    it('should start when the fees cannot be saved', async () => {
      const { log, lines } = makeRecordingLog()
      const broken = await makeFees({
        pluginStore: {
          ...pluginStore,
          saveFees: async () => {
            throw new Error('disk full')
          }
        },
        pluginInfo: fakeMakePluginInfo,
        io: fakeIo,
        log
      })
      await broken.start()
      broken.stop()
      const errors = lines.filter(line => line.level === 'error')
      expect(errors.map(line => line.text).join()).includes(
        'Fees: cannot save the fee cache'
      )
    })

    it('should report why a server refused, once', async () => {
      const { log, lines } = makeRecordingLog()
      const refusal: unknown = {
        ok: false,
        status: 429,
        text: async () => 'slow down'
      }
      const refused = await makeFees({
        pluginStore,
        pluginInfo: fakeMakePluginInfo,
        io: { ...fakeIo, fetch: async () => refusal as EdgeFetchResponse },
        log
      })
      for (let starts = 0; starts < 3; ++starts) await refused.start()
      refused.stop()
      const errors = lines.filter(line => line.level === 'error')
      expect(errors.length).equals(1)
      expect(errors[0].text).includes('HTTP 429: slow down')
    })

    it('should not keep updating when stopped while it starts', async () => {
      let answer: () => void = () => {}
      const { setTimeout: realSetTimeout } = global
      let timers = 0
      const countTimer: unknown = () => ++timers
      const slow = await makeFees({
        pluginStore,
        pluginInfo: fakeMakePluginInfo,
        io: {
          ...fakeIo,
          fetch: async () => {
            await new Promise<void>(resolve => (answer = resolve))
            throw new Error('offline')
          }
        },
        log: fakeLog
      })
      global.setTimeout = countTimer as typeof setTimeout
      try {
        const starting = slow.start()
        slow.stop()
        answer()
        await starting
        expect(timers).equals(0)
      } finally {
        global.setTimeout = realSetTimeout
      }
    })

    it('should reuse a recent update when it starts again', async () => {
      const vendorUri = 'https://vendor.test/fees'
      const requests: string[] = []
      const restarted = await makeFees({
        pluginStore,
        pluginInfo: {
          ...fakeMakePluginInfo,
          engineInfo: {
            ...fakeMakePluginInfo.engineInfo,
            feeUpdateInterval: 60000,
            mempoolSpaceFeeInfoServer: vendorUri
          }
        },
        io: {
          ...fakeIo,
          fetch: async uri => {
            requests.push(String(uri))
            throw new Error('offline')
          }
        },
        log: fakeLog
      })
      await restarted.start()
      restarted.stop()
      await restarted.start()
      restarted.stop()
      expect(requests.length).equals(3)
      expect(requests.filter(uri => uri === vendorUri).length).equals(1)
    })

    it('should wait for a slow update to end before the next', async () => {
      const vendorUri = 'https://vendor.test/fees'
      let active = 0
      let overlaps = 0
      let updates = 0
      const slow = await makeFees({
        pluginStore,
        pluginInfo: {
          ...fakeMakePluginInfo,
          engineInfo: {
            ...fakeMakePluginInfo.engineInfo,
            feeUpdateInterval: 5,
            mempoolSpaceFeeInfoServer: vendorUri
          }
        },
        io: {
          ...fakeIo,
          fetch: async uri => {
            if (uri === vendorUri) {
              ++updates
              if (++active > 1) ++overlaps
              await new Promise(resolve => setTimeout(resolve, 30))
              --active
            }
            throw new Error('offline')
          }
        },
        log: fakeLog
      })
      await slow.start()
      await new Promise(resolve => setTimeout(resolve, 200))
      slow.stop()
      expect(updates).greaterThan(2)
      expect(overlaps).equals(0)

      const stoppedAt = updates
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(updates).equals(stoppedAt)
    })
  })
})
