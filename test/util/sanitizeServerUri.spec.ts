import { expect } from 'chai'

import { sanitizeServerUri } from '../../src/util/sanitizeServerUri'

describe('sanitizeServerUri', function () {
  const cases: Array<[string, string]> = [
    ['wss://custom.test', 'wss://custom.test'],
    ['electrumwss://custom.test:50002', 'electrumwss://custom.test:50002'],
    ['wss://user:hunter2@custom.test/ws', 'wss://custom.test'],
    // A password can hold the separator itself:
    ['wss://user:hunt@er2@custom.test/ws', 'wss://custom.test'],
    // Or a character that would end the host, which reads like a path:
    ['wss://user:hunt/er2@custom.test:50002/x', 'wss://(hidden)'],
    ['wss://user:hunt?er2@custom.test', 'wss://(hidden)'],
    ['wss://user:hunt#er2@custom.test', 'wss://(hidden)'],
    ['user:hunt/er2@custom.test', '(hidden)'],
    ['wss://custom.test/hunter2@sesame', 'wss://(hidden)'],
    // Some providers put the key in the path:
    ['https://custom.test/v2/sesame/ws', 'https://custom.test'],
    ['wss://custom.test?token=sesame', 'wss://custom.test'],
    ['wss://custom.test#sesame', 'wss://custom.test'],
    // An address typed without its scheme:
    ['user:hunter2@custom.test:9130/sesame', 'custom.test:9130'],
    ['custom.test:9130', 'custom.test:9130']
  ]
  for (const [uri, expected] of cases) {
    it(`logs ${uri} as ${expected}`, function () {
      expect(sanitizeServerUri(uri)).to.equal(expected)
    })
  }
})
