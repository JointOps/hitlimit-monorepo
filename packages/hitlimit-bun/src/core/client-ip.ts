import type { TrustProxy } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

/** Reads one request header by its lower-case name. */
export type HeaderReader = (name: string) => string | null | undefined

type Platform = 'cloudflare' | 'vercel' | 'fly' | 'aws'

// The header each platform sets to the client address. Each platform overwrites (or,
// for AWS load balancers, appends to) what the client sent.
const PLATFORM_HEADERS: Record<Platform, string> = {
  cloudflare: 'cf-connecting-ip',
  vercel: 'x-vercel-forwarded-for',
  fly: 'fly-client-ip',
  aws: 'x-forwarded-for'
}

const TRUST_PROXY_HELP =
  "trustProxy must be false, true, the number of proxies in front of your app (for example 1), or one of 'cloudflare', 'vercel', 'fly', 'aws'"

/**
 * Validates `trustProxy`. Returns the number of trusted proxies (`0` for none) or a
 * platform name; throws a `ConfigError` that says what to write for anything else.
 */
export function parseTrustProxy(value: unknown): number | Platform {
  if (value === undefined || value === false) return 0
  if (value === true) return 1
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0) return value
    throw new ConfigError(`${TRUST_PROXY_HELP} (got ${value})`)
  }
  if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(PLATFORM_HEADERS, value)) {
    return value as Platform
  }
  throw new ConfigError(`${TRUST_PROXY_HELP} (got ${typeof value === 'string' ? `'${value}'` : String(value)})`)
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const HEX_GROUP = /^[0-9a-f]{0,4}$/

function isIPv6(address: string): boolean {
  if (address.length < 2 || address.length > 45) return false
  const compressed = address.indexOf('::')
  if (compressed !== -1 && address.indexOf('::', compressed + 1) !== -1) return false
  const parts = address.split(':')
  if (parts.length < 3) return false
  let groups = parts.length
  const last = parts[parts.length - 1]
  if (last.indexOf('.') !== -1) {
    // Embedded IPv4 (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) counts as two groups
    if (!IPV4.test(last)) return false
    parts.pop()
    groups++
  }
  for (let i = 0; i < parts.length; i++) {
    if (!HEX_GROUP.test(parts[i])) return false
    if (parts[i] === '' && compressed === -1) return false
  }
  return compressed === -1 ? groups === 8 : groups <= 9
}

/**
 * Returns the address in a canonical form, or `undefined` when it is not an IP address.
 * Accepts `[v6]`, `[v6]:port` and `v4:port` (some proxies add ports), lower-cases
 * IPv6 and turns IPv4-mapped IPv6 (`::ffff:1.2.3.4`) into plain IPv4, so the same
 * client gets the same key over IPv4 and IPv6 sockets.
 */
export function normalizeIp(raw: string): string | undefined {
  let address = raw.trim()
  if (address === '') return undefined
  if (address.charCodeAt(0) === 0x5b /* [ */) {
    const end = address.indexOf(']')
    if (end === -1) return undefined
    address = address.slice(1, end)
  } else {
    const colon = address.indexOf(':')
    if (colon !== -1 && colon === address.lastIndexOf(':') && address.indexOf('.') !== -1) {
      address = address.slice(0, colon)
    }
  }
  if (IPV4.test(address)) return address

  let lower = address.toLowerCase()
  let zone = ''
  const percent = lower.indexOf('%')
  if (percent !== -1) {
    zone = lower.slice(percent)
    lower = lower.slice(0, percent)
    if (!/^%[0-9a-z._-]+$/.test(zone)) return undefined
  }
  if (!isIPv6(lower)) return undefined
  if (zone === '' && lower.startsWith('::ffff:') && IPV4.test(lower.slice(7))) return lower.slice(7)
  return lower + zone
}

// The n-th comma-separated entry from the right (n >= 1) as a normalised address, or
// undefined when the list is shorter than n or any of those n entries is not an IP
// address. The n - 1 entries to its right were written by your own proxies, so one
// that is malformed means the chain is not what trustProxy describes.
function fromRight(list: string, n: number): string | undefined {
  let end = list.length
  for (let i = 1; i < n; i++) {
    if (end === 0) return undefined
    const comma = list.lastIndexOf(',', end - 1)
    if (comma === -1) return undefined
    if (normalizeIp(list.slice(comma + 1, end)) === undefined) return undefined
    end = comma
  }
  const start = end === 0 ? 0 : list.lastIndexOf(',', end - 1) + 1
  return normalizeIp(list.slice(start, end))
}

// The connection address is not client-supplied, so it is kept even when it is not
// an IP address (a Unix socket path, for instance); only its form is normalised.
function connection(address: string | undefined): string {
  if (!address) return 'unknown'
  return normalizeIp(address) ?? address
}

/**
 * Builds the client-address function for one `trustProxy` value, once, at start-up.
 * `header(source, name)` reads a request header from whatever the adapter has
 * (`req.headers`, a `Headers`, a Hono context); the result takes the same `source`
 * and the connection address, so a request costs no extra closure.
 *
 * - `0` / `false` / unset: the connection address.
 * - `n`: the `n`-th `X-Forwarded-For` entry from the right.
 * - a platform: that platform's header (its right-most entry if it holds a list).
 *
 * A missing header, a list shorter than `n`, or an entry among the last `n` that is
 * not an IP address falls back to the connection address, then `'unknown'`. A value the client could
 * have written itself is never used.
 */
export function clientIpResolver<TSource>(
  trustProxy: TrustProxy | undefined,
  header: (source: TSource, name: string) => string | null | undefined
): (source: TSource, connectionAddress: string | undefined) => string {
  const trusted = parseTrustProxy(trustProxy)

  if (trusted === 0) return (_source, connectionAddress) => connection(connectionAddress)

  const name = typeof trusted === 'number' ? 'x-forwarded-for' : PLATFORM_HEADERS[trusted]
  const hops = typeof trusted === 'number' ? trusted : 1

  return (source, connectionAddress) => {
    const value = header(source, name)
    if (value) {
      const address = fromRight(value, hops)
      if (address !== undefined) return address
    }
    return connection(connectionAddress)
  }
}

const callReader = (headers: HeaderReader, name: string) => headers(name)

/**
 * The client address of one request. See {@link clientIpResolver}; adapters build
 * that once instead of calling this per request.
 *
 * @example
 * clientIp((name) => request.headers.get(name), undefined, 'cloudflare')
 */
export function clientIp(
  headers: HeaderReader,
  connectionAddress: string | undefined,
  trustProxy: TrustProxy | undefined
): string {
  return clientIpResolver(trustProxy, callReader)(headers, connectionAddress)
}
