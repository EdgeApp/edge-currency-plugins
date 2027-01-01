import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { describe, it } from 'mocha'

import { dataLayerTables } from '../../../../src/common/utxobased/db/DataLayer'
import {
  deriveXprivFromKeys,
  fetchOrDeriveXprivFromKeys
} from '../../../../src/common/utxobased/engine/utils'
import { PrivateKey } from '../../../../src/common/utxobased/keymanager/cleaners'
import { testLog } from '../../../util/testLog'
import { makeRecordingLog } from '../../../utils'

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
    const { log, lines } = makeRecordingLog()
    const first = await fetchOrDeriveXprivFromKeys({
      privateKey: privateKey(seedA),
      walletLocalEncryptedDisklet,
      coin: 'bitcoin',
      log
    })
    // A first launch has no file, which is no problem to report:
    expect(lines).deep.equals([])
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
      coin: 'bitcoin',
      log: testLog
    })
    expect(second).deep.equals(first)
  })

  it('returns the keys when the file cannot be written', async function () {
    const { log, lines } = makeRecordingLog()
    const derived = deriveXprivFromKeys({
      privateKey: privateKey(seedA),
      coin: 'bitcoin'
    })
    const keys = await fetchOrDeriveXprivFromKeys({
      privateKey: privateKey(seedA),
      walletLocalEncryptedDisklet: {
        ...makeMemoryDisklet(),
        setText: async () => {
          throw new Error('disk full')
        }
      },
      coin: 'bitcoin',
      log
    })
    expect(keys).deep.equals(derived)
    expect(lines.map(line => line.level)).deep.equals(['error'])
    expect(lines[0].text).includes('disk full')
    for (const xpriv of Object.values(derived)) {
      // Not `includes`, whose failure message would print the key:
      expect(lines[0].text.includes(String(xpriv))).equals(false)
    }
  })

  it('derives again over a file it cannot use', async function () {
    const derived = deriveXprivFromKeys({
      privateKey: privateKey(seedA),
      coin: 'bitcoin'
    })
    const files: { [name: string]: string } = {
      'not JSON': 'xprv-secret',
      'not an object': '"xprv-secret"',
      'a key that is not text': '{"bip49":{"key":"xprv-secret"}}',
      "without the wallet's own key": '{"bip44":"xprv-secret"}'
    }
    for (const name of Object.keys(files)) {
      const { log, lines } = makeRecordingLog()
      const walletLocalEncryptedDisklet = makeMemoryDisklet()
      await walletLocalEncryptedDisklet.setText('walletKeys.json', files[name])
      const keys = await fetchOrDeriveXprivFromKeys({
        privateKey: privateKey(seedA),
        walletLocalEncryptedDisklet,
        coin: 'bitcoin',
        log
      })
      expect(keys, name).deep.equals(derived)
      const text = await walletLocalEncryptedDisklet.getText('walletKeys.json')
      expect(JSON.parse(text), name).deep.equals(derived)
      expect(
        lines.map(line => line.level),
        name
      ).deep.equals(['warn'])
      expect(lines[0].text.includes('secret'), name).equals(false)
    }
  })

  it('has no table for keys in the database', function () {
    expect(Object.keys(dataLayerTables.tables)).not.includes('keys')
  })
})
