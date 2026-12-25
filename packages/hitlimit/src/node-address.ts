import type { IncomingMessage } from 'http'
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'

function getDefaultKey(req: IncomingMessage): string {
  return req.socket?.remoteAddress || 'unknown'
}

const readHeader = (req: IncomingMessage, name: string) => req.headers[name] as string | undefined

/** The client's address from a Node request: the connection's, or with `trustProxy` the one your proxy reports. */
export function defaultKeyFor(options: Pick<HitLimitOptions<any>, 'key' | 'trustProxy' | 'ipv6Subnet'>): (req: IncomingMessage) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (req) => resolve(req, req.socket?.remoteAddress))
}
