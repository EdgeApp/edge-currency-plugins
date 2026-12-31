/**
 * Shortens a server URI to what a log or an error needs to say which server it
 * is about: the scheme, host and port.
 *
 * A URI with an `@` after its first path, query or fragment separator can be
 * read in two ways, so its host is shown as `(hidden)`. Avoids the global `URL`
 * class, which is not guaranteed to exist in all runtime environments.
 */
export const sanitizeServerUri = (uri: string): string => {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(uri)?.[0] ?? ''
  const rest = uri.slice(scheme.length)
  const [authority] = rest.split(/[/\\?#]/)

  // An `@` past the first separator can belong to either side of it:
  if (rest.lastIndexOf('@') > authority.length) return `${scheme}(hidden)`

  return scheme + authority.slice(authority.lastIndexOf('@') + 1)
}

/**
 * Shortens the URIs in a message that other code wrote, such as the errors
 * `fetch` rejects with.
 *
 * It finds a URI by its `scheme://` and takes it to end at a space or a double
 * quote, so pass the `uri` the message is about where that is at hand. The
 * scheme's length is limited because a message can hold a whole transaction,
 * and the search would otherwise start over at each of its characters.
 */
export const sanitizeMessageUris = (message: string, uri?: string): string => {
  if (uri != null && uri !== '') {
    // The message can go on with a longer URI, so end the host with a slash,
    // where the search below cuts what follows:
    message = message.split(uri).join(`${sanitizeServerUri(uri)}/`)
  }
  return message.replace(
    /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"]+/gi,
    sanitizeServerUri
  )
}

/**
 * An error from other code, fit to log or to pass on. It is the original when
 * its message holds nothing to shorten, it has no `cause`, and its own fields
 * are only numbers, as in an error from `cleaners`. Otherwise it is a new one
 * that keeps only the shortened message, since the stack repeats the message,
 * and a field or a `cause` can hold a URI too.
 */
export const sanitizeErrorUris = (error: unknown, uri?: string): Error => {
  const original = error instanceof Error ? error : new Error(String(error))
  const message = sanitizeMessageUris(original.message, uri)
  return message === original.message &&
    !('cause' in original) &&
    Object.values(original).every(value => typeof value === 'number')
    ? original
    : new Error(message)
}
