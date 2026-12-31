import { expect } from 'chai'

import {
  sanitizeErrorUris,
  sanitizeMessageUris,
  sanitizeServerUri
} from '../../src/util/sanitizeServerUri'

describe('sanitizeServerUri', function () {
  const cases: Array<[string, string]> = [
    ['wss://custom.test', 'wss://custom.test'],
    ['electrumwss://custom.test:50002', 'electrumwss://custom.test:50002'],
    ['wss://user:middle@custom.test/ws', 'wss://custom.test'],
    // The part before the host can hold the separator itself:
    ['wss://user:mid@dle@custom.test/ws', 'wss://custom.test'],
    // Or a character that would end the host, which reads like a path:
    ['wss://user:mid/dle@custom.test:50002/x', 'wss://(hidden)'],
    ['wss://user:mid?dle@custom.test', 'wss://(hidden)'],
    ['wss://user:mid#dle@custom.test', 'wss://(hidden)'],
    ['user:mid/dle@custom.test', '(hidden)'],
    ['wss://custom.test/middle@suffix', 'wss://(hidden)'],
    // The path is cut whole:
    ['https://custom.test/v2/suffix/ws', 'https://custom.test'],
    ['wss://custom.test?query=suffix', 'wss://custom.test'],
    ['wss://custom.test#suffix', 'wss://custom.test'],
    // URL parsers take a backslash for a slash:
    ['wss://custom.test\\suffix', 'wss://custom.test'],
    ['WSS://user:middle@custom.test/ws', 'WSS://custom.test'],
    // An address typed without its scheme:
    ['user:middle@custom.test:9130/suffix', 'custom.test:9130'],
    ['custom.test:9130', 'custom.test:9130']
  ]
  for (const [uri, expected] of cases) {
    it(`shows ${uri} as ${expected}`, function () {
      expect(sanitizeServerUri(uri)).to.equal(expected)
    })
  }
})

describe('sanitizeMessageUris', function () {
  it('shortens every address in a message and keeps the rest', function () {
    expect(
      sanitizeMessageUris(
        'request to https://user:middle@a.test/suffix failed, reason: no route to wss://b.test:9130/suffix?query=suffix'
      )
    ).to.equal(
      'request to https://a.test failed, reason: no route to wss://b.test:9130'
    )
  })

  it('finds an address in capitals', function () {
    expect(sanitizeMessageUris('at HTTPS://a.test/suffix')).to.equal(
      'at HTTPS://a.test'
    )
  })

  it('shortens a known address that holds a space', function () {
    const uri = 'https://user:mid dle@a.test/my suffix'
    expect(sanitizeMessageUris(`at ${uri}/api refused`, uri)).to.equal(
      'at https://a.test refused'
    )
    expect(sanitizeMessageUris('at no address', '')).to.equal('at no address')
  })

  it('shortens an address that goes on where the known one ends', function () {
    const cases = [
      ['https://a.test/', 'https://a.test/suffix'],
      ['https://a.test/x', 'https://a.test/xsuffix'],
      ['https://a.test', 'https://a.test/suffix'],
      ['https://a.test/x', 'https://a.test/x']
    ]
    for (const [uri, quoted] of cases) {
      expect(sanitizeMessageUris(`reached at: ${quoted}`, uri)).to.equal(
        'reached at: https://a.test'
      )
    }
  })

  it('leaves a message without an address alone', function () {
    const message = 'Blockbook Error: -26: dust'
    expect(sanitizeMessageUris(message)).to.equal(message)
  })

  it('keeps the rest of a JSON text', function () {
    expect(
      sanitizeMessageUris('{"a":"https://a.test/suffix","b":"wss://b.test"}')
    ).to.equal('{"a":"https://a.test","b":"wss://b.test"}')
  })

  it('reads a message that holds a large transaction quickly', function () {
    // A search that starts over at each character would take minutes:
    this.timeout(2000)
    const message = `rejected\n[${'deadbeef'.repeat(25000)}]`
    expect(sanitizeMessageUris(message)).to.equal(message)
  })
})

describe('sanitizeErrorUris', function () {
  it('leaves the address out of the message and the stack', function () {
    const error = sanitizeErrorUris(new Error('at https://a.test/suffix'))
    expect(error.message).to.equal('at https://a.test')
    expect(error.stack).to.not.include('suffix')
  })

  it('keeps an error that holds no address', function () {
    const errors = [
      new TypeError('Blockbook Error: -26: dust'),
      // What `cleaners` throws has a number in a field of its own:
      Object.assign(new TypeError('Expected a string'), { insertStepAt: 7 })
    ]
    for (const error of errors) {
      expect(sanitizeErrorUris(error)).to.equal(error)
    }
  })

  it('leaves out other fields, which can hold the address', function () {
    const error = Object.assign(new Error('Invalid URL'), {
      input: 'https://a.test/suffix'
    })
    expect(sanitizeErrorUris(error)).to.not.have.property('input')
  })

  it('leaves out the cause, which can hold the address', function () {
    // Set the way the `Error` constructor does, which hides it from a list of
    // the fields:
    const error = Object.defineProperty(new Error('fetch failed'), 'cause', {
      value: new Error('at https://a.test/suffix')
    })
    const shortened = sanitizeErrorUris(error)
    expect(shortened.message).to.equal('fetch failed')
    expect(shortened).to.not.have.property('cause')
  })

  it('accepts something that is not an error', function () {
    expect(sanitizeErrorUris('at https://a.test/suffix').message).to.equal(
      'at https://a.test'
    )
  })
})
