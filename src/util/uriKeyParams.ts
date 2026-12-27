import parse from 'url-parse'

import { sanitizeUri } from './sanitizeUri'

/**
 * The service that issued each key. A key goes only to its own service, so a
 * custom server URI cannot collect it by naming the placeholder.
 */
const KEY_PARAM_DOMAINS = new Map<string, string>([
  ['nowNodesApiKey', 'nownodes.io']
])

const isKeyAllowed = (uri: string, keyIndex: string): boolean => {
  const domain = KEY_PARAM_DOMAINS.get(keyIndex)
  if (domain == null) return false
  const { hostname } = parse(uri)
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

export function getUriKeyParams(uri: string): string[] {
  const params = uri.match(/%\{(\w|\d)+\}/g)
  return params ?? []
}

export function replaceKeyParams<T extends string>(
  uri: string,
  options: { [P in T]?: string }
): string {
  const keyParams = getUriKeyParams(uri)

  for (const keyParam of keyParams) {
    const keyIndex = keyParam.replace(/%|{|}/g, '') as T
    if (!isKeyAllowed(uri, keyIndex))
      throw new Error(`Key not allowed for connection URI ${sanitizeUri(uri)}`)
    const key: string | undefined = options[keyIndex]
    if (key == null)
      throw new Error(`Missing key for connection URI ${sanitizeUri(uri)}`)
    uri = uri.replace(keyParam, key)
  }

  return uri
}
