import { expect } from 'chai'
import {
  asArray,
  asJSON,
  asNumber,
  asObject,
  asString,
  Cleaner
} from 'cleaners'
import { describe, it } from 'mocha'

import { nameDamagedField } from '../../src/util/damagedField'

describe('nameDamagedField', function () {
  const nameFrom = (cleaner: Cleaner<unknown>, raw: unknown): string => {
    try {
      cleaner(raw)
    } catch (error: unknown) {
      return nameDamagedField(error)
    }
    throw new Error('The cleaner took the value')
  }

  it('names a field and not its value', function () {
    const cleaner = asObject({ height: asNumber })
    expect(nameFrom(cleaner, { height: '5678' })).equals('height is damaged')
    expect(nameFrom(asJSON(cleaner), '{"height":"5678"}')).equals(
      'height is damaged'
    )
  })

  it('leaves out what is below the first field', function () {
    const asBalances = asObject({ balances: asObject(asString) })
    for (const script of ['0014ab', 'script']) {
      expect(nameFrom(asBalances, { balances: { [script]: 5678 } })).equals(
        'balances is damaged'
      )
    }
    const asCoins = asObject({ coins: asArray(asObject({ value: asString })) })
    expect(nameFrom(asCoins, { coins: [{ value: 5678 }] })).equals(
      'coins is damaged'
    )
  })

  it('says nothing more of an error that names no field', function () {
    const cleaner = asJSON(asObject({ height: asNumber }))
    for (const raw of ['{"height":5678', '5678', 'null']) {
      expect(nameFrom(cleaner, raw)).equals('the whole row is damaged')
    }
  })
})
