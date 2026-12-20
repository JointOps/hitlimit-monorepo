// IPv6 subnet grouping of the default key (the `ipv6Subnet` option), through every Bun
// adapter: two addresses of one /56 share a limit, another /56 has its own,
// `ipv6Subnet: false` separates them again, a custom `key` is never touched and IPv4
// clients are unaffected.
import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit, ipv6Subnet } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitInfo, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

// A sync memory store that records the key of every hit
function recordingStore(): { store: HitLimitStore; keys: string[] } {
  const inner = memoryStore()
  const keys: string[] = []
  const store: HitLimitStore = {
    isSync: true,
    hit(key, windowMs, limit) {
      keys.push(key)
      return inner.hit(key, windowMs, limit) as StoreResult
    },
    reset: (key) => inner.reset(key)
  }
  return { store, keys }
}

const serverAt = (address: string) => ({ requestIP: () => ({ address, family: 'IPv6', port: 1 }) }) as any
const req = (headers: Record<string, string> = {}) => new Request('http://localhost/', { headers })

type Options = Record<string, any>
/** One limiter behind one adapter. `send(address)` makes a request from that client address and returns the status. */
interface Client {
  send(address: string): Promise<number>
  /** get / reset with a string key */
  get(key: string): Promise<HitLimitInfo | null>
  reset(key: string): Promise<void> | void
}
type Adapter = (options: Options) => Client

// Each adapter, with the client address arriving every way that adapter can see one
const adapters: Record<string, Adapter> = {
  'Bun.serve, server.requestIP()': (options) => {
    const fetch = hitlimit(options, () => new Response('OK'))
    return {
      send: async (address) => (await fetch(req(), serverAt(address))).status,
      get: (key) => fetch.get(key),
      reset: (key) => fetch.reset(key)
    }
  },
  'Bun.serve, trustProxy: 1': (options) => {
    const fetch = hitlimit({ trustProxy: 1, ...options }, () => new Response('OK'))
    return {
      send: async (address) => (await fetch(req({ 'x-forwarded-for': `6.6.6.6, ${address}` }), serverAt('10.0.0.1'))).status,
      get: (key) => fetch.get(key),
      reset: (key) => fetch.reset(key)
    }
  },
  'createHitLimit().check(), server.requestIP()': (options) => {
    const limiter = createHitLimit(options)
    return {
      send: async (address) => (await limiter.check(req(), serverAt(address)))?.status ?? 200,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  "createHitLimit().check(), trustProxy: 'cloudflare'": (options) => {
    const limiter = createHitLimit({ trustProxy: 'cloudflare', ...options })
    return {
      send: async (address) => (await limiter.check(req({ 'cf-connecting-ip': address }), serverAt('10.0.0.1')))?.status ?? 200,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Elysia, server.requestIP()': (options) => {
    const plugin = elysiaLimit(options)
    const app = new Elysia().use(plugin).get('/', () => 'OK')
    return {
      send: async (address) => {
        // What app.listen() sets; app.handle() reads the client address from it
        ;(app as any).server = serverAt(address)
        return (await app.handle(req())).status
      },
      get: (key) => plugin.hitlimit.get(key),
      reset: (key) => plugin.hitlimit.reset(key)
    }
  },
  'Elysia, trustProxy: 1': (options) => {
    const plugin = elysiaLimit({ trustProxy: 1, ...options })
    const app = new Elysia().use(plugin).get('/', () => 'OK')
    return {
      send: async (address) => (await app.handle(req({ 'x-forwarded-for': address }))).status,
      get: (key) => plugin.hitlimit.get(key),
      reset: (key) => plugin.hitlimit.reset(key)
    }
  },
  'Hono, the connection address (getConnInfo)': (options) => {
    const app = new Hono()
    const limiter = honoLimit(options)
    app.use(limiter)
    app.get('/', (c) => c.text('OK'))
    return {
      send: async (address) => (await app.request('http://localhost/', {}, serverAt(address))).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Hono, trustProxy: 1': (options) => {
    const app = new Hono()
    const limiter = honoLimit({ trustProxy: 1, ...options })
    app.use(limiter)
    app.get('/', (c) => c.text('OK'))
    return {
      send: async (address) => (await app.request('http://localhost/', { headers: { 'x-forwarded-for': address } })).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  }
}

const A = '2001:db8:abcd:1200::1'
const B = '2001:db8:abcd:12ff:1:2:3:4' // same /56 as A, another /64
const A2 = '2001:db8:abcd:1200:ffff::2' // same /64 as A
const OTHER = '2001:db8:abcd:1300::1' // another /56
const NETWORK = '2001:db8:abcd:1200::/56'

for (const [name, adapter] of Object.entries(adapters)) {
  describe(`ipv6Subnet: ${name}`, () => {
    const start = (options: Options) => {
      const { store, keys } = recordingStore()
      const client = adapter({ store, window: '1m', ...options })
      return { client, keys }
    }

    // `skip` takes requests off the adapters' synchronous fast path, so both paths are covered
    for (const [path, extra] of [['fast path', {}], ['general path', { skip: () => false }], ['full path', { group: 'g' }]] as const) {
      it(`default (${path}): two addresses of one /56 share a limit, another /56 has its own`, async () => {
        const { client, keys } = start({ limit: 2, ...extra })
        const prefix = path === 'full path' ? 'group:g:' : ''
        expect(await client.send(A)).toBe(200)
        expect(await client.send(B)).toBe(200)
        expect(await client.send(A)).toBe(429)
        expect(await client.send(B)).toBe(429)
        expect(await client.send(OTHER)).toBe(200)
        expect(keys).toEqual([NETWORK, NETWORK, NETWORK, NETWORK, '2001:db8:abcd:1300::/56'].map(key => prefix + key))
      })
    }

    it('upper case and a full-length spelling land in the same network', async () => {
      const { client, keys } = start({ limit: 2 })
      expect(await client.send('2001:DB8:ABCD:12AA::1')).toBe(200)
      expect(await client.send('2001:0db8:abcd:1201:0000:0000:0000:0001')).toBe(200)
      expect(await client.send(A)).toBe(429)
      expect(keys).toEqual([NETWORK, NETWORK, NETWORK])
    })

    it('ipv6Subnet: 64 groups by /64', async () => {
      const { client, keys } = start({ limit: 1, ipv6Subnet: 64 })
      expect(await client.send(A)).toBe(200)
      expect(await client.send(A2)).toBe(429)
      expect(await client.send(B)).toBe(200)
      expect(keys).toEqual(['2001:db8:abcd:1200::/64', '2001:db8:abcd:1200::/64', '2001:db8:abcd:12ff::/64'])
    })

    for (const off of [false, 128] as const) {
      it(`ipv6Subnet: ${off} counts every address on its own`, async () => {
        const { client, keys } = start({ limit: 1, ipv6Subnet: off })
        expect(await client.send(A)).toBe(200)
        expect(await client.send(B)).toBe(200)
        expect(await client.send(A2)).toBe(200)
        expect(await client.send(A)).toBe(429)
        expect(keys).toEqual([A, B, A2, A])
      })
    }

    it('a custom key is never grouped', async () => {
      let current = ''
      const { client, keys } = start({ limit: 1, key: () => current })
      for (const address of [A, B, OTHER, 'fe80::1%eth0']) {
        current = address
        expect(await client.send(address)).toBe(200)
      }
      current = A
      expect(await client.send(A)).toBe(429)
      expect(keys).toEqual([A, B, OTHER, 'fe80::1%eth0', A])
    })

    it('IPv4 clients are counted per address, with the same key as with grouping off', async () => {
      const run = async (options: Options) => {
        const { client, keys } = start({ limit: 1, ...options })
        const statuses = []
        for (const address of ['203.0.113.7', '203.0.113.8', '203.0.113.7', '::ffff:203.0.113.9', '::ffff:203.0.113.10', '::ffff:203.0.113.9']) {
          statuses.push(await client.send(address))
        }
        return { statuses, keys }
      }
      const grouped = await run({})
      const ungrouped = await run({ ipv6Subnet: false })
      expect(grouped.statuses).toEqual([200, 200, 429, 200, 200, 429])
      expect(grouped.keys.slice(0, 3)).toEqual(['203.0.113.7', '203.0.113.8', '203.0.113.7'])
      // IPv4-mapped: `::ffff:a.b.c.d` or plain `a.b.c.d`, whichever this adapter used before
      expect(grouped.keys[3]).toMatch(/^(::ffff:)?203\.0\.113\.9$/)
      expect(grouped).toEqual(ungrouped)
    })

    it('an invalid ipv6Subnet throws a ConfigError when the limiter is created', () => {
      for (const bad of [0, 129, 1.5, '56', NaN]) {
        expect(() => start({ ipv6Subnet: bad })).toThrow(ConfigError)
        expect(() => start({ ipv6Subnet: bad })).toThrow(/ipv6Subnet must be a whole number from 1 to 128/)
        expect(() => start({ ipv6Subnet: bad, key: () => 'k' })).toThrow(ConfigError)
      }
    })

    it('get() and reset() take the grouped key', async () => {
      // The default memory store (the recording store has no peek for get())
      const client = adapter({ limit: 2, window: '1m' })
      await client.send(A)
      await client.send(B)
      expect(await client.send(A)).toBe(429)
      expect(await client.get(NETWORK)).toMatchObject({ key: NETWORK, remaining: 0, limit: 2 })
      expect(await client.get(ipv6Subnet(B))).toMatchObject({ key: NETWORK })
      // A full address is grouped the way the default key groups it
      expect(await client.get(A)).toMatchObject({ key: NETWORK, remaining: 0 })
      await client.reset(NETWORK)
      expect(await client.get(NETWORK)).toBeNull()
      expect(await client.send(B)).toBe(200)
    })
  })
}

describe('ipv6Subnet: the controls with a request, and real sockets', () => {
  it('Bun.serve: get(req, server) and reset(req, server) find the network from any address in it', async () => {
    const fetch = hitlimit({ limit: 2, window: '1m' }, () => new Response('OK'))
    await fetch(req(), serverAt(A))
    await fetch(req(), serverAt(B))
    expect((await fetch(req(), serverAt(A2))).status).toBe(429)
    expect(await fetch.get(req(), serverAt(B))).toMatchObject({ key: NETWORK, remaining: 0 })
    expect(await fetch.get(req(), serverAt(OTHER))).toBeNull()
    await fetch.reset(req(), serverAt(A2))
    expect(await fetch.get(NETWORK)).toBeNull()
    expect((await fetch(req(), serverAt(A))).status).toBe(200)
  })

  it('createHitLimit: get(req, server) reads the network', async () => {
    const limiter = createHitLimit({ limit: 2, window: '1m' })
    await limiter.check(req(), serverAt(A))
    expect(await limiter.get(req(), serverAt(B))).toMatchObject({ key: NETWORK, remaining: 1 })
  })

  it('the response formatter sees the network as the key', async () => {
    const formatted: string[] = []
    const fetch = hitlimit(
      { limit: 1, window: '1m', response: (info: HitLimitInfo) => { formatted.push(info.key); return { error: 'slow down' } } },
      () => new Response('OK')
    )
    await fetch(req(), serverAt(A))
    expect((await fetch(req(), serverAt(B))).status).toBe(429)
    expect(formatted).toEqual([NETWORK])
  })

  it('a ban covers the whole network', async () => {
    const fetch = hitlimit({ limit: 1, window: '1m', ban: { threshold: 2, duration: '1h' } }, () => new Response('OK'))
    await fetch(req(), serverAt(A))
    await fetch(req(), serverAt(B)) // blocked: violation 1
    await fetch(req(), serverAt(A2)) // blocked: violation 2
    expect((await fetch(req(), serverAt('2001:db8:abcd:12aa::99'))).status).toBe(429)
    expect((await fetch(req(), serverAt(OTHER))).status).toBe(200)
  })

  it('a real Bun.serve on localhost: the loopback address is the key, IPv4 or IPv6', async () => {
    const { store, keys } = recordingStore()
    const server = Bun.serve({ port: 0, fetch: hitlimit({ store }, () => new Response('OK')) })
    try {
      await fetch(`http://localhost:${server.port}/`)
    } finally {
      server.stop(true)
    }
    expect(keys[0]).toMatch(/^(::ffff:127\.0\.0\.1|127\.0\.0\.1|::1)$/)
  })

  it('a real Bun.serve on [::1]: IPv6 loopback is kept as ::1', async () => {
    const { store, keys } = recordingStore()
    let server
    try {
      server = Bun.serve({ port: 0, hostname: '::1', fetch: hitlimit({ store }, () => new Response('OK')) })
    } catch {
      return // no IPv6 loopback on this machine
    }
    try {
      await fetch(`http://[::1]:${server.port}/`)
    } finally {
      server.stop(true)
    }
    expect(keys[0]).toBe('::1')
  })
})
