interface UriParts {
  /** With its `://`, or empty. */
  scheme: string

  /** The user name and password, without the `@` that ends them. */
  userInfo: string

  /** With its port. Undefined when the URI can be read in two ways. */
  host?: string

  /** The path, query and fragment, from the separator that ends the host. */
  rest: string
}

/**
 * Takes a URI apart. One with an `@` after its first path, query or fragment
 * separator can be read in two ways, since that `@` can belong to either side.
 * Its `userInfo` and `rest` hold all that can belong to them, so they overlap.
 *
 * Avoids the global `URL` class, which is not guaranteed to exist in all
 * runtime environments.
 */
const splitUri = (uri: string): UriParts => {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(uri)?.[0] ?? ''
  const body = uri.slice(scheme.length)
  const [authority] = body.split(/[/\\?#]/)
  const lastAt = body.lastIndexOf('@')
  return {
    scheme,
    userInfo: body.slice(0, Math.max(0, lastAt)),
    host: lastAt > authority.length ? undefined : authority.slice(lastAt + 1),
    rest: body.slice(authority.length)
  }
}

/**
 * Shortens a server URI to what a log or an error needs to say which server it
 * is about: the scheme, host and port. The host of a URI that can be read in
 * two ways is shown as `(hidden)`.
 */
export const sanitizeServerUri = (uri: string): string => {
  const { scheme, host = '(hidden)' } = splitUri(uri)
  return scheme + host
}

/**
 * Shortens the URIs in a message that other code wrote, such as the errors
 * `fetch` rejects with.
 *
 * It finds a URI by its `scheme://`, whose slashes JSON may have escaped, and
 * takes it to end at a space or a double quote. Pass the `uri` the message is
 * about where that is at hand: it can hold a space itself, and a server can
 * quote a part of it, which then shows as `(hidden)`. So does the `key`, if
 * one was sent beside the URI. The scheme's length is limited because a message
 * can hold a whole transaction, and the search would otherwise start over at
 * each of its characters.
 */
export const sanitizeMessageUris = (
  message: string,
  uri = '',
  key = ''
): string => {
  if (uri !== '') message = hideUriParts(message, uri, key)

  // Most messages hold no URI, which is much quicker to see this way:
  if (!/:(?:\\*\/){2}/.test(message)) return message
  return message.replace(
    /[a-z][a-z0-9+.-]{0,30}:(?:\\*\/){2}[^\s"]+/gi,
    match => sanitizeServerUri(match.replace(/:(?:\\*\/){2}/, '://'))
  )
}

/** The shortest part to hide, counting the separators around it. */
const MIN_PART_LENGTH = 6

/**
 * The most text of a URI to look for, since engines refuse a large pattern. A
 * message that quotes more different pieces than that is hidden.
 */
const MAX_PIECES_LENGTH = 10000

/** What the plugin puts before a server's error, and looks for later. */
export const BLOCKBOOK_ERROR_PREFIX = 'Blockbook Error: '

/** What stands between the pieces of a URI, as it is or encoded. */
const SEPARATOR =
  '(?:[/\\\\?#&=:@]|%(?:2[fF]|5[cC]|3[fF]|23|26|3[dD]|3[aA]|40))'

/** An escape in JSON or in a URI, at the end of a text. */
const ENDS_WITH_ESCAPE = /(?:\\[bfnrt]|\\u[0-9a-f]{4}|%[0-9a-f]{2})$/i

/** What ends the scheme of a URI, whose slashes JSON may have escaped. */
const SCHEME_END = ':(?:\\\\*/){2}'

/**
 * Shortens a URI in a message, and hides its parts where the message quotes
 * them by themselves, as they stand in the URI or decoded: the user name and
 * password, the path, query and fragment, and the pieces between separators,
 * alone or in a row.
 *
 * Leaves the scheme and host alone, and a part that is too short. It also
 * leaves a plain lower-case word of up to 12 letters from the path, query or
 * fragment, such as `websocket`, which a message can hold for other reasons.
 */
const hideUriParts = (message: string, uri: string, key: string): string => {
  const { scheme, userInfo, host = '', rest } = splitUri(uri)

  // The message can go on with a longer URI, so end the host with a slash,
  // where the search for other URIs cuts what follows. A URI that ends with its
  // host gets none, since the message can name a longer host:
  const short = sanitizeServerUri(uri) + (rest === '' ? '' : '/')
  const noScheme = uri.slice(scheme.length)
  for (const text of [noScheme, decodePart(noScheme)].flatMap(listSpellings)) {
    message = message
      .split(scheme + text)
      .join(short)
      // A library can report another scheme:
      .split('://' + text)
      .join('://' + short.slice(scheme.length))
  }

  const isQuoted = (text: string): boolean =>
    text !== '' && message.includes(text)
  // What hides as a whole, also where it ends with a separator or holds the
  // host's name:
  const [user] = userInfo.split(':')
  const whole = [user, userInfo.slice(user.length + 1), key]
  const secrets = [...whole, ...whole.map(decodePart), ...listPieces(userInfo)]
  const withHost = [rest, ...rest.split(/[?#]/)]
    .map(text => text.replace(/^[/\\?#]/, ''))
    .filter(text => host !== '' && text.includes(host))
  const pieces: string[] = []
  let length = 0
  for (const piece of new Set(
    [...secrets, ...withHost, ...listPieces(rest)].flatMap(listSpellings)
  )) {
    if (!isQuoted(piece)) continue
    pieces.push(piece)
    length += piece.length
    if (length > MAX_PIECES_LENGTH) return '(hidden)'
  }
  if (pieces.length === 0) return message

  // What stays as it is, also where a piece repeats a word of it. URL parsers
  // write the host in lower case, and so do their errors:
  const kept = [host, host.toLowerCase()]
    .flatMap(text => [text, text.replace(/:\d+$/, '')])
    .concat(scheme, BLOCKBOOK_ERROR_PREFIX)
    .filter(text => text !== '')

  // A piece can begin with a kept text, and go on:
  const longer = pieces.filter(piece =>
    kept.some(text => piece.length > text.length && piece.startsWith(text))
  )
  const anyPiece = `(?:${anyOf(longer)}|(?!${anyOf(kept)})${anyOf(pieces)})`
  const anyRow = `(${anyPiece})(?:${SEPARATOR}+${anyPiece})*`
  // What stands around a row counts for its length, and five are enough:
  const around = `(?:(?!${SCHEME_END})${SEPARATOR}){0,5}`
  const search = new RegExp(
    `(${around})(${anyRow})${around}|${anyOf(kept)}`,
    'g'
  )

  let out = ''
  let end = 0
  while (true) {
    const match = search.exec(message)
    if (match == null) return out + message.slice(end)
    const [all, before, row, first] = match
    if (row == null) continue

    // A short piece can also be the end of a word, such as a port or `https`.
    // An escape before it, such as `\n` or `%20`, is not part of a word:
    const previous = message.slice(Math.max(0, match.index - 6), match.index)
    const isEndOfWord =
      before === '' &&
      first.length < MIN_PART_LENGTH &&
      /[a-z0-9]$/i.test(previous) &&
      !ENDS_WITH_ESCAPE.test(previous)
    const isPlain = /^[a-z]{1,12}$/.test(row) && !secrets.includes(row)
    if (isEndOfWord || isPlain || all.length < MIN_PART_LENGTH) {
      // A longer piece can start in the middle of this one:
      search.lastIndex = match.index + 1
      continue
    }
    out += message.slice(end, match.index) + before + '(hidden)'
    end = match.index + before.length + row.length

    // A row with the start of another URI takes the rest of it along, since the
    // search for other URIs no longer finds it. That URI can also have just its
    // scheme in the row:
    const next = message.slice(end, end + 9)
    if (
      new RegExp(SCHEME_END).test(row) ||
      new RegExp(`^${SCHEME_END}`).test(next)
    ) {
      while (/[^\s"]/.test(message.charAt(end))) ++end
    }
    search.lastIndex = end
  }
}

/** A pattern for any of some texts, the longest first. */
const anyOf = (texts: string[]): string =>
  texts.length === 0
    ? '(?!)'
    : `(?:${[...texts]
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join('|')})`

/** JSON writes a double quote or a backslash in another way. */
const listSpellings = (text: string): string[] => [
  text,
  JSON.stringify(text).slice(1, -1)
]

/**
 * Lists what stands between the separators of a part of a URI, as it is and
 * decoded. What was encoded more than once shows its separators later.
 */
const listPieces = (text: string, decodings = 2): string[] =>
  text.split(new RegExp(SEPARATOR)).flatMap(piece => {
    const decoded = decodePart(piece)
    return decodings === 0 || decoded === piece
      ? [piece]
      : [piece, ...listPieces(decoded, decodings - 1)]
  })

const escapeRegExp = (text: string): string =>
  text.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')

/** Undoes percent-encoding, or returns the text as it is if that is broken. */
const decodePart = (part: string): string => {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/**
 * An error from other code, fit to log or to pass on. It is the original when
 * its message holds nothing to shorten, it holds no other errors, and its own
 * fields are only numbers, as in an error from `cleaners`. Otherwise it is a
 * new one that keeps only the name and the shortened message, since the stack
 * repeats the message, and a field or another error can hold a URI too.
 */
export const sanitizeErrorUris = (
  error: unknown,
  uri?: string,
  key?: string
): Error => {
  const original = error instanceof Error ? error : new Error(String(error))
  const message = sanitizeMessageUris(original.message, uri, key)
  if (
    message === original.message &&
    !('cause' in original) &&
    !('errors' in original) &&
    Object.values(original).every(value => typeof value === 'number')
  ) {
    return original
  }
  const shortened = new Error(message)
  if (original.name !== 'Error') shortened.name = original.name
  return shortened
}
