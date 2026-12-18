import { airbitzSeeds, FixtureType, key, mnemonics, txid } from '../common'

export const qtum: FixtureType = {
  pluginId: 'qtum',
  WALLET_TYPE: 'wallet:qtum',
  WALLET_FORMAT: 'bip44',
  'Test Currency code': 'QTUM',
  key,
  xpub:
    'xpub6CREP2uEERaZ8LDrs4PJqqgRs8hvPYDrr4yrSptWnon5JZ8pwV3VrBxWJM7amVpvgDKk8oJz2ygAX86VJSiwAwGVJ3Xey6jXxwxGKUfKawz',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:qtum',
    keys: {
      qtumKeyz: '12345678abcd',
      format: 'bip44'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { qtumKeyz: '12345678abcd' }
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
      'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
      { publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm', metadata: {} }
    ],
    'uri address': [
      'qtum:QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
      { publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm', metadata: {} }
    ],
    'uri address with amount': [
      'qtum:QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm?amount=12345.6789',
      {
        publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'QTUM'
      }
    ],
    'uri address with amount, label & message': [
      'qtum:QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm?amount=1234.56789&label=Johnny%20Qtum&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
        metadata: { name: 'Johnny Qtum', notes: 'Hello World, I miss you !' },
        nativeAmount: '123456789000',
        currencyCode: 'QTUM'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm' },
      'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm'
    ],
    'address & amount': [
      {
        publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
        nativeAmount: '123456780000'
      },
      'qtum:QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#780054 explorer links': {
      address: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
      addressLink: {
        host: 'qtum.info',
        path: '/address/QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm'
      },
      txid,
      transactionLink: { host: 'qtum.info', path: `/tx/${txid}` }
    }
  },
  rejectUris: {
    '#737624 invalid addresses': [
      // A valid address with the last character changed
      ['QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGq', 'InvalidPublicAddressError'],
      // Malformed strings
      ['Q000notavalidqtumaddress', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      '#737631 receive address of a new wallet': {
        publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm'
      }
    },
    insufficientFunds: {
      '#737625 spend from an empty wallet': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: 'QPbBPALy8AuRkWkVepLz9zecq1UYHNbeGm',
            nativeAmount: '100000'
          }
        ]
      }
    }
  }
}
