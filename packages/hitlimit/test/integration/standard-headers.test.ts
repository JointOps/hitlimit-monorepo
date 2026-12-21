import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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
import { createHitLimit as createWebLimit, withHitLimit } from '../../src/web.js'
import { HitLimitGuard } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitOptions, StandardHeadersMode } from '@joint-ops/hitlimit-types'

type Reply = { status: number; headers: Record<string, string> }
type Driver = (options: HitLimitOptions<any>, count: number) => Promise<Reply[]>

const lower = (entries: Iterable<[string, unknown]>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of entries) out[name.toLowerCase()] = String(value)
  return out
}

async function sequential(count: number, one: () => Promise<Reply>): Promise<Reply[]> {
  const replies: Reply[] = []
  for (let i = 0; i < count; i++) replies.push(await one())
  return replies
}

const fromSupertest = (res: request.Response): Reply => ({ status: res.status, headers: lower(Object.entries(res.headers)) })
const fromResponse = (res: Response): Reply => ({ status: res.status, headers: lower(res.headers) })

const drivers: Record<string, Driver> = {
  Express: async (options, count) => {
    const app = express()
    app.use(expressLimit(options))
    app.get('/', (_req, res) => { res.send('OK') })
    return sequential(count, async () => fromSupertest(await request(app).get('/')))
  },
  Fastify: async (options, count) => {
    const app = Fastify()
    await app.register(fastifyLimit, options)
    app.get('/', () => 'OK')
    try {
      return await sequential(count, async () => {
        const res = await app.inject({ method: 'GET', url: '/' })
        return { status: res.statusCode, headers: lower(Object.entries(res.headers)) }
      })
    } finally {
      await app.close()
    }
  },
  Hono: async (options, count) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    return sequential(count, async () => fromResponse(await app.request('http://localhost/')))
  },
  Koa: async (options, count) => {
    const app = new Koa()
    app.use(koaLimit(options))
    app.use((ctx) => { ctx.body = 'OK' })
    const server = app.callback()
    return sequential(count, async () => fromSupertest(await request(server).get('/')))
  },
  h3: async (options, count) => {
    const app = new H3({ silent: true } as any)
    app.use(h3Limit(options))
    app.get('/', () => 'OK')
    return sequential(count, async () => fromResponse(await Promise.resolve(app.request('/'))))
  },
  Node: async (options, count) => {
    const limiter = createNodeLimit(options)
    const req = { socket: { remoteAddress: '1.2.3.4' }, headers: {} } as unknown as http.IncomingMessage
    return sequential(count, async () => {
      const result = await limiter.check(req)
      return { status: result.allowed ? 200 : 429, headers: lower(Object.entries(result.headers)) }
    })
  },
  Web: async (options, count) => {
    const handler = withHitLimit(options as any, () => new Response('OK'))
    return sequential(count, async () => fromResponse(await handler(new Request('http://localhost/'))))
  },
  Nest: async (options, count) => {
    const guard = new HitLimitGuard(options, new Reflector())
    const handler = function routeHandler() {}
    return sequential(count, async () => {
      let status = 200
      const headers: Record<string, string> = {}
      const res: any = {
        setHeader: (name: string, value: unknown) => { headers[name.toLowerCase()] = String(value) },
        status(code: number) { status = code; return res },
        json() { return res }
      }
      const context: any = {
        getHandler: () => handler,
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
      }
      const allowed = await guard.canActivate(context)
      return { status: allowed ? 200 : status, headers }
    })
  }
}

const NOW = new Date('2026-01-01T00:00:00Z').getTime()
const unix = (ms: number) => String(Math.ceil(ms / 1000))

// Only the standard headers: RateLimit and RateLimit-*
const standardOf = (reply: Reply) =>
  Object.fromEntries(Object.entries(reply.headers).filter(([name]) => name === 'ratelimit' || name.startsWith('ratelimit-')))

// What each mode sends for a limit, a remaining count, the seconds to reset and the window
function expected(mode: StandardHeadersMode, limit: number, remaining: number, resetMs: number, windowS: number, policy = 'default') {
  const seconds = String(resetMs / 1000)
  switch (mode) {
    case true:
      return { 'ratelimit-limit': String(limit), 'ratelimit-remaining': String(remaining), 'ratelimit-reset': unix(NOW + resetMs) }
    case 'draft-6':
      return { 'ratelimit-limit': String(limit), 'ratelimit-remaining': String(remaining), 'ratelimit-reset': seconds }
    case 'draft-7':
      return { 'ratelimit': `limit=${limit}, remaining=${remaining}, reset=${seconds}`, 'ratelimit-policy': `${limit};w=${windowS}` }
    case 'draft-8':
      return { 'ratelimit': `"${policy}";r=${remaining};t=${seconds}`, 'ratelimit-policy': `"${policy}";q=${limit};w=${windowS}` }
    default:
      return {}
  }
}

const modes: StandardHeadersMode[] = [true, 'draft-6', 'draft-7', 'draft-8', false]

describe.each(Object.entries(drivers))('standard headers: %s', (_name, run) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  describe.each(modes.map(mode => [String(mode), mode] as const))('standard: %s', (_label, mode) => {
    it('plain fixed window: allowed and blocked', async () => {
      const [first, , blocked] = await run({ limit: 2, window: '1m', key: () => 'client', store: memoryStore(), headers: { standard: mode } }, 3)
      expect(first.status).toBe(200)
      expect(standardOf(first)).toEqual(expected(mode, 2, 1, 60_000, 60))
      expect(blocked.status).toBe(429)
      expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 60_000, 60))
      expect(blocked.headers['retry-after']).toBe('60')
      expect(blocked.headers['x-ratelimit-limit']).toBe('2')
    })

    it('tiers: limit, window and policy name come from the tier', async () => {
      const [first, , , blocked] = await run({
        key: () => 'client',
        tiers: { pro: { limit: 3, window: '1h' } },
        tier: () => 'pro',
        store: memoryStore(),
        headers: { standard: mode }
      }, 4)
      expect(standardOf(first)).toEqual(expected(mode, 3, 2, 3_600_000, 3600, 'pro'))
      expect(blocked.status).toBe(429)
      expect(standardOf(blocked)).toEqual(expected(mode, 3, 0, 3_600_000, 3600, 'pro'))
    })

    it('bans: reset is the end of the ban', async () => {
      const [first, banning, banned] = await run({
        limit: 1,
        window: '1m',
        key: () => 'client',
        ban: { threshold: 1, duration: '10m' },
        store: memoryStore(),
        headers: { standard: mode }
      }, 3)
      expect(standardOf(first)).toEqual(expected(mode, 1, 0, 60_000, 60))
      expect(banning.status).toBe(429)
      expect(standardOf(banning)).toEqual(expected(mode, 1, 0, 600_000, 60))
      expect(banned.status).toBe(429)
      expect(standardOf(banned)).toEqual(expected(mode, 1, 0, 600_000, 60))
      expect(banned.headers['x-ratelimit-ban']).toBe('true')
    })
  })
})

describe('headers.standard validation', () => {
  it.each([
    ['Express', () => expressLimit({ headers: { standard: 'draft-9' as any } })],
    ['Hono', () => honoLimit({ headers: { standard: 'draft-9' as any } })],
    ['Koa', () => koaLimit({ headers: { standard: 'draft-9' as any } })],
    ['h3', () => h3Limit({ headers: { standard: 'draft-9' as any } })],
    ['Node', () => createNodeLimit({ headers: { standard: 'draft-9' as any } })],
    ['Web', () => createWebLimit({ key: () => 'k', headers: { standard: 'draft-9' as any } })]
  ])('%s throws a ConfigError at start-up for an unknown mode', (_name, make) => {
    expect(make).toThrow(ConfigError)
    expect(make).toThrow("headers.standard must be true, false, 'draft-6', 'draft-7' or 'draft-8' (got 'draft-9')")
  })
})
