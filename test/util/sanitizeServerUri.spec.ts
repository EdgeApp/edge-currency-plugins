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

  it('shortens an address with escaped slashes', function () {
    expect(
      sanitizeMessageUris('{"a":"https:\\/\\/u:p@a.test\\/suffix","b":1}')
    ).to.equal('{"a":"https://a.test","b":1}')
  })

  it('hides the parts of the known address', function () {
    const uri = 'wss://userOne:midDle@a.test:80/v1/suffix1?query=suffix2'
    const cases = [
      [
        encodeURIComponent(uri),
        'wss%3A%2F%2F(hidden)%40a.test%3A80%2F(hidden)'
      ],
      ['userOne:midDle@a.test:80/v1', '(hidden)@a.test:80/v1'],
      ['GET /v1/suffix1', 'GET /(hidden)'],
      ['query suffix2', 'query (hidden)'],
      ['user midDle', 'user (hidden)'],
      ['wss:\\/\\/userOne:midDle@a.test:80\\/v1', 'wss://a.test:80']
    ]
    for (const [quoted, short] of cases) {
      expect(sanitizeMessageUris(`bad ${quoted} here`, uri)).to.equal(
        `bad ${short} here`
      )
    }
  })

  it('hides the decoded parts of an encoded address', function () {
    const uri = 'wss://us%2Fer1:mid%26dle@a.test/suf%3Ffix?query=my%20suffix'
    for (const part of [
      'us/er1',
      'mid&dle',
      'suf?fix',
      'my suffix',
      'us%2Fer1'
    ]) {
      expect(sanitizeMessageUris(`bad ${part} here`, uri)).to.equal(
        'bad (hidden) here'
      )
    }
  })

  it('cuts a decoded part at its own separators', function () {
    const uri = 'wss://a.test/v1?to=https%3A%2F%2Fb.test%2Fsuffix1%20end'
    const cases = [
      ['at suffix1 end', 'at (hidden)'],
      ['at https://b.test/suffix1 end', 'at (hidden)'],
      ['at suffix1%20end', 'at (hidden)'],
      [decodeURIComponent(uri), 'wss://a.test']
    ]
    for (const [quoted, short] of cases) {
      expect(sanitizeMessageUris(quoted, uri)).to.equal(short)
    }
  })

  it('hides short decoded parts that stand together', function () {
    const uri = 'wss://u:a%20b@a.test/x%20y'
    expect(sanitizeMessageUris('bad wss://u:a b@a.test/x y', uri)).to.equal(
      'bad wss://a.test'
    )
    const mixed = 'wss://u:a b@a.test/x%20y'
    expect(sanitizeMessageUris(`at ${mixed}`, mixed)).to.equal(
      'at wss://a.test'
    )
    expect(
      sanitizeMessageUris('GET /v1/a b', 'wss://a.test/v1/a%20b')
    ).to.equal('GET /(hidden)')
  })

  it('hides a part that JSON writes in another way', function () {
    const uri = 'ws://user:mid%22dle@a.test/x'
    for (const text of ['mid"dle', decodeURIComponent(uri)]) {
      const short = text.startsWith('ws:') ? 'ws://a.test' : '(hidden)'
      const message = JSON.stringify({ error: `bad ${text}` })
      expect(sanitizeMessageUris(message, uri)).to.equal(
        JSON.stringify({ error: `bad ${short}` })
      )
    }
  })

  it('looks for the parts of a badly encoded address as they are', function () {
    expect(
      sanitizeMessageUris('bad suffix%zz1', 'wss://a.test/suffix%zz1')
    ).to.equal('bad (hidden)')
    expect(
      sanitizeMessageUris('bad my suffix', 'wss://a.test/%zz/my%20suffix')
    ).to.equal('bad (hidden)')
  })

  it('hides a part that holds a space', function () {
    const uri = 'electrumwss://a.test:80/my suffix1 end'
    for (const quoted of [
      'http://a.test:80/my suffix1 end',
      'wss://a.test:80/my suffix1 end',
      'wss:\\/\\/a.test:80\\/my suffix1 end'
    ]) {
      const scheme = quoted.slice(0, quoted.indexOf(':'))
      expect(sanitizeMessageUris(`no route to ${quoted}`, uri)).to.equal(
        `no route to ${scheme}://a.test:80`
      )
    }
  })

  it('keeps a host that holds one of the parts', function () {
    const cases = [
      ['wss://server:middle1@btc.server.test:80', 'wss://btc.server.test:80'],
      ['wss://btc.nodes1.test/nodes1', 'wss://btc.nodes1.test'],
      ['electrumws://electrum:middle@a.test', 'electrumws://a.test'],
      ['wss://server:middle@BTC.Server.test', 'wss://btc.server.test'],
      ['wss://Server1:middle@Server1.test', 'wss://Server1.test']
    ]
    for (const [uri, short] of cases) {
      expect(sanitizeMessageUris(`Timeout for ${short}`, uri)).to.equal(
        `Timeout for ${short}`
      )
    }
    const encoded = 'wss%3A%2F%2Fbtc.server.test%3A80%2Fx'
    expect(
      sanitizeMessageUris(encoded, 'wss://server:middle1@btc.server.test:80')
    ).to.equal(encoded)
    expect(
      sanitizeMessageUris(
        'cannot find btc.server.test, server or btc.server.testing1',
        'wss://server:btc.server.testing1@btc.server.test:80'
      )
    ).to.equal('cannot find btc.server.test, (hidden) or (hidden)')
    for (const host of ['node', 'Node']) {
      expect(
        sanitizeMessageUris(
          'no Node7middle at node',
          `wss://user:Node7middle@${host}:80/ws`
        )
      ).to.equal('no (hidden) at node')
    }
  })

  it('keeps a port and a scheme that end with one of the parts', function () {
    const cases = [
      ['wss://a.test:50001/api/v1/1', 'https://a.test:50001'],
      ['wss://a.test:5001/5001/v1', 'https://a.test:5001'],
      ['wss://user:middle@a.test/v1?s=1', 'https://a.test']
    ]
    for (const [uri, short] of cases) {
      const quoted = uri.replace('wss', 'https')
      expect(sanitizeMessageUris(`no route to ${quoted} end`, uri)).to.equal(
        `no route to ${short} end`
      )
    }
  })

  it('keeps the end of a port that repeats one of the parts', function () {
    expect(
      sanitizeMessageUris(
        'no route to https://b.test:50001/api/v1',
        'wss://a.test/1/api/v1'
      )
    ).to.equal('no route to https://b.test:50001')
  })

  it('goes on after the rest of a URI that it hid', function () {
    expect(
      sanitizeMessageUris(
        'at to=https://c.test/v1/suffix7 now',
        'wss://a.test/v1?to=https://b.test/x&s=suffix7'
      )
    ).to.equal('at (hidden) now')
  })

  it('keeps the host where a path repeats it', function () {
    expect(
      sanitizeMessageUris('no route to a.test', 'https://a.test/v1/a.test/k1')
    ).to.equal('no route to a.test')
  })

  it('shortens an address that has no scheme', function () {
    const uri = 'user:ab@a.test/x y'
    expect(sanitizeMessageUris(`at ${uri}, end`, uri)).to.equal(
      'at a.test/, end'
    )
  })

  it('hides the whole message past 10,000 characters of parts', function () {
    for (const [length, short] of [
      [9990, 'GET /(hidden)'],
      [10010, '(hidden)']
    ] as Array<[number, string]>) {
      const path = '1'.repeat(length)
      expect(
        sanitizeMessageUris(`GET /${path}`, `https://a.test/${path}`)
      ).to.equal(short)
    }
  })

  it('hides short parts that stand after an escape', function () {
    const uri = 'wss://bob:mid1@a.test'
    for (const before of ['\\n', '\\t', '\\u0000', '%20', '%0A']) {
      expect(sanitizeMessageUris(`bad${before}bob:mid1`, uri)).to.equal(
        `bad${before}(hidden)`
      )
    }
  })

  it('keeps the words the plugin adds to an error', function () {
    const message = 'Blockbook Error: -26: dust'
    for (const uri of [
      'wss://Blockbook:middle@a.test',
      'wss://a.test/Blockbook',
      'wss://a.test/Blockbook%20Error',
      'wss://a.test/Block%62ook'
    ]) {
      expect(sanitizeMessageUris(message, uri)).to.equal(message)
    }
  })

  it('hides a value that holds a separator', function () {
    const cases = [
      ['user ab:12:cd', 'wss://user:ab:12:cd@a.test'],
      ['user m@d:dle', 'wss://user:m@d:dle@a.test'],
      ['query ab1=cd2', 'wss://a.test/ws?k=x&q=ab1=cd2='],
      ['GET ab1=c2', 'wss://a.test/ws?k=x#ab1=c2'],
      ['query a?b1cd2', 'wss://a.test/ws?q=a?b1cd2'],
      ['password ab1&cd2', 'wss://user:ab1&cd2@a.test'],
      ['password ab:12:cd', 'wss://u=x:ab:12:cd@a.test'],
      ['user me@x.io', 'wss://me@x.io:midDle9@a.test'],
      ['password m@d:1e', 'https://bob:m@d:1e@a.test/v2/me@x.io'],
      ['password mid1e@', 'https://user:mid1e%40@a.test/x'],
      ['password mid1e%40', 'https://user:mid1e%40@a.test/x'],
      ['user bob@a.test', 'https://bob%40a.test:middle@a.test/x'],
      ['login b@a.test:m', 'https://b%40a.test:m@a.test/x']
    ]
    for (const [quoted, uri] of cases) {
      expect(sanitizeMessageUris(quoted, uri)).to.equal(
        quoted.replace(/ .*/, ' (hidden)')
      )
    }
  })

  it('counts the separators around a part', function () {
    const cases = [
      ['&12345', 'wss://user:&12345@a.test', '&(hidden)'],
      ['mid1:#', 'wss://user:mid1:#@a.test', '(hidden)'],
      ['mid12#', 'wss://user:mid12%23@a.test', '(hidden)'],
      ['x9=12345', 'wss://a.test/v1?k=12345', 'x9=(hidden)'],
      ['=ab1==', 'wss://a.test/v1?k==ab1==', '=(hidden)=='],
      ['&&&&&1', 'wss://a.test/v1?k=&&&&&1', '&&&&&(hidden)']
    ]
    for (const [quoted, uri, short] of cases) {
      expect(sanitizeMessageUris(`bad ${quoted} end`, uri)).to.equal(
        `bad ${short} end`
      )
    }
  })

  it('shortens the address as it stands, also with another scheme', function () {
    const cases = ['1: @a.test/%20', 'b:1@a.test/ ', 'u:a%20b@a.test/x%20y']
    for (const rest of cases) {
      for (const scheme of ['wss', 'https']) {
        expect(
          sanitizeMessageUris(`at ${scheme}://${rest}, end`, `wss://${rest}`)
        ).to.match(/^at (?:wss|https):\/\/a\.test,? end$/)
      }
    }
  })

  it('keeps a scheme that is also a part', function () {
    expect(
      sanitizeMessageUris('at http://c.test/x', 'wss://http:mid@a.test')
    ).to.equal('at http://c.test')
  })

  it('hides a path that holds the name of the host', function () {
    for (const end of ['', '?x=2', '#x2']) {
      expect(
        sanitizeMessageUris(
          'GET /v1/a.test/k1 404',
          `https://a.test/v1/a.test/k1${end}`
        )
      ).to.equal('GET /(hidden) 404')
    }
  })

  it('hides a part that a shorter one overlaps', function () {
    expect(
      sanitizeMessageUris('token xsuffix9', 'wss://a.test/xs/suffix9')
    ).to.equal('token x(hidden)')
    expect(
      sanitizeMessageUris(
        'bad middle1',
        'wss://user:middle1@a.test/v1?q=%20mid'
      )
    ).to.equal('bad (hidden)')
  })

  it('hides a key that was sent beside the address', function () {
    expect(
      sanitizeMessageUris('unknown key suffix7', 'https://a.test', 'suffix7')
    ).to.equal('unknown key (hidden)')
    expect(
      sanitizeMessageUris('no plainword', 'https://a.test', 'plainword')
    ).to.equal('no (hidden)')
    for (const quoted of ['ab/cd?12', 'ab%2Fcd?12']) {
      expect(
        sanitizeMessageUris(`no ${quoted}`, 'https://a.test', 'ab%2Fcd?12')
      ).to.equal('no (hidden)')
    }
  })

  it('shortens another address that begins with a known part', function () {
    for (const to of ['https://b.test/x', 'https%3A%2F%2Fb.test%2Fx']) {
      const uri = `wss://a.test/v1?to=${to}`
      const cases = [
        ['at https://u:mid@c.test/suffix7', 'at https://c.test'],
        ['at https://b.test/other9 now', 'at (hidden) now'],
        ['at to=https://b.test/other9 now', 'at (hidden) now'],
        ['at to=https://u:mid@c.test/suffix7 now', 'at (hidden) now'],
        ['at to=https:\\/\\/c.test\\/suffix7 now', 'at (hidden) now'],
        ['at https:\\/\\/b.test\\/other9 now', 'at (hidden) now'],
        ['{"at":"https://b.test/other9","b":1}', '{"at":"(hidden)","b":1}'],
        ['at https://b.test/other9\nnow', 'at (hidden)\nnow']
      ]
      for (const [quoted, short] of cases) {
        expect(sanitizeMessageUris(quoted, uri)).to.equal(short)
      }
    }
  })

  it('cuts at the sign that ends a host', function () {
    for (const sign of ['/', '\\', '?', '#']) {
      const rest = `a.test:80${sign}suffix1 end`
      expect(
        sanitizeMessageUris(`at wss://${rest}`, `electrumwss://${rest}`)
      ).to.equal('at wss://a.test:80')
      expect(
        sanitizeMessageUris(
          `at ${rest}`,
          `wss://a.test:80/v1${sign}suffix1 end`
        )
      ).to.equal(`at a.test:80${sign}(hidden)`)
    }
  })

  it('keeps another host that begins like the known one', function () {
    const cases = [
      ['ws://10.0.0.1', 'ws://10.0.0.12:80'],
      ['ws://a.test:80', 'ws://a.test:8080']
    ]
    for (const [uri, other] of cases) {
      expect(sanitizeMessageUris(`moved to ${other}/x`, uri)).to.equal(
        `moved to ${other}`
      )
    }
  })

  it('hides short parts that stand together', function () {
    const uri = 'wss://bob:mid@a.test/v1/x2?k=x3'
    const cases = [
      ['bob:mid@a.test/v1/x2?k=x3', '(hidden)@a.test/(hidden)'],
      ['user bob:mid', 'user (hidden)'],
      ['GET /v1/x2?k=x3', 'GET /(hidden)'],
      ['GET /v1/x2 404', 'GET /(hidden) 404']
    ]
    for (const [quoted, short] of cases) {
      expect(sanitizeMessageUris(quoted, uri)).to.equal(short)
    }
    expect(
      sanitizeMessageUris('no ab1/cd2/ef3', 'wss://a.test/ab1/cd2/ef3')
    ).to.equal('no (hidden)')
    expect(
      sanitizeMessageUris('bad key=ab12', 'wss://a.test/v1?x=1&key=ab12')
    ).to.equal('bad (hidden)')
    expect(
      sanitizeMessageUris('no bob:mid1', 'https://bob:mid1@a.test/v2/me@x.io')
    ).to.equal('no (hidden)')
    expect(
      sanitizeMessageUris('bad k=x2&j=x3', 'wss://a.test/v1?k=x2&j=x3#x4')
    ).to.equal('bad (hidden)')
  })

  it('reads an address that holds the signs of a search pattern', function () {
    const path = '/(ab+c$1)[x]{2}^|*.'
    expect(
      sanitizeMessageUris(`GET ${path} 404`, `wss://a.test${path}`)
    ).to.equal('GET /(hidden) 404')
    expect(
      sanitizeMessageUris('suf-fix1 suf.fix1', 'wss://a.test/suf.fix1')
    ).to.equal('suf-fix1 (hidden)')
  })

  it('hides a part that stands before the host', function () {
    expect(
      sanitizeMessageUris(
        'getaddrinfo ENOTFOUND suffix1@a.test',
        'wss://user:mid@suffix1@a.test'
      )
    ).to.equal('getaddrinfo ENOTFOUND (hidden)@a.test')
  })

  it('looks for the longest part first', function () {
    expect(
      sanitizeMessageUris(
        'bad suffix1middle2',
        'wss://a.test/suffix1/suffix1middle2'
      )
    ).to.equal('bad (hidden)')
  })

  it('cuts an address at every separator', function () {
    const uri = 'wss://a.test/suffix1\\suffix2?a=suffix3&b=suffix4#suffix5'
    expect(
      sanitizeMessageUris('suffix1 suffix2 suffix3 suffix4 suffix5', uri)
    ).to.equal('(hidden) (hidden) (hidden) (hidden) (hidden)')

    expect(
      sanitizeMessageUris('bad suffix1', 'wss://a.test/v1?to=x%25252Fsuffix1')
    ).to.equal('bad (hidden)')
    for (const quoted of ['suffix1 end', 'suffix1%20end']) {
      expect(
        sanitizeMessageUris(
          `bad ${quoted}`,
          'wss://a.test/v1?to=x%252Fsuffix1%2520end'
        )
      ).to.equal('bad (hidden)')
    }

    for (const code of ['2F', '5c', '3F', '23', '26', '3d', '3A', '40']) {
      const encoded = `wss://a.test/suffix1%${code}suffix2%20end`
      expect(sanitizeMessageUris('suffix1 suffix2%20end', encoded)).to.equal(
        '(hidden) (hidden)'
      )
    }
  })

  it('keeps short parts and plain words', function () {
    const cases = [
      ['abcd1', 'abcd1'],
      ['abcde1', '(hidden)'],
      ['abcdefghijkl', 'abcdefghijkl'],
      ['abcdefghijklm', '(hidden)']
    ]
    for (const [part, shown] of cases) {
      expect(
        sanitizeMessageUris(`bad ${part}`, `wss://a.test/v1/${part}`)
      ).to.equal(`bad ${shown}`)
    }
    for (const uri of [
      'wss://a.test/v1?coin=bitcoin',
      'wss://a.test/v1?bitcoin',
      'wss://a.test/v1#bitcoin',
      'wss://a.test/v1/%62itcoin'
    ]) {
      expect(sanitizeMessageUris('bitcoin is down', uri)).to.equal(
        'bitcoin is down'
      )
    }
    expect(
      sanitizeMessageUris('GET /websocket/ 404', 'wss://a.test/websocket/')
    ).to.equal('GET /websocket/ 404')
    for (const sign of ['/', '\\', '?', '#']) {
      const word = `GET ${sign}bitcoin`
      expect(sanitizeMessageUris(word, `wss://a.test${sign}bitcoin`)).to.equal(
        word
      )
    }
    expect(
      sanitizeMessageUris('WebSocket /websocket', 'wss://a.test/websocket')
    ).to.equal('WebSocket /websocket')
    expect(
      sanitizeMessageUris('no token= here', 'https://a.test/v1?token=ab12')
    ).to.equal('no token= here')
    expect(sanitizeMessageUris('bad midDle', 'wss://a.test/midDle')).to.equal(
      'bad (hidden)'
    )
  })

  it('hides every part of an address that can be read in two ways', function () {
    expect(
      sanitizeMessageUris(
        'no suffix1x or suffix2',
        'wss://u:suffix1/suffix2@a.b'
      )
    ).to.equal('no (hidden)x or (hidden)')

    const uri = 'https://a.test/v2/me@x.io/ws'
    expect(sanitizeMessageUris('GET /v2/me@x.io/ws 404', uri)).to.equal(
      'GET /(hidden) 404'
    )
    expect(
      sanitizeMessageUris('user u:ab/c', 'wss://u:ab/c@a.test/ws')
    ).to.equal('user (hidden)')
  })

  it('keeps a message that quotes no part of the address', function () {
    for (const uri of [
      'wss://a.test',
      'wss://a.test:80/',
      'wss://a.test/1/websocket',
      'wss://user:mid@a.test/\ud800'
    ]) {
      const message = 'GET / failed at b.test/path, websocket 5/10 @ 3'
      expect(sanitizeMessageUris(message, uri)).to.equal(message)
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

  it('reads an address with many parts quickly', function () {
    this.timeout(2000)
    const parts = (count: number): string =>
      Array.from({ length: count }, (_, i) => `s${i}=${i}`).join('&')

    const path = `/v1?${parts(300)}`
    const uri = `https://a.test${path}`
    const cases = [
      ['fetch failed', 'fetch failed'],
      [`at ${uri} 404`, 'at https://a.test 404'],
      [`GET ${path} 404`, 'GET /(hidden) 404'],
      [`GET ${path.slice(0, -9)} 404`, 'GET /(hidden) 404']
    ]
    for (const [message, short] of cases) {
      expect(sanitizeMessageUris(message, uri)).to.equal(short)
    }

    // So much that the pattern would be too large for some engines:
    for (const quoted of [`/v1?${parts(5000)}`, `/${'a1'.repeat(20000)}`]) {
      expect(
        sanitizeMessageUris('fetch failed', `https://a.test${quoted}`)
      ).to.equal('fetch failed')
      expect(
        sanitizeMessageUris(`GET ${quoted}`, `https://a.test${quoted}`)
      ).to.equal('(hidden)')
    }
  })

  it('reads a message that holds a large transaction quickly', function () {
    // A search that starts over at each character would take minutes:
    this.timeout(2000)
    const message = `rejected\n[${'deadbeef'.repeat(25000)}]`
    expect(sanitizeMessageUris(message)).to.equal(message)

    const quoted = `rejected ${'deadbeef'.repeat(5000)} at https://a.test`
    expect(sanitizeMessageUris(`${quoted}/suffix`)).to.equal(quoted)

    const separators = `rejected ${'/'.repeat(100000)} suffix1`
    expect(sanitizeMessageUris(separators, 'wss://a.test/suffix1')).to.equal(
      `rejected ${'/'.repeat(100000)} (hidden)`
    )

    const slashes = `x://${'\\'.repeat(200000)}`
    expect(sanitizeMessageUris(slashes)).to.equal('x://')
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

  it('leaves out the errors inside of an error', function () {
    const error = Object.defineProperty(new Error('all failed'), 'errors', {
      value: [new Error('at https://a.test/suffix')]
    })
    const shortened = sanitizeErrorUris(error)
    expect(shortened.message).to.equal('all failed')
    expect(shortened).to.not.have.property('errors')
  })

  it('keeps the name of an error', function () {
    const error = Object.assign(new TypeError('at https://a.test/suffix'), {
      name: 'AbortError'
    })
    expect(String(sanitizeErrorUris(error))).to.equal(
      'AbortError: at https://a.test'
    )
  })

  it('accepts something that is not an error', function () {
    expect(sanitizeErrorUris('at https://a.test/suffix').message).to.equal(
      'at https://a.test'
    )
  })
})
