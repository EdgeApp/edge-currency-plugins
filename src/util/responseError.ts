import { EdgeFetchResponse } from 'edge-core-js/types'

const MAX_TEXT_LENGTH = 500

/** What the server said, in a form that is fit to log. */
export const readResponseText = async (
  response: EdgeFetchResponse
): Promise<string> => {
  // The status is worth reporting even when the body cannot be read:
  const text = await response
    .text()
    .catch((error: unknown) => `cannot read the response: ${String(error)}`)
  // A server can echo the transaction it refused, which stays out of the log:
  return text.replace(/[0-9a-f]{100,}/gi, '[hex]').slice(0, MAX_TEXT_LENGTH)
}

/** An error that says what the server said, for a response that is not ok. */
export const makeResponseError = async (
  response: EdgeFetchResponse
): Promise<Error> =>
  new Error(`HTTP ${response.status}: ${await readResponseText(response)}`)

/**
 * The reason a node gives for refusing a transaction, such as `-26: dust`.
 *
 * The rest of a response can be anything, such as a proxy's HTML page, so
 * only this part belongs in an error the user sees.
 */
export const findNodeReason = (text: string): string | undefined =>
  /(?:^|[\s":])(-\d+: [^"<>\\\r\n]{1,100})/.exec(text)?.[1]
