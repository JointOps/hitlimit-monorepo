// cost, limits, sliding window and token bucket through every Node adapter, end to end:
// status codes and the headers of each standard header mode.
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
import { withHitLimit } from '../../src/web.js'
import { HitLimitGuard, HitLimit } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { StandardHeadersMode } from '@joint-ops/hitlimit-types'

type Reply = { status: number; headers: Record<string, string> }
/** Sends one request; `cost` goes in the `x-cost` header. */
type Send = (cost?: number) => Promise<Reply>
interface Driver {
  start: (options: any) => Promise<{ send: Send; close?: () => Promise<void> }>
  /** A cost function reading `x-cost` in this adapter's request shape */
  costFromHeader: (...args: any[]) => number
}

const lower = (entries: Iterable<[string, unknown]>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of entries) out[name.toLowerCase()] = String(value)
  return out
}
const costHeaders = (cost?: number): Record<string, string> => cost === undefined ? {} : { 'x-cost': String(cost) }
const fromSupertest = (res: request.Response): Reply => ({ status: res.status, headers: lower(Object.entries(res.headers)) })
const fromResponse = (res: Response): Reply => ({ status: res.status, headers: lower(res.headers) })
const nodeCost = (req: http.IncomingMessage) => Number(req.headers['x-cost'] ?? 1)

const drivers: Record<string, Driver> = {
  Express: {
    costFromHeader: nodeCost,
    start: async (options) => {
      const app = express()
      app.use(expressLimit(options))
      app.get('/', (_req, res) => { res.send('OK') })
      return { send: async (cost) => fromSupertest(await request(app).get('/').set(costHeaders(cost))) }
    }
  },
  Fastify: {
    costFromHeader: (req: any) => Number(req.headers['x-cost'] ?? 1),
    start: async (options) => {
      const app = Fastify()
      await app.register(fastifyLimit, options)
      app.get('/', () => 'OK')
      return {
        send: async (cost) => {
          const res = await app.inject({ method: 'GET', url: '/', headers: costHeaders(cost) })
          return { status: res.statusCode, headers: lower(Object.entries(res.headers)) }
        },
        close: () => app.close()
      }
    }
  },
  Hono: {
    costFromHeader: (c: any) => Number(c.req.header('x-cost') ?? 1),
    start: async (options) => {
      const app = new Hono()
      app.use(honoLimit(options))
      app.get('/', (c) => c.text('OK'))
      return { send: async (cost) => fromResponse(await app.request('http://localhost/', { headers: costHeaders(cost) })) }
    }
  },
  Koa: {
    costFromHeader: (ctx: any) => Number(ctx.get('x-cost') || 1),
    start: async (options) => {
      const app = new Koa()
      app.use(koaLimit(options))
      app.use((ctx) => { ctx.body = 'OK' })
      const server = app.callback()
      return { send: async (cost) => fromSupertest(await request(server).get('/').set(costHeaders(cost))) }
    }
  },
  h3: {
    costFromHeader: (event: any) => Number(event.req.headers.get('x-cost') ?? 1),
    start: async (options) => {
      const app = new H3({ silent: true } as any)
      app.use(h3Limit(options))
      app.get('/', () => 'OK')
      return { send: async (cost) => fromResponse(await Promise.resolve(app.request('/', { headers: costHeaders(cost) }))) }
    }
  },
  Node: {
    costFromHeader: nodeCost,
    start: async (options) => {
      const limiter = createNodeLimit(options)
      return {
        send: async (cost) => {
          const req = { socket: { remoteAddress: '1.2.3.4' }, headers: costHeaders(cost) } as unknown as http.IncomingMessage
          const result = await limiter.check(req)
          return { status: result.allowed ? 200 : 429, headers: lower(Object.entries(result.headers)) }
        }
      }
    }
  },
  Web: {
    costFromHeader: (req: Request) => Number(req.headers.get('x-cost') ?? 1),
    start: async (options) => {
      const handler = withHitLimit(options, () => new Response('OK'))
      return { send: async (cost) => fromResponse(await handler(new Request('http://localhost/', { headers: costHeaders(cost) }))) }
    }
  },
  Nest: {
    costFromHeader: nodeCost,
    start: async (options) => {
      const guard = new HitLimitGuard(options, new Reflector())
      const handler = function routeHandler() {}
      return {
        send: async (cost) => {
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
            switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: costHeaders(cost) }), getResponse: () => res })
          }
          const allowed = await guard.canActivate(context)
          return { status: allowed ? 200 : status, headers }
        }
      }
    }
  }
}

const NOW = new Date('2026-01-01T00:00:00Z').getTime()
const unix = (ms: number) => String(Math.ceil(ms / 1000))

const standardOf = (reply: Reply) =>
  Object.fromEntries(Object.entries(reply.headers).filter(([name]) => name === 'ratelimit' || name.startsWith('ratelimit-')))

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

const modes: StandardHeadersMode[] = [true, 'draft-6', 'draft-7', 'draft-8']

async function series(send: Send, costs: Array<number | undefined>): Promise<Reply[]> {
  const out: Reply[] = []
  for (const cost of costs) out.push(await send(cost))
  return out
}

describe.each(Object.entries(drivers))('2.0 features: %s', (_name, driver) => {
  let close: (() => Promise<void>) | undefined
  const start = async (options: any) => {
    const started = await driver.start({ key: () => 'client', store: memoryStore(), ...options })
    close = started.close
    return started.send
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  describe.each(modes.map(mode => [String(mode), mode] as const))('standard: %s', (_label, mode) => {
    const headers = { standard: mode }

    it('static cost', async () => {
      const send = await start({ limit: 10, window: '1m', cost: 4, headers })
      const [first, , blocked] = await series(send, [undefined, undefined, undefined])
      expect(first.status).toBe(200)
      expect(standardOf(first)).toEqual(expected(mode, 10, 6, 60_000, 60))
      expect(blocked.status).toBe(429)
      expect(standardOf(blocked)).toEqual(expected(mode, 10, 0, 60_000, 60))
      expect(blocked.headers['retry-after']).toBe('60')
      expect(blocked.headers['x-ratelimit-limit']).toBe('10')
    })

    it('cost function: a blocked request counts nothing', async () => {
      const send = await start({ limit: 10, window: '1m', cost: driver.costFromHeader, headers })
      const [big, tooMuch, fits, free] = await series(send, [8, 5, 2, 0])
      expect(big.status).toBe(200)
      expect(standardOf(big)).toEqual(expected(mode, 10, 2, 60_000, 60))
      expect(tooMuch.status).toBe(429)
      expect(tooMuch.headers['retry-after']).toBe('60')
      expect(fits.status).toBe(200)
      expect(standardOf(fits)).toEqual(expected(mode, 10, 0, 60_000, 60))
      expect(free.status).toBe(200)
    })

    it('limits: the rule with the least left', async () => {
      const send = await start({ limits: [{ limit: 2, window: '1s' }, { limit: 5, window: '1m', name: 'minute' }], headers })
      const [first, , blocked] = await series(send, [undefined, undefined, undefined])
      expect(first.status).toBe(200)
      expect(standardOf(first)).toEqual(expected(mode, 2, 1, 1_000, 1, '1s'))
      expect(blocked.status).toBe(429)
      expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 1_000, 1, '1s'))
      expect(blocked.headers['retry-after']).toBe('1')
      // One request a second: the per-minute rule ends up with the least left
      vi.setSystemTime(NOW + 1_000)
      await send()
      vi.setSystemTime(NOW + 2_000)
      await send()
      vi.setSystemTime(NOW + 3_000)
      const fifth = await send()
      // `true` sends the reset as a Unix time (the window ends at NOW + 60 s); the drafts as seconds from now
      const resetMs = mode === true ? 60_000 : 57_000
      expect(fifth.status).toBe(200)
      expect(standardOf(fifth)).toEqual(expected(mode, 5, 0, resetMs, 60, 'minute'))
      const sixth = await send()
      expect(sixth.status).toBe(429)
      expect(standardOf(sixth)).toEqual(expected(mode, 5, 0, resetMs, 60, 'minute'))
      expect(sixth.headers['retry-after']).toBe('57')
    })

    it("algorithm: 'sliding-window'", async () => {
      const send = await start({ limit: 2, window: '1m', algorithm: 'sliding-window', headers })
      const [first, , blocked] = await series(send, [undefined, undefined, undefined])
      expect(first.status).toBe(200)
      expect(standardOf(first)).toEqual(expected(mode, 2, 1, 60_000, 60))
      expect(blocked.status).toBe(429)
      // The previous window's two requests weigh until just after the next window starts
      expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 61_000, 60))
      expect(blocked.headers['retry-after']).toBe('61')
    })

    it("algorithm: 'token-bucket'", async () => {
      const send = await start({ limit: 2, window: '1m', algorithm: 'token-bucket', headers })
      const [first, , blocked] = await series(send, [undefined, undefined, undefined])
      expect(first.status).toBe(200)
      expect(standardOf(first)).toEqual(expected(mode, 2, 1, 30_000, 60))
      expect(blocked.status).toBe(429)
      expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 30_000, 60))
      expect(blocked.headers['retry-after']).toBe('30')
    })

    it("algorithm: 'token-bucket' with burst", async () => {
      const send = await start({ limit: 60, window: '1m', algorithm: 'token-bucket', burst: 3, headers })
      const replies = await series(send, [undefined, undefined, undefined, undefined])
      expect(replies.map(r => r.status)).toEqual([200, 200, 200, 429])
      expect(standardOf(replies[0])).toEqual(expected(mode, 3, 2, 1_000, 3))
      expect(replies[3].headers['retry-after']).toBe('1')
    })
  })

  it('sliding window with tiers and cost takes the full path and still works', async () => {
    const send = await start({
      tiers: { free: { limit: 4, window: '1m' } }, tier: () => 'free',
      algorithm: 'sliding-window', cost: 2
    })
    expect((await series(send, [undefined, undefined, undefined])).map(r => r.status)).toEqual([200, 200, 429])
  })

  it('a wrong combination fails at start-up', async () => {
    await expect(driver.start({ limit: 5, limits: [{ limit: 1, window: '1s' }] })).rejects.toThrow(ConfigError)
    await expect(driver.start({ algorithm: 'leaky' })).rejects.toThrow("algorithm must be 'fixed-window', 'sliding-window' or 'token-bucket'")
    await expect(driver.start({ cost: 0 })).rejects.toThrow('cost must be a whole number of at least 1')
  })
})

describe('Nest: a route with limits under a module limit', () => {
  it('the route rules replace the module limit instead of clashing', async () => {
    class Controller { route() {} }
    HitLimit({ limits: [{ limit: 1, window: '1s' }] })(Controller.prototype, 'route', Object.getOwnPropertyDescriptor(Controller.prototype, 'route')!)
    const guard = new HitLimitGuard({ limit: 100, window: '1m', key: () => 'client', store: memoryStore() }, new Reflector())
    const statuses: number[] = []
    for (let i = 0; i < 2; i++) {
      let status = 200
      const res: any = { setHeader() {}, status(code: number) { status = code; return res }, json() { return res } }
      const context: any = {
        getHandler: () => Controller.prototype.route,
        getClass: () => Controller,
        switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
      }
      const allowed = await guard.canActivate(context)
      statuses.push(allowed ? 200 : status)
    }
    expect(statuses).toEqual([200, 429])
  })
})

describe('reset(key) with the new options', () => {
  const req = { socket: { remoteAddress: '1.2.3.4' }, headers: {} } as unknown as http.IncomingMessage

  it.each([
    ['limits', { limits: [{ limit: 1, window: '1s' }, { limit: 5, window: '1m' }] }],
    ['sliding window', { limit: 1, window: '1m', algorithm: 'sliding-window' }],
    ['token bucket', { limit: 1, window: '1h', algorithm: 'token-bucket' }]
  ])('Node createHitLimit clears %s', async (_name, options) => {
    const limiter = createNodeLimit({ ...(options as any), key: () => 'client' })
    expect((await limiter.check(req)).allowed).toBe(true)
    expect((await limiter.check(req)).allowed).toBe(false)
    await limiter.reset('client')
    expect((await limiter.check(req)).allowed).toBe(true)
  })

  it('Web createHitLimit clears every rule', async () => {
    const { createHitLimit } = await import('../../src/web.js')
    const limiter = createHitLimit({ limits: [{ limit: 1, window: '1s' }], key: () => 'client' })
    expect(await limiter.check(new Request('http://localhost/'))).toBeNull()
    expect((await limiter.check(new Request('http://localhost/')))?.status).toBe(429)
    await limiter.reset('client')
    expect(await limiter.check(new Request('http://localhost/'))).toBeNull()
  })
})
