import { EdgeIo } from 'edge-core-js/types'
import { base16 } from 'rfc4648'

/** What a sweep's transaction carries, so the engine can sign it. */
export interface SweepKeyTicket {
  id: string // hex
  pad: string // hex
}

/** Holds the private keys (WIFs) of the sweeps the user has yet to confirm. */
export interface SweepKeyStore {
  add: (wifs: string[]) => SweepKeyTicket
  get: (ticket: SweepKeyTicket) => string[] | undefined
  remove: (ticket: SweepKeyTicket) => void
}

/**
 * Nothing tells the engine that the user cancelled a sweep, so it cannot know
 * when to drop the keys. It keeps them combined with a random pad as long as
 * they are, which only the transaction carries. Neither half says anything
 * about the keys alone, and a cancelled sweep's transaction takes its half
 * with it.
 */
export const makeSweepKeyStore = (io: EdgeIo): SweepKeyStore => {
  const paddedKeys = new Map<string, Buffer>()

  const applyPad = (data: Buffer, pad: Buffer): Buffer => {
    if (pad.length !== data.length) {
      throw new Error('Sweep: the pad does not fit the private keys')
    }
    return Buffer.from(data.map((byte, i) => byte ^ pad[i]))
  }

  return {
    add(wifs) {
      const data = Buffer.from(JSON.stringify(wifs), 'utf8')
      // A new id each time, since the same sweep made twice has two pads:
      const id = base16.stringify(io.random(16))
      const pad = Buffer.from(io.random(data.length))
      paddedKeys.set(id, applyPad(data, pad))
      return { id, pad: base16.stringify(pad) }
    },

    get({ id, pad }) {
      const padded = paddedKeys.get(id)
      if (padded == null) return
      return JSON.parse(
        applyPad(padded, Buffer.from(base16.parse(pad))).toString()
      )
    },

    remove({ id }) {
      paddedKeys.delete(id)
    }
  }
}
