import { expect } from 'chai'

import { makeFailureReporter } from '../../src/util/failureReporter'
import { makeRecordingLog } from '../utils'

describe('makeFailureReporter', function () {
  it('counts a failure that repeats, and each cause apart', function () {
    const { log, lines } = makeRecordingLog()
    const report = makeFailureReporter(log)

    for (let count = 0; count < 100; ++count) {
      report('Cannot save', new Error('disk full'))
    }
    report('Cannot save', new Error('disk gone'))

    expect(lines).to.deep.equal([
      { level: 'error', text: 'Cannot save Error: disk full' },
      { level: 'error', text: 'Cannot save (10 times) Error: disk full' },
      { level: 'error', text: 'Cannot save (100 times) Error: disk full' },
      { level: 'error', text: 'Cannot save Error: disk gone' }
    ])
  })
})
