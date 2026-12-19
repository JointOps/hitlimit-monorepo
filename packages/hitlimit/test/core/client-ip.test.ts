import { describe, it, expect } from 'vitest'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { TrustProxy } from '@joint-ops/hitlimit-types'
import { clientIp, clientIpResolver, normalizeIp, parseTrustProxy } from '../../src/core/client-ip.js'

const reader = (headers: Record<string, string>) => (name: string) => headers[name]

type Row = [label: string, headers: Record<string, string>, connection: string | undefined, trustProxy: TrustProxy | undefined, expected: string]

const SOCKET = '10.0.0.1'

const rows: Row[] = [
  // Nothing trusted: the connection address, whatever the headers say
  ['unset ignores X-Forwarded-For', { 'x-forwarded-for': '6.6.6.6' }, SOCKET, undefined, SOCKET],
  ['false ignores X-Forwarded-For', { 'x-forwarded-for': '6.6.6.6' }, SOCKET, false, SOCKET],
  ['0 ignores X-Forwarded-For', { 'x-forwarded-for': '6.6.6.6' }, SOCKET, 0, SOCKET],
  ['unset ignores platform headers', { 'cf-connecting-ip': '6.6.6.6' }, SOCKET, undefined, SOCKET],
  ['unset with no connection address', { 'x-forwarded-for': '6.6.6.6' }, undefined, undefined, 'unknown'],
  ['unset with an empty connection address', {}, '', undefined, 'unknown'],

  // A number of proxies: count from the right
  ['1: single entry', { 'x-forwarded-for': '203.0.113.7' }, SOCKET, 1, '203.0.113.7'],
  ['1: forged left-most entry is ignored', { 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }, SOCKET, 1, '203.0.113.7'],
  ['1: many forged entries are ignored', { 'x-forwarded-for': '6.6.6.6,7.7.7.7 , 8.8.8.8,203.0.113.7' }, SOCKET, 1, '203.0.113.7'],
  ['true is the same as 1', { 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }, SOCKET, true, '203.0.113.7'],
  ['2: second from the right', { 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 10.0.0.9' }, SOCKET, 2, '203.0.113.7'],
  ['2: exactly two entries', { 'x-forwarded-for': '203.0.113.7, 10.0.0.9' }, SOCKET, 2, '203.0.113.7'],
  ['2: shorter than 2 entries falls back to the connection', { 'x-forwarded-for': '203.0.113.7' }, SOCKET, 2, SOCKET],
  ['2: shorter than 2 entries, no connection', { 'x-forwarded-for': '203.0.113.7' }, undefined, 2, 'unknown'],
  ['3: far too short', { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }, SOCKET, 3, SOCKET],
  ['1: header missing', {}, SOCKET, 1, SOCKET],
  ['1: header empty', { 'x-forwarded-for': '' }, SOCKET, 1, SOCKET],
  ['1: header only spaces', { 'x-forwarded-for': '   ' }, SOCKET, 1, SOCKET],
  ['1: trailing comma (empty right-most entry)', { 'x-forwarded-for': '6.6.6.6,' }, SOCKET, 1, SOCKET],
  ['2: empty entry where the client should be', { 'x-forwarded-for': '6.6.6.6,, 10.0.0.9' }, SOCKET, 2, SOCKET],
  ['2: leading comma', { 'x-forwarded-for': ',10.0.0.9' }, SOCKET, 2, SOCKET],
  ['1: garbage', { 'x-forwarded-for': 'not-an-ip' }, SOCKET, 1, SOCKET],
  ['1: "unknown"', { 'x-forwarded-for': 'unknown' }, SOCKET, 1, SOCKET],
  ['1: script', { 'x-forwarded-for': '<script>alert(1)</script>' }, SOCKET, 1, SOCKET],
  ['1: out-of-range IPv4', { 'x-forwarded-for': '256.1.1.1' }, SOCKET, 1, SOCKET],
  ['1: IPv4 with too few parts', { 'x-forwarded-for': '1.2.3' }, SOCKET, 1, SOCKET],
  ['1: hostname', { 'x-forwarded-for': 'evil.example.com' }, SOCKET, 1, SOCKET],
  ['2: garbage in a slot your own proxy wrote', { 'x-forwarded-for': '6.6.6.6, junk' }, SOCKET, 2, SOCKET],
  ['2: garbage in the trusted slot, valid forged entry left of it', { 'x-forwarded-for': '6.6.6.6, junk, 10.0.0.9' }, SOCKET, 2, SOCKET],
  ['1: IPv4 with a port', { 'x-forwarded-for': '203.0.113.7:51234' }, SOCKET, 1, '203.0.113.7'],

  // IPv6
  ['1: IPv6', { 'x-forwarded-for': '2001:db8::1' }, SOCKET, 1, '2001:db8::1'],
  ['1: IPv6 is lower-cased', { 'x-forwarded-for': '2001:DB8::ABCD' }, SOCKET, 1, '2001:db8::abcd'],
  ['1: bracketed IPv6 with a port', { 'x-forwarded-for': '[2001:db8::1]:8080' }, SOCKET, 1, '2001:db8::1'],
  ['1: full IPv6', { 'x-forwarded-for': '2001:0db8:0000:0000:0000:0000:0000:0001' }, SOCKET, 1, '2001:0db8:0000:0000:0000:0000:0000:0001'],
  ['1: IPv4-mapped IPv6 becomes IPv4', { 'x-forwarded-for': '::ffff:203.0.113.7' }, SOCKET, 1, '203.0.113.7'],
  ['1: upper-case IPv4-mapped', { 'x-forwarded-for': '::FFFF:203.0.113.7' }, SOCKET, 1, '203.0.113.7'],
  ['1: loopback IPv6', { 'x-forwarded-for': '::1' }, SOCKET, 1, '::1'],
  ['1: malformed IPv6 (two ::)', { 'x-forwarded-for': '2001::db8::1' }, SOCKET, 1, SOCKET],
  ['1: malformed IPv6 (group too long)', { 'x-forwarded-for': '2001:db8:12345::1' }, SOCKET, 1, SOCKET],
  ['1: malformed IPv6 (too many groups)', { 'x-forwarded-for': '1:2:3:4:5:6:7:8:9' }, SOCKET, 1, SOCKET],
  ['1: malformed IPv6 (non-hex)', { 'x-forwarded-for': '2001:db8::xyz' }, SOCKET, 1, SOCKET],
  ['1: unterminated bracket', { 'x-forwarded-for': '[2001:db8::1' }, SOCKET, 1, SOCKET],
  ['IPv4-mapped connection address becomes IPv4', {}, '::ffff:127.0.0.1', undefined, '127.0.0.1'],
  ['IPv6 connection address is kept', {}, '::1', undefined, '::1'],
  ['fallback connection address is normalised too', { 'x-forwarded-for': 'junk' }, '::ffff:10.0.0.1', 1, '10.0.0.1'],
  ['a connection address that is not an IP is kept as is', {}, '/tmp/app.sock', undefined, '/tmp/app.sock'],

  // Platforms
  ['cloudflare', { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' }, SOCKET, 'cloudflare', '203.0.113.7'],
  ['cloudflare IPv6', { 'cf-connecting-ip': '2001:db8::7' }, SOCKET, 'cloudflare', '2001:db8::7'],
  ['cloudflare without its header ignores X-Forwarded-For', { 'x-forwarded-for': '6.6.6.6' }, SOCKET, 'cloudflare', SOCKET],
  ['cloudflare with garbage', { 'cf-connecting-ip': 'garbage' }, SOCKET, 'cloudflare', SOCKET],
  ['vercel', { 'x-vercel-forwarded-for': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' }, undefined, 'vercel', '203.0.113.7'],
  ['vercel without its header', { 'x-forwarded-for': '6.6.6.6' }, undefined, 'vercel', 'unknown'],
  ['fly', { 'fly-client-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' }, SOCKET, 'fly', '203.0.113.7'],
  ['aws: right-most X-Forwarded-For', { 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }, SOCKET, 'aws', '203.0.113.7'],
  ['aws without the header', {}, SOCKET, 'aws', SOCKET]
]

describe('clientIp', () => {
  it.each(rows)('%s', (_label, headers, connection, trustProxy, expected) => {
    expect(clientIp(reader(headers), connection, trustProxy)).toBe(expected)
  })

  it('never returns a client-supplied value it was not told to trust (Review Focus 5)', () => {
    const forged = '6.6.6.6'
    for (const trustProxy of [undefined, false, 0, 2, 3, 'cloudflare', 'vercel', 'fly'] as const) {
      for (const xff of ['', ' ', ',', forged, `${forged},`, `${forged}, junk`]) {
        const ip = clientIp(reader({ 'x-forwarded-for': xff }), SOCKET, trustProxy)
        expect(ip).toBe(SOCKET)
      }
    }
  })

  it('reads headers through the resolver without a closure per request', () => {
    const resolve = clientIpResolver(1, (req: { h: Record<string, string> }, name) => req.h[name])
    expect(resolve({ h: { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' } }, SOCKET)).toBe('1.2.3.4')
    expect(resolve({ h: {} }, SOCKET)).toBe(SOCKET)
  })

  it('accepts null from the header reader', () => {
    expect(clientIp(() => null, SOCKET, 1)).toBe(SOCKET)
  })
})

describe('parseTrustProxy', () => {
  it('maps every valid value', () => {
    expect(parseTrustProxy(undefined)).toBe(0)
    expect(parseTrustProxy(false)).toBe(0)
    expect(parseTrustProxy(true)).toBe(1)
    expect(parseTrustProxy(0)).toBe(0)
    expect(parseTrustProxy(3)).toBe(3)
    for (const platform of ['cloudflare', 'vercel', 'fly', 'aws']) {
      expect(parseTrustProxy(platform)).toBe(platform)
    }
  })

  it.each([[-1], [1.5], [NaN], [Infinity], ['heroku'], ['Cloudflare'], [''], [null], [{}]])(
    'throws a ConfigError that says what to write for %s',
    (value) => {
      expect(() => parseTrustProxy(value)).toThrow(ConfigError)
      expect(() => parseTrustProxy(value)).toThrow(/trustProxy must be false, true, the number of proxies .*'cloudflare', 'vercel', 'fly', 'aws'/)
    }
  )

  it('rejects inherited object keys as platform names', () => {
    expect(() => parseTrustProxy('toString')).toThrow(ConfigError)
  })
})

describe('normalizeIp', () => {
  it.each([
    ['1.2.3.4', '1.2.3.4'],
    [' 1.2.3.4 ', '1.2.3.4'],
    ['0.0.0.0', '0.0.0.0'],
    ['255.255.255.255', '255.255.255.255'],
    ['01.2.3.4', undefined],
    ['::', '::'],
    ['fe80::1%eth0', 'fe80::1%eth0'],
    ['64:ff9b::192.0.2.33', '64:ff9b::192.0.2.33'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['[::1]', '::1'],
    ['', undefined],
    ['1.2.3.4.5', undefined],
    [':', undefined],
    [':::', undefined]
  ])('%s → %s', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected)
  })
})
