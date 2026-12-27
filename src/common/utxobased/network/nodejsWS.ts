import WS from 'ws'

import { InnerSocket, InnerSocketCallbacks, ReadyState } from './types'

export function setupWS(
  uri: string,
  callbacks: InnerSocketCallbacks
): InnerSocket {
  const ws = new WS(uri, {
    headers: {
      'User-Agent': 'NodeJS-WS-agent'
    }
  })

  ws.on('open', () => {
    callbacks.onOpen()
  })
  ws.on('message', (data: WS.Data) => {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    callbacks.onMessage(data.toString())
  })
  ws.on('error', error => {
    callbacks.onError(error)
  })
  ws.on('close', (code: number, reason: string) => {
    callbacks.onClose(code, reason)
  })

  return {
    get readyState(): ReadyState {
      switch (ws.readyState) {
        case WS.CONNECTING:
          return ReadyState.CONNECTING
        case WS.OPEN:
          return ReadyState.OPEN
        case WS.CLOSING:
          return ReadyState.CLOSING
        case WS.CLOSED:
        default:
          return ReadyState.CLOSED
      }
    },

    disconnect(): void {
      if (
        ws == null ||
        ws.readyState === WS.CLOSING ||
        ws.readyState === WS.CLOSED
      )
        return
      ws.removeAllListeners()
      // Closing a socket that has not opened yet aborts its handshake, which
      // ws reports as an error event. This close is the one asking for that
      // abort, so there is nothing to handle, but an error event with no
      // listener would throw:
      ws.on('error', () => {})
      ws.close()
    },

    send(data: string): void {
      ws.send(data)
    }
  }
}
