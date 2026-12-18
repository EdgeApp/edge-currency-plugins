import { airbitzSeeds, FixtureType, key, mnemonics, txid } from '../common'

export const ravencoin: FixtureType = {
  pluginId: 'ravencoin',
  WALLET_TYPE: 'wallet:ravencoin',
  WALLET_FORMAT: 'bip44',
  'Test Currency code': 'RVN',
  key,
  xpub:
    'xpub6DJBYMRFQGJcBy3XUxzDgdSB3RnrmsFhtwbdC65BzygjMAudmxeJDGrRGUDbdLmHPTcuktgXgYvxWSQB3qoHzBbCAY7JemzoNSQmqUgFb8n',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:ravencoin',
    keys: {
      ravencoinKeyz: '12345678abcd',
      format: 'bip44'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { ravencoinKeyz: '12345678abcd' }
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
      'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
      { publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH', metadata: {} }
    ],
    'uri address': [
      'ravencoin:RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
      { publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH', metadata: {} }
    ],
    'uri address with amount': [
      'ravencoin:RTRDrDSJarK55BokzQVhScj9R77i9h1MJH?amount=12345.6789',
      {
        publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'RVN'
      }
    ],
    'uri address with amount, label & message': [
      'ravencoin:RTRDrDSJarK55BokzQVhScj9R77i9h1MJH?amount=1234.56789&label=Johnny%20Ravencoin&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
        metadata: {
          name: 'Johnny Ravencoin',
          notes: 'Hello World, I miss you !'
        },
        nativeAmount: '123456789000',
        currencyCode: 'RVN'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH' },
      'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH'
    ],
    'address & amount': [
      {
        publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
        nativeAmount: '123456780000'
      },
      'ravencoin:RTRDrDSJarK55BokzQVhScj9R77i9h1MJH?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#780972 explorer links': {
      address: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
      addressLink: {
        host: 'rvn.cryptoscope.io',
        path: '/address/',
        query: { address: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH' }
      },
      txid,
      transactionLink: {
        host: 'rvn.cryptoscope.io',
        path: '/tx/',
        query: { txid }
      }
    }
  },
  rejectUris: {
    '#737646 invalid addresses': [
      // A valid address with the last character changed
      ['RTRDrDSJarK55BokzQVhScj9R77i9h1MJq', 'InvalidPublicAddressError'],
      // Malformed strings
      ['R000notavalidrvnaddress', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      '#737653 receive address of a new wallet': {
        publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH'
      }
    },
    insufficientFunds: {
      '#737647 spend from an empty wallet': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: 'RTRDrDSJarK55BokzQVhScj9R77i9h1MJH',
            nativeAmount: '100000'
          }
        ]
      }
    }
  }
}
