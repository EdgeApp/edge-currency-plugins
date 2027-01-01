import { expect } from 'chai'
import { EdgeLog } from 'edge-core-js/types'
import { inspect } from 'util'

/** What the tests add to their server addresses, around the host. */
const EXTRAS = ['middle', 'suffix', 'otherKey7']

export interface LogRecorder {
  log: EdgeLog
  lines: string[]
  /** Checks a line was logged, and that every line shows short addresses. */
  expectShortLine: (text: string) => void
}

/** Prints a value whole, since `inspect` cuts long arrays and strings. */
const show = (value: unknown): string =>
  inspect(value, { depth: 10, maxArrayLength: null, maxStringLength: null })

/** Checks that a value shows its server addresses shortened. */
export const expectShortened = (value: unknown): void => {
  const text = show(value)
  for (const extra of EXTRAS) expect(text).to.not.include(extra)
}

/** Keeps every line that is logged, at any level. */
export const makeLogRecorder = (): LogRecorder => {
  const lines: string[] = []
  const record = (...args: unknown[]): void => {
    lines.push(
      args.map(arg => (typeof arg === 'string' ? arg : show(arg))).join(' ')
    )
  }
  return {
    log: Object.assign(record.bind(null), {
      breadcrumb: record,
      crash: record,
      error: record,
      warn: record
    }),
    lines,
    expectShortLine(text) {
      expect(lines.some(line => line.includes(text))).to.equal(
        true,
        `no line has "${text}":\n${lines.join('\n')}`
      )
      expectShortened(lines)
    }
  }
}
