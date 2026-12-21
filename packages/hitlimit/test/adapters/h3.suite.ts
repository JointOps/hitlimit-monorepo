// The h3 adapter suite, run against h3 v2 (h3.test.ts) and h3 v1 (h3-v1.test.ts) through a
// small kit that hides how each major builds an app, sends a request and makes an event.
import { describe, it, expect, vi } from 'vitest'
import { hitlimit } from '../../src/h3.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'

export interface H3Kit {
  /** An app with `limiter` as global middleware, `handler` (default: 'OK') on '/' and 'OK' on '/health'. */
  app(limiter: unknown, handler?: (event: any) => unknown): unknown
  /** Sends a request; `clientAddress` is what the server runtime would report. */
  request(app: unknown, path?: string, headers?: Record<string, string>, clientAddress?: string): Promise<Response>
  /** An event for calling the limiter directly. */
  event(path?: string, options?: { headers?: Record<string, string>; clientAddress?: string }): any
  /** A request header, read the way this major does. */
  header(event: any, name: string): string | null | undefined
  /** The request path. */
  path(event: any): string
  /** Sets the response status from a handler. */
  status(event: any, code: number): void
  /** An app with `limiter` on '/limited' only (route middleware), and '/free'. */
  routeMiddleware(limiter: unknown): unknown
}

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

export function describeH3(name: string, kit: H3Kit): void {
  const build = (options: HitLimitOptions<any>, handler?: (event: any) => unknown) => kit.app(hitlimit(options), handler)
  const get = (app: unknown, path = '/', headers: Record<string, string> = {}) => kit.request(app, path, headers)

  describe(`h3 adapter (${name})`, () => {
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

    it('keys on the address the runtime reports (getRequestIP) by default and ignores X-Forwarded-For', async () => {
      const app = build({ limit: 1, store: memoryStore() })
      const from = (ip: string, xff?: string) => kit.request(app, '/', xff ? { 'x-forwarded-for': xff } : {}, ip)
      expect((await from('1.1.1.1')).status).toBe(200)
      expect((await from('1.1.1.1', '9.9.9.9')).status).toBe(429)
      expect((await from('2.2.2.2', '1.1.1.1')).status).toBe(200)

      const mw = hitlimit({ limit: 1, store: memoryStore() })
      expect(mw(kit.event('/', { clientAddress: '3.3.3.3' }))).toBeUndefined()
      expect(mw(kit.event('/', { clientAddress: '3.3.3.3' }))).toMatchObject({ hitlimit: true })
    })

    it('falls back to "unknown" when there is no client address', async () => {
      const app = build({ limit: 1, store: memoryStore() })
      expect((await get(app, '/', { 'x-forwarded-for': '1.1.1.1' })).status).toBe(200)
      expect((await get(app, '/', { 'x-forwarded-for': '2.2.2.2' })).status).toBe(429)
    })

    it('trustProxy reads X-Forwarded-For from the right', async () => {
      const app = build({ limit: 1, store: memoryStore(), trustProxy: 1 })
      expect((await get(app, '/', { 'x-forwarded-for': 'forged, 1.1.1.1' })).status).toBe(200)
      expect((await get(app, '/', { 'x-forwarded-for': 'other, 1.1.1.1' })).status).toBe(429)
      expect((await get(app, '/', { 'x-forwarded-for': '2.2.2.2' })).status).toBe(200)
    })

    it('supports a custom sync key and stays synchronous', async () => {
      const key = (e: any) => kit.header(e, 'x-api-key') || 'anon'
      const mw = hitlimit({ limit: 1, store: memoryStore(), key })
      const first = mw(kit.event('/', { headers: { 'x-api-key': 'a' } }))
      expect(isThenable(first)).toBe(false)
      expect(first).toBeUndefined()
      const second = mw(kit.event('/', { headers: { 'x-api-key': 'a' } }))
      expect(isThenable(second)).toBe(false)
      expect(second).toMatchObject({ hitlimit: true, limit: 1 })

      const app = build({ limit: 1, store: memoryStore(), key })
      expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
      expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(429)
      expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
    })

    it('stays synchronous with a sync skip', () => {
      const mw = hitlimit({ limit: 1, store: memoryStore(), skip: (e: any) => kit.path(e) === '/health' })
      const skipped = mw(kit.event('/health'))
      expect(isThenable(skipped)).toBe(false)
      expect(skipped).toBeUndefined()
      expect(mw(kit.event('/'))).toBeUndefined()
      const blocked = mw(kit.event('/'))
      expect(isThenable(blocked)).toBe(false)
      expect(blocked).toMatchObject({ hitlimit: true })
    })

    it('supports an async key', async () => {
      const app = build({ limit: 1, store: memoryStore(), key: async (e: any) => kit.header(e, 'x-api-key') || 'anon' })
      expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
      expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(429)
      expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
    })

    it('supports sync and async skip in an app', async () => {
      for (const skip of [(e: any) => kit.path(e) === '/health', async (e: any) => kit.path(e) === '/health']) {
        const app = build({ limit: 1, store: memoryStore(), skip })
        expect((await get(app, '/health')).status).toBe(200)
        expect((await get(app, '/health')).status).toBe(200)
        expect((await get(app, '/')).status).toBe(200)
        expect((await get(app, '/')).status).toBe(429)
      }
    })

    it('works as route middleware', async () => {
      const app = kit.routeMiddleware(hitlimit({ limit: 1, store: memoryStore() }))
      expect((await get(app, '/limited')).status).toBe(200)
      expect((await get(app, '/limited')).status).toBe(429)
      expect((await get(app, '/free')).status).toBe(200)
    })

    it('applies tiers via the full path', async () => {
      const app = build({
        store: memoryStore(),
        tiers: { free: { limit: 1, window: '1m' }, pro: { limit: 100, window: '1m' } },
        tier: (e: any) => kit.header(e, 'x-plan') || 'free'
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
      const app = build({ limit: 1, store: memoryStore(), group: (e: any) => kit.header(e, 'x-api-key') || 'default' })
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

      it("draft-7 headers", async () => {
        const res = await get(build({ limit: 2, window: '1m', store: memoryStore(), headers: { standard: 'draft-7' } }))
        expect(res.headers.get('ratelimit')).toBe('limit=2, remaining=1, reset=60')
        expect(res.headers.get('ratelimit-policy')).toBe('2;w=60')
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

    describe('skipSuccessfulRequests / skipFailedRequests', () => {
      const statusHandler = (e: any) => { kit.status(e, Number(kit.header(e, 'x-status') ?? 200)); return 'x' }
      const send = (app: unknown, status: number) => get(app, '/', { 'x-status': String(status) }).then(r => r.status)

      it('skipFailedRequests: five 500s then a 200 leaves the count at 1', async () => {
        const app = build({ limit: 2, key: () => 'k', skipFailedRequests: true }, statusHandler)
        const out: number[] = []
        for (const status of [500, 500, 500, 500, 500, 200, 200, 200]) out.push(await send(app, status))
        expect(out).toEqual([500, 500, 500, 500, 500, 200, 200, 429])
      })

      it('skipSuccessfulRequests (login): 401s count, 200s do not', async () => {
        const app = build({ limit: 3, key: () => 'k', skipSuccessfulRequests: true }, statusHandler)
        const out: number[] = []
        for (const status of [200, 200, 200, 200, 401, 401, 401, 200]) out.push(await send(app, status))
        expect(out).toEqual([200, 200, 200, 200, 401, 401, 401, 429])
      })

      it('a thrown error (500) is refunded with skipFailedRequests', async () => {
        let fail = true
        const app = build({ limit: 1, key: () => 'k', skipFailedRequests: true }, () => { if (fail) throw new Error('boom'); return 'ok' })
        expect((await get(app)).status).toBe(500)
        fail = false
        expect((await get(app)).status).toBe(200)
        expect((await get(app)).status).toBe(429)
      })
    })

    describe('get / reset', () => {
      it('get reads without counting; reset clears', async () => {
        const limiter = hitlimit({ limit: 2, store: memoryStore() })
        const app = kit.app(limiter)
        await kit.request(app, '/', {}, '5.5.5.5')
        expect(await limiter.get('5.5.5.5')).toMatchObject({ limit: 2, remaining: 1, key: '5.5.5.5' })
        expect(await limiter.get(kit.event('/', { clientAddress: '5.5.5.5' }))).toMatchObject({ remaining: 1 })
        expect(await limiter.get('6.6.6.6')).toBeNull()
        await kit.request(app, '/', {}, '5.5.5.5')
        expect((await kit.request(app, '/', {}, '5.5.5.5')).status).toBe(429)
        await limiter.reset(kit.event('/', { clientAddress: '5.5.5.5' }))
        expect(await limiter.get('5.5.5.5')).toBeNull()
        expect((await kit.request(app, '/', {}, '5.5.5.5')).status).toBe(200)
      })
    })
  })
}
