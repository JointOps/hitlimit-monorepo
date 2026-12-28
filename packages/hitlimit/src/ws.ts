import type { IncomingMessage } from 'http'
import type { RawData, WebSocket, WebSocketServer } from 'ws'
import type { HitLimitInfo } from '@joint-ops/hitlimit-types'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type LimiterControls, type PointsOptions } from './core/controls.js'
import { messageLimiter, type MessageLimitOptions, type OnLimit } from './core/messages.js'
import { defaultKeyFor } from './node-address.js'

export type { HitLimitInfo, ConsumeOptions, ConsumeResult, PointsOptions, OnLimit }

/** Options of {@link limitMessages}: the limiter's own, `key(socket, request)`, `cost(message, socket, request)` and `onLimit`. */
export type WsLimitOptions = MessageLimitOptions<WebSocket, IncomingMessage, RawData>

/** `get`, `reset`, `consume`, `penalty`, `reward` and `block` for the keys messages are counted under (strings only). */
export type MessageControls = Pick<LimiterControls<string>, 'get' | 'reset' | 'consume' | 'penalty' | 'reward' | 'block'>

/**
 * Limits the messages clients send on the connections of a `WebSocketServer` from the `ws`
 * package. A message over the limit never reaches your `message` listeners.
 *
 * Applies to connections made after the call; call it before or after adding your own
 * `connection` listener. Connection attempts are HTTP requests: limit those with the
 * adapter of the server that handles the upgrade.
 *
 *     const wss = new WebSocketServer({ port: 8080 })
 *     limitMessages(wss, { limit: 20, window: '10s', onLimit: 'close' })
 */
export function limitMessages(wss: WebSocketServer, options: WsLimitOptions = {}): MessageControls {
  const limiter = messageLimiter<WebSocket, IncomingMessage, RawData>(options, {
    name: '@joint-ops/hitlimit/ws',
    close: (socket, code, reason) => socket.close(code, reason),
    pause: socket => socket.pause(),
    resume: socket => socket.resume()
  })
  const address = options.key === undefined ? defaultKeyFor({ trustProxy: options.trustProxy, ipv6Subnet: options.ipv6Subnet }) : () => ''
  const listAddress = limiter.needsListAddress ? defaultKeyFor({ trustProxy: options.trustProxy, ipv6Subnet: false }) : () => ''

  // First in line, so messages are limited whichever listener the app adds them in
  wss.prependListener('connection', (socket: WebSocket, request: IncomingMessage) => {
    const connection = limiter.connect(request, address(request), listAddress(request))
    const emit = socket.emit
    socket.emit = function (this: WebSocket, event: string | symbol, ...args: any[]): boolean {
      if (event === 'message') {
        connection.receive(socket, args[0], () => emit.call(socket, event, ...args))
        return true
      }
      if (event === 'close') {
        connection.after(() => emit.call(socket, event, ...args))
        return true
      }
      return emit.call(this, event, ...args)
    }
  })

  const { get, reset, consume, penalty, reward, block } = limiterControls(limiter.config)
  return { get, reset, consume, penalty, reward, block } as unknown as MessageControls
}
