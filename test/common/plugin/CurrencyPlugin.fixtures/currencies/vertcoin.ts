import { airbitzSeeds, FixtureType, key, mnemonics, txid } from '../common'

export const vertcoin: FixtureType = {
  pluginId: 'vertcoin',
  WALLET_TYPE: 'wallet:vertcoin',
  WALLET_FORMAT: 'bip49',
  'Test Currency code': 'VTC',
  key,
  xpub:
    'xpub6CwxajjXauF1zuU2HBmFr2jKzm3nQjyrX8Uc1xHjdjzT5GNDA6ZHbAACN9Hkyr2BUsRt7QgVzsVy26Juv2UA1a64NP16ZAvhJoudRPXHJdA',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:vertcoin',
    keys: {
      vertcoinKeyz: '12345678abcd',
      format: 'bip49'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { vertcoinKeyz: '12345678abcd' }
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
      '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
      { publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N', metadata: {} }
    ],
    'segwit address only': [
      'vtc1qnc69ewrhhy9cpytpjdrflswchqarqtf7syjgj8',
      {
        publicAddress: 'vtc1qnc69ewrhhy9cpytpjdrflswchqarqtf7syjgj8',
        metadata: {}
      }
    ],
    'uri address': [
      'vertcoin:35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
      { publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N', metadata: {} }
    ],
    'uri address with amount': [
      'vertcoin:35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N?amount=12345.6789',
      {
        publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'VTC'
      }
    ],
    'uri address with amount, label & message': [
      'vertcoin:35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N?amount=1234.56789&label=Johnny%20Vertcoin&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
        metadata: {
          name: 'Johnny Vertcoin',
          notes: 'Hello World, I miss you !'
        },
        nativeAmount: '123456789000',
        currencyCode: 'VTC'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N' },
      '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N'
    ],
    'address & amount': [
      {
        publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
        nativeAmount: '123456780000'
      },
      'vertcoin:35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#780980 explorer links': {
      address: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
      addressLink: {
        host: 'insight.vertcoin.org',
        path: '/address/35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N'
      },
      txid,
      transactionLink: { host: 'insight.vertcoin.org', path: `/tx/${txid}` }
    }
  },
  rejectUris: {
    '#737883 invalid addresses': [
      // Valid addresses with the last character changed
      ['35eyFRbyrX8me5mAzHN4553BY6PWvjqf5q', 'InvalidPublicAddressError'],
      [
        'vtc1qnc69ewrhhy9cpytpjdrflswchqarqtf7syjgjq',
        'InvalidPublicAddressError'
      ],
      // Malformed strings
      ['vtc1zzznotarealaddress999', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      // The case expects a P2PKH address on page three, but a bip49 wallet holds
      // no bip44 key and has none. The chain has only one P2SH version byte, so
      // there is no legacyAddress either.
      '#737890 receive address of a new wallet': {
        publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
        segwitAddress: 'vtc1qnc69ewrhhy9cpytpjdrflswchqarqtf7syjgj8'
      }
    },
    insufficientFunds: {
      '#737884 spend from an empty wallet': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: '35eyFRbyrX8me5mAzHN4553BY6PWvjqf5N',
            nativeAmount: '100000'
          }
        ]
      }
    }
  }
}
