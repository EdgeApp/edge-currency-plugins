import { expect } from 'chai'

import {
  makeSocket,
  Socket,
  WsTaskAsyncGenerator
} from '../../../../src/common/utxobased/network/Socket'
import { SocketEmitter } from '../../../../src/common/utxobased/network/SocketEmitter'
import { delay } from '../../../../src/util/delay'
import { FakeBlockbook, makeFakeBlockbook } from '../../../util/fakeBlockbook'
import { noOp, testLog } from '../../../util/testLog'

describe('Socket', function () {
  let server: FakeBlockbook
  let socket: Socket

  beforeEach(async function () {
    server = await makeFakeBlockbook()
  })

  afterEach(async function () {
    socket.disconnect()
    await server.close()
  })

  /**
   * Counts the tasks picked within a second. The first task spends 100 ms on
   * its reply and then ends with `isMore`. Only after that is there another.
   */
  const countTasks = async (isMore: boolean): Promise<number> => {
    let taskCount = 0
    let isReady = true
    async function* pickTask(): WsTaskAsyncGenerator<unknown> {
      if (!isReady) return false
      isReady = false
      taskCount++
      yield { method: 'getInfo', params: undefined }
      if (taskCount > 1) return false
      await delay(100)
      isReady = true
      return isMore
    }
    socket = makeSocket(server.uri, {
      emitter: new SocketEmitter(),
      healthCheck: async () => noOp(),
      initOptions: {},
      log: testLog,
      taskGeneratorFn: pickTask,
      walletId: 'socket-test'
    })
    await socket.connect()
    // Well inside the socket's own 5 second timer:
    await delay(1000)
    return taskCount
  }

  it('picks again when a resumed task reports more to do', async function () {
    expect(await countTasks(true)).to.equal(2)
  })

  it('waits for its timer when a resumed task reports it is done', async function () {
    expect(await countTasks(false)).to.equal(1)
  })
})
