import { expect } from 'chai'
import { EdgeFetchResponse } from 'edge-core-js/types'

import { makeResponseError } from '../../src/util/responseError'

describe('makeResponseError', function () {
  const makeResponse = (text: () => Promise<string>): EdgeFetchResponse => {
    // Only the parts the error reads:
    const response: unknown = { ok: false, status: 502, text }
    return response as EdgeFetchResponse
  }

  it('keeps the status when the body cannot be read', async function () {
    const error = await makeResponseError(
      makeResponse(async () => {
        throw new Error('connection reset')
      })
    )
    expect(error.message).to.equal(
      'HTTP 502: cannot read the response: Error: connection reset'
    )
  })

  it('shortens a long body', async function () {
    const error = await makeResponseError(
      makeResponse(async () => 'x'.repeat(5000))
    )
    expect(error.message).to.equal(`HTTP 502: ${'x'.repeat(500)}`)
  })
})
