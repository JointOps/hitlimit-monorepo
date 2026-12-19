import { describe, it, expect, vi } from 'vitest'
import { H3, H3Event, defineHandler, mockEvent } from 'h3'
import { hitlimit } from '../../src/h3.js'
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

const isThenable = (x: unknown) => !!x && typeof (x as any).then === 'function'

function build(options: HitLimitOptions<H3Event>, handler?: (event: H3Event) => unknown) {
  const app = new H3({ silent: true } as any)
  app.use(hitlimit(options))
  app.get('/', handler ?? (() => 'OK'))
  app.get('/health', () => 'OK')
  return app
}

const get = (app: H3, path = '/', headers: Record<string, string> = {}) =>
  Promise.resolve(app.request(path, { headers }))

describe('h3 adapter', () => {
  it('allows requests under the limit', async () => {
    const res = await get(build({ limit: 2, store: memoryStore() }))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OK')
    expect(res.headers.get('ratelimit-limit')).toBe('2')
    expect(res.headers.get('ratelimit-remaining')).toBe('1')
    expect(res.headers.get('x-ratelimit-limit')).toBe('2')
    expect(res.headers.get('x-ratelimit-remaining')).toBe('1')
  })

  it('returns 429 with the JSON body and headers over the limit', async () => {
    const handler = vi.fn(() => 'OK')
    const app = build({ limit: 1, window: '1m', store: memoryStore() }, handler)
    await get(app)
    const res = await get(app)
    expect(res.status).toBe(429)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({
      hitlimit: true,
      message: 'Whoa there! Rate limit exceeded.',
      limit: 1,
      remaining: 0,
      resetIn: 60
    })
    expect(res.headers.get('ratelimit-remaining')).toBe('0')
    expect(res.headers.get('x-ratelimit-remaining')).toBe('0')
    expect(res.headers.get('retry-after')).toBe('60')
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('adds headers to a raw Response returned by the handler', async () => {
    const res = await get(build({ limit: 3, store: memoryStore() }, () => new Response('raw', { headers: { 'x-own': '1' } })))
    expect(await res.text()).toBe('raw')
    expect(res.headers.get('x-own')).toBe('1')
    expect(res.headers.get('ratelimit-remaining')).toBe('2')
  })

  it('RateLimit-Reset is a Unix timestamp in seconds', async () => {
    const before = Math.floor(Date.now() / 1000)
    const res = await get(build({ limit: 5, window: '1m', store: memoryStore() }))
    const reset = Number(res.headers.get('ratelimit-reset'))
    expect(Number.isInteger(reset)).toBe(true)
    expect(reset).toBeGreaterThanOrEqual(before + 59)
    expect(reset).toBeLessThanOrEqual(before + 61)
    expect(res.headers.get('x-ratelimit-reset')).toBe(String(reset))
  })

  it('keys on getRequestIP(event) by default and ignores X-Forwarded-For', async () => {
    const app = build({ limit: 1, store: memoryStore() })
    const from = (ip: string, xff?: string) =>
      Promise.resolve(app.request('/', { headers: xff ? { 'x-forwarded-for': xff } : {} }, { clientAddress: ip }))
    expect((await from('1.1.1.1')).status).toBe(200)
    expect((await from('1.1.1.1', '9.9.9.9')).status).toBe(429)
    expect((await from('2.2.2.2', '1.1.1.1')).status).toBe(200)

    const mw = hitlimit({ limit: 1, store: memoryStore() })
    const event = (ip: string) => new H3Event(new Request('http://localhost/'), { clientAddress: ip })
    expect(mw(event('3.3.3.3'))).toBeUndefined()
    expect(mw(event('3.3.3.3'))).toMatchObject({ hitlimit: true })
  })

  it('falls back to "unknown" when there is no client address', async () => {
    const app = build({ limit: 1, store: memoryStore() })
    expect((await get(app, '/', { 'x-forwarded-for': '1.1.1.1' })).status).toBe(200)
    expect((await get(app, '/', { 'x-forwarded-for': '2.2.2.2' })).status).toBe(429)
  })

  it('supports a custom sync key and stays synchronous', async () => {
    const mw = hitlimit({ limit: 1, store: memoryStore(), key: (e) => e.req.headers.get('x-api-key') || 'anon' })
    const first = mw(mockEvent('/', { headers: { 'x-api-key': 'a' } }))
    expect(isThenable(first)).toBe(false)
    expect(first).toBeUndefined()
    const second = mw(mockEvent('/', { headers: { 'x-api-key': 'a' } }))
    expect(isThenable(second)).toBe(false)
    expect(second).toMatchObject({ hitlimit: true, limit: 1 })

    const app = build({ limit: 1, store: memoryStore(), key: (e) => e.req.headers.get('x-api-key') || 'anon' })
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(429)
    expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
  })

  it('stays synchronous with a sync skip', () => {
    const mw = hitlimit({ limit: 1, store: memoryStore(), skip: (e) => e.url.pathname === '/health' })
    const skipped = mw(mockEvent('/health'))
    expect(isThenable(skipped)).toBe(false)
    expect(skipped).toBeUndefined()
    expect(mw(mockEvent('/'))).toBeUndefined()
    const blocked = mw(mockEvent('/'))
    expect(isThenable(blocked)).toBe(false)
    expect(blocked).toMatchObject({ hitlimit: true })
  })

  it('supports an async key', async () => {
    const app = build({ limit: 1, store: memoryStore(), key: async (e) => e.req.headers.get('x-api-key') || 'anon' })
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(429)
    expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
  })

  it('supports sync and async skip in an app', async () => {
    for (const skip of [(e: H3Event) => e.url.pathname === '/health', async (e: H3Event) => e.url.pathname === '/health']) {
      const app = build({ limit: 1, store: memoryStore(), skip })
      expect((await get(app, '/health')).status).toBe(200)
      expect((await get(app, '/health')).status).toBe(200)
      expect((await get(app, '/')).status).toBe(200)
      expect((await get(app, '/')).status).toBe(429)
    }
  })

  it('works as route middleware in defineHandler({ middleware })', async () => {
    const app = new H3()
    app.get('/limited', defineHandler({ middleware: [hitlimit({ limit: 1, store: memoryStore() })], handler: () => 'OK' }))
    app.get('/free', () => 'free')
    expect((await get(app, '/limited')).status).toBe(200)
    expect((await get(app, '/limited')).status).toBe(429)
    expect((await get(app, '/free')).status).toBe(200)
  })

  it('applies tiers via the full path', async () => {
    const app = build({
      store: memoryStore(),
      tiers: { free: { limit: 1, window: '1m' }, pro: { limit: 100, window: '1m' } },
      tier: (e) => e.req.headers.get('x-plan') || 'free'
    })
    expect((await get(app, '/', { 'x-plan': 'free' })).status).toBe(200)
    expect((await get(app, '/', { 'x-plan': 'free' })).status).toBe(429)
    const pro = await get(app, '/', { 'x-plan': 'pro' })
    expect(pro.status).toBe(200)
    expect(pro.headers.get('ratelimit-limit')).toBe('100')
  })

  it('bans after repeated violations via the full path', async () => {
    const app = build({ limit: 1, window: '1m', store: memoryStore(), ban: { threshold: 2, duration: '1h' } })
    await get(app)
    await get(app)
    await get(app)
    const res = await get(app)
    expect(res.status).toBe(429)
    expect((await res.json()).banned).toBe(true)
    expect(res.headers.get('x-ratelimit-ban')).toBe('true')
    expect(res.headers.get('x-ratelimit-ban-expires')).toBeTruthy()
  })

  it('scopes keys by group via the full path', async () => {
    const app = build({ limit: 1, store: memoryStore(), group: (e) => e.req.headers.get('x-api-key') || 'default' })
    expect((await get(app, '/', { 'x-api-key': 'k1' })).status).toBe(200)
    expect((await get(app, '/', { 'x-api-key': 'k1' })).status).toBe(429)
    expect((await get(app, '/', { 'x-api-key': 'k2' })).status).toBe(200)
  })

  describe('onStoreError', () => {
    it('allows by default when a sync store throws', async () => {
      const res = await get(build({ store: failingSyncStore() }))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('OK')
    })

    it('denies with the error body when onStoreError returns deny (sync store)', async () => {
      const onStoreError = vi.fn((_error: Error, ..._rest: unknown[]) => 'deny' as const)
      const res = await get(build({ store: failingSyncStore(), onStoreError }))
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect(onStoreError.mock.calls[0][0]).toBeInstanceOf(Error)
    })

    it('handles an async store that rejects (allow and deny)', async () => {
      expect((await get(build({ store: failingAsyncStore(), onStoreError: () => 'allow' }))).status).toBe(200)
      expect((await get(build({ store: failingAsyncStore(), onStoreError: async () => 'deny' as const }))).status).toBe(429)
    })

    it('routes a throwing key through onStoreError', async () => {
      const deny = vi.fn(() => 'deny' as const)
      const res = await get(build({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError: deny }))
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect(deny).toHaveBeenCalledTimes(1)
      const allow = vi.fn(() => 'allow' as const)
      expect((await get(build({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError: allow }))).status).toBe(200)
      expect(allow).toHaveBeenCalledTimes(1)
    })

    it('routes store errors on the full path through onStoreError', async () => {
      expect((await get(build({ store: failingAsyncStore(), group: 'g', onStoreError: () => 'deny' }))).status).toBe(429)
      expect((await get(build({ store: failingAsyncStore(), group: 'g', onStoreError: () => 'allow' }))).status).toBe(200)
    })

    it('lets errors thrown by skip propagate', async () => {
      const onStoreError = vi.fn(() => 'allow' as const)
      const res = await get(build({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError }))
      expect(res.status).toBe(500)
      expect(onStoreError).not.toHaveBeenCalled()
    })

    it('does not send downstream errors to onStoreError', async () => {
      const onStoreError = vi.fn(() => 'allow' as const)
      const handler = vi.fn(() => { throw new Error('handler broke') })
      const res = await get(build({ store: memoryStore(), key: () => 'k', onStoreError }, handler))
      expect(res.status).toBe(500)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(onStoreError).not.toHaveBeenCalled()
    })
  })

  describe('headers config', () => {
    it('omits standard headers when standard is false', async () => {
      const res = await get(build({ limit: 1, store: memoryStore(), headers: { standard: false } }))
      expect(res.headers.get('ratelimit-limit')).toBeNull()
      expect(res.headers.get('x-ratelimit-limit')).toBe('1')
    })

    it('omits legacy headers when legacy is false', async () => {
      const res = await get(build({ limit: 1, store: memoryStore(), headers: { legacy: false } }))
      expect(res.headers.get('x-ratelimit-limit')).toBeNull()
      expect(res.headers.get('ratelimit-limit')).toBe('1')
    })

    it('omits Retry-After when retryAfter is false', async () => {
      const app = build({ limit: 1, store: memoryStore(), headers: { retryAfter: false } })
      await get(app)
      const res = await get(app)
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toBeNull()
    })
  })

  describe('custom response', () => {
    it('merges a custom response object with limit info', async () => {
      const app = build({ limit: 1, store: memoryStore(), response: { error: 'slow down' } })
      await get(app)
      const res = await get(app)
      expect(await res.json()).toEqual({ error: 'slow down', limit: 1, remaining: 0, resetIn: 60 })
    })

    it('uses a response formatter function', async () => {
      const app = build({ limit: 1, store: memoryStore(), response: (info) => ({ code: 'TOO_MANY', retryIn: info.resetIn }) })
      await get(app)
      const res = await get(app)
      expect(await res.json()).toEqual({ code: 'TOO_MANY', retryIn: 60 })
    })
  })

  it('works with an async store', async () => {
    const inner = memoryStore()
    const asyncStore: HitLimitStore = {
      hit: async (k, w, l) => ({ ...inner.hit(k, w, l) as any }),
      reset: async (k) => inner.reset(k)
    }
    const app = build({ limit: 1, store: asyncStore })
    const first = await get(app)
    expect(first.status).toBe(200)
    expect(first.headers.get('ratelimit-remaining')).toBe('0')
    expect((await get(app)).status).toBe(429)
  })
})
