import { asValue } from 'cleaners'

// Kept apart from `plugin/types.ts`, which imports the database cleaners that
// need this one.
export const asCurrencyFormat = asValue('bip32', 'bip44', 'bip49', 'bip84')
