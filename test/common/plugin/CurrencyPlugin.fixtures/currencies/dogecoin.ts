import {
  airbitzSeeds,
  FixtureType,
  key,
  makeFakeUtxo,
  mnemonics,
  txid
} from '../common'

export const dogecoin: FixtureType = {
  pluginId: 'dogecoin',
  WALLET_TYPE: 'wallet:dogecoin',
  WALLET_FORMAT: 'bip44',
  'Test Currency code': 'DOGE',
  key,
  xpub:
    'dgub8s1yRwSQGW6XecqnjJfWbi3zFWoJKnmW65rDE2eHj17zbJGetH64JZuPUaiL1cBe9BEKnpjT6n4Wo21WBuzZSaviF78bYfCxCS8p9bv5MZP',
  'invalid key name': {
    id: 'unknown',
    type: 'wallet:dogecoin',
    keys: {
      dogecoinKeyz: '12345678abcd',
      format: 'bip44'
    }
  },
  'invalid wallet type': {
    id: 'unknown',
    type: 'shitcoin',
    keys: { dogecoinKeyz: '12345678abcd' }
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
      'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
      { publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS', metadata: {} }
    ],
    'uri address': [
      'dogecoin:DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
      { publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS', metadata: {} }
    ],
    'uri address with amount': [
      'dogecoin:DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS?amount=12345.6789',
      {
        publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
        metadata: {},
        nativeAmount: '1234567890000',
        currencyCode: 'DOGE'
      }
    ],
    'uri address with amount, label & message': [
      'dogecoin:DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS?amount=1234.56789&label=Johnny%20Dogecoin&message=Hello%20World,%20I%20miss%20you%20!',
      {
        publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
        metadata: {
          name: 'Johnny Dogecoin',
          notes: 'Hello World, I miss you !'
        },
        nativeAmount: '123456789000',
        currencyCode: 'DOGE'
      }
    ]
  },
  encodeUri: {
    'address only': [
      { publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS' },
      'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS'
    ],
    'address & amount': [
      {
        publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
        nativeAmount: '123456780000'
      },
      'dogecoin:DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS?amount=1234.5678'
    ],
    'invalid currencyCode': [
      {
        publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
        nativeAmount: '123456780000',
        currencyCode: 'INVALID'
      }
    ]
  },
  explorers: {
    '#780957 explorer links': {
      address: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
      addressLink: {
        host: 'blockchair.com',
        path: '/dogecoin/address/DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
        query: { from: 'edgeapp' }
      },
      txid,
      transactionLink: {
        host: 'blockchair.com',
        path: `/dogecoin/transaction/${txid}`,
        query: { from: 'edgeapp' }
      }
    }
  },
  rejectUris: {
    '#737219 invalid addresses': [
      // A valid address with the last character changed
      ['DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnq', 'InvalidPublicAddressError'],
      // Malformed strings
      ['DnotARealDOGEaddress123', 'InvalidPublicAddressError'],
      ['notAnAddress', 'InvalidPublicAddressError'],
      // A Dash address
      ['XsQZMauZDDR1kaaxRWX51j1AxGFysB6SV7', 'InvalidPublicAddressError']
    ]
  },
  emptyWallet: {
    receiveAddress: {
      '#737226 receive address of a new wallet': {
        publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS'
      }
    },
    insufficientFunds: {
      '#737220 spend above the balance': {
        tokenId: null,
        spendTargets: [
          {
            publicAddress: 'DRg84CqtWTPyvuds8qFfShLJmxoL6VDnnS',
            nativeAmount: '10000000000' // 100 DOGE, from 2.306 DOGE
          }
        ],
        otherParams: { txOptions: { utxos: [makeFakeUtxo('230600000')] } }
      }
    }
  }
}
