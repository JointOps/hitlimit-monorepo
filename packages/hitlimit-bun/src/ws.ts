import type { ServerWebSocket, WebSocketHandler } from 'bun'
import type { HitLimitInfo } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { withIpv6Subnet } from './core/client-ip.js'
import { messageLimiter, type MessageConnection, type MessageLimitOptions, type OnLimit } from './core/messages.js'

export type { HitLimitInfo, OnLimit }

/**
 * Options of {@link limitMessages}: the limiter's own, `key(ws)`, `cost(message, ws)` and
 * `onLimit`. Bun hands the upgrade request to `fetch` only: what your functions need from
 * it goes in `ws.data`. For the same reason there is no `trustProxy`: put the address in
 * `ws.data` and return it from `key`.
 */
export type BunLimitMessagesOptions<TData = undefined> = Omit<MessageLimitOptions<ServerWebSocket<TData>, undefined, string | Buffer>, 'trustProxy'>

/**
 * Limits the messages clients send to `Bun.serve`. Wraps the `websocket` handlers: a
 * message over the limit never reaches `message`. Everything else is passed on as it is.
 *
 *     Bun.serve({
 *       fetch: (req, server) => server.upgrade(req) ? undefined : new Response('Expected a WebSocket'),
 *       websocket: limitMessages({ limit: 20, window: '10s', onLimit: 'close' }, {
 *         message(ws, message) { ws.send(message) }
 *       })
 *     })
 *
 * Connection attempts are HTTP requests: limit those in `fetch`. While the store's answer
 * is awaited, at most 10,000 messages or 16 MB per socket wait; more are over the limit.
 */
export function limitMessages<TData = undefined>(options: BunLimitMessagesOptions<TData>, handlers: WebSocketHandler<TData>): WebSocketHandler<TData> {
  type Socket = ServerWebSocket<TData>
  if ((options as { trustProxy?: unknown }).trustProxy !== undefined) {
    throw new ConfigError('trustProxy is not available for messages on Bun.serve: the handlers do not get the upgrade request. In fetch, put the client address in the data of server.upgrade(), and use key: (ws) => ws.data.address.')
  }
  const limiter = messageLimiter<Socket, undefined, string | Buffer>(options, {
    name: '@joint-ops/hitlimit-bun/ws',
    close: (socket, code, reason) => socket.close(code, reason)
  })
  const address = withIpv6Subnet(options.ipv6Subnet, (ws: Socket) => ws.remoteAddress || 'unknown')
  const connections = new WeakMap<Socket, MessageConnection<Socket, string | Buffer>>()
  const connectionOf = (ws: Socket) => {
    let connection = connections.get(ws)
    if (connection === undefined) connections.set(ws, connection = limiter.connect(undefined, address(ws), ws.remoteAddress))
    return connection
  }

  return {
    ...handlers,
    message(ws, message) {
      return connectionOf(ws).receive(ws, message, () => handlers.message(ws, message)) as void
    },
    close(ws, code, reason) {
      return connectionOf(ws).after(() => handlers.close?.(ws, code, reason)) as void
    }
  }
}
