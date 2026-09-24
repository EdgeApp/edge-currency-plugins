import { expect } from 'chai'

import {
  makeSocket,
  WsTask
} from '../../../../src/common/utxobased/network/Socket'
import { SocketEmitter } from '../../../../src/common/utxobased/network/SocketEmitter'
import {
  FakeBlockbook,
  makeFakeBlockbook,
  NO_ANSWER
} from '../../../util/fakeBlockbook'
import { makeRecordingLog } from '../../../utils'

describe('Socket', function () {
  this.timeout(10000)
  let server: FakeBlockbook

  before(async function () {
    server = await makeFakeBlockbook()
  })

  after(async function () {
    await server.close()
  })

  it('gives every timeout of a request the same text, and logs no password', async function () {
    server.answer = () => NO_ANSWER
    const { log, lines } = makeRecordingLog()
    const messages: string[] = []
    const task: WsTask<unknown> = { method: 'getInfo', params: {} }

    const uri = server.uri.replace('ws://', 'ws://user:hunter2@')
    const socket = makeSocket(`${uri}/sesame`, {
      emitter: new SocketEmitter(),
      healthCheck: async () => undefined,
      initOptions: {},
      log,
      queueSize: 1,
      taskGeneratorFn: async function* () {
        if (messages.length >= 2) return false
        try {
          yield task
        } catch (error: unknown) {
          messages.push(String(error))
        }
        return true
      },
      timeout: 0.05,
      wakeUpMs: 20,
      walletId: 'wallet'
    })
    await socket.connect()
    for (let tries = 0; tries < 200 && messages.length < 2; ++tries) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    socket.disconnect()

    expect(messages).to.deep.equal([
      'Error: Timeout for request getInfo',
      'Error: Timeout for request getInfo'
    ])
    const text = lines.map(line => line.text).join('\n')
    expect(text).to.include('ws://127.0.0.1')
    expect(text).to.not.include('hunter2')
    expect(text).to.not.include('sesame')
  })
})
