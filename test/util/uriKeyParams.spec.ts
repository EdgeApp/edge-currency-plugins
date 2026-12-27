import { expect } from 'chai'

import { getUriKeyParams, replaceKeyParams } from '../../src/util/uriKeyParams'

describe('uriKeyParams', function () {
  const options = { nowNodesApiKey: 'fake-api-key' }

  it('lists the placeholders in a URI', function () {
    expect(getUriKeyParams('wss://a.test/%{nowNodesApiKey}')).to.deep.equal([
      '%{nowNodesApiKey}'
    ])
    expect(getUriKeyParams('wss://a.test/')).to.deep.equal([])
  })

  it('fills a key into its own service only', function () {
    expect(
      replaceKeyParams(
        'wss://btcbook.nownodes.io/wss/%{nowNodesApiKey}',
        options
      )
    ).to.equal('wss://btcbook.nownodes.io/wss/fake-api-key')
  })

  for (const uri of [
    'wss://evil.test/%{nowNodesApiKey}',
    'wss://evilnownodes.io/%{nowNodesApiKey}',
    'wss://nownodes.io.evil.test/%{nowNodesApiKey}',
    'wss://nownodes.io@evil.test/%{nowNodesApiKey}',
    'wss://evil.test/%{constructor}',
    'wss://evil.test/%{toString}'
  ]) {
    it(`keeps the key from ${uri}`, function () {
      expect(() => replaceKeyParams(uri, options)).to.throw('Key not allowed')
    })
  }

  it('leaves a key in the path out of its errors', function () {
    const uri = 'wss://btcbook.nownodes.io/fake-server-key/%{nowNodesApiKey}'
    expect(() => replaceKeyParams(uri, {}))
      .to.throw('Missing key for connection URI')
      .with.property('message')
      .that.does.not.include('fake-server-key')
  })
})
