import { airbitzSeeds, FixtureType, key, mnemonics, txid } from '../common'

export const dash: FixtureType = {
  pluginId: 'dash',
  WALLET_TYPE: 'wallet:dash',
  WALLET_FORMAT: 'bip44',
  'Test Currency code': 'DASH',
  key,
  xpub:
    'drkpRzaNX1mTVUpavncRFtHomv9TJ9UHiXVeeYjEF7wgfZUZKNjmAURMsbjtMS3o83cqSdZ7QhGi6M23paLf9xxjY1kPgG6beVPo6XwZtefirSj',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:dash',
    keys: {
      dashKeyz: '12345678abcd',
      format: 'bip44'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { dashKeyz: '12345678abcd' }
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
      'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
      { publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7', metadata: {} }
    ],
    'uri address': [
      'dash:XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
      { publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7', metadata: {} }
    ],
    'uri address with amount': [
      'dash:XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7?amount=12345.6789',
      {
        publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'DASH'
      }
    ],
    'uri address with amount, label & message': [
      'dash:XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7?amount=1234.56789&label=Johnny%20Dash&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
        metadata: { name: 'Johnny Dash', notes: 'Hello World, I miss you !' },
        nativeAmount: '123456789000',
        currencyCode: 'DASH'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7' },
      'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7'
    ],
    'address & amount': [
      {
        publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
        nativeAmount: '123456780000'
      },
      'dash:XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#781047 explorer links': {
      address: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
      addressLink: {
        host: 'blockchair.com',
        path: '/dash/address/XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
        query: { from: 'edgeapp' }
      },
      txid,
      transactionLink: {
        host: 'blockchair.com',
        path: `/dash/transaction/${txid}`,
        query: { from: 'edgeapp' }
      }
    }
  },
  rejectUris: {
    '#737178 invalid addresses': [
      // A valid address with the last character changed
      ['XsQZMauZDDR1kaaxRWX51j1AxGFysB6SVq', 'InvalidPublicAddressError'],
      // Malformed strings
      ['XnotAvalidDASHaddress123', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError'],
      // Bitcoin and Dogecoin addresses
      [
        'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
        'InvalidPublicAddressError'
      ],
      ['DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      '#737185 receive address of a new wallet': {
        publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7'
      }
    },
    insufficientFunds: {
      '#737179 spend from an empty wallet': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: 'XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7',
            nativeAmount: '100000'
          }
        ]
      }
    }
  }
}
