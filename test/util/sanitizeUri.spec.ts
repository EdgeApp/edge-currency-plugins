import { expect } from 'chai'

import { sanitizeUri } from '../../src/util/sanitizeUri'

describe('sanitizeUri', function () {
  const cases: Array<[string, string]> = [
    ['wss://btc.test', 'wss://btc.test'],
    ['wss://btc.test:8333/', 'wss://btc.test:8333'],
    ['wss://btc.test/websocket', 'wss://btc.test/...'],
    ['wss://btc.test/fake-key', 'wss://btc.test/...'],
    ['wss://btc.test?key=fake-key', 'wss://btc.test/...'],
    ['wss://user:fake-key@btc.test', 'wss://btc.test'],
    ['wss://user:fake@key@btc.test/x', 'wss://btc.test/...'],
    ['electrumwss://btc.test:50004', 'electrumwss://btc.test:50004'],
    ['fake-key', '(invalid uri)']
  ]
  for (const [uri, expected] of cases) {
    it(`reduces ${uri} to ${expected}`, function () {
      expect(sanitizeUri(uri)).to.equal(expected)
    })
  }
})
