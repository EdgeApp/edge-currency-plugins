/**
 * What a request fails with when the server answers it with an error, such as
 * for a transaction it does not have. Electrum puts the error beside the
 * result, and Blockbook inside it. A request with no answer fails otherwise.
 */
export class ServerRefusalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServerRefusalError'
  }
}
