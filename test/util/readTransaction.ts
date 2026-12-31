import { createHash, createPublicKey, verify } from 'crypto'
import { base16 } from 'rfc4648'

// This file checks what the engine signed, so it shares no code with it: it
// imports neither altcoin-js nor src/. All hex is lowercase.

export interface ReadInput {
  // The coin it spends
  txid: string
  vout: number

  scriptSig: string
  sequence: number

  // The items of its witness. Empty for an input that has none.
  witness: string[]
}

export interface ReadOutput {
  value: string
  script: string
}

export interface ReadTransaction {
  version: number
  inputs: ReadInput[]
  outputs: ReadOutput[]
  lockTime: number

  // Weight ÷ 4, rounded up
  virtualSize: number
}

/** The output that an input spends */
export type SpentCoin = ReadOutput

interface SigningRules {
  // The last byte of each signature
  hashType: number

  // On a chain that has one, every input is signed with the BIP143 digest, and
  // the id is part of the hash type in it
  forkId?: number
}

const SIGHASH_ALL: SigningRules = { hashType: 0x01 }

const signingRules: { [pluginId: string]: SigningRules | undefined } = {
  bitcoin: SIGHASH_ALL,
  // SIGHASH_ALL | SIGHASH_FORKID
  bitcoingold: { hashType: 0x41, forkId: 79 },
  dash: SIGHASH_ALL,
  digibyte: SIGHASH_ALL,
  dogecoin: SIGHASH_ALL,
  eboost: SIGHASH_ALL,
  feathercoin: SIGHASH_ALL,
  litecoin: SIGHASH_ALL,
  pivx: SIGHASH_ALL,
  qtum: SIGHASH_ALL,
  ravencoin: SIGHASH_ALL,
  ufo: SIGHASH_ALL,
  vertcoin: SIGHASH_ALL,
  zcoin: SIGHASH_ALL
}

// What comes before a compressed secp256k1 point in a DER public key
const PUBLIC_KEY_PREFIX = '3036301006072a8648ce3d020106052b8104000a032200'

// Half the order of secp256k1, rounded down
const HALF_ORDER = BigInt(
  '0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0'
)

/** Throws for an odd digit and for anything that is not hex */
const fromHex = (hex: string): Buffer => Buffer.from(base16.parse(hex))

const toHex = (bytes: Uint8Array): string =>
  base16.stringify(bytes).toLowerCase()

const sha256 = (data: Buffer): Buffer =>
  createHash('sha256').update(data).digest()

const doubleSha256 = (data: Buffer): Buffer => sha256(sha256(data))

const hash160 = (data: Buffer): string =>
  createHash('ripemd160').update(sha256(data)).digest('hex')

const uint32 = (value: number): Buffer => {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(value, 0)
  return out
}

const uint64 = (value: string): Buffer => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE(BigInt(value), 0)
  return out
}

const varInt = (value: number): Buffer => {
  if (value < 0xfd) return Buffer.from([value])
  if (value > 0xffff) throw new Error(`Length ${value} is not supported`)
  return Buffer.from([0xfd, value & 0xff, value >> 8])
}

const withLength = (data: Buffer): Buffer =>
  Buffer.concat([varInt(data.length), data])

/** Reads the bytes of a signed transaction. Throws unless it reads them all. */
export const readTransaction = (hex: string): ReadTransaction => {
  const bytes = fromHex(hex)
  let offset = 0

  const read = (length: number): Buffer => {
    const end = offset + length
    if (end > bytes.length) throw new Error('The transaction is cut short')
    const out = bytes.slice(offset, end)
    offset = end
    return out
  }
  const readUint32 = (): number => read(4).readUInt32LE(0)
  const readVarInt = (): number => {
    const first = read(1)[0]
    if (first < 0xfd) return first
    if (first > 0xfd) throw new Error('A length is not supported')
    return read(2).readUInt16LE(0)
  }
  const readHex = (): string => toHex(read(readVarInt()))
  const readList = <T>(readItem: () => T): T[] => {
    const out: T[] = []
    for (let left = readVarInt(); left > 0; --left) out.push(readItem())
    return out
  }

  const version = readUint32()

  // A segwit transaction has a zero marker where a legacy one counts its
  // inputs, and then a flag of 1
  const isSegwit = bytes[offset] === 0
  if (isSegwit && read(2)[1] !== 1) throw new Error('Unknown segwit flag')

  const inputs = readList(
    (): ReadInput => ({
      txid: toHex(Buffer.from(read(32)).reverse()),
      vout: readUint32(),
      scriptSig: readHex(),
      sequence: readUint32(),
      witness: []
    })
  )
  const outputs = readList(
    (): ReadOutput => ({
      value: read(8).readBigUInt64LE(0).toString(),
      script: readHex()
    })
  )

  const witnessStart = offset
  if (isSegwit) for (const input of inputs) input.witness = readList(readHex)
  // The marker and the flag weigh as much as the witnesses do
  const witnessSize = isSegwit ? 2 + offset - witnessStart : 0

  const lockTime = readUint32()
  if (offset !== bytes.length) throw new Error('Bytes follow the transaction')

  const weight = 4 * (bytes.length - witnessSize) + witnessSize
  return {
    version,
    inputs,
    outputs,
    lockTime,
    virtualSize: Math.ceil(weight / 4)
  }
}

/**
 * Splits a script that only pushes data, each push of 1 to 75 bytes. Returns
 * undefined for any other script.
 */
const readPushes = (script: string): string[] | undefined => {
  const bytes = fromHex(script)
  const out: string[] = []
  for (let offset = 0; offset < bytes.length; ) {
    const length = bytes[offset]
    const end = offset + 1 + length
    if (length < 1 || length > 75 || end > bytes.length) return
    out.push(toHex(bytes.slice(offset + 1, end)))
    offset = end
  }
  return out
}

interface FoundSignature {
  isSegwit: boolean

  // The hash that the public key must have
  keyHash: string

  // What is there for the signature and the public key, in that order. The
  // caller must check that there are two.
  items: string[]
}

/**
 * Finds what an input gives to unlock a P2PKH, P2WPKH or P2SH-P2WPKH coin.
 * Returns undefined for any other coin, or when the scriptSig or the witness
 * holds something where the coin takes nothing.
 */
const findSignature = (
  { scriptSig, witness }: ReadInput,
  script: string
): FoundSignature | undefined => {
  const pushes = readPushes(scriptSig)
  if (pushes == null) return

  const p2pkh = script.match(/^76a914([0-9a-f]{40})88ac$/)
  if (p2pkh != null) {
    if (witness.length > 0) return
    return { isSegwit: false, keyHash: p2pkh[1], items: pushes }
  }

  let program = script
  const p2sh = script.match(/^a914([0-9a-f]{40})87$/)
  if (p2sh != null) {
    if (pushes.length !== 1 || hash160(fromHex(pushes[0])) !== p2sh[1]) return
    program = pushes[0]
  } else if (pushes.length > 0) {
    return
  }
  const p2wpkh = program.match(/^0014([0-9a-f]{40})$/)
  if (p2wpkh == null) return
  return { isSegwit: true, keyHash: p2wpkh[1], items: witness }
}

/**
 * Whether the S of a DER signature is in the lower half of its range. Nodes do
 * not relay a signature with a higher one. The signature must be a valid one.
 */
const hasLowS = (signature: Buffer): boolean => {
  // A tag and a length for the whole, then a tag, a length and bytes for each
  // of R and S
  const rLength = signature[3]
  return BigInt(`0x${toHex(signature.slice(6 + rLength))}`) <= HALF_ORDER
}

const outpoint = ({ txid, vout }: ReadInput): Buffer =>
  Buffer.concat([fromHex(txid).reverse(), uint32(vout)])

const serializeOutputs = (outputs: ReadOutput[]): Buffer =>
  Buffer.concat(
    outputs.map(({ value, script }) =>
      Buffer.concat([uint64(value), withLength(fromHex(script))])
    )
  )

/** What a legacy signature covers: the transaction with one input's script */
const legacyPreimage = (
  tx: ReadTransaction,
  index: number,
  scriptCode: Buffer,
  hashType: number
): Buffer =>
  Buffer.concat([
    uint32(tx.version),
    varInt(tx.inputs.length),
    ...tx.inputs.map((input, i) =>
      Buffer.concat([
        outpoint(input),
        withLength(i === index ? scriptCode : Buffer.alloc(0)),
        uint32(input.sequence)
      ])
    ),
    varInt(tx.outputs.length),
    serializeOutputs(tx.outputs),
    uint32(tx.lockTime),
    uint32(hashType)
  ])

/** https://github.com/bitcoin/bips/blob/master/bip-0143.mediawiki */
const bip143Preimage = (
  tx: ReadTransaction,
  index: number,
  scriptCode: Buffer,
  value: string,
  hashType: number
): Buffer => {
  const input = tx.inputs[index]
  const sequences = tx.inputs.map(({ sequence }) => uint32(sequence))
  return Buffer.concat([
    uint32(tx.version),
    doubleSha256(Buffer.concat(tx.inputs.map(outpoint))),
    doubleSha256(Buffer.concat(sequences)),
    outpoint(input),
    withLength(scriptCode),
    uint64(value),
    uint32(input.sequence),
    doubleSha256(serializeOutputs(tx.outputs)),
    uint32(tx.lockTime),
    uint32(hashType)
  ])
}

/**
 * Tells for each input whether it is signed, by the chain's rules, with the key
 * that its coin pays. The coins are in the order of the inputs. An input is
 * false if its coin is not P2PKH, P2WPKH or P2SH-P2WPKH, if its public key is
 * not compressed, or if nodes would not relay its signature for a high S.
 */
export const verifyInputs = (
  tx: ReadTransaction,
  coins: SpentCoin[],
  pluginId: string
): boolean[] => {
  const rules = signingRules[pluginId]
  if (rules == null) throw new Error(`No signing rules for "${pluginId}"`)
  const { hashType, forkId } = rules
  if (coins.length !== tx.inputs.length) {
    throw new Error(`${coins.length} coins for ${tx.inputs.length} inputs`)
  }

  return tx.inputs.map((input, index) => {
    const { script, value } = coins[index]
    const found = findSignature(input, script)
    if (found == null || found.items.length !== 2) return false

    const [signature, publicKey] = found.items.map(fromHex)
    if (publicKey.length !== 33) return false
    if (hash160(publicKey) !== found.keyHash) return false
    if (signature[signature.length - 1] !== hashType) return false

    const scriptCode = fromHex(`76a914${found.keyHash}88ac`)
    const preimage =
      found.isSegwit || forkId != null
        ? bip143Preimage(
            tx,
            index,
            scriptCode,
            value,
            ((forkId ?? 0) << 8) | hashType
          )
        : legacyPreimage(tx, index, scriptCode, hashType)
    const key = createPublicKey({
      key: Buffer.concat([fromHex(PUBLIC_KEY_PREFIX), publicKey]),
      format: 'der',
      type: 'spki'
    })
    // The digest is a double SHA-256, and verify does the second one
    const der = signature.slice(0, -1)
    return verify('sha256', sha256(preimage), key, der) && hasLowS(der)
  })
}
