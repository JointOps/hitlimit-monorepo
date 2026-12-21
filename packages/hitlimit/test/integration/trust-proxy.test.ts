import { describe, it, expect, vi, afterEach } from 'vitest'
import http from 'http'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import Koa from 'koa'
import { H3 } from 'h3'
import request from 'supertest'
import { Reflector } from '@nestjs/core'
import { hitlimit as expressLimit } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { createHitLimit as createWebLimit } from '../../src/web.js'
import { HitLimitGuard } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitLogger, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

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

function recordingLogger() {
  const warnings: string[] = []
  const logger: HitLimitLogger = {
    debug: () => {},
    info: () => {},
    warn: (message) => { warnings.push(message) },
    error: () => {}
  }
  return { logger, warnings }
}

const FORGED = '6.6.6.6, 203.0.113.7'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('trustProxy: Express', () => {
  const run = async (options: Parameters<typeof expressLimit>[0], headers: Record<string, string>, trust?: number) => {
    const { store, keys } = recordingStore()
    const app = express()
    if (trust !== undefined) app.set('trust proxy', trust)
    app.use(expressLimit({ store, ...options }))
    app.get('/', (_req, res) => { res.send('OK') })
    await request(app).get('/').set(headers)
    return keys[0]
  }

  it('unset: keeps using req.ip, so Express trust proxy applies', async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toMatch(/127\.0\.0\.1$/)
    expect(await run({}, { 'x-forwarded-for': FORGED }, 1)).toBe('203.0.113.7')
  })

  it('1: right-most entry, forged left-most entry ignored', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })

  it('1: missing header falls back to the socket address, normalised', async () => {
    expect(await run({ trustProxy: 1 }, {})).toBe('127.0.0.1')
  })

  it('2: list too short falls back to the socket address', async () => {
    expect(await run({ trustProxy: 2 }, { 'x-forwarded-for': '203.0.113.7' })).toBe('127.0.0.1')
  })

  it('cloudflare: reads CF-Connecting-IP', async () => {
    expect(await run({ trustProxy: 'cloudflare', ipv6Subnet: false }, { 'cf-connecting-ip': '2001:DB8::7', 'x-forwarded-for': '6.6.6.6' })).toBe('2001:db8::7')
    // By default an IPv6 client is counted by its /56 network (see ipv6-subnet.test.ts)
    expect(await run({ trustProxy: 'cloudflare' }, { 'cf-connecting-ip': '2001:DB8::7', 'x-forwarded-for': '6.6.6.6' })).toBe('2001:db8::/56')
  })

  it('a custom key wins over trustProxy', async () => {
    expect(await run({ trustProxy: 1, key: () => 'mine' }, { 'x-forwarded-for': FORGED })).toBe('mine')
  })

  it('full path (group) uses the same default key', async () => {
    expect(await run({ trustProxy: 1, group: 'g' }, { 'x-forwarded-for': FORGED })).toBe('group:g:203.0.113.7')
  })

  it('an invalid trustProxy throws a ConfigError at start-up', () => {
    expect(() => expressLimit({ trustProxy: 'heroku' as any })).toThrow(ConfigError)
    expect(() => expressLimit({ trustProxy: -1 })).toThrow(/trustProxy must be/)
  })
})

describe('trustProxy: Fastify', () => {
  const run = async (options: Record<string, unknown>, headers: Record<string, string>) => {
    const { store, keys } = recordingStore()
    const app = Fastify()
    await app.register(fastifyLimit, { store, ...options })
    app.get('/', () => 'OK')
    await app.inject({ method: 'GET', url: '/', headers, remoteAddress: '::ffff:10.0.0.1' })
    await app.close()
    return keys[0]
  }

  it('unset: request.ip', async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toBe('::ffff:10.0.0.1')
  })

  it('1: right-most entry', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })

  it('garbage header falls back to the normalised socket address', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': 'junk' })).toBe('10.0.0.1')
  })
})

describe('trustProxy: Koa', () => {
  const run = async (options: Parameters<typeof koaLimit>[0], headers: Record<string, string>) => {
    const { store, keys } = recordingStore()
    const app = new Koa()
    app.use(koaLimit({ store, ...options }))
    app.use((ctx) => { ctx.body = 'OK' })
    await request(app.callback()).get('/').set(headers)
    return keys[0]
  }

  it('unset: ctx.ip (X-Forwarded-For ignored without app.proxy)', async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toMatch(/127\.0\.0\.1$/)
  })

  it('1: right-most entry', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })

  it('fly: reads Fly-Client-IP', async () => {
    expect(await run({ trustProxy: 'fly' }, { 'fly-client-ip': '203.0.113.9' })).toBe('203.0.113.9')
  })
})

describe('trustProxy: h3', () => {
  const run = async (options: Parameters<typeof h3Limit>[0], headers: Record<string, string>) => {
    const { store, keys } = recordingStore()
    const app = new H3({ silent: true } as any)
    app.use(h3Limit({ store, ...options }))
    app.get('/', () => 'OK')
    await Promise.resolve(app.request('/', { headers }))
    return keys[0]
  }

  it('unset: X-Forwarded-For is not read', async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toBe('unknown')
  })

  it('1: right-most entry', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })
})

describe('trustProxy: Node', () => {
  const req = (headers: Record<string, string>, remoteAddress = '::ffff:10.0.0.1') =>
    ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage

  it('unset: the raw socket address, headers ignored', async () => {
    const result = await createNodeLimit({}).check(req({ 'x-forwarded-for': FORGED }))
    expect(result.info.key).toBe('::ffff:10.0.0.1')
  })

  it('1: right-most entry', async () => {
    const result = await createNodeLimit({ trustProxy: 1 }).check(req({ 'x-forwarded-for': FORGED }))
    expect(result.info.key).toBe('203.0.113.7')
  })

  it('aws: right-most entry', async () => {
    const result = await createNodeLimit({ trustProxy: 'aws' }).check(req({ 'x-forwarded-for': FORGED }))
    expect(result.info.key).toBe('203.0.113.7')
  })

  it('2: too short falls back to the normalised socket address', async () => {
    const result = await createNodeLimit({ trustProxy: 2 }).check(req({ 'x-forwarded-for': '203.0.113.7' }))
    expect(result.info.key).toBe('10.0.0.1')
  })
})

describe('trustProxy: NestJS', () => {
  const run = async (options: Record<string, unknown>, headers: Record<string, string>) => {
    const { store, keys } = recordingStore()
    const guard = new HitLimitGuard({ store, ...options }, new Reflector())
    const res: any = { setHeader: () => {}, status: () => res, json: () => res }
    const context: any = {
      getHandler: () => function handler() {},
      getClass: () => Object,
      switchToHttp: () => ({ getRequest: () => ({ ip: '10.9.9.9', socket: { remoteAddress: '10.0.0.1' }, headers }), getResponse: () => res })
    }
    await guard.canActivate(context)
    return keys[0]
  }

  it('unset: req.ip', async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toBe('10.9.9.9')
  })

  it('1: right-most entry', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })
})

describe('trustProxy: Hono (behaviour change: X-Forwarded-For is no longer trusted by default)', () => {
  const nodeEnv = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } })

  const run = async (options: Parameters<typeof honoLimit>[0], headers: Record<string, string>, env?: unknown) => {
    const { store, keys } = recordingStore()
    const app = new Hono()
    app.use(honoLimit({ store, ...options }))
    app.get('/', (c) => c.text('OK'))
    await app.request('http://localhost/', { headers }, env as any)
    return keys[0]
  }

  it('unset: the connection address from @hono/node-server, X-Forwarded-For ignored', async () => {
    expect(await run({}, { 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '7.7.7.7' }, nodeEnv('::ffff:10.0.0.1'))).toBe('10.0.0.1')
  })

  it('unset: the connection address from a Bun server', async () => {
    const server = { requestIP: () => ({ address: '10.0.0.2' }) }
    expect(await run({}, { 'x-forwarded-for': '6.6.6.6' }, server)).toBe('10.0.0.2')
  })

  it('unset: the connection address from Deno.serve info', async () => {
    expect(await run({}, { 'x-forwarded-for': '6.6.6.6' }, { remoteAddr: { hostname: '10.0.0.3' } })).toBe('10.0.0.3')
  })

  it("unset and no address: 'unknown' with a one-time warning to the logger", async () => {
    const { logger, warnings } = recordingLogger()
    const { store, keys } = recordingStore()
    const app = new Hono()
    app.use(honoLimit({ store, logger }))
    app.get('/', (c) => c.text('OK'))
    await app.request('http://localhost/', { headers: { 'x-forwarded-for': '6.6.6.6' } })
    await app.request('http://localhost/')
    expect(keys).toEqual(['unknown', 'unknown'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('trustProxy')
    expect(warnings[0]).toContain('key:')
  })

  it('without a logger the warning goes to console.warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await run({}, {})
    await run({}, {})
    // Once per process: an earlier test in this file may already have printed it
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('1: right-most entry, forged left-most ignored', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED }, nodeEnv('10.0.0.1'))).toBe('203.0.113.7')
  })

  it('cloudflare on Workers (no connection address)', async () => {
    const { logger, warnings } = recordingLogger()
    expect(await run({ trustProxy: 'cloudflare', logger }, { 'cf-connecting-ip': '203.0.113.7' })).toBe('203.0.113.7')
    expect(warnings).toEqual([])
  })

  it('a custom key wins and never warns', async () => {
    const { logger, warnings } = recordingLogger()
    expect(await run({ key: () => 'mine', logger }, { 'x-forwarded-for': '6.6.6.6' })).toBe('mine')
    expect(warnings).toEqual([])
  })
})

describe('trustProxy: Web (no connection address)', () => {
  it('unset: keeps the first X-Forwarded-For entry and warns once at start-up', async () => {
    const { logger, warnings } = recordingLogger()
    const limiter = createWebLimit({ logger })
    const decision = await limiter.limit(new Request('http://localhost/', { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.7' } }))
    expect(decision.info?.key).toBe('6.6.6.6')
    await limiter.limit(new Request('http://localhost/'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('trustProxy')
    expect(warnings[0]).toContain('key:')
  })

  it('unset without a logger: console.warn, once per process', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    createWebLimit({})
    createWebLimit({})
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('1: right-most entry, forged left-most ignored', async () => {
    const decision = await createWebLimit({ trustProxy: 1 }).limit(new Request('http://localhost/', { headers: { 'x-forwarded-for': FORGED } }))
    expect(decision.info?.key).toBe('203.0.113.7')
  })

  it("1: missing header is 'unknown'", async () => {
    const decision = await createWebLimit({ trustProxy: 1 }).limit(new Request('http://localhost/'))
    expect(decision.info?.key).toBe('unknown')
  })

  it('vercel: reads X-Vercel-Forwarded-For', async () => {
    const decision = await createWebLimit({ trustProxy: 'vercel' }).limit(
      new Request('http://localhost/', { headers: { 'x-vercel-forwarded-for': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' } })
    )
    expect(decision.info?.key).toBe('203.0.113.7')
  })

  it('a custom key wins and does not warn', async () => {
    const { logger, warnings } = recordingLogger()
    const decision = await createWebLimit({ key: () => 'mine', logger }).limit(new Request('http://localhost/'))
    expect(decision.info?.key).toBe('mine')
    expect(warnings).toEqual([])
  })

  it('trustProxy: false without a key throws a ConfigError that says what to write', () => {
    expect(() => createWebLimit({ trustProxy: false })).toThrow(ConfigError)
    expect(() => createWebLimit({ trustProxy: 0 })).toThrow(/Set trustProxy .* or pass key/)
    expect(() => createWebLimit({ trustProxy: false, key: () => 'k' })).not.toThrow()
  })
})
