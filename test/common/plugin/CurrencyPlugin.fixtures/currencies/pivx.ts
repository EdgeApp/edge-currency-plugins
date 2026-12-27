import { airbitzSeeds, FixtureType, key, mnemonics, txid } from '../common'

export const pivx: FixtureType = {
  pluginId: 'pivx',
  WALLET_TYPE: 'wallet:pivx',
  WALLET_FORMAT: 'bip44',
  'Test Currency code': 'PIVX',
  key,
  xpub:
    'ToEA6kcDFN9SB2NUcMZHoteBtGUQuhhJqJsKrzix2JFMKQZ27vLMVZ1QtngC3q7zSAS35EcP2EH338RGsRdUhopxCQf6LWmiCJu63wCHRXhXU4N',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:pivx',
    keys: {
      pivxKeyz: '12345678abcd',
      format: 'bip44'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { pivxKeyz: '12345678abcd' }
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
      'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
      { publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A', metadata: {} }
    ],
    'uri address': [
      'pivx:DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
      { publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A', metadata: {} }
    ],
    'uri address with amount': [
      'pivx:DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A?amount=12345.6789',
      {
        publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'PIVX'
      }
    ],
    'uri address with amount, label & message': [
      'pivx:DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A?amount=1234.56789&label=Johnny%20Pivx&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
        metadata: { name: 'Johnny Pivx', notes: 'Hello World, I miss you !' },
        nativeAmount: '123456789000',
        currencyCode: 'PIVX'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A' },
      'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A'
    ],
    'address & amount': [
      {
        publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
        nativeAmount: '123456780000'
      },
      'pivx:DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#781083 explorer links': {
      address: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
      addressLink: {
        host: 'explorer.duddino.com',
        path: '/address/DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A'
      },
      txid,
      transactionLink: { host: 'explorer.duddino.com', path: `/tx/${txid}` }
    }
  },
  rejectUris: {
    // The case also expects a Dogecoin address to be rejected. PIVX and Dogecoin
    // share the P2PKH version byte 0x1e, so a Dogecoin address is a valid PIVX
    // address and cannot be rejected.
    '#737554 invalid addresses': [
      // A valid address with the last character changed
      ['DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7q', 'InvalidPublicAddressError'],
      // Malformed strings
      ['D000notarealaddress', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      '#737561 receive address of a new wallet': {
        publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A'
      }
    },
    insufficientFunds: {
      '#737555 spend from an empty wallet': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: 'DJUL5gWQG7Bho8W2vzCGj8S5LvQJ5Cwu7A',
            nativeAmount: '100000'
          }
        ]
      }
    }
  }
}
