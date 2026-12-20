// Shared tests for IPv6 subnet grouping of the default key (the `ipv6Subnet` option and
// the exported `ipv6Subnet()` helper). The test framework is passed in so the Node
// (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { ipv6Subnet, parseIpv6Subnet, withIpv6Subnet, clientIpResolver } from '../../src/core/client-ip.js'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface Ipv6SubnetTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
}

// Deterministic random numbers, so a failure reproduces
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// --- An independent reference, on BigInt and strings, to check the implementation against
const ALL = (1n << 128n) - 1n
const toGroups = (value: bigint): number[] => {
  const out: number[] = []
  for (let g = 0; g < 8; g++) out.push(Number((value >> BigInt(112 - g * 16)) & 0xffffn))
  return out
}
const full = (value: bigint) => toGroups(value).map(g => g.toString(16).padStart(4, '0')).join(':')
// RFC 5952 text
function canonical(value: bigint): string {
  const parts = toGroups(value).map(g => g.toString(16))
  let best = { start: -1, length: 1 }
  for (let g = 0; g < 8; g++) {
    if (parts[g] !== '0') continue
    let end = g
    while (end < 8 && parts[end] === '0') end++
    if (end - g > best.length) best = { start: g, length: end - g }
    g = end
  }
  if (best.start === -1) return parts.join(':')
  return parts.slice(0, best.start).join(':') + '::' + parts.slice(best.start + best.length).join(':')
}
const network = (value: bigint, prefix: number) => `${canonical(value & (ALL << BigInt(128 - prefix)) & ALL)}/${prefix}`

export function describeIpv6Subnet(t: Ipv6SubnetTestApi): void {
  const { describe, it, expect } = t

  describe('ipv6Subnet()', () => {
    it('defaults to /56 and returns the canonical network', () => {
      expect(ipv6Subnet('2001:db8:abcd:12ff::1')).toBe('2001:db8:abcd:1200::/56')
      expect(ipv6Subnet('2001:db8:abcd:12ff::1', 56)).toBe('2001:db8:abcd:1200::/56')
    })

    it('collapses addresses of one /56 and separates different /56s', () => {
      const a = ipv6Subnet('2001:db8:abcd:1200::1')
      expect(ipv6Subnet('2001:db8:abcd:12ff:ffff:ffff:ffff:ffff')).toBe(a)
      expect(ipv6Subnet('2001:db8:abcd:1234:5678:9abc:def0:1234')).toBe(a)
      expect(ipv6Subnet('2001:db8:abcd:1300::1')).not.toBe(a)
      expect(ipv6Subnet('2001:db8:abcd:1100::1')).not.toBe(a)
      expect(ipv6Subnet('2001:db8:abcc:1200::1')).not.toBe(a)
    })

    const ADDRESS = '2001:db8:abcd:12ff:fedc:ba98:7654:3211'
    const boundaries: Array<[number, string]> = [
      [1, '::/1'],
      [3, '2000::/3'],
      [16, '2001::/16'],
      [29, '2001:db8::/29'],
      [32, '2001:db8::/32'],
      [48, '2001:db8:abcd::/48'],
      [52, '2001:db8:abcd:1000::/52'],
      [56, '2001:db8:abcd:1200::/56'],
      [57, '2001:db8:abcd:1280::/57'],
      [60, '2001:db8:abcd:12f0::/60'],
      [61, '2001:db8:abcd:12f8::/61'],
      [63, '2001:db8:abcd:12fe::/63'],
      [64, '2001:db8:abcd:12ff::/64'],
      [65, '2001:db8:abcd:12ff:8000::/65'],
      [96, '2001:db8:abcd:12ff:fedc:ba98::/96'],
      [112, '2001:db8:abcd:12ff:fedc:ba98:7654:0/112'],
      [127, '2001:db8:abcd:12ff:fedc:ba98:7654:3210/127']
    ]
    for (const [prefix, expected] of boundaries) {
      it(`/${prefix} of ${ADDRESS} is ${expected}`, () => {
        expect(ipv6Subnet(ADDRESS, prefix)).toBe(expected)
      })
    }

    it('/1 keeps only the top bit', () => {
      expect(ipv6Subnet('ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 1)).toBe('8000::/1')
      expect(ipv6Subnet('7fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 1)).toBe('::/1')
    })

    it('/127 drops only the last bit', () => {
      expect(ipv6Subnet('2001:db8::2', 127)).toBe('2001:db8::2/127')
      expect(ipv6Subnet('2001:db8::3', 127)).toBe('2001:db8::2/127')
      expect(ipv6Subnet('2001:db8::4', 127)).toBe('2001:db8::4/127')
    })

    it('128 and false return the address unchanged', () => {
      expect(ipv6Subnet('2001:DB8:abcd:12ff::1', 128)).toBe('2001:DB8:abcd:12ff::1')
      expect(ipv6Subnet('2001:DB8:abcd:12ff::1', false)).toBe('2001:DB8:abcd:12ff::1')
    })

    const spellings: Array<[string, string]> = [
      // `::` at the start, in the middle, at the end, and not at all
      ['::', '::/56'],
      ['::2', '::/56'],
      ['::abcd:1234:0:0:0:1', '0:0:abcd:1200::/56'],
      ['2001:db8::1', '2001:db8::/56'],
      ['2001:db8:0:ff00::', '2001:db8:0:ff00::/56'],
      ['2001:db8:1:2:3:4:5::', '2001:db8:1::/56'],
      ['2001::', '2001::/56'],
      ['1:2:3:4:5:6:7:8', '1:2:3::/56'],
      ['1:2:3:abcd:5:6:7:8', '1:2:3:ab00::/56'],
      ['2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::/56'],
      // A single zero group is not written as `::`
      ['2001:db8:0:1234::1', '2001:db8:0:1200::/56'],
      // The first of two equally long zero runs is compressed
      ['2001:0:0:1200::1', '2001:0:0:1200::/56'],
      // Case
      ['2001:DB8:ABCD:12FF::1', '2001:db8:abcd:1200::/56'],
      ['2001:Db8:aBcD:12fF::1', '2001:db8:abcd:1200::/56'],
      // Zone ids are dropped
      ['fe80::1%eth0', 'fe80::/56'],
      ['fe80::abcd:1%12', 'fe80::/56'],
      ['FE80::1%En0', 'fe80::/56'],
      // Brackets, with or without a port
      ['[2001:db8:abcd:12ff::1]', '2001:db8:abcd:1200::/56'],
      ['[2001:db8:abcd:12ff::1]:8080', '2001:db8:abcd:1200::/56'],
      ['[fe80::1%eth0]:443', 'fe80::/56'],
      // An IPv4 tail that is not IPv4-mapped (NAT64) is part of the address
      ['64:ff9b::192.0.2.33', '64:ff9b::/56'],
      ['2001:db8:abcd:12ff:1:2:1.2.3.4', '2001:db8:abcd:1200::/56']
    ]
    for (const [input, expected] of spellings) {
      it(`${input} → ${expected}`, () => {
        expect(ipv6Subnet(input)).toBe(expected)
      })
    }

    it('an IPv4 tail counts as the last 32 bits', () => {
      expect(ipv6Subnet('64:ff9b::192.0.2.33', 128 - 8)).toBe('64:ff9b::c000:200/120')
      expect(ipv6Subnet('64:ff9b::192.0.2.33', 104)).toBe('64:ff9b::c000:0/104')
    })

    const unchanged = [
      // IPv4
      '1.2.3.4', '127.0.0.1', '0.0.0.0', '255.255.255.255', '203.0.113.7',
      // IPv4-mapped IPv6, dotted and hex, in any spelling
      '::ffff:1.2.3.4', '::FFFF:1.2.3.4', '::ffff:127.0.0.1', '::ffff:102:304', '::FFFF:0102:0304',
      '0:0:0:0:0:ffff:1.2.3.4', '0:0:0:0:0:ffff:102:304', '0000:0000:0000:0000:0000:ffff:0102:0304',
      '[::ffff:1.2.3.4]', '[::ffff:1.2.3.4]:8080',
      // Loopback
      '::1', '0:0:0:0:0:0:0:1', '[::1]', '[::1]:3000',
      // Not addresses
      '', 'unknown', 'user:42', 'api:key:with:colons', 'tenant-7', ':', ':::', '::::', '1:2', '1.2.3.4:8080',
      '2001::db8::1', '2001:db8:12345::1', '2001:db8::xyz', '[2001:db8::1', '2001:db8::1]', '[2001:db8::1]x', '[2001:db8::1]:', '[2001:db8::1]:8a',
      '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8::', '::1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7:', ':1:2:3:4:5:6:7',
      '2001:db8::1%', '2001:db8::g', '2001:db8:: 1', ' 2001:db8::1', '2001:db8::1 ',
      '::ffff:1.2.3', '::ffff:1.2.3.4.5', '::ffff:256.1.1.1', '::ffff:1..2.3', '::1.2.3.4:5', '2001:db8::1.2.3.4:1', '1:2:3:4:5:6:7:1.2.3.4',
      '/var/run/app.sock', 'C:\\pipe', 'http://[::1]/', '2001:db8::/56'
    ]
    for (const input of unchanged) {
      it(`returns ${JSON.stringify(input)} unchanged`, () => {
        expect(ipv6Subnet(input)).toBe(input)
        expect(ipv6Subnet(input, 64)).toBe(input)
        expect(ipv6Subnet(input, 1)).toBe(input)
        expect(ipv6Subnet(input, 127)).toBe(input)
      })
    }

    it('never groups IPv4-mapped addresses together, whatever the prefix', () => {
      for (const prefix of [1, 56, 96, 97, 120, 127]) {
        expect(ipv6Subnet('::ffff:1.2.3.4', prefix)).toBe('::ffff:1.2.3.4')
        expect(ipv6Subnet('::ffff:1.2.3.5', prefix)).toBe('::ffff:1.2.3.5')
        expect(ipv6Subnet('::ffff:102:304', prefix)).toBe('::ffff:102:304')
      }
    })

    it('returns a non-string unchanged instead of throwing', () => {
      expect(ipv6Subnet(undefined as any)).toBe(undefined)
      expect(ipv6Subnet(null as any)).toBe(null)
      expect(ipv6Subnet(42 as any)).toBe(42)
    })

    it('does not carry state from one call to the next', () => {
      // A failed parse, then a short address: nothing of the first may leak into the second
      expect(ipv6Subnet('ffff:ffff:ffff:ffff:ffff:ffff:ffff:zzzz', 64)).toBe('ffff:ffff:ffff:ffff:ffff:ffff:ffff:zzzz')
      expect(ipv6Subnet('::2', 128 - 1)).toBe('::2/127')
      expect(ipv6Subnet('ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 127)).toBe('ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffe/127')
      expect(ipv6Subnet('1::', 127)).toBe('1::/127')
    })

    it('throws a ConfigError for a prefix that is not 1 to 128 or false', () => {
      for (const bad of [0, 129, -1, 1.5, NaN, Infinity, '56', true, null, {}]) {
        expect(() => ipv6Subnet('2001:db8::1', bad as any)).toThrow(ConfigError)
      }
    })

    it('grouping its own output gives the same key', () => {
      // The key is not an address (it ends in /56), so it comes back unchanged
      const key = ipv6Subnet('2001:db8:abcd:12ff::1')
      expect(ipv6Subnet(key)).toBe(key)
    })
  })

  describe('ipv6Subnet(): random addresses against a BigInt reference', () => {
    const random = mulberry32(0x5eed1234)
    const bits = (n: number): bigint => {
      let value = 0n
      for (let i = 0; i < n; i += 16) value = (value << 16n) | BigInt(Math.floor(random() * 65536))
      return value & ((1n << BigInt(n)) - 1n)
    }
    // A random global-unicast-looking address: the top group is never 0, which keeps it
    // out of ::/16 (loopback, IPv4-mapped), tested above
    const address = (): bigint => {
      let value = bits(128)
      if (value >> 112n === 0n) value |= 0x2001n << 112n
      return value
    }
    // The same address in a random spelling
    const spell = (value: bigint): string => {
      const pick = random()
      if (pick < 0.25) return full(value)
      if (pick < 0.5) return canonical(value)
      if (pick < 0.75) return canonical(value).toUpperCase()
      return toGroups(value).map(g => g.toString(16)).join(':')
    }
    const PREFIXES = [1, 2, 7, 15, 16, 17, 31, 32, 33, 47, 48, 49, 52, 55, 56, 57, 60, 61, 63, 64, 65, 79, 80, 81, 95, 96, 97, 111, 112, 113, 120, 126, 127]

    it('matches the reference for 3000 random addresses and prefixes', () => {
      for (let i = 0; i < 3000; i++) {
        const value = address()
        const prefix = i < PREFIXES.length ? PREFIXES[i] : 1 + Math.floor(random() * 127)
        const input = spell(value)
        const key = ipv6Subnet(input, prefix)
        if (key !== network(value, prefix)) {
          throw new Error(`ipv6Subnet('${input}', ${prefix}) gave '${key}', expected '${network(value, prefix)}'`)
        }
      }
    })

    it('addresses that agree on the first N bits get the same key', () => {
      for (let i = 0; i < 3000; i++) {
        const value = address()
        const prefix = i < PREFIXES.length ? PREFIXES[i] : 1 + Math.floor(random() * 127)
        const hostBits = 128 - prefix
        const other = ((value >> BigInt(hostBits)) << BigInt(hostBits)) | bits(hostBits)
        const a = ipv6Subnet(spell(value), prefix)
        const b = ipv6Subnet(spell(other), prefix)
        if (a !== b) throw new Error(`/${prefix}: ${full(value)} gave '${a}' but ${full(other)} gave '${b}'`)
        if (!a.endsWith(`/${prefix}`)) throw new Error(`'${a}' does not end in /${prefix}`)
      }
    })

    it('flipping any one of the first N bits changes the key', () => {
      for (let i = 0; i < 300; i++) {
        const value = address()
        const prefix = i < PREFIXES.length ? PREFIXES[i] : 1 + Math.floor(random() * 127)
        const key = ipv6Subnet(spell(value), prefix)
        for (let bit = 0; bit < prefix; bit++) {
          let flipped = value ^ (1n << BigInt(127 - bit))
          // Keep the flipped address out of ::/16 too
          if (flipped >> 112n === 0n) continue
          const other = ipv6Subnet(spell(flipped), prefix)
          if (other === key) throw new Error(`/${prefix}: flipping bit ${bit} of ${full(value)} kept the key '${key}'`)
          flipped = 0n
        }
      }
    })

    it('flipping any bit after the first N keeps the key', () => {
      for (let i = 0; i < 300; i++) {
        const value = address()
        const prefix = i < PREFIXES.length ? PREFIXES[i] : 1 + Math.floor(random() * 127)
        const key = ipv6Subnet(spell(value), prefix)
        for (let bit = prefix; bit < 128; bit++) {
          const other = ipv6Subnet(spell(value ^ (1n << BigInt(127 - bit))), prefix)
          if (other !== key) throw new Error(`/${prefix}: flipping bit ${bit} of ${full(value)} changed the key '${key}' to '${other}'`)
        }
      }
    })
  })

  describe('ipv6Subnet option', () => {
    const store = () => memoryStore()
    const key = () => 'k'

    it('parses: unset is 56, false and 128 turn grouping off', () => {
      expect(parseIpv6Subnet(undefined)).toBe(56)
      expect(parseIpv6Subnet(false)).toBe(128)
      expect(parseIpv6Subnet(128)).toBe(128)
      expect(parseIpv6Subnet(64)).toBe(64)
      expect(parseIpv6Subnet(1)).toBe(1)
    })

    for (const bad of [0, 129, -56, 1.5, NaN, Infinity, '56', true, null, {}, [56]]) {
      it(`${typeof bad === 'string' ? `'${bad}'` : JSON.stringify(bad) === 'null' ? String(bad) : JSON.stringify(bad)} throws a ConfigError at set-up`, () => {
        expect(() => parseIpv6Subnet(bad)).toThrow(ConfigError)
        expect(() => parseIpv6Subnet(bad)).toThrow(/ipv6Subnet must be a whole number from 1 to 128/)
        expect(() => resolveConfig({ ipv6Subnet: bad as any }, store(), key)).toThrow(ConfigError)
        // Also when a custom key means the option is never used
        expect(() => resolveConfig({ ipv6Subnet: bad as any, key }, store(), key)).toThrow(ConfigError)
        expect(() => withIpv6Subnet(bad, key)).toThrow(ConfigError)
      })
    }

    it('the message names the value', () => {
      expect(() => parseIpv6Subnet('56')).toThrow("(got '56')")
      expect(() => parseIpv6Subnet(129)).toThrow('(got 129)')
    })

    for (const ok of [undefined, false, 1, 56, 64, 127, 128]) {
      it(`${String(ok)} is accepted`, () => {
        expect(() => resolveConfig({ ipv6Subnet: ok as any }, store(), key)).not.toThrow()
      })
    }
  })

  describe('withIpv6Subnet (the default key of every adapter)', () => {
    const address = (req: { ip: string }) => req.ip

    it('groups by /56 by default', () => {
      const keyOf = withIpv6Subnet(undefined, address)
      expect(keyOf({ ip: '2001:db8:abcd:12ff::1' })).toBe('2001:db8:abcd:1200::/56')
      expect(keyOf({ ip: '2001:db8:abcd:1201::2' })).toBe('2001:db8:abcd:1200::/56')
      expect(keyOf({ ip: '2001:db8:abcd:1301::2' })).toBe('2001:db8:abcd:1300::/56')
    })

    it('uses the prefix given', () => {
      const keyOf = withIpv6Subnet(64, address)
      expect(keyOf({ ip: '2001:db8:abcd:12ff::1' })).toBe('2001:db8:abcd:12ff::/64')
    })

    it('returns the same function when grouping is off', () => {
      expect(withIpv6Subnet(false, address)).toBe(address)
      expect(withIpv6Subnet(128, address)).toBe(address)
    })

    it('leaves IPv4, IPv4-mapped, loopback and non-address keys alone', () => {
      const keyOf = withIpv6Subnet(undefined, address)
      for (const ip of ['1.2.3.4', '::ffff:1.2.3.4', '::ffff:127.0.0.1', '::1', 'unknown', '/tmp/app.sock', 'not:an:address']) {
        expect(keyOf({ ip })).toBe(ip)
      }
    })

    it('repeated and alternating addresses keep getting their own key (the last result is remembered)', () => {
      const by56 = withIpv6Subnet(56, address)
      const by64 = withIpv6Subnet(64, address)
      const sequence = ['2001:db8:abcd:12ff::1', '2001:db8:abcd:12ff::1', '2001:db8:abcd:13ff::1', '1.2.3.4', '2001:db8:abcd:13ff::1', 'junk:', 'junk:', '2001:db8:abcd:12ff::1']
      for (let round = 0; round < 3; round++) {
        for (const ip of sequence) {
          expect(by56({ ip })).toBe(ipv6Subnet(ip, 56))
          expect(by64({ ip })).toBe(ipv6Subnet(ip, 64))
        }
      }
    })

    it('passes both arguments through', () => {
      const keyOf = withIpv6Subnet(undefined, (a: string, b: string | undefined) => b ?? a)
      expect(keyOf('1.2.3.4', undefined)).toBe('1.2.3.4')
      expect(keyOf('1.2.3.4', '2001:db8:abcd:12ff::1')).toBe('2001:db8:abcd:1200::/56')
    })

    it('groups what clientIpResolver returns (trustProxy)', () => {
      const read = (headers: Record<string, string>, name: string) => headers[name]
      const resolve = (option: unknown, trustProxy: any) =>
        withIpv6Subnet(option, clientIpResolver<Record<string, string>>(trustProxy, read))
      expect(resolve(undefined, 1)({ 'x-forwarded-for': '6.6.6.6, 2001:DB8:ABCD:12FF::1' }, '10.0.0.1')).toBe('2001:db8:abcd:1200::/56')
      expect(resolve(undefined, 1)({ 'x-forwarded-for': '[2001:db8:abcd:12ff::1]:4711' }, '10.0.0.1')).toBe('2001:db8:abcd:1200::/56')
      expect(resolve(false, 1)({ 'x-forwarded-for': '2001:DB8:ABCD:12FF::1' }, '10.0.0.1')).toBe('2001:db8:abcd:12ff::1')
      expect(resolve(undefined, 'cloudflare')({ 'cf-connecting-ip': '2001:db8:abcd:12ff::1' }, '10.0.0.1')).toBe('2001:db8:abcd:1200::/56')
      // IPv4-mapped is IPv4, exactly as without grouping
      expect(resolve(undefined, 1)({ 'x-forwarded-for': '::ffff:203.0.113.7' }, '10.0.0.1')).toBe('203.0.113.7')
      expect(resolve(undefined, 1)({ 'x-forwarded-for': '203.0.113.7' }, '10.0.0.1')).toBe('203.0.113.7')
      // Falls back to the connection address, which is grouped too
      expect(resolve(undefined, 1)({}, '2001:db8:abcd:12ff::9')).toBe('2001:db8:abcd:1200::/56')
      expect(resolve(undefined, 1)({}, '::ffff:10.0.0.1')).toBe('10.0.0.1')
      expect(resolve(undefined, false)({}, 'fe80::1%eth0')).toBe('fe80::/56')
      expect(resolve(undefined, 1)({}, undefined)).toBe('unknown')
    })
  })

  describe('grouped keys in the core: info.key, get and reset', () => {
    type Req = { ip: string }
    const make = (options: HitLimitOptions<Req> = {}) => {
      const defaultKey = withIpv6Subnet(options.ipv6Subnet, (req: Req) => req.ip)
      const config = resolveConfig<Req>({ limit: 2, window: '1m', ...options }, memoryStore(), defaultKey)
      return { config, controls: limiterControls(config) }
    }
    const A = { ip: '2001:db8:abcd:1200::1' }
    const B = { ip: '2001:db8:abcd:12ff:1:2:3:4' }
    const OTHER = { ip: '2001:db8:abcd:1300::1' }
    const NETWORK = '2001:db8:abcd:1200::/56'

    it('two addresses of one /56 share a limit; another /56 has its own', async () => {
      const { config } = make()
      const first = await checkLimit(config, A)
      expect(first.allowed).toBe(true)
      expect(first.info.key).toBe(NETWORK)
      const second = await checkLimit(config, B)
      expect(second.allowed).toBe(true)
      expect(second.info.key).toBe(NETWORK)
      expect(second.info.remaining).toBe(0)
      expect((await checkLimit(config, A)).allowed).toBe(false)
      expect((await checkLimit(config, B)).allowed).toBe(false)
      const other = await checkLimit(config, OTHER)
      expect(other.allowed).toBe(true)
      expect(other.info.key).toBe('2001:db8:abcd:1300::/56')
      expect(other.info.remaining).toBe(1)
    })

    it('get() takes the grouped key, or a request from anywhere in the network', async () => {
      const { config, controls } = make()
      await checkLimit(config, A)
      const byKey = await controls.get(NETWORK)
      expect(byKey?.remaining).toBe(1)
      expect(byKey?.key).toBe(NETWORK)
      const byRequest = await controls.get(B)
      expect(byRequest?.remaining).toBe(1)
      expect(byRequest?.key).toBe(NETWORK)
      expect(await controls.get(OTHER)).toBe(null)
      // A full address is grouped the way the default key groups it
      expect((await controls.get(A.ip))?.key).toBe(NETWORK)
      // ...and so is the output of the helper
      expect((await controls.get(ipv6Subnet(A.ip)))?.remaining).toBe(1)
    })

    it('reset() with info.key clears the whole network', async () => {
      const { config, controls } = make()
      await checkLimit(config, A)
      const blockedAt = await checkLimit(config, B)
      expect((await checkLimit(config, A)).allowed).toBe(false)
      await controls.reset(blockedAt.info.key)
      expect(await controls.get(NETWORK)).toBe(null)
      expect((await checkLimit(config, B)).allowed).toBe(true)
    })

    it('reset() with a request clears the network that request is in', async () => {
      const { config, controls } = make()
      await checkLimit(config, A)
      await checkLimit(config, A)
      expect((await checkLimit(config, B)).allowed).toBe(false)
      await controls.reset(B)
      expect((await checkLimit(config, A)).allowed).toBe(true)
    })

    it('with a group, the grouped key follows the group prefix', async () => {
      const { config, controls } = make({ group: 'api' })
      const result = await checkLimit(config, A)
      expect(result.info.key).toBe(`group:api:${NETWORK}`)
      expect((await controls.get(B))?.key).toBe(`group:api:${NETWORK}`)
      expect((await controls.get(NETWORK))?.remaining).toBe(1)
    })

    it('ipv6Subnet: false counts every address on its own', async () => {
      const { config, controls } = make({ ipv6Subnet: false })
      const a = await checkLimit(config, A)
      expect(a.info.key).toBe(A.ip)
      await checkLimit(config, A)
      expect((await checkLimit(config, A)).allowed).toBe(false)
      const b = await checkLimit(config, B)
      expect(b.allowed).toBe(true)
      expect(b.info.key).toBe(B.ip)
      expect((await controls.get(A.ip))?.remaining).toBe(0)
    })

    it('a custom key is never grouped', async () => {
      const { config } = make({ key: (req) => req.ip })
      expect((await checkLimit(config, A)).info.key).toBe(A.ip)
      expect((await checkLimit(config, B)).info.key).toBe(B.ip)
    })

    it('IPv4 clients are counted per address, as before', async () => {
      const { config } = make()
      const a = await checkLimit(config, { ip: '203.0.113.7' })
      expect(a.info.key).toBe('203.0.113.7')
      await checkLimit(config, { ip: '203.0.113.7' })
      expect((await checkLimit(config, { ip: '203.0.113.7' })).allowed).toBe(false)
      const b = await checkLimit(config, { ip: '203.0.113.8' })
      expect(b.allowed).toBe(true)
      expect(b.info.key).toBe('203.0.113.8')
      const mapped = await checkLimit(config, { ip: '::ffff:203.0.113.9' })
      expect(mapped.info.key).toBe('::ffff:203.0.113.9')
    })
  })
}
