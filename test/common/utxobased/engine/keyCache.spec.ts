import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { describe, it } from 'mocha'

import { dataLayerTables } from '../../../../src/common/utxobased/db/DataLayer'
import {
  deriveXprivFromKeys,
  fetchOrDeriveXprivFromKeys
} from '../../../../src/common/utxobased/engine/utils'
import { PrivateKey } from '../../../../src/common/utxobased/keymanager/cleaners'

/**
 * The xprivs, derived once and kept on the wallet's encrypted disklet.
 */

const seedA =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const seedB = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'

const privateKey = (seed: string): PrivateKey => ({
  coinType: 0,
  format: 'bip49',
  seed
})

describe('extended private key cache', function () {
  it('derives once, then reads the file', async function () {
    const walletLocalEncryptedDisklet = makeMemoryDisklet()
    const first = await fetchOrDeriveXprivFromKeys({
      privateKey: privateKey(seedA),
      walletLocalEncryptedDisklet,
      coin: 'bitcoin'
    })
    expect(first).deep.equals(
      deriveXprivFromKeys({ privateKey: privateKey(seedA), coin: 'bitcoin' })
    )
    expect(Object.keys(first).sort((a, b) => a.localeCompare(b))).deep.equals([
      'bip49',
      'bip84'
    ])
    expect(await walletLocalEncryptedDisklet.list()).deep.equals({
      'walletKeys.json': 'file'
    })

    // Read back, not derived: a different seed still gets the stored keys.
    const second = await fetchOrDeriveXprivFromKeys({
      privateKey: privateKey(seedB),
      walletLocalEncryptedDisklet,
      coin: 'bitcoin'
    })
    expect(second).deep.equals(first)
  })

  it('has no table for keys in the database', function () {
    expect(Object.keys(dataLayerTables.tables)).not.includes('keys')
  })
})
