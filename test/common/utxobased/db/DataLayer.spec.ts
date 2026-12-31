/* eslint-disable @typescript-eslint/no-unused-expressions */
import * as chai from 'chai'
import { expect } from 'chai'
import chaiAsPromised from 'chai-as-promised'
import { EdgeTxDatabase } from 'edge-core-js/types'

import {
  DataLayer,
  makeDataLayer
} from '../../../../src/common/utxobased/db/DataLayer'
import {
  AddressData,
  TransactionData,
  TransactionDataInput,
  TransactionDataOutput,
  UtxoData
} from '../../../../src/common/utxobased/db/types'
import { ScriptTypeEnum } from '../../../../src/common/utxobased/keymanager/keymanager'
import { unixTime } from '../../../../src/util/unixTime'
import { testLog } from '../../../util/testLog'
import { makeRecordingLog, makeWalletTables } from '../../../utils'

chai.should()
chai.use(chaiAsPromised)

interface Fixtures {
  assertNumAddressesWithPaths: (expectedNum: number) => void
  assertLastUsedByFormatPath: (toBe: number) => Promise<void>
  assertNumTransactions: (expectedNum: number, dataLayer: DataLayer) => void
  assertObjectNotUndefined: <T>(object: T | undefined) => T
  dataLayer: DataLayer
}

/** A DataLayer over its own empty in-memory database. */
const makeFreshDataLayer = async (): Promise<DataLayer> => {
  const walletId = Buffer.alloc(32, 0x11).toString('base64')
  const txDatabase = await makeWalletTables({
    walletId,
    pluginId: 'bitcoin'
  })
  return await makeDataLayer({
    txDatabase,
    log: testLog,
    walletId,
    pluginId: 'bitcoin'
  })
}

const makeFixtures = async (): Promise<Fixtures> => {
  const dataLayer = await makeFreshDataLayer()

  return {
    assertNumAddressesWithPaths: expectedNum => {
      const num = dataLayer.numAddressesByFormatPath({
        format: 'bip44',
        changeIndex: 0
      })
      expect(num).eql(expectedNum)
    },

    assertLastUsedByFormatPath: async toBe => {
      const result = await dataLayer.lastUsedIndexByFormatPath({
        format: 'bip44',
        changeIndex: 0
      })
      expect(result).eql(toBe)
    },

    assertNumTransactions: (
      expectedNum: number,
      dataLayer: DataLayer
    ): void => {
      const num = dataLayer.numTransactions()
      expect(num).eql(expectedNum)
    },

    assertObjectNotUndefined: <T>(object: T | undefined): T => {
      if (object == null)
        throw new Error(`unable to retrieve from the dataLayer`)
      return object
    },

    dataLayer
  }
}

describe('DataLayer address tests', () => {
  it('empty address baselets', async () => {
    const {
      assertNumAddressesWithPaths,
      assertLastUsedByFormatPath,
      dataLayer
    } = await makeFixtures()

    assertNumAddressesWithPaths(0)
    await assertLastUsedByFormatPath(-1)

    expect(await dataLayer.fetchAddress('doesnotexist')).to.be.undefined
    expect(
      await dataLayer.fetchAddress({
        format: 'bip44',
        changeIndex: 0,
        addressIndex: 0
      })
    ).to.be.undefined
  })

  it('insert address to baselets', async () => {
    const {
      assertNumAddressesWithPaths,
      assertLastUsedByFormatPath,
      assertObjectNotUndefined,
      dataLayer
    } = await makeFixtures()

    // Insert an unused address without a path
    const address1: AddressData = {
      scriptPubkey: 'testscriptpubkey1',
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      lastTouched: 0,
      used: false,
      balance: ''
    }
    await dataLayer.saveAddress(address1)
    // Assertions
    assertNumAddressesWithPaths(0)
    await assertLastUsedByFormatPath(-1)
    const addressData1 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address1.scriptPubkey)
    )
    expect(addressData1?.scriptPubkey).to.eqls(address1.scriptPubkey)

    // Insert an unused address with a path
    const address2: AddressData = {
      scriptPubkey: 'testscriptpubkey2',
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      path: { format: 'bip44', changeIndex: 0, addressIndex: 0 },
      lastTouched: 0,
      used: false,
      balance: ''
    }
    await dataLayer.saveAddress(address2)
    // Assertions
    assertNumAddressesWithPaths(1)
    await assertLastUsedByFormatPath(-1)
    const addressData2 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address2.scriptPubkey)
    )
    expect(addressData2?.scriptPubkey).to.eqls(address2.scriptPubkey)

    // Insert a used address with a conflicting path
    const address3: AddressData = {
      scriptPubkey: 'testscriptpubkey3',
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      path: { format: 'bip44', changeIndex: 0, addressIndex: 0 },
      lastTouched: 0,
      used: true,
      balance: ''
    }
    await dataLayer
      .saveAddress(address3)
      .should.be.rejectedWith(
        'Attempted to save address with an existing path, but different script pubkey'
      )
    // Assertions
    assertNumAddressesWithPaths(1)
    const addressData3 = await dataLayer.fetchAddress(address3.scriptPubkey)
    expect(addressData3).to.be.undefined

    // Insert a used address with a path
    const address4: AddressData = {
      scriptPubkey: 'testscriptpubkey3',
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      path: { format: 'bip44', changeIndex: 0, addressIndex: 1 },
      lastTouched: 0,
      used: true,
      balance: ''
    }
    await dataLayer.saveAddress(address4)
    // Assertions
    assertNumAddressesWithPaths(2)
    const addressData4 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address4.scriptPubkey)
    )
    expect(addressData4?.scriptPubkey).to.eqls(address4.scriptPubkey)
    await assertLastUsedByFormatPath(1)

    // check behavior of not found addresses in populated baselets:
    expect(await dataLayer.fetchAddress('doesnotexist')).to.be.undefined
    expect(
      await dataLayer.fetchAddress({
        format: 'bip32',
        changeIndex: 0,
        addressIndex: 0
      })
    ).to.be.undefined
  })

  it('update address in baselets', async () => {
    const {
      assertNumAddressesWithPaths,
      assertLastUsedByFormatPath,
      assertObjectNotUndefined,
      dataLayer
    } = await makeFixtures()

    // Insert an unused address without a path
    let address: AddressData = {
      scriptPubkey: 'testscriptpubkey1',
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      lastTouched: 0,
      used: false,
      balance: ''
    }
    await dataLayer.saveAddress(address)
    // Assertions
    assertNumAddressesWithPaths(0)
    await assertLastUsedByFormatPath(-1)
    const addressData1 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address.scriptPubkey)
    )
    expect(addressData1?.scriptPubkey).to.eqls(address.scriptPubkey)

    // Update the address with a path
    address = {
      ...address,
      path: {
        format: 'bip44',
        changeIndex: 0,
        addressIndex: 0
      }
    }
    await dataLayer.saveAddress(address)
    // Assertions
    assertNumAddressesWithPaths(1)
    await assertLastUsedByFormatPath(-1)
    const addressData2 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address.scriptPubkey)
    )
    expect(addressData2.scriptPubkey).to.eqls(address.scriptPubkey)

    // Update the used flag of an existing address with a path
    address = { ...address, used: true }
    await dataLayer.saveAddress(address)
    // Assertions
    assertNumAddressesWithPaths(1)
    const addressData3 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address.scriptPubkey)
    )
    expect(addressData3.scriptPubkey).to.eqls(address.scriptPubkey)
    await assertLastUsedByFormatPath(0)

    // Update various address fields of an existing address with a path
    address = {
      ...address,
      lastQueriedBlockHeight: 1,
      lastQuery: 1,
      lastTouched: 1,
      balance: '0'
    }
    await dataLayer.saveAddress(address)
    // Assertions
    assertNumAddressesWithPaths(1)
    const addressData4 = assertObjectNotUndefined(
      await dataLayer.fetchAddress(address.scriptPubkey)
    )
    expect(addressData4.scriptPubkey).to.eqls(address.scriptPubkey)
    expect(addressData4.lastQueriedBlockHeight).to.eqls(1)
    expect(addressData4.lastQuery).to.eqls(1)
    expect(addressData4.lastTouched).to.eqls(1)
    expect(addressData4.balance).to.eqls('0')
  })
})

describe('DataLayer utxo tests', () => {
  it('insert utxo to baselets', async () => {
    const { dataLayer } = await makeFixtures()

    // Insert a utxo
    const utxo1: UtxoData = {
      id: 'utxo000001',
      txid: 'transaction1',
      vout: 0,
      value: '',
      scriptPubkey: 'scriptPubkey1',
      script: '',
      scriptType: ScriptTypeEnum.p2pk,
      blockHeight: 0,
      spent: false
    }
    await dataLayer.updateUtxos({ remove: [], save: [utxo1] })
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls([utxo1])
    })
    // Fetch one
    await dataLayer.fetchUtxos({ utxoIds: ['utxo000001'] }).then(utxos => {
      expect(utxos).to.eqls([utxo1])
    })

    // Insert a second utxo
    const utxo2: UtxoData = {
      id: 'utxo000002',
      txid: 'transaction2',
      vout: 0,
      value: '',
      scriptPubkey: 'scriptPubkey2',
      script: '',
      scriptType: ScriptTypeEnum.p2pk,
      blockHeight: 0,
      spent: false
    }
    await dataLayer.updateUtxos({ remove: [], save: [utxo2] })
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls([utxo1, utxo2])
    })
    // Fetch two
    await dataLayer
      .fetchUtxos({ utxoIds: ['utxo000001', 'utxo000002'] })
      .then(utxos => {
        expect(utxos).to.eqls([utxo1, utxo2])
      })

    // Fetch by scriptPubkey
    await dataLayer
      .fetchUtxos({ scriptPubkey: utxo1.scriptPubkey })
      .then(utxos => {
        expect(utxos).to.eqls([utxo1])
      })
    await dataLayer
      .fetchUtxos({ scriptPubkey: utxo2.scriptPubkey })
      .then(utxos => {
        expect(utxos).to.eqls([utxo2])
      })
  })

  it('fetches no utxo for an empty id list', async () => {
    const dataLayer = await makeFreshDataLayer()
    const utxo: UtxoData = {
      id: 'utxo000001',
      txid: 'utxo000001',
      vout: 0,
      value: '1',
      scriptPubkey: 'pubkey',
      script: 'script',
      scriptType: ScriptTypeEnum.p2pkh,
      blockHeight: 0,
      spent: false
    }
    await dataLayer.updateUtxos({ remove: [], save: [utxo] })
    const { scriptPubkey } = utxo
    expect(await dataLayer.fetchUtxos({ utxoIds: [] })).eql([])
    expect(await dataLayer.fetchUtxos({ scriptPubkey, utxoIds: [] })).eql([])
    expect(await dataLayer.fetchUtxos({ scriptPubkey })).eql([utxo])
    expect(await dataLayer.fetchUtxos({})).eql([utxo])
  })

  it('update utxo in baselets', async () => {
    const { dataLayer } = await makeFixtures()

    // Insert a utxo
    const utxoOriginal: UtxoData = {
      id: 'utxo000001',
      txid: 'transaction1',
      vout: 0,
      value: 'aaa111',
      scriptPubkey: 'scriptPubkey1',
      script: '',
      scriptType: ScriptTypeEnum.p2pk,
      blockHeight: 0,
      spent: false
    }
    await dataLayer.updateUtxos({ remove: [], save: [utxoOriginal] })
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls([utxoOriginal])
    })
    // Fetch one
    await dataLayer.fetchUtxos({ utxoIds: ['utxo000001'] }).then(utxos => {
      expect(utxos).to.eqls([utxoOriginal])
    })

    // Insert a second utxo
    const utxoUpdated: UtxoData = {
      id: 'utxo000001',
      txid: 'transaction1',
      vout: 0,
      value: 'bbb222',
      scriptPubkey: 'scriptPubkey2',
      script: '',
      scriptType: ScriptTypeEnum.p2pk,
      blockHeight: 0,
      spent: false
    }
    await dataLayer.updateUtxos({ remove: [], save: [utxoUpdated] })
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls([utxoUpdated])
    })
    // Fetch one
    await dataLayer.fetchUtxos({ utxoIds: ['utxo000001'] }).then(utxos => {
      expect(utxos).to.eqls([utxoUpdated])
    })
  })

  it('remove utxo in baselets', async () => {
    const { dataLayer } = await makeFixtures()

    // Insert a utxo
    const utxo: UtxoData = {
      id: 'utxo000001',
      txid: 'transaction1',
      vout: 0,
      value: 'aaa111',
      scriptPubkey: 'scriptPubkey1',
      script: '',
      scriptType: ScriptTypeEnum.p2pk,
      blockHeight: 0,
      spent: false
    }
    await dataLayer.updateUtxos({ remove: [], save: [utxo] })
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls([utxo])
    })
    // Fetch all
    await dataLayer.fetchUtxos({ utxoIds: ['utxo000001'] }).then(utxos => {
      expect(utxos).to.eqls([utxo])
    })
    // Fetch by scriptPubkey
    await dataLayer
      .fetchUtxos({ scriptPubkey: utxo.scriptPubkey })
      .then(utxos => {
        expect(utxos).to.eqls([utxo])
      })

    // Remove utxo
    await dataLayer.updateUtxos({ remove: ['utxo000001'], save: [] })
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls([])
    })
    // Fetch one
    await dataLayer.fetchUtxos({ utxoIds: ['utxo000001'] }).then(utxos => {
      expect(utxos).to.eqls([undefined])
    })
    // Fetch by scriptPubkey
    await dataLayer
      .fetchUtxos({ scriptPubkey: utxo.scriptPubkey })
      .then(utxos => {
        expect(utxos).to.eqls([])
      })
  })

  it('query all utxos in baselets', async () => {
    const { dataLayer } = await makeFixtures()

    // Insert a utxo
    const utxos: UtxoData[] = [
      {
        id: 'utxo000001',
        txid: 'transaction1',
        vout: 0,
        value: 'aaa111',
        scriptPubkey: 'scriptPubkey1',
        script: '',
        scriptType: ScriptTypeEnum.p2pk,
        blockHeight: 0,
        spent: false
      },
      {
        id: 'utxo000002',
        txid: 'transaction1',
        vout: 0,
        value: 'bbb222',
        scriptPubkey: 'scriptPubkey2',
        script: '',
        scriptType: ScriptTypeEnum.p2pk,
        blockHeight: 0,
        spent: false
      },
      {
        id: 'utxo000003',
        txid: 'transaction1',
        vout: 0,
        value: 'ccc333',
        scriptPubkey: 'scriptPubkey3',
        script: '',
        scriptType: ScriptTypeEnum.p2pk,
        blockHeight: 0,
        spent: false
      },
      {
        id: 'utxo000004',
        txid: 'transaction1',
        vout: 0,
        value: 'ddd444',
        scriptPubkey: 'scriptPubkey4',
        script: '',
        scriptType: ScriptTypeEnum.p2pk,
        blockHeight: 0,
        spent: false
      },
      {
        id: 'utxo000005',
        txid: 'transaction1',
        vout: 0,
        value: 'eee555',
        scriptPubkey: 'scriptPubkey5',
        script: '',
        scriptType: ScriptTypeEnum.p2pk,
        blockHeight: 0,
        spent: false
      }
    ]
    for (const utxo of utxos) {
      await dataLayer.updateUtxos({ remove: [], save: [utxo] })
    }
    // Fetch all
    await dataLayer.fetchUtxos({}).then(utxos => {
      expect(utxos).to.eqls(utxos)
    })

    for (const utxo of utxos) {
      // Fetch by scriptPubkey
      await dataLayer
        .fetchUtxos({ scriptPubkey: utxo.scriptPubkey })
        .then(utxos => {
          expect(utxos).to.eqls([utxo])
        })
    }
  })
})
describe('DataLayer transactions tests', () => {
  function assertNumTransactions(
    expectedNum: number,
    dataLayer: DataLayer
  ): void {
    const num = dataLayer.numTransactions()
    expect(num).eql(expectedNum)
  }

  it('empty transaction baselets', async () => {
    const dataLayer = await makeFreshDataLayer()
    assertNumTransactions(0, dataLayer)
  })

  it('insert a transaction to transaction baselets', async () => {
    const dataLayer = await makeFreshDataLayer()

    const input1: TransactionDataInput = {
      txId: 'random',
      outputIndex: 0,
      scriptPubkey: 'pubkeyin1',
      sequence: 0xfffffffe,
      n: 0,
      amount: '1'
    }
    const output1: TransactionDataOutput = {
      amount: '1',
      n: 0,
      scriptPubkey: 'pubkeyout1'
    }
    const output2: TransactionDataOutput = {
      amount: '1',
      n: 1,
      scriptPubkey: 'pubkeyout2'
    }
    const transaction1: TransactionData = {
      txid: 'transaction1',
      hex: '',
      blockHeight: 1,
      date: unixTime(new Date(10_000).getTime()),
      fees: '1',
      inputs: [input1],
      outputs: [output1, output2],
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }

    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [output1.scriptPubkey]
    })

    assertNumTransactions(1, dataLayer)
    const [tx1] = await dataLayer.fetchTransactions({ txId: transaction1.txid })
    expect(tx1?.ourOuts[0]).to.eqls('0')
    expect(tx1?.ourAmount).to.eqls('1')
    const [txByBlockHeight1] = await dataLayer.fetchTransactions({
      blockHeight: 1
    })
    expect(txByBlockHeight1?.blockHeight).to.eqls(1)

    // insert the same transaction, but with a script pubkey referencing an input
    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [input1.scriptPubkey]
    })

    const [tx2] = await dataLayer.fetchTransactions({ txId: transaction1.txid })
    expect(tx2?.ourOuts[0]).to.eqls('0')
    expect(tx2?.ourIns[0]).to.eqls('0')
    expect(tx2?.ourAmount).to.eqls('0')

    // insert the same transaction, but with a script pubkey referencing another output
    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [output2.scriptPubkey]
    })

    const [tx3] = await dataLayer.fetchTransactions({ txId: transaction1.txid })
    expect(tx3?.ourOuts[1]).to.eqls('1')
    expect(tx3?.ourIns[0]).to.eqls('0')
    expect(tx3?.ourAmount).to.eqls('1')

    const [tx4] = await dataLayer.fetchTransactions({
      options: {
        tokenId: null
      }
    })
    expect(tx4).not.to.be.undefined

    const results = await dataLayer.fetchTransactions({
      options: {
        tokenId: null,
        startDate: new Date(11_000),
        endDate: new Date(15_000)
      }
    })
    expect(results).to.deep.equal([])

    const [tx6] = await dataLayer.fetchTransactions({
      options: {
        tokenId: null,
        startDate: new Date(9_000),
        endDate: new Date(15_000)
      }
    })
    expect(tx6).not.to.be.undefined
  })

  it('insert multiple transactions to baselets', async () => {
    const dataLayer = await makeFreshDataLayer()

    const input1: TransactionDataInput = {
      txId: 'random',
      outputIndex: 0,
      scriptPubkey: 'pubkeyin1',
      sequence: 0xfffffffe,
      n: 0,
      amount: '1'
    }
    const output1: TransactionDataOutput = {
      amount: '1',
      n: 0,
      scriptPubkey: 'pubkeyout1'
    }
    const output2: TransactionDataOutput = {
      amount: '1',
      n: 1,
      scriptPubkey: 'pubkeyout2'
    }
    const transaction1: TransactionData = {
      txid: 'transaction1',
      hex: '',
      blockHeight: 1,
      date: unixTime(new Date(10_000).getTime()),
      fees: '1',
      inputs: [input1],
      outputs: [output1, output2],
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }

    const transaction2: TransactionData = {
      txid: 'transaction2',
      hex: '',
      blockHeight: 1,
      date: unixTime(new Date(20_000).getTime()),
      fees: '1',
      inputs: [input1],
      outputs: [output1, output2],
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }

    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [output1.scriptPubkey]
    })
    await dataLayer.saveTransaction({
      tx: transaction2,
      scriptPubkeys: [output2.scriptPubkey]
    })

    assertNumTransactions(2, dataLayer)
    const [tx1] = await dataLayer.fetchTransactions({ txId: transaction1.txid })
    expect(tx1?.ourOuts[0]).to.eqls('0')
    expect(tx1?.ourAmount).to.eqls('1')
    const txsByBlockHeight = await dataLayer.fetchTransactions({
      blockHeight: 1
    })
    expect(txsByBlockHeight[0]?.blockHeight).to.eqls(1)
    expect(txsByBlockHeight[1]?.blockHeight).to.eqls(1)

    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [input1.scriptPubkey]
    })

    const [tx2] = await dataLayer.fetchTransactions({ txId: transaction1.txid })
    expect(tx2?.ourOuts[0]).to.eqls('0')
    expect(tx2?.ourIns[0]).to.eqls('0')
    expect(tx2?.ourAmount).to.eqls('0')

    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [output2.scriptPubkey]
    })

    const [tx3] = await dataLayer.fetchTransactions({ txId: transaction1.txid })
    expect(tx3?.ourOuts[1]).to.eqls('1')
    expect(tx3?.ourIns[0]).to.eqls('0')
    expect(tx3?.ourAmount).to.eqls('1')

    const [tx4] = await dataLayer.fetchTransactions({
      options: {
        tokenId: null
      }
    })
    expect(tx4).not.to.be.undefined

    const [tx5] = await dataLayer.fetchTransactions({
      options: {
        tokenId: null,
        startDate: new Date(11_000),
        endDate: new Date(20_000)
      }
    })
    expect(tx5).not.to.be.undefined

    const tx6 = await dataLayer.fetchTransactions({
      options: {
        tokenId: null,
        startDate: new Date(9_000),
        endDate: new Date(21_000)
      }
    })
    expect(tx6.length).to.eqls(2)
  })

  it('update transaction blockheight in transaction baselets', async () => {
    const dataLayer = await makeFreshDataLayer()

    const input1: TransactionDataInput = {
      txId: 'random',
      outputIndex: 0,
      scriptPubkey: 'pubkeyin1',
      sequence: 0xfffffffe,
      n: 0,
      amount: '1'
    }
    const output1: TransactionDataOutput = {
      amount: '1',
      n: 0,
      scriptPubkey: 'pubkeyout1'
    }
    const output2: TransactionDataOutput = {
      amount: '1',
      n: 1,
      scriptPubkey: 'pubkeyout2'
    }
    const transaction1: TransactionData = {
      txid: 'transaction1',
      hex: '',
      blockHeight: 1,
      date: unixTime(new Date(10_000).getTime()),
      fees: '1',
      inputs: [input1],
      outputs: [output1, output2],
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }

    const transaction2: TransactionData = {
      txid: 'transaction2',
      hex: '',
      blockHeight: 1,
      date: unixTime(new Date(20_000).getTime()),
      fees: '1',
      inputs: [input1],
      outputs: [output1, output2],
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }

    const transaction2updated: TransactionData = {
      txid: 'transaction2',
      hex: '',
      blockHeight: 10,
      date: unixTime(new Date(20_000).getTime()),
      fees: '1',
      inputs: [input1],
      outputs: [output1, output2],
      ourIns: [],
      ourOuts: [],
      ourAmount: '0'
    }

    await dataLayer.saveTransaction({
      tx: transaction1,
      scriptPubkeys: [output1.scriptPubkey]
    })
    await dataLayer.saveTransaction({
      tx: transaction2,
      scriptPubkeys: [output2.scriptPubkey]
    })

    const txsByBlockHeight = await dataLayer.fetchTransactions({
      blockHeight: 1
    })
    expect(txsByBlockHeight.length).to.be.eqls(2)
    expect(txsByBlockHeight[0]?.blockHeight).to.eqls(1)
    expect(txsByBlockHeight[1]?.blockHeight).to.eqls(1)

    await dataLayer.saveTransaction({ tx: transaction2updated })

    // should return for a single block height
    const txsByBlockHeight1 = await dataLayer.fetchTransactions({
      blockHeight: 1
    })
    expect(txsByBlockHeight1.length).to.be.eqls(1)
    expect(txsByBlockHeight1[0]?.blockHeight).to.eqls(1)

    // should return between (including) a range of block heights
    const txsByBlockHeight2 = await dataLayer.fetchTransactions({
      blockHeight: 1,
      blockHeightMax: 10
    })
    expect(txsByBlockHeight2.length).to.be.equals(2)

    // should return by a range of block heights from 0 to 10
    const txsByBlockHeight3 = await dataLayer.fetchTransactions({
      blockHeightMax: 10
    })
    expect(txsByBlockHeight3.length).to.be.equals(2)
    expect(txsByBlockHeight3[0]?.blockHeight).to.be.equals(10)
  })
})

describe('DataLayer atomic writes', () => {
  const input1: TransactionDataInput = {
    txId: 'random',
    outputIndex: 0,
    scriptPubkey: 'pubkeyin1',
    sequence: 0xfffffffe,
    n: 0,
    amount: '1'
  }
  const output1: TransactionDataOutput = {
    amount: '1',
    n: 0,
    scriptPubkey: 'pubkeyout1'
  }
  const makeTx = (txid: string): TransactionData => ({
    txid,
    hex: '',
    blockHeight: 1,
    date: unixTime(new Date(10_000).getTime()),
    fees: '1',
    inputs: [input1],
    outputs: [output1],
    ourIns: [],
    ourOuts: [],
    ourAmount: '0'
  })
  const makeUtxo = (id: string): UtxoData => ({
    id,
    txid: 'tx1',
    vout: 0,
    value: '1',
    scriptPubkey: 'pubkeyout1',
    script: '',
    scriptType: ScriptTypeEnum.p2pkh,
    blockHeight: 1,
    spent: false
  })

  it('saves a transaction and its coins together', async () => {
    const dataLayer = await makeFreshDataLayer()

    await dataLayer.saveTransactionWithUtxos({
      tx: makeTx('tx1'),
      utxos: [makeUtxo('tx1_0')]
    })

    const [tx] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(tx?.txid).eql('tx1')
    expect((await dataLayer.fetchUtxos({})).length).eql(1)
  })

  it('saves neither when the write fails', async () => {
    const dataLayer = await makeFreshDataLayer()

    // A UTXO with no key cannot be written, and the transaction beside it
    // must not survive: that window is where a send loses its own change.
    let failed = false
    try {
      await dataLayer.saveTransactionWithUtxos({
        tx: makeTx('tx1'),
        utxos: [{ ...makeUtxo('tx1_0'), id: undefined } as any]
      })
    } catch (error) {
      failed = true
    }
    expect(failed).eql(true)

    const [tx] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(tx).eql(undefined)
    expect((await dataLayer.fetchUtxos({})).length).eql(0)
  })

  it('removes and writes UTXOs together', async () => {
    const dataLayer = await makeFreshDataLayer()
    await dataLayer.updateUtxos({ remove: [], save: [makeUtxo('old')] })

    await dataLayer.updateUtxos({
      remove: ['old'],
      save: [makeUtxo('new')]
    })

    const ids = (await dataLayer.fetchUtxos({})).map(utxo => utxo?.id)
    expect(ids).eql(['new'])
  })

  it('keeps the old UTXOs when the write fails', async () => {
    const dataLayer = await makeFreshDataLayer()
    await dataLayer.updateUtxos({ remove: [], save: [makeUtxo('old')] })

    let failed = false
    try {
      await dataLayer.updateUtxos({
        remove: ['old'],
        save: [{ ...makeUtxo('new'), id: undefined } as any]
      })
    } catch (error) {
      failed = true
    }
    expect(failed).eql(true)

    const ids = (await dataLayer.fetchUtxos({})).map(utxo => utxo?.id)
    expect(ids).eql(['old'])
  })

  describe('when a send is dropped', () => {
    const makeStored = async (): Promise<{
      dataLayer: DataLayer
      txDatabase: EdgeTxDatabase
    }> => {
      const walletId = Buffer.alloc(32, 0x11).toString('base64')
      const opts = { walletId, pluginId: 'bitcoin' }
      const txDatabase = await makeWalletTables(opts)
      const dataLayer = await makeDataLayer({
        ...opts,
        txDatabase,
        log: testLog
      })
      for (const txid of ['dropped', 'gone']) {
        await dataLayer.saveTransaction({
          // Such as Dash's InstantSend lock, which the core trusts over a
          // height:
          tx: { ...makeTx(txid), blockHeight: 0, confirmations: 'confirmed' }
        })
      }
      return { dataLayer, txDatabase }
    }

    it('clears its height and its status', async () => {
      const { dataLayer, txDatabase } = await makeStored()
      await dataLayer.updateUtxos({
        droppedTxids: ['dropped'],
        remove: [],
        save: []
      })
      const [saved] = await dataLayer.fetchTransactions({ txId: 'dropped' })
      expect(saved?.blockHeight).eql(-1)
      expect(saved?.confirmations).eql(undefined)
      const [edgeTx] = await txDatabase.getTxs({ txids: ['dropped'] })
      expect(edgeTx.confirmations).not.eql('confirmed')
      const [other] = await dataLayer.fetchTransactions({ txId: 'gone' })
      expect(other?.blockHeight).eql(0)
    })

    it('saves the replacement in the same write', async () => {
      const { dataLayer, txDatabase } = await makeStored()
      const { batchWrite } = txDatabase
      const save = async (): Promise<unknown> =>
        await dataLayer.saveTransactionWithUtxos({
          droppedTxids: ['dropped'],
          tx: makeTx('replacement'),
          utxos: []
        })
      txDatabase.batchWrite = async () => {
        throw new Error('disk full')
      }
      expect(await save().catch(String)).eql('Error: disk full')
      const [before] = await dataLayer.fetchTransactions({ txId: 'dropped' })
      expect(before?.blockHeight).eql(0)

      txDatabase.batchWrite = batchWrite
      await save()
      const [after] = await dataLayer.fetchTransactions({ txId: 'dropped' })
      expect(after?.blockHeight).eql(-1)
    })

    it('saves the rest when a resync deletes it first', async () => {
      const { dataLayer, txDatabase } = await makeStored()
      const { batchWrite } = txDatabase
      txDatabase.batchWrite = async ops => {
        txDatabase.batchWrite = batchWrite
        // The core does this before it tells the engine:
        await txDatabase.runSql`
          DELETE FROM ${txDatabase.tx_chain} WHERE txid = ${'gone'}`
        await batchWrite(ops)
      }
      await dataLayer.saveTransactionWithUtxos({
        droppedTxids: ['dropped', 'gone'],
        tx: makeTx('replacement'),
        utxos: []
      })
      const heights: Array<number | undefined> = []
      for (const txId of ['replacement', 'dropped', 'gone']) {
        const [tx] = await dataLayer.fetchTransactions({ txId })
        heights.push(tx?.blockHeight)
      }
      expect(heights).eql([makeTx('replacement').blockHeight, -1, undefined])
    })

    for (const isLate of [false, true]) {
      const title = isLate ? 'during' : 'before'
      it(`keeps what is ours when a resync deletes a row ${title} its save`, async () => {
        const { dataLayer, txDatabase } = await makeStored()
        const tx: TransactionData = {
          ...makeTx('confirmed'),
          blockHeight: 0,
          inputs: [],
          outputs: [{ n: 0, scriptPubkey: 'ours', amount: '5' }]
        }
        const memos = [{ type: 'text' as const, value: 'rent' }]
        await dataLayer.saveTransaction({
          tx,
          known: { memos },
          scriptPubkeys: ['ours']
        })
        const [storedTx] = await dataLayer.fetchTransactions({
          txId: 'confirmed'
        })
        const deleteRow = async (): Promise<void> => {
          await txDatabase.runSql`
            DELETE FROM ${txDatabase.tx_chain} WHERE txid = ${'confirmed'}`
        }
        const { batchWrite } = txDatabase
        if (isLate) {
          txDatabase.batchWrite = async ops => {
            txDatabase.batchWrite = batchWrite
            await deleteRow()
            await batchWrite(ops)
          }
        } else {
          await deleteRow()
        }

        // A server's report does not say what is ours:
        await dataLayer.saveTransactionWithUtxos({
          storedTx: isLate ? undefined : storedTx,
          tx: { ...tx, blockHeight: 7, ourIns: [], ourOuts: [] },
          utxos: []
        })
        const [saved] = await dataLayer.fetchTransactions({ txId: 'confirmed' })
        expect(saved?.blockHeight).eql(7)
        expect(saved?.ourAmount).eql('5')
        expect(saved?.ourOuts).eql(['0'])
        expect(saved?.memos?.map(memo => memo.value)).eql(['rent'])
      })
    }
  })

  it('updates the balance in the write that changes the coins', async () => {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const opts = { walletId, pluginId: 'bitcoin' }
    const txDatabase = await makeWalletTables(opts)
    const dataLayer = await makeDataLayer({ ...opts, txDatabase, log: testLog })
    await dataLayer.saveAddress({
      scriptPubkey: 'script',
      used: false,
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      lastTouched: 0
    })
    const coin = (id: string, value: string, spent = false): UtxoData => ({
      ...makeUtxo(id),
      scriptPubkey: 'script',
      spent,
      value
    })
    let writes = 0
    const { batchWrite } = txDatabase
    txDatabase.batchWrite = async ops => {
      ++writes
      await batchWrite(ops)
    }
    const added = await dataLayer.updateUtxos({
      remove: [],
      save: [coin('a', '5'), coin('b', '7'), coin('c', '9', true)]
    })
    expect(added).eql([{ scriptPubkey: 'script', balance: '12' }])
    const removed = await dataLayer.updateUtxos({ remove: ['a'], save: [] })
    expect(removed).eql([{ scriptPubkey: 'script', balance: '7' }])
    expect(writes).eql(2)
    const address = await dataLayer.fetchAddress('script')
    expect(address?.balance).eql('7')
    // Nothing to tell when nothing changes:
    expect(await dataLayer.updateUtxos({ remove: ['c'], save: [] })).eql([])
  })

  it('keeps what a send knew when the network reports it', async () => {
    const txDatabase = await makeWalletTables({
      walletId: Buffer.alloc(32, 0x11).toString('base64'),
      pluginId: 'bitcoin'
    })
    const dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId: Buffer.alloc(32, 0x11).toString('base64'),
      pluginId: 'bitcoin'
    })
    const known = {
      feeRateUsed: { satPerVByte: 5 },
      memos: [{ type: 'text' as const, value: 'rent' }],
      ourReceiveAddresses: ['address1']
    }
    await dataLayer.saveTransaction({ tx: makeTx('tx1'), known })
    await dataLayer.saveTransaction({
      tx: { ...makeTx('tx1'), blockHeight: 7 }
    })

    const [saved] = await txDatabase.getTxs({ txids: ['tx1'] })
    expect(saved.blockHeight).eql(7)
    expect(saved.ourReceiveAddresses).eql(known.ourReceiveAddresses)
    expect(saved.memos.map(memo => memo.value)).eql(['rent'])
    expect(saved.feeRateUsed).eql(known.feeRateUsed)
  })

  it('keeps a stored send whose metadata the core cannot read', async () => {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const txDatabase = await makeWalletTables({ walletId, pluginId: 'bitcoin' })
    const { getTxs } = txDatabase
    const dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId,
      pluginId: 'bitcoin'
    })
    const tx = (): TransactionData => ({
      ...makeTx('tx1'),
      blockHeight: 0,
      inputs: [{ ...input1, amount: '1000' }],
      outputs: [{ ...output1, amount: '400' }]
    })
    await dataLayer.saveTransaction({
      tx: tx(),
      scriptPubkeys: ['pubkeyin1', 'pubkeyout1'],
      known: { memos: [{ type: 'text' as const, value: 'rent' }] }
    })

    // Nothing here may depend on the core's own queries:
    txDatabase.getTxs = async () => []
    const [fetched] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(fetched?.ourAmount).eql('-600')

    await dataLayer.saveTransaction({
      tx: { ...tx(), blockHeight: 7 },
      scriptPubkeys: ['pubkeyout1']
    })
    expect(dataLayer.numTransactions()).eql(1)

    txDatabase.getTxs = getTxs
    const [saved] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(saved?.blockHeight).eql(7)
    expect(saved?.ourAmount).eql('-600')
    expect(saved?.ourIns).eql(['0'])
    expect(saved?.memos?.map(memo => memo.value)).eql(['rent'])
    const [edgeTx] = await txDatabase.getTxs({ txids: ['tx1'] })
    expect(edgeTx.isSend).eql(true)
    expect(edgeTx.nativeAmounts.get(null)).eql('-600')
  })

  it('replaces a stored transaction that cannot be read', async () => {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const txDatabase = await makeWalletTables({ walletId, pluginId: 'bitcoin' })
    const { runSql } = txDatabase
    const errors: unknown[] = []
    const dataLayer = await makeDataLayer({
      txDatabase,
      log: Object.assign(() => {}, testLog, {
        error: (...args: unknown[]) => errors.push(args)
      }),
      walletId,
      pluginId: 'bitcoin'
    })
    const tx = (blockHeight: number): TransactionData => ({
      ...makeTx('tx1'),
      blockHeight,
      inputs: [{ ...input1, amount: '1000' }],
      outputs: [{ ...output1, amount: '400' }]
    })
    const scriptPubkeys = ['pubkeyin1', 'pubkeyout1']
    await dataLayer.saveTransaction({ tx: tx(0), scriptPubkeys })

    txDatabase.runSql = async () =>
      [{ txid: 'tx1', doc: '{"txid":"tx1"}' }] as any[]
    const [unread] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(unread).eql(undefined)
    expect(errors).eql([
      ['DataLayer: cannot read stored transaction tx1: blockHeight is damaged']
    ])
    await dataLayer.saveTransaction({ tx: tx(7), scriptPubkeys })

    txDatabase.runSql = runSql
    const [saved] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(saved?.blockHeight).eql(7)
    expect(saved?.ourAmount).eql('-600')
  })

  it("keeps the chain's date when the metadata has an earlier one", async () => {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const txDatabase = await makeWalletTables({ walletId, pluginId: 'bitcoin' })
    const { getTxs } = txDatabase
    const dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId,
      pluginId: 'bitcoin'
    })
    await dataLayer.saveTransaction({ tx: makeTx('tx1') })

    // The core's queries answer with the earlier of the two dates:
    txDatabase.getTxs = async query =>
      (await getTxs(query)).map(tx => ({
        ...tx,
        date: new Date(4000).toISOString()
      }))
    const [fetched] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(fetched?.date).eql(10)
    await dataLayer.saveTransaction({
      tx: { ...makeTx('tx1'), blockHeight: 7 }
    })

    const [saved] = await getTxs({ txids: ['tx1'] })
    expect(saved.blockHeight).eql(7)
    expect(saved.date).eql(new Date(10_000).toISOString())
  })

  it('leaves out and logs a transaction with no detail row', async () => {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const txDatabase = await makeWalletTables({ walletId, pluginId: 'bitcoin' })
    const { log, lines } = makeRecordingLog()
    const dataLayer = await makeDataLayer({
      txDatabase,
      log,
      walletId,
      pluginId: 'bitcoin'
    })
    await dataLayer.saveTransaction({ tx: makeTx('tx1') })
    await dataLayer.saveTransaction({ tx: makeTx('tx2') })
    await txDatabase.removeRows([{ table: 'txDetail', keys: ['tx1'] }])

    const txs = await dataLayer.fetchTransactions({ blockHeight: 1 })
    expect(txs.map(tx => tx?.txid)).eql(['tx2'])
    expect(lines.length).eql(1)
    expect(lines[0].level).eql('warn')
    expect(lines[0].text).includes('tx1')

    // The next report restores the detail:
    await dataLayer.saveTransaction({ tx: makeTx('tx1') })
    const [restored] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(restored?.txid).eql('tx1')
  })

  it('dumps the chain data without what the user wrote', async () => {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const txDatabase = await makeWalletTables({ walletId, pluginId: 'bitcoin' })
    const dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId,
      pluginId: 'bitcoin'
    })
    await dataLayer.saveTransaction({
      tx: { ...makeTx('tx1'), fees: '321', ourAmount: '654' },
      known: { memos: [{ type: 'text' as const, value: 'my secret note' }] }
    })
    const text = JSON.stringify(await dataLayer.dumpData())
    expect(text).includes('tx1')
    expect(text).includes('321')
    expect(text).includes('654')
    expect(text).not.includes('my secret note')
  })

  it('keeps what two saves of one transaction each found', async () => {
    const dataLayer = await makeFreshDataLayer()
    const tx = {
      ...makeTx('tx1'),
      outputs: [output1, { amount: '2', n: 1, scriptPubkey: 'pubkeyout2' }]
    }

    // Two addresses in the same transaction, each found by its own query:
    await Promise.all([
      dataLayer.saveTransaction({ tx, scriptPubkeys: ['pubkeyout1'] }),
      dataLayer.saveTransaction({ tx, scriptPubkeys: ['pubkeyout2'] })
    ])

    const [saved] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    expect(saved?.ourOuts).eql(['0', '1'])
    expect(saved?.ourAmount).eql('3')
    expect(dataLayer.numTransactions()).eql(1)
  })

  it('completes an address stored without its path', async () => {
    const dataLayer = await makeFreshDataLayer()
    const address: AddressData = {
      scriptPubkey: 'pubkey1',
      used: true,
      lastQueriedBlockHeight: 7,
      lastQuery: 0,
      lastTouched: 0
    }
    const path = {
      format: 'bip49' as const,
      changeIndex: 0,
      addressIndex: 3
    }
    await dataLayer.saveAddress(address)
    await dataLayer.saveAddress({
      ...address,
      lastQueriedBlockHeight: 0,
      path,
      redeemScript: 'redeem',
      used: false
    })
    expect(await dataLayer.fetchAddress(path)).eql({
      ...address,
      path,
      redeemScript: 'redeem'
    })
  })

  it('keeps what two saves of one address each found', async () => {
    const dataLayer = await makeFreshDataLayer()
    const address: AddressData = {
      scriptPubkey: 'pubkey1',
      used: false,
      lastQueriedBlockHeight: 0,
      lastQuery: 0,
      lastTouched: 0,
      balance: '0'
    }
    await dataLayer.saveAddress(address)
    await Promise.all([
      dataLayer.saveAddress({ ...address, used: true, balance: undefined }),
      dataLayer.saveAddress({ ...address, balance: '5' })
    ])

    const saved = await dataLayer.fetchAddress('pubkey1')
    expect(saved?.used).eql(true)
    expect(saved?.balance).eql('5')
  })

  it('saves a transaction with a date the database cannot read', async () => {
    const dataLayer = await makeFreshDataLayer()
    const last = Date.parse('9999-12-31T23:59:59Z') / 1000
    const first = Date.parse('0000-01-01T00:00:00Z') / 1000
    const cases: Array<[number, number]> = [
      [last, last],
      [last + 1, last],
      [1e20, last],
      [first - 1, first],
      [NaN, 0]
    ]
    for (const [date, saved] of cases) {
      const txid = `tx${date}`
      await dataLayer.saveTransaction({ tx: { ...makeTx(txid), date } })
      const [tx] = await dataLayer.fetchTransactions({ txId: txid })
      expect(tx?.date, txid).eql(saved)
    }
  })

  it('returns every transaction of a long history', async function () {
    this.timeout(20000)
    const dataLayer = await makeFreshDataLayer()
    const count = 620
    for (let i = 0; i < count; ++i) {
      await dataLayer.saveTransaction({ tx: makeTx(`tx${i}`) })
    }

    const byHeight = await dataLayer.fetchTransactions({ blockHeight: 1 })
    expect(new Set(byHeight.map(tx => tx?.txid)).size).eql(count)
    const byOptions = await dataLayer.fetchTransactions({
      options: { tokenId: null }
    })
    expect(new Set(byOptions.map(tx => tx?.txid)).size).eql(count)
    const fromIndex = await dataLayer.fetchTransactions({
      options: { tokenId: null, startIndex: 10 }
    })
    expect(new Set(fromIndex.map(tx => tx?.txid)).size).eql(count - 10)
    const page = await dataLayer.fetchTransactions({
      options: { tokenId: null, startIndex: 10, startEntries: 5 }
    })
    expect(page.length).eql(5)
  })
})

describe('DataLayer confirmations', () => {
  const makeTx = (
    blockHeight: number,
    confirmations?: TransactionData['confirmations']
  ): TransactionData => ({
    txid: 'tx1',
    hex: '',
    blockHeight,
    confirmations,
    date: 10,
    fees: '1',
    inputs: [],
    outputs: [],
    ourIns: [],
    ourOuts: [],
    ourAmount: '0'
  })
  const save = async (
    dataLayer: DataLayer,
    tx: TransactionData
  ): Promise<TransactionData['confirmations']> => {
    await dataLayer.saveTransaction({ tx })
    const [saved] = await dataLayer.fetchTransactions({ txId: 'tx1' })
    return saved?.confirmations
  }

  it('keeps an InstantSend lock on an unmined transaction', async () => {
    const dataLayer = await makeFreshDataLayer()
    expect(await save(dataLayer, makeTx(0))).eql(undefined)
    expect(await save(dataLayer, makeTx(0, 'confirmed'))).eql('confirmed')
    // An address query that carries no answer does not take it back:
    expect(await save(dataLayer, makeTx(0))).eql('confirmed')
  })

  it('takes the latest answer', async () => {
    const dataLayer = await makeFreshDataLayer()
    await save(dataLayer, makeTx(0, 'confirmed'))
    expect(await save(dataLayer, makeTx(0, 'dropped'))).eql('dropped')
  })

  it('forgets the answer when the height moves', async () => {
    const dataLayer = await makeFreshDataLayer()
    await save(dataLayer, makeTx(0, 'confirmed'))
    // An RBF replacement marks the old transaction with a height of -1:
    expect(await save(dataLayer, makeTx(-1))).eql(undefined)
  })
})

describe('DataLayer address counts', () => {
  const walletId = Buffer.alloc(32, 0x12).toString('base64')
  const path = { format: 'bip44' as const, changeIndex: 0 as const }
  const makeAddress = (addressIndex: number): AddressData => ({
    scriptPubkey: `pubkey${addressIndex}`,
    used: false,
    lastQueriedBlockHeight: 0,
    lastQuery: 0,
    lastTouched: 0,
    balance: '0',
    path: { ...path, addressIndex }
  })
  const openDatabase = async (): Promise<EdgeTxDatabase> =>
    await makeWalletTables({ walletId, pluginId: 'bitcoin' })

  it('counts past the highest index, over a gap', async () => {
    const txDatabase = await openDatabase()
    const args = { txDatabase, log: testLog, walletId, pluginId: 'bitcoin' }
    const dataLayer = await makeDataLayer(args)
    for (const index of [0, 1, 3])
      await dataLayer.saveAddress(makeAddress(index))
    expect(dataLayer.numAddressesByFormatPath(path)).eql(4)

    // The next launch reads the same count from the rows:
    const reopened = await makeDataLayer(args)
    expect(reopened.numAddressesByFormatPath(path)).eql(4)

    // Filling the gap does not move the count past the last address:
    await reopened.saveAddress(makeAddress(2))
    expect(reopened.numAddressesByFormatPath(path)).eql(4)
  })

  it('does not count an address that was not stored', async () => {
    const txDatabase = await openDatabase()
    const dataLayer = await makeDataLayer({
      txDatabase,
      log: testLog,
      walletId,
      pluginId: 'bitcoin'
    })
    const { putRows } = txDatabase
    txDatabase.putRows = async () => {
      throw new Error('disk full')
    }
    let message = ''
    await dataLayer.saveAddress(makeAddress(0)).catch((error: unknown) => {
      message = String(error)
    })
    expect(message).eql('Error: disk full')
    expect(dataLayer.numAddressesByFormatPath(path)).eql(0)

    // The failure does not hold the lock, and the retry counts once:
    txDatabase.putRows = putRows
    await dataLayer.saveAddress(makeAddress(0))
    expect(dataLayer.numAddressesByFormatPath(path)).eql(1)
  })
})
