import { expect } from 'chai'
import { describe, it } from 'mocha'

import { replaceKeyParams } from '../../src/util/uriKeyParams'

describe('replaceKeyParams', function () {
  it('fills in the keys', function () {
    expect(
      replaceKeyParams('wss://example.com/%{apiKey}', { apiKey: 'abc' })
    ).equals('wss://example.com/abc')
  })

  it('names the server and the missing key', function () {
    expect(() =>
      replaceKeyParams('wss://user:pass@example.com:50002/%{other}', {})
    ).throws(/^Missing key other for connection URI wss:\/\/example.com:50002$/)
  })
})
