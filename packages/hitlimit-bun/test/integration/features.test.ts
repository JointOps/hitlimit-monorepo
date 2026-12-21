// cost, limits, sliding window and token bucket through every Bun adapter, end to end:
// status codes and the headers of each standard header mode.
import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { StandardHeadersMode } from '@joint-ops/hitlimit-types'

type Reply = { status: number; headers: Record<string, string> }
/** Sends one request; `cost` goes in the `x-cost` header. */
type Send = (cost?: number) => Promise<Reply>
interface Driver {
  start: (options: any) => Send
  /** A cost function reading `x-cost` in this adapter's request shape */
  costFromHeader: (arg: any) => number
  /** false when allowed requests carry no headers (createHitLimit().check returns null) */
  allowedHeaders: boolean
  /** true when this driver drops `key` so the default key (and Elysia's synchronous hook) is used */
  defaultKey?: boolean
}

const server = { requestIP: () => ({ address: '9.9.9.9', family: 'IPv4', port: 1 }) }
const fromResponse = (res: Response): Reply => ({ status: res.status, headers: Object.fromEntries(res.headers.entries()) })
const request = (cost?: number) => new Request('http://localhost/', { headers: cost === undefined ? {} : { 'x-cost': String(cost) } })
const requestCost = (req: Request) => Number(req.headers.get('x-cost') ?? 1)

const drivers: Record<string, Driver> = {
  'Bun.serve': {
    allowedHeaders: true,
    costFromHeader: requestCost,
    start: (options) => {
      const fetch = hitlimit(options, () => new Response('OK'))
      return async (cost) => fromResponse(await fetch(request(cost), server))
    }
  },
  'Bun.serve (default key)': {
    allowedHeaders: true,
    defaultKey: true,
    costFromHeader: requestCost,
    start: (options) => {
      const fetch = hitlimit(options, () => new Response('OK'))
      return async (cost) => fromResponse(await fetch(request(cost), server))
    }
  },
  createHitLimit: {
    allowedHeaders: false,
    costFromHeader: requestCost,
    start: (options) => {
      const limiter = createHitLimit(options)
      return async (cost) => {
        const res = await limiter.check(request(cost), server)
        return res ? fromResponse(res) : { status: 200, headers: {} }
      }
    }
  },
  Elysia: {
    allowedHeaders: true,
    costFromHeader: (ctx: { request: Request }) => requestCost(ctx.request),
    start: (options) => {
      const app = new Elysia().use(elysiaLimit(options)).get('/', () => 'OK')
      return async (cost) => fromResponse(await app.handle(request(cost)))
    }
  },
  // No key, skip or onStoreError and a sync store: the hook Elysia compiles as synchronous
  'Elysia (sync hook)': {
    allowedHeaders: true,
    defaultKey: true,
    costFromHeader: (ctx: { request: Request }) => requestCost(ctx.request),
    start: (options) => {
      const app = new Elysia().use(elysiaLimit(options)).get('/', () => 'OK')
      return async (cost) => fromResponse(await app.handle(request(cost)))
    }
  },
  Hono: {
    allowedHeaders: true,
    costFromHeader: (c: any) => Number(c.req.header('x-cost') ?? 1),
    start: (options) => {
      const app = new Hono()
      app.use(honoLimit(options))
      app.get('/', (c) => c.text('OK'))
      return async (cost) => fromResponse(await app.request(request(cost), {}, server))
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

for (const [name, driver] of Object.entries(drivers)) {
  describe(`2.0 features: ${name}`, () => {
    const start = (options: any) => driver.start({
      ...(driver.defaultKey ? {} : { key: () => 'client' }),
      store: memoryStore(),
      ...options
    })
    const allowed = (reply: Reply, value: Record<string, string>) => {
      expect(reply.status).toBe(200)
      if (driver.allowedHeaders) expect(standardOf(reply)).toEqual(value)
    }

    beforeEach(() => { setSystemTime(NOW) })
    afterEach(() => { setSystemTime() })

    for (const mode of modes) {
      describe(`standard: ${String(mode)}`, () => {
        const headers = { standard: mode }

        it('static cost', async () => {
          const send = start({ limit: 10, window: '1m', cost: 4, headers })
          const [first, , blocked] = await series(send, [undefined, undefined, undefined])
          allowed(first, expected(mode, 10, 6, 60_000, 60))
          expect(blocked.status).toBe(429)
          expect(standardOf(blocked)).toEqual(expected(mode, 10, 0, 60_000, 60))
          expect(blocked.headers['retry-after']).toBe('60')
          expect(blocked.headers['x-ratelimit-limit']).toBe('10')
        })

        it('cost function: a blocked request counts nothing', async () => {
          const send = start({ limit: 10, window: '1m', cost: driver.costFromHeader, headers })
          const [big, tooMuch, fits, free] = await series(send, [8, 5, 2, 0])
          allowed(big, expected(mode, 10, 2, 60_000, 60))
          expect(tooMuch.status).toBe(429)
          expect(tooMuch.headers['retry-after']).toBe('60')
          allowed(fits, expected(mode, 10, 0, 60_000, 60))
          expect(free.status).toBe(200)
        })

        it('limits: the rule with the least left', async () => {
          const send = start({ limits: [{ limit: 2, window: '1s' }, { limit: 5, window: '1m', name: 'minute' }], headers })
          const [first, , blocked] = await series(send, [undefined, undefined, undefined])
          allowed(first, expected(mode, 2, 1, 1_000, 1, '1s'))
          expect(blocked.status).toBe(429)
          expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 1_000, 1, '1s'))
          expect(blocked.headers['retry-after']).toBe('1')
          // One request a second: the per-minute rule ends up with the least left
          setSystemTime(NOW + 1_000)
          await send()
          setSystemTime(NOW + 2_000)
          await send()
          setSystemTime(NOW + 3_000)
          const resetMs = mode === true ? 60_000 : 57_000
          allowed(await send(), expected(mode, 5, 0, resetMs, 60, 'minute'))
          const sixth = await send()
          expect(sixth.status).toBe(429)
          expect(standardOf(sixth)).toEqual(expected(mode, 5, 0, resetMs, 60, 'minute'))
          expect(sixth.headers['retry-after']).toBe('57')
        })

        it("algorithm: 'sliding-window'", async () => {
          const send = start({ limit: 2, window: '1m', algorithm: 'sliding-window', headers })
          const [first, , blocked] = await series(send, [undefined, undefined, undefined])
          allowed(first, expected(mode, 2, 1, 60_000, 60))
          expect(blocked.status).toBe(429)
          expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 61_000, 60))
          expect(blocked.headers['retry-after']).toBe('61')
        })

        it("algorithm: 'token-bucket'", async () => {
          const send = start({ limit: 2, window: '1m', algorithm: 'token-bucket', headers })
          const [first, , blocked] = await series(send, [undefined, undefined, undefined])
          allowed(first, expected(mode, 2, 1, 30_000, 60))
          expect(blocked.status).toBe(429)
          expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 30_000, 60))
          expect(blocked.headers['retry-after']).toBe('30')
        })

        it("algorithm: 'token-bucket' with burst", async () => {
          const send = start({ limit: 60, window: '1m', algorithm: 'token-bucket', burst: 3, headers })
          const replies = await series(send, [undefined, undefined, undefined, undefined])
          expect(replies.map(r => r.status)).toEqual([200, 200, 200, 429])
          allowed(replies[0], expected(mode, 3, 2, 1_000, 3))
          expect(replies[3].headers['retry-after']).toBe('1')
        })
      })
    }

    it('sliding window with tiers and cost takes the full path and still works', async () => {
      const send = start({ tiers: { free: { limit: 4, window: '1m' } }, tier: () => 'free', algorithm: 'sliding-window', cost: 2 })
      expect((await series(send, [undefined, undefined, undefined])).map(r => r.status)).toEqual([200, 200, 429])
    })

    it('a wrong combination fails at start-up', () => {
      expect(() => driver.start({ limit: 5, limits: [{ limit: 1, window: '1s' }] })).toThrow(ConfigError)
      expect(() => driver.start({ algorithm: 'leaky' })).toThrow("algorithm must be 'fixed-window', 'sliding-window' or 'token-bucket'")
      expect(() => driver.start({ cost: 0 })).toThrow('cost must be a whole number of at least 1')
    })
  })
}

describe('createHitLimit().reset with an algorithm', () => {
  it('clears the sliding windows of a key', async () => {
    setSystemTime(NOW)
    try {
      const limiter = createHitLimit({ limit: 1, window: '1m', algorithm: 'sliding-window', key: () => 'client' })
      expect(await limiter.check(request(), server)).toBeNull()
      expect((await limiter.check(request(), server))?.status).toBe(429)
      await limiter.reset('client')
      expect(await limiter.check(request(), server)).toBeNull()
    } finally {
      setSystemTime()
    }
  })
})
