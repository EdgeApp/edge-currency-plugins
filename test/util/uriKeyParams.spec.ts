import { expect } from 'chai'

import { replaceKeyParams } from '../../src/util/uriKeyParams'

describe('replaceKeyParams', function () {
  it('fills in the parameters', function () {
    expect(
      replaceKeyParams('wss://custom.test/%{apiKey}', { apiKey: 'suffix' })
    ).to.equal('wss://custom.test/suffix')
  })

  it('names the missing parameter and shortens the address', function () {
    expect(() =>
      replaceKeyParams<'apiKey' | 'other'>(
        'wss://%{apiKey}.custom.test:9130/%{other}',
        { apiKey: 'suffix' }
      )
    ).to.throw(
      /^Missing key other for connection URI wss:\/\/%\{apiKey\}\.custom\.test:9130$/
    )
  })
})
