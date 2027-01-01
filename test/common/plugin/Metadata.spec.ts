import * as chai from 'chai'
import chaiAsPromised from 'chai-as-promised'
import { EdgeLog, EdgeTxDatabase } from 'edge-core-js/types'

import {
  EngineEmitter,
  EngineEvent
} from '../../../src/common/plugin/EngineEmitter'
import { makeMetadata, Metadata } from '../../../src/common/plugin/Metadata'
import { WALLET_META_KEY } from '../../../src/common/utxobased/db/DataLayer'
import { testLog } from '../../util/testLog'
import { makeFakeLog, makeRecordingLog, makeWalletTables } from '../../utils'

chai.should()
const { expect } = chai
chai.use(chaiAsPromised)

const wait = async (seconds: number): Promise<void> =>
  await new Promise(resolve => setTimeout(resolve, seconds * 1000))

describe('makeMetadata', () => {
  let metadata: Metadata
  const log: EdgeLog = makeFakeLog()
  const emitter = new EngineEmitter()

  before(async () => {
    metadata = await makeMetadata({
      txDatabase: await makeWalletTables({
        walletId: Buffer.alloc(32, 0x11).toString('base64'),
        pluginId: 'bitcoin'
      }),
      emitter,
      log
    })
  })

  describe('block height update', () => {
    it('should only ever increase the block height', async function () {
      this.timeout(3000)

      metadata.state.lastSeenBlockHeight.should.eql(0)

      emitter.emit(EngineEvent.BLOCK_HEIGHT_CHANGED, '', 10)
      await wait(1)
      metadata.state.lastSeenBlockHeight.should.eql(10)

      emitter.emit(EngineEvent.BLOCK_HEIGHT_CHANGED, '', 5)
      await wait(1)
      metadata.state.lastSeenBlockHeight.should.eql(10)
    })
  })
})

describe('Metadata storage', () => {
  const openTables = async (): Promise<EdgeTxDatabase> =>
    await makeWalletTables({
      walletId: Buffer.alloc(32, 0x11).toString('base64'),
      pluginId: 'bitcoin'
    })
  const balanceOf = async (db: EdgeTxDatabase): Promise<string> =>
    (
      await makeMetadata({
        txDatabase: db,
        emitter: new EngineEmitter(),
        log: testLog
      })
    ).state.balance

  /** Lets every handler that is only waiting on the memory database finish. */
  const settle = async (): Promise<void> => await wait(0.05)

  const emitBalance = (emitter: EngineEmitter, balance: string): void => {
    emitter.emit(EngineEvent.ADDRESS_BALANCE_CHANGED, 'BTC', [
      { scriptPubkey: 'script', balance }
    ])
  }

  it('logs a failed save and keeps working', async function () {
    const db = await openTables()
    const emitter = new EngineEmitter()
    const { log, lines } = makeRecordingLog()
    await makeMetadata({ txDatabase: db, emitter, log })

    const { putRows } = db
    db.putRows = async () => {
      throw new Error('disk full')
    }
    emitBalance(emitter, '5')
    emitter.emit(EngineEvent.BLOCK_HEIGHT_CHANGED, '', 10)
    await settle()
    expect(lines.map(line => line.level)).eql(['error', 'error'])
    expect(lines[0].text).includes('Metadata: cannot save the balance')
    expect(lines[1].text).includes('Metadata: cannot save the block height')

    db.putRows = putRows
    emitBalance(emitter, '6')
    await settle()
    expect(await balanceOf(db)).equals('6')
  })

  it('clears after a balance change that is still being written', async function () {
    const db = await openTables()
    const emitter = new EngineEmitter()
    const metadata = await makeMetadata({
      txDatabase: db,
      emitter,
      log: testLog
    })
    const { putRows } = db
    let delay = 20
    db.putRows = async writes => {
      const ms = delay
      delay = 0
      await new Promise(resolve => setTimeout(resolve, ms))
      await putRows(writes)
    }
    emitBalance(emitter, '5')
    // Lets the write of the balance begin:
    await wait(0.005)
    await metadata.clear([])
    await settle()
    expect(metadata.state.balance).equals('0')
    expect(await balanceOf(db)).equals('0')
  })

  it('starts over from zero when the stored row is damaged', async function () {
    const db = await openTables()
    await db.putRows([
      { table: 'meta', rows: [{ id: WALLET_META_KEY, balance: 5678 }] }
    ])
    const { log, lines } = makeRecordingLog()
    const { state } = await makeMetadata({
      txDatabase: db,
      emitter: new EngineEmitter(),
      log
    })
    expect(state.balance).equals('0')
    expect(lines.length).equals(1)
    expect(lines[0].level).equals('error')
    expect(lines[0].text).includes(
      'Metadata: cannot read the wallet: balance is damaged'
    )
    expect(lines[0].text).not.includes('5678')

    // The repaired row reads cleanly:
    const [stored] = await db.getRows([
      { table: 'meta', keys: [WALLET_META_KEY] }
    ])
    expect(stored.rows[0]).deep.include({ balance: '0', addressBalances: {} })
  })

  it('keeps the balance when the row cannot be read', async function () {
    const db = await openTables()
    const emitter = new EngineEmitter()
    await makeMetadata({ txDatabase: db, emitter, log: testLog })
    emitBalance(emitter, '5')
    await settle()

    const { getRows } = db
    db.getRows = async () => {
      throw new Error('EIO')
    }
    let error: unknown
    await balanceOf(db).catch((e: unknown) => (error = e))
    expect(String(error)).includes('EIO')
    db.getRows = getRows
    expect(await balanceOf(db)).equals('5')
  })
})
