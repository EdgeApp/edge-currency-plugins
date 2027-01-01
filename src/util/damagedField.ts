/**
 * Names the field that a cleaner refused, for a log line. Nothing else of the
 * error is safe there: it quotes the value, its path can hold a script, and
 * users send their logs. This relies on how `cleaners` words a path.
 */
export function nameDamagedField(error: unknown): string {
  const match = / at (?:JSON\.parse\(\))?\.([A-Za-z]\w*)(?:[.[].*)?$/s.exec(
    String(error)
  )
  return match == null ? 'the whole row is damaged' : `${match[1]} is damaged`
}
