/**
 * Strips anything from a server URI that might contain credentials, because
 * logs and `dumpData()` get copied into support tickets.
 *
 * Keeps only the scheme, host and port. A path can carry a key as easily as a
 * query can. Avoids the global `URL` class, which is not guaranteed to exist
 * in all runtime environments.
 */
export const sanitizeServerUri = (uri: string): string =>
  uri.replace(
    /^((?:[a-z][a-z0-9+.-]*:\/\/)?)(?:[^/?#]*@)?([^/?#]*)[\s\S]*$/i,
    '$1$2'
  )
