import { describe, it, expect, vi } from 'vitest'
import Koa from 'koa'
import type { Context } from 'koa'
import request from 'supertest'
import { hitlimit } from '../../src/koa.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

const failingAsyncStore = (): HitLimitStore => ({
  hit: async () => { throw new Error('connection refused') },
  reset: async () => {}
})

function build(options: HitLimitOptions<Context>, handler?: (ctx: Context) => void | Promise<void>) {
  const app = new Koa()
  app.silent = true
  app.use(hitlimit(options))
  app.use(handler ?? ((ctx) => { ctx.body = 'OK' }))
  return app.callback()
}

// Minimal Context stand-in so the middleware can be called directly and the
// moment next() runs can be observed.
function mockCtx(reqHeaders: Record<string, string> = {}, path = '/') {
  const headers: Record<string, string> = {}
  const ctx: any = {
    headers: reqHeaders,
    path,
    ip: '1.2.3.4',
    status: 404,
    body: undefined,
    resHeaders: headers,
    get: (name: string) => reqHeaders[name.toLowerCase()] ?? '',
    set: (k: string, v: string) => { headers[k] = v }
  }
  return ctx
}

describe('Koa adapter', () => {
  it('allows requests under the limit', async () => {
    const app = build({ limit: 2, store: memoryStore() })
    const res = await request(app).get('/')
    expect(res.status).toBe(200)
    expect(res.text).toBe('OK')
    expect(res.headers['ratelimit-limit']).toBe('2')
    expect(res.headers['ratelimit-remaining']).toBe('1')
    expect(res.headers['x-ratelimit-limit']).toBe('2')
    expect(res.headers['x-ratelimit-remaining']).toBe('1')
  })

  it('returns 429 with the JSON body and headers over the limit', async () => {
    const handler = vi.fn((ctx: Context) => { ctx.body = 'OK' })
    const app = build({ limit: 1, window: '1m', store: memoryStore() }, handler)
    await request(app).get('/')
    const res = await request(app).get('/')
    expect(res.status).toBe(429)
    expect(res.headers['content-type']).toContain('application/json')
    expect(res.body).toEqual({
      hitlimit: true,
      message: 'Whoa there! Rate limit exceeded.',
      limit: 1,
      remaining: 0,
      resetIn: 60
    })
    expect(res.headers['ratelimit-remaining']).toBe('0')
    expect(res.headers['x-ratelimit-remaining']).toBe('0')
    expect(res.headers['retry-after']).toBe('60')
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('RateLimit-Reset is a Unix timestamp in seconds', async () => {
    const before = Math.floor(Date.now() / 1000)
    const res = await request(build({ limit: 5, window: '1m', store: memoryStore() })).get('/')
    const reset = Number(res.headers['ratelimit-reset'])
    expect(Number.isInteger(reset)).toBe(true)
    expect(reset).toBeGreaterThanOrEqual(before + 59)
    expect(reset).toBeLessThanOrEqual(before + 61)
    expect(res.headers['x-ratelimit-reset']).toBe(String(reset))
  })

  it('keys on ctx.ip by default', async () => {
    const app = new Koa()
    app.proxy = true
    app.use(hitlimit({ limit: 1, store: memoryStore() }))
    app.use((ctx) => { ctx.body = 'OK' })
    const server = app.callback()
    expect((await request(server).get('/').set('X-Forwarded-For', '1.1.1.1')).status).toBe(200)
    expect((await request(server).get('/').set('X-Forwarded-For', '1.1.1.1')).status).toBe(429)
    expect((await request(server).get('/').set('X-Forwarded-For', '2.2.2.2')).status).toBe(200)
  })

  it('supports a custom sync key', async () => {
    const app = build({ limit: 1, store: memoryStore(), key: (ctx) => ctx.get('x-api-key') || 'anon' })
    expect((await request(app).get('/').set('X-Api-Key', 'a')).status).toBe(200)
    expect((await request(app).get('/').set('X-Api-Key', 'a')).status).toBe(429)
    expect((await request(app).get('/').set('X-Api-Key', 'b')).status).toBe(200)
  })

  it('supports an async key', async () => {
    const app = build({ limit: 1, store: memoryStore(), key: async (ctx) => ctx.get('x-api-key') || 'anon' })
    expect((await request(app).get('/').set('X-Api-Key', 'a')).status).toBe(200)
    expect((await request(app).get('/').set('X-Api-Key', 'a')).status).toBe(429)
    expect((await request(app).get('/').set('X-Api-Key', 'b')).status).toBe(200)
  })

  it('supports a sync skip', async () => {
    const app = build({ limit: 1, store: memoryStore(), skip: (ctx) => ctx.path === '/health' })
    expect((await request(app).get('/health')).status).toBe(200)
    expect((await request(app).get('/health')).status).toBe(200)
    const skipped = await request(app).get('/health')
    expect(skipped.headers['ratelimit-limit']).toBeUndefined()
    expect((await request(app).get('/')).status).toBe(200)
    expect((await request(app).get('/')).status).toBe(429)
  })

  it('supports an async skip', async () => {
    const app = build({ limit: 1, store: memoryStore(), skip: async (ctx) => ctx.path === '/health' })
    expect((await request(app).get('/health')).status).toBe(200)
    expect((await request(app).get('/health')).status).toBe(200)
    expect((await request(app).get('/')).status).toBe(200)
    expect((await request(app).get('/')).status).toBe(429)
  })

  it('applies tiers via the full path', async () => {
    const app = build({
      store: memoryStore(),
      tiers: { free: { limit: 1, window: '1m' }, pro: { limit: 100, window: '1m' } },
      tier: (ctx) => ctx.get('x-plan') || 'free'
    })
    expect((await request(app).get('/').set('X-Plan', 'free')).status).toBe(200)
    expect((await request(app).get('/').set('X-Plan', 'free')).status).toBe(429)
    const pro = await request(app).get('/').set('X-Plan', 'pro')
    expect(pro.status).toBe(200)
    expect(pro.headers['ratelimit-limit']).toBe('100')
  })

  it('bans after repeated violations via the full path', async () => {
    const app = build({ limit: 1, window: '1m', store: memoryStore(), ban: { threshold: 2, duration: '1h' } })
    await request(app).get('/')
    await request(app).get('/')
    await request(app).get('/')
    const res = await request(app).get('/')
    expect(res.status).toBe(429)
    expect(res.body.banned).toBe(true)
    expect(res.headers['x-ratelimit-ban']).toBe('true')
    expect(res.headers['x-ratelimit-ban-expires']).toBeDefined()
  })

  it('scopes keys by group via the full path', async () => {
    const app = build({ limit: 1, store: memoryStore(), group: (ctx) => ctx.get('x-api-key') || 'default' })
    expect((await request(app).get('/').set('X-Api-Key', 'k1')).status).toBe(200)
    expect((await request(app).get('/').set('X-Api-Key', 'k1')).status).toBe(429)
    expect((await request(app).get('/').set('X-Api-Key', 'k2')).status).toBe(200)
  })

  describe('onStoreError', () => {
    it('allows by default when a sync store throws', async () => {
      const res = await request(build({ store: failingSyncStore() })).get('/')
      expect(res.status).toBe(200)
      expect(res.text).toBe('OK')
    })

    it('denies with the error body when onStoreError returns deny (sync store)', async () => {
      const onStoreError = vi.fn((_error: Error, ..._rest: unknown[]) => 'deny' as const)
      const res = await request(build({ store: failingSyncStore(), onStoreError })).get('/')
      expect(res.status).toBe(429)
      expect(res.body).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect(onStoreError.mock.calls[0][0]).toBeInstanceOf(Error)
    })

    it('handles an async store that rejects (allow and deny)', async () => {
      expect((await request(build({ store: failingAsyncStore(), onStoreError: () => 'allow' })).get('/')).status).toBe(200)
      expect((await request(build({ store: failingAsyncStore(), onStoreError: async () => 'deny' as const })).get('/')).status).toBe(429)
    })

    it('routes a throwing key through onStoreError', async () => {
      const deny = vi.fn(() => 'deny' as const)
      const res = await request(build({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError: deny })).get('/')
      expect(res.status).toBe(429)
      expect(res.body).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect(deny).toHaveBeenCalledTimes(1)
      const allow = vi.fn(() => 'allow' as const)
      expect((await request(build({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError: allow })).get('/')).status).toBe(200)
      expect(allow).toHaveBeenCalledTimes(1)
    })

    it('routes store errors on the full path through onStoreError', async () => {
      expect((await request(build({ store: failingAsyncStore(), group: 'g', onStoreError: () => 'deny' })).get('/')).status).toBe(429)
      expect((await request(build({ store: failingAsyncStore(), group: 'g', onStoreError: () => 'allow' })).get('/')).status).toBe(200)
    })

    it('lets errors thrown by skip propagate', async () => {
      const onStoreError = vi.fn(() => 'allow' as const)
      const res = await request(build({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError })).get('/')
      expect(res.status).toBe(500)
      expect(onStoreError).not.toHaveBeenCalled()
    })

    it('does not send downstream errors to onStoreError', async () => {
      const onStoreError = vi.fn(() => 'allow' as const)
      const handler = vi.fn(() => { throw new Error('handler broke') })
      const res = await request(build({ store: memoryStore(), key: () => 'k', onStoreError }, handler)).get('/')
      expect(res.status).toBe(500)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(onStoreError).not.toHaveBeenCalled()
    })
  })

  describe('headers config', () => {
    it('omits standard headers when standard is false', async () => {
      const res = await request(build({ limit: 1, store: memoryStore(), headers: { standard: false } })).get('/')
      expect(res.headers['ratelimit-limit']).toBeUndefined()
      expect(res.headers['x-ratelimit-limit']).toBe('1')
    })

    it('omits legacy headers when legacy is false', async () => {
      const res = await request(build({ limit: 1, store: memoryStore(), headers: { legacy: false } })).get('/')
      expect(res.headers['x-ratelimit-limit']).toBeUndefined()
      expect(res.headers['ratelimit-limit']).toBe('1')
    })

    it('omits Retry-After when retryAfter is false', async () => {
      const app = build({ limit: 1, store: memoryStore(), headers: { retryAfter: false } })
      await request(app).get('/')
      const res = await request(app).get('/')
      expect(res.status).toBe(429)
      expect(res.headers['retry-after']).toBeUndefined()
    })
  })

  describe('custom response', () => {
    it('merges a custom response object with limit info', async () => {
      const app = build({ limit: 1, store: memoryStore(), response: { error: 'slow down' } })
      await request(app).get('/')
      const res = await request(app).get('/')
      expect(res.body).toEqual({ error: 'slow down', limit: 1, remaining: 0, resetIn: 60 })
    })

    it('uses a response formatter function', async () => {
      const app = build({ limit: 1, store: memoryStore(), response: (info) => ({ code: 'TOO_MANY', retryIn: info.resetIn }) })
      await request(app).get('/')
      const res = await request(app).get('/')
      expect(res.body).toEqual({ code: 'TOO_MANY', retryIn: 60 })
    })
  })

  it('works with an async store', async () => {
    const inner = memoryStore()
    const asyncStore: HitLimitStore = {
      hit: async (k, w, l) => ({ ...inner.hit(k, w, l) as any }),
      reset: async (k) => inner.reset(k)
    }
    const app = build({ limit: 1, store: asyncStore })
    const first = await request(app).get('/')
    expect(first.status).toBe(200)
    expect(first.headers['ratelimit-remaining']).toBe('0')
    expect((await request(app).get('/')).status).toBe(429)
  })
})

describe('Koa adapter: synchronous path', () => {
  it('calls next() before the first await with a sync custom key and a sync store', async () => {
    const mw = hitlimit({ limit: 2, store: memoryStore(), key: (ctx) => ctx.get('x-api-key') || 'anon' })
    const next = vi.fn(async () => {})
    const pending = mw(mockCtx({ 'x-api-key': 'a' }), next)
    expect(next).toHaveBeenCalledTimes(1)
    await pending
  })

  it('calls next() before the first await with the default key and a sync skip', async () => {
    const mw = hitlimit({ limit: 1, store: memoryStore(), skip: (ctx) => ctx.path === '/health' })
    const next = vi.fn(async () => {})
    const a = mw(mockCtx({}, '/health'), next)
    expect(next).toHaveBeenCalledTimes(1)
    await a
    const b = mw(mockCtx({}, '/api'), next)
    expect(next).toHaveBeenCalledTimes(2)
    await b
    const ctx = mockCtx({}, '/api')
    await mw(ctx, next)
    expect(next).toHaveBeenCalledTimes(2)
    expect(ctx.status).toBe(429)
    expect(ctx.resHeaders['Retry-After']).toBe('60')
  })

  it('waits for next() before resolving', async () => {
    const mw = hitlimit({ limit: 5, store: memoryStore(), key: () => 'k' })
    let finished = false
    await mw(mockCtx(), async () => { await new Promise(r => setTimeout(r, 5)); finished = true })
    expect(finished).toBe(true)
  })
})
