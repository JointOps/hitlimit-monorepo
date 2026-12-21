// IPv6 subnet grouping of the default key (the `ipv6Subnet` option), through every adapter:
// two addresses of one /56 share a limit, another /56 has its own, `ipv6Subnet: false`
// separates them again, a custom `key` is never touched and IPv4 clients are unaffected.
import { describe, it, expect } from 'vitest'
import http from 'http'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import Koa from 'koa'
import { H3 } from 'h3'
import request from 'supertest'
import { Reflector } from '@nestjs/core'
import { hitlimit as expressLimit, ipv6Subnet } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { createHitLimit as createWebLimit, withHitLimit } from '../../src/web.js'
import { HitLimitGuard } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitInfo, HitLimitLogger, HitLimitOptions, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

// A memory store that records the key of every hit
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

const quiet: HitLimitLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

type Options = HitLimitOptions<any>
/** One limiter behind one adapter. `send(address)` makes a request from that client address and returns the status. */
interface Client {
  send(address: string): Promise<number>
  /** limiter.get / limiter.reset with a string key, where the adapter has them */
  get?(key: string): Promise<HitLimitInfo | null>
  reset?(key: string): Promise<void> | void
  close?(): Promise<void> | void
}
type Adapter = (options: Options) => Client | Promise<Client>

// Each adapter, with the client address arriving every way that adapter can see one
const adapters: Record<string, Adapter> = {
  'Express, req.ip (Express trust proxy)': (options) => {
    const app = express()
    app.set('trust proxy', 1)
    const limiter = expressLimit(options)
    app.use(limiter)
    app.get('/', (_req, res) => { res.send('OK') })
    return {
      send: async (address) => (await request(app).get('/').set('x-forwarded-for', address)).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Express, trustProxy: 1': (options) => {
    const app = express()
    const limiter = expressLimit({ trustProxy: 1, ...options })
    app.use(limiter)
    app.get('/', (_req, res) => { res.send('OK') })
    return {
      send: async (address) => (await request(app).get('/').set('x-forwarded-for', `6.6.6.6, ${address}`)).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Fastify, request.ip': async (options) => {
    const app = Fastify()
    await app.register(fastifyLimit, options)
    app.get('/', () => 'OK')
    return {
      send: async (address) => (await app.inject({ method: 'GET', url: '/', remoteAddress: address })).statusCode,
      close: () => app.close()
    }
  },
  'Fastify, trustProxy: 1': async (options) => {
    const app = Fastify()
    await app.register(fastifyLimit, { trustProxy: 1, ...options })
    app.get('/', () => 'OK')
    return {
      send: async (address) => (await app.inject({ method: 'GET', url: '/', headers: { 'x-forwarded-for': address }, remoteAddress: '10.0.0.1' })).statusCode,
      close: () => app.close()
    }
  },
  'Koa, ctx.ip (app.proxy)': (options) => {
    const app = new Koa()
    app.proxy = true
    const limiter = koaLimit(options)
    app.use(limiter)
    app.use((ctx) => { ctx.body = 'OK' })
    const callback = app.callback()
    return {
      send: async (address) => (await request(callback).get('/').set('x-forwarded-for', address)).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Koa, trustProxy: 1': (options) => {
    const app = new Koa()
    const limiter = koaLimit({ trustProxy: 1, ...options })
    app.use(limiter)
    app.use((ctx) => { ctx.body = 'OK' })
    const callback = app.callback()
    return {
      send: async (address) => (await request(callback).get('/').set('x-forwarded-for', address)).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'h3, the address from the server runtime': (options) => {
    const app = new H3({ silent: true } as any)
    const limiter = h3Limit(options)
    app.use(limiter)
    app.get('/', () => 'OK')
    return {
      send: async (address) => (await Promise.resolve(app.request('/', {}, { clientAddress: address } as any))).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'h3, trustProxy: 1': (options) => {
    const app = new H3({ silent: true } as any)
    const limiter = h3Limit({ trustProxy: 1, ...options })
    app.use(limiter)
    app.get('/', () => 'OK')
    return {
      send: async (address) => (await Promise.resolve(app.request('/', { headers: { 'x-forwarded-for': address } }))).status,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Node, the socket address': (options) => {
    const limiter = createNodeLimit(options)
    const req = (remoteAddress: string) => ({ socket: { remoteAddress }, headers: {} }) as unknown as http.IncomingMessage
    return {
      send: async (address) => (await limiter.check(req(address))).allowed ? 200 : 429,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Node, trustProxy: 1': (options) => {
    const limiter = createNodeLimit({ trustProxy: 1, ...options })
    const req = (address: string) => ({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': address } }) as unknown as http.IncomingMessage
    return {
      send: async (address) => (await limiter.check(req(address))).allowed ? 200 : 429,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'NestJS guard, req.ip': (options) => nestClient(options, (address) => ({ ip: address, socket: { remoteAddress: '10.0.0.1' }, headers: {} })),
  'NestJS guard, trustProxy: 1': (options) =>
    nestClient({ trustProxy: 1, ...options }, (address) => ({ ip: '10.9.9.9', socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': address } })),
  'Hono, the connection address (@hono/node-server)': (options) => {
    const app = new Hono()
    const limiter = honoLimit(options)
    app.use(limiter)
    app.get('/', (c) => c.text('OK'))
    return {
      send: async (address) => (await app.request('http://localhost/', {}, { incoming: { socket: { remoteAddress: address } } } as any)).status,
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
  },
  'Web, the first X-Forwarded-For entry (1.x default)': (options) => {
    const limiter = createWebLimit({ logger: quiet, ...options })
    return {
      send: async (address) => (await limiter.limit(new Request('http://localhost/', { headers: { 'x-forwarded-for': `${address}, 10.0.0.1` } }))).response?.status ?? 200,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  'Web, trustProxy: 1': (options) => {
    const limiter = createWebLimit({ trustProxy: 1, ...options })
    return {
      send: async (address) => (await limiter.limit(new Request('http://localhost/', { headers: { 'x-forwarded-for': address } }))).response?.status ?? 200,
      get: (key) => limiter.get(key),
      reset: (key) => limiter.reset(key)
    }
  },
  "Web, withHitLimit and trustProxy: 'cloudflare'": (options) => {
    const handler = withHitLimit({ trustProxy: 'cloudflare', ...options }, () => new Response('OK'))
    return {
      send: async (address) => (await handler(new Request('http://localhost/', { headers: { 'cf-connecting-ip': address } }))).status
    }
  }
}

function nestClient(options: Options, requestFor: (address: string) => unknown): Client {
  const guard = new HitLimitGuard(options, new Reflector())
  return {
    send: async (address) => {
      let status = 200
      const res: any = { setHeader: () => {}, status: (code: number) => { status = code; return res }, json: () => res }
      const context: any = {
        getHandler: () => function handler() {},
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => requestFor(address), getResponse: () => res })
      }
      try {
        const allowed = await guard.canActivate(context)
        if (!allowed && status === 200) status = 429
      } catch (error: any) {
        status = typeof error?.getStatus === 'function' ? error.getStatus() : 500
      }
      return status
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
    const start = async (options: Options) => {
      const { store, keys } = recordingStore()
      const client = await adapter({ store, window: '1m', ...options })
      return { client, keys }
    }

    // `skip` takes requests off the adapters' fast path, so both paths are covered
    for (const [path, extra] of [['fast path', {}], ['full path', { skip: () => false }]] as const) {
      it(`default (${path}): two addresses of one /56 share a limit, another /56 has its own`, async () => {
        const { client, keys } = await start({ limit: 2, ...extra })
        try {
          expect(await client.send(A)).toBe(200)
          expect(await client.send(B)).toBe(200)
          expect(await client.send(A)).toBe(429)
          expect(await client.send(B)).toBe(429)
          expect(await client.send(OTHER)).toBe(200)
          expect(keys).toEqual([NETWORK, NETWORK, NETWORK, NETWORK, '2001:db8:abcd:1300::/56'])
        } finally {
          await client.close?.()
        }
      })
    }

    it('upper case and a full-length spelling land in the same network', async () => {
      const { client, keys } = await start({ limit: 2 })
      try {
        expect(await client.send('2001:DB8:ABCD:12AA::1')).toBe(200)
        expect(await client.send('2001:0db8:abcd:1201:0000:0000:0000:0001')).toBe(200)
        expect(await client.send(A)).toBe(429)
        expect(keys).toEqual([NETWORK, NETWORK, NETWORK])
      } finally {
        await client.close?.()
      }
    })

    it('ipv6Subnet: 64 groups by /64', async () => {
      const { client, keys } = await start({ limit: 1, ipv6Subnet: 64 })
      try {
        expect(await client.send(A)).toBe(200)
        expect(await client.send(A2)).toBe(429)
        expect(await client.send(B)).toBe(200)
        expect(keys).toEqual(['2001:db8:abcd:1200::/64', '2001:db8:abcd:1200::/64', '2001:db8:abcd:12ff::/64'])
      } finally {
        await client.close?.()
      }
    })

    for (const off of [false, 128] as const) {
      it(`ipv6Subnet: ${off} counts every address on its own`, async () => {
        const { client, keys } = await start({ limit: 1, ipv6Subnet: off })
        try {
          expect(await client.send(A)).toBe(200)
          expect(await client.send(B)).toBe(200)
          expect(await client.send(A2)).toBe(200)
          expect(await client.send(A)).toBe(429)
          expect(keys).toEqual([A, B, A2, A])
        } finally {
          await client.close?.()
        }
      })
    }

    it('a custom key is never grouped', async () => {
      let current = ''
      const { client, keys } = await start({ limit: 1, key: () => current })
      try {
        for (const address of [A, B, OTHER, 'fe80::1%eth0']) {
          current = address
          expect(await client.send(address)).toBe(200)
        }
        current = A
        expect(await client.send(A)).toBe(429)
        expect(keys).toEqual([A, B, OTHER, 'fe80::1%eth0', A])
      } finally {
        await client.close?.()
      }
    })

    it('IPv4 clients are counted per address, with the same key as with grouping off', async () => {
      const run = async (options: Options) => {
        const { client, keys } = await start({ limit: 1, ...options })
        try {
          const statuses = []
          for (const address of ['203.0.113.7', '203.0.113.8', '203.0.113.7', '::ffff:203.0.113.9', '::ffff:203.0.113.10', '::ffff:203.0.113.9']) {
            statuses.push(await client.send(address))
          }
          return { statuses, keys }
        } finally {
          await client.close?.()
        }
      }
      const grouped = await run({})
      const ungrouped = await run({ ipv6Subnet: false })
      expect(grouped.statuses).toEqual([200, 200, 429, 200, 200, 429])
      expect(grouped.keys.slice(0, 3)).toEqual(['203.0.113.7', '203.0.113.8', '203.0.113.7'])
      // IPv4-mapped: `::ffff:a.b.c.d` or plain `a.b.c.d`, whichever this adapter used before
      expect(grouped.keys[3]).toMatch(/^(::ffff:)?203\.0\.113\.9$/)
      expect(grouped).toEqual(ungrouped)
    })

    it('an invalid ipv6Subnet throws a ConfigError when the limiter is created', async () => {
      for (const bad of [0, 129, 1.5, '56', NaN]) {
        let error: unknown
        try {
          const { client } = await start({ ipv6Subnet: bad as any })
          await client.close?.()
        } catch (e) {
          error = e
        }
        expect(error).toBeInstanceOf(ConfigError)
        expect((error as Error).message).toContain('ipv6Subnet must be a whole number from 1 to 128')
      }
    })

    it('get() and reset() take the grouped key', async () => {
      // The default memory store (the recording store has no peek for get())
      const client = await adapter({ limit: 2, window: '1m' })
      try {
        if (!client.get || !client.reset) return
        await client.send(A)
        await client.send(B)
        expect(await client.send(A)).toBe(429)
        const info = await client.get(NETWORK)
        expect(info).toMatchObject({ key: NETWORK, remaining: 0, limit: 2 })
        expect(await client.get(ipv6Subnet(B))).toMatchObject({ key: NETWORK })
        // A full address is grouped the way the default key groups it
        expect(await client.get(A)).toMatchObject({ key: NETWORK, remaining: 0 })
        await client.reset(NETWORK)
        expect(await client.get(NETWORK)).toBe(null)
        expect(await client.send(B)).toBe(200)
      } finally {
        await client.close?.()
      }
    })
  })
}

describe('ipv6Subnet: info.key and the controls with a request', () => {
  const req = (remoteAddress: string) => ({ socket: { remoteAddress }, headers: {} }) as unknown as http.IncomingMessage

  it('Node check(): info.key is the network; get(req) and reset(req) find it from any address in it', async () => {
    const limiter = createNodeLimit({ limit: 2, window: '1m' })
    const first = await limiter.check(req(A))
    expect(first.info.key).toBe(NETWORK)
    expect((await limiter.check(req(B))).info.key).toBe(NETWORK)
    const blocked = await limiter.check(req(A2))
    expect(blocked.allowed).toBe(false)
    expect(blocked.info.key).toBe(NETWORK)
    expect(await limiter.get(req(B))).toMatchObject({ key: NETWORK, remaining: 0 })
    expect(await limiter.get(req(OTHER))).toBe(null)
    expect(await limiter.get(blocked.info.key)).toMatchObject({ key: NETWORK, remaining: 0 })
    await limiter.reset(req(A2))
    expect(await limiter.get(NETWORK)).toBe(null)
    expect((await limiter.check(req(A))).allowed).toBe(true)
  })

  it('Web limit(): info.key is the network', async () => {
    const limiter = createWebLimit({ limit: 5, window: '1m', trustProxy: 'cloudflare' })
    const decision = await limiter.limit(new Request('http://localhost/', { headers: { 'cf-connecting-ip': B } }))
    expect(decision.info?.key).toBe(NETWORK)
  })

  it('Express: the response formatter and the logger see the network as the key', async () => {
    const blocked: string[] = []
    const formatted: string[] = []
    const app = express()
    app.use(expressLimit({
      limit: 1, window: '1m', trustProxy: 1,
      response: (info) => { formatted.push(info.key); return { error: 'slow down' } },
      logger: { ...quiet, warn: (_message, meta) => { if (meta?.key) blocked.push(String(meta.key)) }, info: (_message, meta) => { if (meta?.key) blocked.push(String(meta.key)) } }
    }))
    app.get('/', (_req, res) => { res.send('OK') })
    await request(app).get('/').set('x-forwarded-for', A)
    const res = await request(app).get('/').set('x-forwarded-for', B)
    expect(res.status).toBe(429)
    expect(formatted).toEqual([NETWORK])
    for (const key of blocked) expect(key).toBe(NETWORK)
  })

  it('a group prefix comes before the network', async () => {
    const limiter = createNodeLimit({ limit: 2, window: '1m', group: 'api' })
    expect((await limiter.check(req(A))).info.key).toBe(`group:api:${NETWORK}`)
    expect((await limiter.check(req(B))).info.key).toBe(`group:api:${NETWORK}`)
  })

  it('a ban covers the whole network', async () => {
    const limiter = createNodeLimit({ limit: 1, window: '1m', ban: { threshold: 2, duration: '1h' } })
    await limiter.check(req(A))
    await limiter.check(req(B)) // blocked: violation 1
    await limiter.check(req(A2)) // blocked: violation 2
    const banned = await limiter.check(req('2001:db8:abcd:12aa::99'))
    expect(banned.allowed).toBe(false)
    expect(banned.info.banned).toBe(true)
    expect((await limiter.check(req(OTHER))).allowed).toBe(true)
  })

  it('loopback and link-local over a real server socket', async () => {
    // Whatever address family localhost resolves to here, the key must be the address itself
    const { store, keys } = recordingStore()
    const app = express()
    app.use(expressLimit({ store }))
    app.get('/', (_req, res) => { res.send('OK') })
    await request(app).get('/')
    expect(keys[0]).toMatch(/^(::ffff:127\.0\.0\.1|127\.0\.0\.1|::1)$/)
  })
})

describe('ipv6Subnet: NestJS route options', () => {
  const guardFor = (moduleOptions: Options, routeOptions: Record<string, unknown>) => {
    const reflector: any = { get: () => routeOptions, getAllAndOverride: () => routeOptions }
    const guard = new HitLimitGuard(moduleOptions, reflector as Reflector)
    const handler = function listThings() {}
    class ThingsController {}
    const Controller = ThingsController
    return async (address: string) => {
      let status = 200
      const res: any = { setHeader: () => {}, status: (code: number) => { status = code; return res }, json: () => res }
      const context: any = {
        getHandler: () => handler,
        getClass: () => Controller,
        switchToHttp: () => ({ getRequest: () => ({ ip: address, socket: { remoteAddress: '10.0.0.1' }, headers: {} }), getResponse: () => res })
      }
      try {
        const allowed = await guard.canActivate(context)
        if (!allowed && status === 200) status = 429
      } catch (error: any) {
        status = typeof error?.getStatus === 'function' ? error.getStatus() : 500
      }
      return status
    }
  }

  it('a route limit groups by the default /56', async () => {
    const { store, keys } = recordingStore()
    const send = guardFor({ store }, { limit: 1, window: '1m' })
    expect(await send(A)).toBe(200)
    expect(await send(B)).toBe(429)
    expect(keys).toEqual([`ThingsController.listThings:${NETWORK}`, `ThingsController.listThings:${NETWORK}`])
  })

  it('a route inherits ipv6Subnet from the module and can override it', async () => {
    const inherited = recordingStore()
    const sendInherited = guardFor({ store: inherited.store, ipv6Subnet: false }, { limit: 1, window: '1m' })
    expect(await sendInherited(A)).toBe(200)
    expect(await sendInherited(B)).toBe(200)
    expect(inherited.keys).toEqual([`ThingsController.listThings:${A}`, `ThingsController.listThings:${B}`])

    const overridden = recordingStore()
    const sendOverridden = guardFor({ store: overridden.store, ipv6Subnet: false }, { limit: 1, window: '1m', ipv6Subnet: 64 })
    expect(await sendOverridden(A)).toBe(200)
    expect(await sendOverridden(A2)).toBe(429)
    expect(await sendOverridden(B)).toBe(200)
    expect(overridden.keys).toEqual(['ThingsController.listThings:2001:db8:abcd:1200::/64', 'ThingsController.listThings:2001:db8:abcd:1200::/64', 'ThingsController.listThings:2001:db8:abcd:12ff::/64'])
  })
})
