import { sanitizeServerUri } from './sanitizeServerUri'

export function getUriKeyParams(uri: string): string[] {
  const params = uri.match(/%\{(\w|\d)+\}/g)
  return params ?? []
}

export function replaceKeyParams<T extends string>(
  uri: string,
  options: { [P in T]?: string }
): string {
  const keyParams = getUriKeyParams(uri)
  // The address as configured, since the loop changes `uri`:
  const safeUri = sanitizeServerUri(uri)

  for (const keyParam of keyParams) {
    const keyIndex = keyParam.replace(/%|{|}/g, '') as T
    const key: string | undefined = options[keyIndex]
    if (key == null) {
      throw new Error(`Missing key ${keyIndex} for connection URI ${safeUri}`)
    }
    uri = uri.replace(keyParam, key)
  }

  return uri
}
