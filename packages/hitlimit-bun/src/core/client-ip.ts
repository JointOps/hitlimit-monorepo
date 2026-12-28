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

const IPV6_SUBNET_HELP =
  'ipv6Subnet must be a whole number from 1 to 128 (the prefix length IPv6 clients are grouped by, 56 by default), or false to count every IPv6 address on its own'

/**
 * Validates `ipv6Subnet`. Returns the prefix length (`56` when unset, `128` for
 * `false`: every address on its own); throws a `ConfigError` for anything else.
 */
export function parseIpv6Subnet(value: unknown): number {
  if (value === undefined) return 56
  if (value === false) return 128
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 128) return value
  throw new ConfigError(`${IPV6_SUBNET_HELP} (got ${typeof value === 'string' ? `'${value}'` : String(value)})`)
}

// Scratch space for the eight 16-bit groups of the address being grouped (the work is
// synchronous, so one array serves every request and nothing is allocated).
const groups = [0, 0, 0, 0, 0, 0, 0, 0]

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48 // 0-9
  if (code >= 97 && code <= 102) return code - 87 // a-f
  if (code >= 65 && code <= 70) return code - 55 // A-F
  return -1
}

// Reads the dotted IPv4 tail of an IPv6 address (ip[from..end)) into groups[at] and
// groups[at + 1]. False when it is not four numbers from 0 to 255.
function readIPv4Tail(ip: string, from: number, end: number, at: number): boolean {
  let part = 0
  let value = 0
  let digits = 0
  let packed = 0
  for (let i = from; i <= end; i++) {
    const code = i === end ? 46 : ip.charCodeAt(i)
    if (code === 46 /* . */) {
      if (digits === 0 || value > 255 || part === 4) return false
      packed = packed * 256 + value
      part++
      value = 0
      digits = 0
    } else if (code >= 48 && code <= 57 && digits < 3) {
      value = value * 10 + code - 48
      digits++
    } else {
      return false
    }
  }
  if (part !== 4) return false
  groups[at] = Math.floor(packed / 65536)
  groups[at + 1] = packed % 65536
  return true
}

// Parses an IPv6 address into `groups`. Accepts `::` anywhere, either case, a dotted
// IPv4 tail, a zone id (`%eth0`, ignored) and `[v6]` / `[v6]:port`. False for anything else.
function readIPv6(ip: string): boolean {
  let i = 0
  let end = ip.length
  if (ip.charCodeAt(0) === 91 /* [ */) {
    const close = ip.indexOf(']')
    if (close === -1) return false
    if (close !== end - 1) {
      // Only a port may follow the bracket
      if (ip.charCodeAt(close + 1) !== 58 || close + 2 === end) return false
      for (let p = close + 2; p < end; p++) {
        const code = ip.charCodeAt(p)
        if (code < 48 || code > 57) return false
      }
    }
    i = 1
    end = close
  }
  const zone = ip.indexOf('%')
  if (zone !== -1 && zone < end) {
    if (zone === end - 1) return false
    end = zone
  }

  let count = 0
  let compressAt = -1
  let value = 0
  let digits = 0
  let tokenStart = i
  if (ip.charCodeAt(i) === 58 /* : */) {
    // A leading colon must be the start of `::`
    if (ip.charCodeAt(i + 1) !== 58 || i + 1 >= end) return false
    compressAt = 0
    i += 2
    tokenStart = i
  }
  for (; i < end; i++) {
    const code = ip.charCodeAt(i)
    if (code === 58 /* : */) {
      if (digits === 0 || count === 8) return false
      groups[count++] = value
      value = 0
      digits = 0
      if (i + 1 === end) return false // a single trailing colon
      if (ip.charCodeAt(i + 1) === 58) {
        if (compressAt !== -1) return false
        compressAt = count
        i++
      }
      tokenStart = i + 1
    } else if (code === 46 /* . */) {
      if (count > 6 || !readIPv4Tail(ip, tokenStart, end, count)) return false
      count += 2
      digits = 0
      break
    } else {
      const digit = hexValue(code)
      if (digit === -1 || digits === 4) return false
      value = value * 16 + digit
      digits++
    }
  }
  if (digits > 0) {
    if (count === 8) return false
    groups[count++] = value
  }

  if (compressAt === -1) return count === 8
  if (count > 7) return false
  // Move what followed `::` to the end and fill the gap with zeros
  const tail = count - compressAt
  for (let t = 1; t <= tail; t++) groups[8 - t] = groups[count - t]
  for (let g = compressAt; g < 8 - tail; g++) groups[g] = 0
  return true
}

const HEX = '0123456789abcdef'

// `groups` as RFC 5952 text: lower-case, no leading zeros, the longest run of two or
// more zero groups (the first, when two are as long) written as `::`.
function formatGroups(): string {
  let bestStart = -1
  let bestLength = 1
  let runStart = -1
  for (let g = 0; g <= 8; g++) {
    if (g < 8 && groups[g] === 0) {
      if (runStart === -1) runStart = g
    } else if (runStart !== -1) {
      if (g - runStart > bestLength) {
        bestStart = runStart
        bestLength = g - runStart
      }
      runStart = -1
    }
  }
  let text = ''
  for (let g = 0; g < 8; g++) {
    if (g === bestStart) {
      text += '::'
      g += bestLength - 1
    } else {
      if (g !== 0 && g !== bestStart + bestLength) text += ':'
      const value = groups[g]
      if (value > 0xfff) text += HEX[value >> 12]
      if (value > 0xff) text += HEX[(value >> 8) & 15]
      if (value > 0xf) text += HEX[(value >> 4) & 15]
      text += HEX[value & 15]
    }
  }
  return text
}

// ip contains a colon and prefix is 1 to 127
function groupIPv6(ip: string, prefix: number): string {
  // IPv4 clients on a dual-stack socket (`::ffff:1.2.3.4`) and the loopback address,
  // as servers report them: kept as they are, without parsing
  if (ip === '::1' || (ip.charCodeAt(6) === 58 && ip.startsWith('::ffff:') && ip.indexOf('.', 7) !== -1)) return ip
  if (!readIPv6(ip)) return ip
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    // IPv4-mapped in any spelling (`::FFFF:1.2.3.4`, `::ffff:102:304`), and `::1` written out
    if (groups[5] === 0xffff) return ip
    if (groups[5] === 0 && groups[6] === 0 && groups[7] === 1) return ip
  }
  const whole = prefix >> 4
  const rest = prefix & 15
  if (rest !== 0) groups[whole] &= 0xffff << (16 - rest)
  for (let g = rest === 0 ? whole : whole + 1; g < 8; g++) groups[g] = 0
  return formatGroups() + '/' + prefix
}

/**
 * The network an IPv6 address belongs to, as a rate-limit key: `2001:db8:abcd:12ff::1`
 * with the default prefix of 56 gives `'2001:db8:abcd:1200::/56'`. One IPv6 customer
 * usually controls a whole /56 or /64, so counting per address lets them dodge a limit
 * by changing address; counting per network does not.
 *
 * The default key does this already (see the `ipv6Subnet` option). Use this in a custom
 * `key` function. Anything that is not a plain IPv6 address is returned unchanged:
 * IPv4, IPv4-mapped IPv6 (`::ffff:1.2.3.4`), the loopback address `::1`, and text that
 * is not an address. A zone id (`fe80::1%eth0`) is dropped. `false` or `128` as the
 * prefix returns the address unchanged.
 *
 * @example
 * hitlimit({ key: (req) => `${req.params.tenant}:${ipv6Subnet(req.ip ?? 'unknown')}` })
 */
export function ipv6Subnet(ip: string, prefix: number | false = 56): string {
  const bits = parseIpv6Subnet(prefix)
  if (bits === 128 || typeof ip !== 'string' || ip.indexOf(':') === -1) return ip
  return groupIPv6(ip, bits)
}

/**
 * Wraps an adapter's default-key function so IPv6 addresses are grouped by the
 * `ipv6Subnet` option, once, at start-up. Returns `key` itself when grouping is off.
 * A key without a colon (IPv4, 'unknown') costs one `indexOf`.
 */
export function withIpv6Subnet<TKey extends (source: any, extra?: any) => string>(option: unknown, key: TKey): TKey {
  const prefix = parseIpv6Subnet(option)
  if (prefix === 128) return key
  // The last address grouped and its key: a client's requests tend to come in runs
  let lastAddress = ''
  let lastKey = ''
  return ((source: any, extra?: any) => {
    const address = key(source, extra)
    if (address.indexOf(':') === -1) return address
    if (address === lastAddress) return lastKey
    lastAddress = address
    return (lastKey = groupIPv6(address, prefix))
  }) as TKey
}

/**
 * An IP address as 16-bit words: two for IPv4 (and IPv4-mapped IPv6), eight for IPv6, or
 * null when `text` is not an address. A zone id is ignored.
 */
export function addressWords(text: string): number[] | null {
  const address = normalizeIp(text)
  if (address === undefined) return null
  if (address.indexOf(':') === -1) {
    const parts = address.split('.')
    return [Number(parts[0]) * 256 + Number(parts[1]), Number(parts[2]) * 256 + Number(parts[3])]
  }
  if (!readIPv6(address)) return null
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return [groups[6], groups[7]]
  }
  return groups.slice()
}
