import { expect } from 'chai'
import {
  addEdgeCorePlugins,
  EdgeAccount,
  EdgeContext,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFakeContextOptions,
  EdgeFakeWorld,
  EdgeFetchFunction,
  lockEdgeCorePlugins,
  makeFakeEdgeWorld
} from 'edge-core-js'
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'

import { makeCurrencyPlugin } from '../../../../src/common/plugin/CurrencyPlugin'
import { info as bitcoinInfo } from '../../../../src/common/utxobased/info/bitcoin'
import {
  accountInfo,
  FakeBlockbook,
  makeFakeBlockbook,
  NO_ANSWER
} from '../../../util/fakeBlockbook'
import { installNetworkGuard } from '../../../util/fakeNetworkGuard'

const PIN = '1234'

// The seed and first two addresses of the BIP 84 test vectors:
const SEED =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const FIRST_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const FIRST_SCRIPT = '0014c0cebcd6c3d3ca8c75dc5ec62ebe55330ef910e2'
const SECOND_ADDRESS = 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g'

// The address of the BIP 173 test vectors, which is not in the wallet:
const OTHER_ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const OTHER_SCRIPT = '0014751e76e8199196d454941c45d1b3a323f1433bd6'

const RECEIVE_TXID = '11'.repeat(32)
const SEND_TXID = '22'.repeat(32)
const TXIDS = [RECEIVE_TXID, SEND_TXID]

/** 100,000 comes in. Then 30,000 goes out for a fee of 1,000. */
const HISTORY = [
  {
    txid: RECEIVE_TXID,
    hex: '',
    blockHeight: 799000,
    confirmations: 1001,
    blockTime: 1700000000,
    fees: '500',
    vin: [
      {
        addresses: [OTHER_ADDRESS],
        n: 0,
        txid: '33'.repeat(32),
        value: '100500',
        vout: 0
      }
    ],
    vout: [
      { n: 0, value: '100000', addresses: [FIRST_ADDRESS], hex: FIRST_SCRIPT }
    ]
  },
  {
    txid: SEND_TXID,
    hex: '',
    blockHeight: 799500,
    confirmations: 501,
    blockTime: 1700300000,
    fees: '1000',
    vin: [
      {
        addresses: [FIRST_ADDRESS],
        n: 0,
        txid: RECEIVE_TXID,
        value: '100000',
        vout: 0
      }
    ],
    vout: [
      { n: 0, value: '30000', addresses: [OTHER_ADDRESS], hex: OTHER_SCRIPT },
      { n: 1, value: '69000', addresses: [FIRST_ADDRESS], hex: FIRST_SCRIPT }
    ]
  }
]
const COINS = [
  {
    txid: SEND_TXID,
    vout: 1,
    value: '69000',
    height: 799500,
    confirmations: 501
  }
]
const BALANCE = '69000'

/**
 * The real Bitcoin engine in a real core account, so its rows go through the
 * core's database and come back through the wallet API. The other engine specs
 * cover the same rows with no core, and `migrateBaselets` covers the imports.
 */
describe('a UTXO engine in a core account', function () {
  this.timeout(30000)

  let blockbook: FakeBlockbook
  let guard: ReturnType<typeof installNetworkGuard>
  let infoServer: Server
  let isHeld = false
  let world: EdgeFakeWorld

  before(async function () {
    guard = installNetworkGuard()
    blockbook = await makeFakeBlockbook()
    blockbook.answer = ({ method, params }) => {
      if (isHeld) return NO_ANSWER
      if (params?.descriptor !== FIRST_ADDRESS) return undefined
      if (method === 'getAccountInfo')
        return accountInfo(FIRST_ADDRESS, HISTORY)
      if (method === 'getAccountUtxo') return COINS
    }

    // The core asks its info server for settings, and works without them:
    infoServer = createServer((request, response) => {
      response.statusCode = 404
      response.end()
    })
    await new Promise<void>(resolve =>
      infoServer.listen(0, '127.0.0.1', () => resolve())
    )

    // Fee estimates have built-in defaults, so none are served:
    const noFetch: EdgeFetchFunction = async () => {
      throw new Error('This test serves no web requests')
    }
    addEdgeCorePlugins({
      bitcoin: (opts: EdgeCorePluginOptions) =>
        makeCurrencyPlugin(
          {
            ...opts,
            io: { ...opts.io, fetch: noFetch, fetchCors: noFetch }
          },
          bitcoinInfo
        )
    })
    lockEdgeCorePlugins()
  })

  after(async function () {
    await blockbook.close()
    await new Promise<void>(resolve => infoServer.close(() => resolve()))
    guard.restore()
  })

  beforeEach(async function () {
    isHeld = false
    blockbook.requests.length = 0
    world = await makeFakeEdgeWorld([], { onLog() {} })
  })

  afterEach(async function () {
    await world.close()
    expect(guard.refused).to.deep.equal([])
  })

  /** Makes a context on the one device, as each run of the app does. */
  async function makeContext(): Promise<EdgeContext> {
    const { port } = infoServer.address() as AddressInfo
    // The fake world passes `infoServer` through, though its type omits it:
    const opts: EdgeFakeContextOptions & { infoServer: string } = {
      apiKey: '',
      appId: '',
      device: 'phone',
      infoServer: `http://127.0.0.1:${port}`,
      plugins: { bitcoin: true }
    }
    return await world.makeEdgeContext(opts)
  }

  /** Makes an account whose Bitcoin wallets only use the fake server. */
  async function createAccount(): Promise<EdgeAccount> {
    const context = await makeContext()
    const account = await context.createAccount({ pin: PIN })
    await account.currencyConfig.bitcoin.changeUserSettings({
      blockbookServers: [blockbook.uri],
      enableCustomServers: true
    })
    return account
  }

  async function createWallet(
    account: EdgeAccount
  ): Promise<EdgeCurrencyWallet> {
    return await account.createCurrencyWallet('wallet:bitcoin', {
      importText: SEED,
      // This format has the BIP 84 addresses too:
      keyOptions: { format: 'bip49' }
    })
  }

  interface WalletState {
    address: string | undefined
    balance: string | undefined
    txs: string[]
  }

  async function readWallet(wallet: EdgeCurrencyWallet): Promise<WalletState> {
    const addresses = await wallet.getAddresses({ tokenId: null })
    const txs = await wallet.getTransactions({ tokenId: null })
    return {
      address: addresses.find(row => row.addressType === 'segwitAddress')
        ?.publicAddress,
      balance: wallet.balanceMap.get(null),
      txs: txs
        .map(tx => `${tx.txid} ${tx.nativeAmount}`)
        .sort((a, b) => a.localeCompare(b))
    }
  }

  /** What the history above adds up to. The first address has been used. */
  const SYNCED: WalletState = {
    address: SECOND_ADDRESS,
    balance: BALANCE,
    txs: [`${RECEIVE_TXID} 100000`, `${SEND_TXID} -31000`]
  }

  async function waitForSync(wallet: EdgeCurrencyWallet): Promise<void> {
    let seen = await readWallet(wallet)
    for (let i = 0; i < 500; ++i) {
      if (JSON.stringify(seen) === JSON.stringify(SYNCED)) return
      await new Promise(resolve => setTimeout(resolve, 20))
      seen = await readWallet(wallet)
    }
    expect(seen).to.deep.equal(SYNCED)
  }

  async function readNotes(
    wallet: EdgeCurrencyWallet
  ): Promise<Array<string | undefined>> {
    const txs = await wallet.getTransactions({ tokenId: null })
    return TXIDS.map(txid => txs.find(tx => tx.txid === txid)?.metadata?.notes)
  }

  it('answers from the database after a new login', async function () {
    const account = await createAccount()
    const { rootLoginId } = account
    const wallet = await createWallet(account)
    await waitForSync(wallet)
    await account.logout()

    // The next run of the app gets no answer from the server at all:
    isHeld = true
    const context = await makeContext()
    const next = await context.loginWithPIN(rootLoginId, PIN, {
      useLoginId: true
    })
    const nextWallet = await next.waitForCurrencyWallet(wallet.id)
    expect(await readWallet(nextWallet)).to.deep.equal(SYNCED)
    await next.logout()
  })

  it('brings everything back after a resync, with its notes', async function () {
    const account = await createAccount()
    const wallet = await createWallet(account)
    await waitForSync(wallet)
    await wallet.saveTxMetadata({
      txid: RECEIVE_TXID,
      tokenId: null,
      metadata: { notes: 'a note' }
    })

    // With the server held, the resync shows that it emptied the wallet:
    isHeld = true
    blockbook.requests.length = 0
    await wallet.resyncBlockchain()
    expect((await readWallet(wallet)).address).to.equal(FIRST_ADDRESS)

    // Asking again needs a new connection, since a held answer never comes:
    isHeld = false
    await wallet.changePaused(true)
    await wallet.changePaused(false)
    await waitForSync(wallet)
    expect(
      blockbook.requests.some(
        ({ method, params }) =>
          method === 'getAccountInfo' && params.descriptor === FIRST_ADDRESS
      )
    ).to.equal(true)
    expect(await readNotes(wallet)).to.deep.equal(['a note', undefined])
    await account.logout()
  })
})
