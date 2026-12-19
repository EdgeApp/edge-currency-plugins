import { airbitzSeeds, FixtureType, key, mnemonics, txid } from '../common'

export const ufo: FixtureType = {
  pluginId: 'ufo',
  WALLET_TYPE: 'wallet:ufo',
  WALLET_FORMAT: 'bip49',
  'Test Currency code': 'UFO',
  key,
  // The plugin names the key after its coin name, not its wallet type
  keyName: 'uniformfiscalobjectKey',
  xpub:
    'ypub6X1yMRWtLzBvdu1ogppRd39ZNBem4cP6iuZDHxskSJSsDza7dUkqxY6mq2rg6R12XwXjRNn3cE7oxkXp5KAzud7vQhDt8sp4gCKbDQGUSGS',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:ufo',
    keys: {
      uniformfiscalobjectKeyz: '12345678abcd',
      format: 'bip49'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { uniformfiscalobjectKeyz: '12345678abcd' }
  },
  importKey: {
    validKeys: [...mnemonics],
    invalidKeys: [
      ...airbitzSeeds.map(seed => seed.slice(1)),
      ...mnemonics.map(mnemonic => mnemonic.split(' ').slice(1).join(' ')),
      'bunch of garbly gook !@#$%^&*()'
    ],
    unsupportedKeys: airbitzSeeds
  },
  parseUri: {
    'address only': [
      'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
      { publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu', metadata: {} }
    ],
    'segwit address only': [
      'uf1q8qls2m5s0y5tegc0tuynxaahq0ewc5tu468ffc',
      {
        publicAddress: 'uf1q8qls2m5s0y5tegc0tuynxaahq0ewc5tu468ffc',
        metadata: {}
      }
    ],
    'legacy address only': [
      '35o8W481pqDsF8diNDQ5JxDUSMjehqLoPk',
      {
        publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
        legacyAddress: '35o8W481pqDsF8diNDQ5JxDUSMjehqLoPk',
        metadata: {}
      }
    ],
    'uri address': [
      'ufo:US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
      { publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu', metadata: {} }
    ],
    'uri address with amount': [
      'ufo:US68XtuAZCR4mSRAueP9rrN368y5SAjcxu?amount=12345.6789',
      {
        publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'UFO'
      }
    ],
    'uri address with amount, label & message': [
      'ufo:US68XtuAZCR4mSRAueP9rrN368y5SAjcxu?amount=1234.56789&label=Johnny%20Ufo&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
        metadata: { name: 'Johnny Ufo', notes: 'Hello World, I miss you !' },
        nativeAmount: '123456789000',
        currencyCode: 'UFO'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu' },
      'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu'
    ],
    'address & amount': [
      {
        publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
        nativeAmount: '123456780000'
      },
      'ufo:US68XtuAZCR4mSRAueP9rrN368y5SAjcxu?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#780976 explorer links': {
      // This is the link the plugin's template has, but it opens nothing: the
      // host no longer resolves (checked 2026-12-18)
      address: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
      addressLink: {
        host: 'explorer.ufobject.com',
        path: '/address/US68XtuAZCR4mSRAueP9rrN368y5SAjcxu'
      },
      txid,
      transactionLink: { host: 'explorer.ufobject.com', path: `/tx/${txid}` }
    }
  },
  rejectUris: {
    '#737863 invalid addresses': [
      // Valid addresses with the last character changed
      ['US68XtuAZCR4mSRAueP9rrN368y5SAjcxq', 'InvalidPublicAddressError'],
      [
        'uf1q8qls2m5s0y5tegc0tuynxaahq0ewc5tu468ffq',
        'InvalidPublicAddressError'
      ],
      ['35o8W481pqDsF8diNDQ5JxDUSMjehqLoPq', 'InvalidPublicAddressError'],
      // Malformed strings
      ['uf1zzznotarealaddress999', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      // The case expects a P2PKH address on page three, but a bip49 wallet holds
      // no bip44 key and has none. legacyAddress is publicAddress re-encoded with
      // the old P2SH version byte.
      '#737870 receive address of a new wallet': {
        publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
        segwitAddress: 'uf1q8qls2m5s0y5tegc0tuynxaahq0ewc5tu468ffc',
        legacyAddress: '35o8W481pqDsF8diNDQ5JxDUSMjehqLoPk'
      }
    },
    insufficientFunds: {
      '#737864 spend from an empty wallet': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: 'US68XtuAZCR4mSRAueP9rrN368y5SAjcxu',
            nativeAmount: '100000'
          }
        ]
      }
    }
  }
}
