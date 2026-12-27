/**
 * Reduces a server URI to its scheme and host, for logs, error messages and
 * data dumps. Hosted nodes carry their API key in the credentials, the path
 * or the query, so none of those may reach a log. A dropped path shows as
 * `/...`, which keeps two servers on one host recognizable as such.
 *
 * Avoids the global `URL` class since it is not guaranteed to exist in all
 * runtime environments.
 */
export const sanitizeUri = (uri: string): string => {
  const match = uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)(.*)$/)
  if (match == null) return '(invalid uri)'
  const [, scheme, authority, rest] = match
  const host = authority.slice(authority.lastIndexOf('@') + 1)
  return `${scheme}${host}${rest === '' || rest === '/' ? '' : '/...'}`
}
