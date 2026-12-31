import { expect } from 'chai'
import { asNumber, asObject, asString } from 'cleaners'

import { transactionMessage } from '../../../../src/common/utxobased/network/blockbookApi'
import Deferred from '../../../../src/common/utxobased/network/Deferred'
import { ServerRefusalError } from '../../../../src/common/utxobased/network/ServerRefusalError'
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

  it('logs no contents of a message it did not ask for', async function () {
    server.answer = request => {
      request.id = 'unknown'
      return { secret: 'their address' }
    }
    const { log, lines } = makeRecordingLog()
    const socket = makeSocket(server.uri, {
      emitter: new SocketEmitter(),
      healthCheck: async () => undefined,
      initOptions: {},
      log,
      taskGeneratorFn: async function* () {
        yield { method: 'getInfo', params: {} }
        return false
      },
      wakeUpMs: 20,
      walletId: 'wallet'
    })
    const getText = (): string => lines.map(line => line.text).join('\n')
    await socket.connect()
    for (let i = 0; i < 200 && !getText().includes('Unknown message'); ++i) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    socket.disconnect()
    server.answer = undefined
    expect(getText()).to.include('Unknown message id')
    expect(getText()).to.not.include('their address')
  })

  it('logs no error when a server refuses a request', async function () {
    server.answer = () => new Error('Transaction not found')
    const { log, lines } = makeRecordingLog()
    const failures: unknown[] = []
    const socket = makeSocket(server.uri, {
      emitter: new SocketEmitter(),
      healthCheck: async () => undefined,
      initOptions: {},
      log,
      taskGeneratorFn: async function* () {
        if (failures.length > 0) return false
        try {
          yield { ...transactionMessage('txid') }
        } catch (error: unknown) {
          failures.push(error)
        }
        return true
      },
      wakeUpMs: 20,
      walletId: 'wallet'
    })
    await socket.connect()
    for (let i = 0; i < 200 && failures.length === 0; ++i) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    socket.disconnect()
    server.answer = undefined
    expect(failures[0]).to.be.instanceOf(ServerRefusalError)
    expect(lines.filter(line => line.level === 'error')).to.deep.equal([])
  })

  it('logs an answer it cannot handle without its contents', async function () {
    server.answer = ({ method }, reply) => {
      if (method === 'subscribeNewBlock') {
        setTimeout(() => reply({ secret: 'their address' }), 10)
        return undefined
      }
      return { secret: 'their address' }
    }
    const { log, lines } = makeRecordingLog()
    const printed: unknown[] = []
    const { log: realConsoleLog } = console
    let failure: unknown
    const task: WsTask<unknown> = {
      method: 'getAccountInfo',
      params: { descriptor: 'our address' },
      cleaner: asObject({ balance: asString })
    }

    const socket = makeSocket(server.uri, {
      emitter: new SocketEmitter(),
      healthCheck: async () => undefined,
      initOptions: {},
      log,
      taskGeneratorFn: async function* () {
        if (failure != null) return false
        try {
          yield task
        } catch (error: unknown) {
          failure = error
        }
        return true
      },
      wakeUpMs: 20,
      walletId: 'wallet'
    })
    const errors = (): string[] =>
      lines.filter(line => line.level === 'error').map(line => line.text)
    console.log = (...args: unknown[]) => printed.push(args)
    try {
      await socket.connect()
      socket.subscribe({
        method: 'subscribeNewBlock',
        params: {},
        cb: () => undefined,
        subscribed: false,
        cleaner: asObject({ height: asNumber }),
        deferred: new Deferred()
      })
      for (let tries = 0; tries < 200 && errors().length < 2; ++tries) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    } finally {
      console.log = realConsoleLog
      socket.disconnect()
      server.answer = undefined
    }

    const text = errors().join('\n')
    expect(text).to.include('the answer to getAccountInfo: TypeError')
    expect(text).to.include('a subscribeNewBlock notification: TypeError')
    expect(text).to.not.include('address')
    expect(printed).to.deep.equal([])
  })
})
