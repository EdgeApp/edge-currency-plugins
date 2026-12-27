import { EdgeFetchResponse } from 'edge-core-js/types'

/** How much of an error body reaches an error message or the log. */
const MAX_ERROR_TEXT = 200

/** The start of a refused request's body, which may be a whole error page. */
export const readErrorText = async (
  response: EdgeFetchResponse
): Promise<string> => truncateErrorText(await response.text())

export const truncateErrorText = (text: string): string =>
  text.slice(0, MAX_ERROR_TEXT)
