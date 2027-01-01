/**
 * Strips anything from a server URI that might contain credentials, because
 * logs and `dumpData()` get copied into support tickets.
 *
 * Keeps only the scheme, host and port. A path can carry a key as easily as a
 * query can. Avoids the global `URL` class, which is not guaranteed to exist
 * in all runtime environments.
 */
export const sanitizeServerUri = (uri: string): string => {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(uri)?.[0] ?? ''
  const rest = uri.slice(scheme.length)
  const [authority] = rest.split(/[/?#]/)

  // An `@` past the first separator ends a password that holds the separator,
  // or belongs to the path. Either side of it could be the secret, so neither
  // is shown:
  if (rest.lastIndexOf('@') > authority.length) return `${scheme}(hidden)`

  return scheme + authority.slice(authority.lastIndexOf('@') + 1)
}
