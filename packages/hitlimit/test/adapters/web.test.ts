import { describe, it, expect, vi } from 'vitest'
import { createHitLimit, withHitLimit, memoryStore, type WebHitLimiter } from '../../src/web.js'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

const req = (headers: Record<string, string> = {}, path = '/') =>
  new Request(`http://localhost${path}`, { headers })

const isThenable = (x: unknown) => !!x && typeof (x as any).then === 'function'

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

const failingAsyncStore = (): HitLimitStore => ({
  hit: async () => { throw new Error('connection refused') },
  reset: async () => {}
})

const asyncStoreOver = (inner = memoryStore()): HitLimitStore => ({
  hit: async (k, w, l) => ({ ...inner.hit(k, w, l) as any }),
  reset: async (k) => inner.reset(k)
})

const ok = () => new Response('OK', { status: 200 })

describe('Web adapter: createHitLimit().check()', () => {
  it('returns null under the limit', async () => {
    const limiter = createHitLimit({ limit: 2, store: memoryStore() })
    expect(await limiter.check(req())).toBeNull()
    expect(await limiter.check(req())).toBeNull()
  })

  it('returns a 429 Response with JSON body and rate limit headers over the limit', async () => {
    const limiter = createHitLimit({ limit: 1, window: '1m', store: memoryStore() })
    expect(await limiter.check(req())).toBeNull()
    const res = await limiter.check(req())
    expect(res).toBeInstanceOf(Response)
    expect(res!.status).toBe(429)
    expect(res!.headers.get('content-type')).toContain('application/json')
    expect(await res!.json()).toEqual({
      hitlimit: true,
      message: 'Whoa there! Rate limit exceeded.',
      limit: 1,
      remaining: 0,
      resetIn: 60
    })
    expect(res!.headers.get('ratelimit-limit')).toBe('1')
    expect(res!.headers.get('ratelimit-remaining')).toBe('0')
    expect(res!.headers.get('x-ratelimit-limit')).toBe('1')
    expect(res!.headers.get('x-ratelimit-remaining')).toBe('0')
    expect(res!.headers.get('retry-after')).toBe('60')
  })

  it('RateLimit-Reset is a Unix timestamp in seconds', async () => {
    const limiter = createHitLimit({ limit: 1, window: '1m', store: memoryStore() })
    const before = Math.floor(Date.now() / 1000)
    const { headers } = await limiter.limit(req())
    const reset = Number(headers['RateLimit-Reset'])
    expect(Number.isInteger(reset)).toBe(true)
    expect(reset).toBeGreaterThanOrEqual(before + 59)
    expect(reset).toBeLessThanOrEqual(before + 61)
    expect(headers['X-RateLimit-Reset']).toBe(String(reset))
    const blocked = await limiter.check(req())
    expect(blocked!.headers.get('ratelimit-reset')).toBe(String(reset))
  })

  it('keys on the first X-Forwarded-For entry, then X-Real-IP, then "unknown"', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore() })
    expect((await limiter.limit(req({ 'x-forwarded-for': '1.1.1.1, 10.0.0.1' }))).info?.key).toBe('1.1.1.1')
    expect((await limiter.limit(req({ 'x-real-ip': '2.2.2.2' }))).info?.key).toBe('2.2.2.2')
    expect((await limiter.limit(req())).info?.key).toBe('unknown')
    expect(await limiter.check(req({ 'x-forwarded-for': '1.1.1.1' }))).not.toBeNull()
    expect(await limiter.check(req({ 'x-forwarded-for': '3.3.3.3' }))).toBeNull()
  })

  it('supports a custom sync key and stays synchronous', () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), key: (r) => r.headers.get('x-api-key') || 'anon' })
    const first = limiter.check(req({ 'x-api-key': 'a' }))
    expect(isThenable(first)).toBe(false)
    expect(first).toBeNull()
    const second = limiter.check(req({ 'x-api-key': 'a' }))
    expect(isThenable(second)).toBe(false)
    expect((second as Response).status).toBe(429)
    expect(limiter.check(req({ 'x-api-key': 'b' }))).toBeNull()
  })

  it('stays synchronous with the default key and with a sync skip', () => {
    const a = createHitLimit({ limit: 1, store: memoryStore() })
    expect(isThenable(a.check(req()))).toBe(false)
    expect(isThenable(a.limit(req()))).toBe(false)

    const b = createHitLimit({ limit: 1, store: memoryStore(), skip: (r) => new URL(r.url).pathname === '/health' })
    expect(b.check(req({}, '/health'))).toBeNull()
    expect(b.check(req({}, '/health'))).toBeNull()
    expect(b.check(req({}, '/api'))).toBeNull()
    const blocked = b.check(req({}, '/api'))
    expect(isThenable(blocked)).toBe(false)
    expect((blocked as Response).status).toBe(429)
  })

  it('supports an async key', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), key: async (r) => r.headers.get('x-api-key') || 'anon' })
    const first = limiter.check(req({ 'x-api-key': 'a' }))
    expect(isThenable(first)).toBe(true)
    expect(await first).toBeNull()
    expect((await limiter.check(req({ 'x-api-key': 'a' })))!.status).toBe(429)
    expect(await limiter.check(req({ 'x-api-key': 'b' }))).toBeNull()
  })

  it('supports an async skip', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), skip: async (r) => new URL(r.url).pathname === '/health' })
    expect(await limiter.check(req({}, '/health'))).toBeNull()
    expect(await limiter.check(req({}, '/health'))).toBeNull()
    expect(await limiter.check(req({}, '/'))).toBeNull()
    expect((await limiter.check(req({}, '/')))!.status).toBe(429)
  })

  it('passes the context argument to key and skip', async () => {
    type Info = { remoteAddr: { hostname: string } }
    const key = vi.fn((_r: Request, info: Info) => info.remoteAddr.hostname)
    const skip = vi.fn((_r: Request, info: Info) => info.remoteAddr.hostname === '127.0.0.1')
    const limiter = createHitLimit<Info>({ limit: 1, store: memoryStore(), key, skip })
    const info = { remoteAddr: { hostname: '9.9.9.9' } }
    expect(limiter.check(req(), info)).toBeNull()
    expect((limiter.check(req(), info) as Response).status).toBe(429)
    expect(limiter.check(req(), { remoteAddr: { hostname: '127.0.0.1' } })).toBeNull()
    expect(key.mock.calls[0][1]).toBe(info)
    expect(skip).toHaveBeenCalledTimes(3)
  })

  it('applies tiers via the full path', async () => {
    const limiter = createHitLimit({
      store: memoryStore(),
      tiers: { free: { limit: 1, window: '1m' }, pro: { limit: 100, window: '1m' } },
      tier: (r) => r.headers.get('x-plan') || 'free'
    })
    expect(await limiter.check(req({ 'x-plan': 'free' }))).toBeNull()
    expect((await limiter.check(req({ 'x-plan': 'free' })))!.status).toBe(429)
    const pro = await limiter.limit(req({ 'x-plan': 'pro' }))
    expect(pro.response).toBeNull()
    expect(pro.headers['RateLimit-Limit']).toBe('100')
    expect(pro.info?.tier).toBe('pro')
  })

  it('bans after repeated violations via the full path', async () => {
    const limiter = createHitLimit({ limit: 1, window: '1m', store: memoryStore(), ban: { threshold: 2, duration: '1h' } })
    await limiter.check(req())
    await limiter.check(req())
    await limiter.check(req())
    const res = await limiter.check(req())
    expect(res!.status).toBe(429)
    expect((await res!.json()).banned).toBe(true)
    expect(res!.headers.get('x-ratelimit-ban')).toBe('true')
    expect(res!.headers.get('x-ratelimit-ban-expires')).toBeTruthy()
  })

  it('scopes keys by group via the full path', async () => {
    const limiter = createHitLimit({
      limit: 1,
      store: memoryStore(),
      group: (r) => r.headers.get('x-api-key') || 'default'
    })
    const first = await limiter.limit(req({ 'x-api-key': 'k1' }))
    expect(first.info?.key).toBe('group:k1:unknown')
    expect(first.info?.group).toBe('k1')
    expect((await limiter.check(req({ 'x-api-key': 'k1' })))!.status).toBe(429)
    expect(await limiter.check(req({ 'x-api-key': 'k2' }))).toBeNull()
  })

  it('passes the context argument to tier and group on the full path', async () => {
    const limiter = createHitLimit<{ plan: string }>({
      store: memoryStore(),
      tiers: { free: { limit: 1 } },
      tier: (_r, ctx) => ctx.plan,
      group: (_r, ctx) => ctx.plan
    })
    const d = await limiter.limit(req(), { plan: 'free' })
    expect(d.info?.tier).toBe('free')
    expect(d.info?.group).toBe('free')
  })

  describe('onStoreError', () => {
    it('allows by default when a sync store throws', async () => {
      const limiter = createHitLimit({ store: failingSyncStore() })
      const d = await limiter.limit(req())
      expect(d).toEqual({ response: null, headers: {}, info: null })
    })

    it('denies with the error body when onStoreError returns deny for a sync store', async () => {
      const onStoreError = vi.fn((_error: Error, ..._rest: unknown[]) => 'deny' as const)
      const limiter = createHitLimit({ store: failingSyncStore(), onStoreError })
      const res = await limiter.check(req())
      expect(res!.status).toBe(429)
      expect(await res!.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect(onStoreError.mock.calls[0][0]).toBeInstanceOf(Error)
      expect(onStoreError.mock.calls[0][1]).toBeInstanceOf(Request)
    })

    it('handles an async store that rejects (allow and deny)', async () => {
      expect(await createHitLimit({ store: failingAsyncStore(), onStoreError: () => 'allow' }).check(req())).toBeNull()
      expect((await createHitLimit({ store: failingAsyncStore(), onStoreError: async () => 'deny' as const }).check(req()))!.status).toBe(429)
    })

    it('routes a throwing key through onStoreError', async () => {
      const deny = vi.fn(() => 'deny' as const)
      const res = await createHitLimit({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError: deny }).check(req())
      expect(res!.status).toBe(429)
      expect(deny).toHaveBeenCalledTimes(1)
      const allow = vi.fn(() => 'allow' as const)
      expect(await createHitLimit({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError: allow }).check(req())).toBeNull()
      expect(allow).toHaveBeenCalledTimes(1)
    })

    it('routes a throwing response formatter through onStoreError', async () => {
      const onStoreError = vi.fn(() => 'deny' as const)
      const limiter = createHitLimit({ limit: 0, store: memoryStore(), response: () => { throw new Error('fmt') }, onStoreError })
      const res = await limiter.check(req())
      expect(res!.status).toBe(429)
      expect(await res!.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect(onStoreError).toHaveBeenCalledTimes(1)
    })

    it('routes store errors on the full path through onStoreError', async () => {
      const limiter = createHitLimit({ store: failingAsyncStore(), group: 'g', onStoreError: () => 'deny' })
      expect((await limiter.check(req()))!.status).toBe(429)
    })

    it('lets errors thrown by skip propagate', async () => {
      const onStoreError = vi.fn(() => 'allow' as const)
      const limiter = createHitLimit({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError })
      await expect(async () => limiter.check(req())).rejects.toThrow('skip broke')
      expect(onStoreError).not.toHaveBeenCalled()
    })
  })

  describe('headers config', () => {
    it('omits standard headers when standard is false', async () => {
      const limiter = createHitLimit({ limit: 1, store: memoryStore(), headers: { standard: false } })
      const d = await limiter.limit(req())
      expect(d.headers['RateLimit-Limit']).toBeUndefined()
      expect(d.headers['X-RateLimit-Limit']).toBe('1')
    })

    it('omits legacy headers when legacy is false', async () => {
      const limiter = createHitLimit({ limit: 1, store: memoryStore(), headers: { legacy: false } })
      const d = await limiter.limit(req())
      expect(d.headers['X-RateLimit-Limit']).toBeUndefined()
      expect(d.headers['RateLimit-Limit']).toBe('1')
    })

    it('omits Retry-After when retryAfter is false', async () => {
      const limiter = createHitLimit({ limit: 1, store: memoryStore(), headers: { retryAfter: false } })
      await limiter.check(req())
      const res = await limiter.check(req())
      expect(res!.status).toBe(429)
      expect(res!.headers.get('retry-after')).toBeNull()
      expect(res!.headers.get('ratelimit-limit')).toBe('1')
    })
  })

  describe('custom response', () => {
    it('merges a custom response object with limit info', async () => {
      const limiter = createHitLimit({ limit: 1, store: memoryStore(), response: { error: 'slow down' } })
      await limiter.check(req())
      const res = await limiter.check(req())
      expect(await res!.json()).toEqual({ error: 'slow down', limit: 1, remaining: 0, resetIn: 60 })
    })

    it('uses a response formatter function', async () => {
      const limiter = createHitLimit({ limit: 1, store: memoryStore(), response: (info) => ({ code: 'TOO_MANY', retryIn: info.resetIn }) })
      await limiter.check(req())
      const res = await limiter.check(req())
      expect(await res!.json()).toEqual({ code: 'TOO_MANY', retryIn: 60 })
    })
  })

  it('works with an async store', async () => {
    const limiter = createHitLimit({ limit: 1, store: asyncStoreOver() })
    const first = await limiter.limit(req())
    expect(first.response).toBeNull()
    expect(first.headers['RateLimit-Remaining']).toBe('0')
    expect((await limiter.check(req()))!.status).toBe(429)
  })

  it('reset() clears a key', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), key: () => 'k' })
    await limiter.check(req())
    expect(await limiter.check(req())).not.toBeNull()
    await limiter.reset('k')
    expect(await limiter.check(req())).toBeNull()
  })
})

describe('Web adapter: limit() headers for allowed responses', () => {
  it('returns the headers to attach to an allowed response', () => {
    const limiter = createHitLimit({ limit: 5, store: memoryStore(), key: () => 'k' })
    const d = limiter.limit(req()) as Exclude<ReturnType<typeof limiter.limit>, Promise<any>>
    expect(d.response).toBeNull()
    expect(d.headers['RateLimit-Limit']).toBe('5')
    expect(d.headers['RateLimit-Remaining']).toBe('4')
    expect(d.headers['X-RateLimit-Remaining']).toBe('4')
    expect(d.headers['Retry-After']).toBeUndefined()
    expect(d.info).toMatchObject({ limit: 5, remaining: 4, key: 'k' })
  })

  it('snapshots headers so a later hit does not change an earlier decision', () => {
    const limiter = createHitLimit({ limit: 5, store: memoryStore(), key: () => 'k' })
    const a = limiter.limit(req()) as any
    limiter.limit(req())
    expect(a.headers['RateLimit-Remaining']).toBe('4')
    expect(a.info.remaining).toBe(4)
  })

  it('returns the 429 and its headers when blocked', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore() })
    await limiter.limit(req())
    const d = await limiter.limit(req())
    expect(d.response!.status).toBe(429)
    expect(d.headers['Retry-After']).toBe('60')
    expect(d.info?.remaining).toBe(0)
  })

  it('returns empty headers when skipped', async () => {
    const limiter = createHitLimit({ store: memoryStore(), skip: () => true })
    expect(await limiter.limit(req())).toEqual({ response: null, headers: {}, info: null })
  })
})

describe('Web adapter: withHitLimit()', () => {
  it('adds rate limit headers to the handler response', async () => {
    const handler = withHitLimit({ limit: 2, store: memoryStore() }, () => ok())
    const res = await handler(req())
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OK')
    expect(res.headers.get('ratelimit-limit')).toBe('2')
    expect(res.headers.get('ratelimit-remaining')).toBe('1')
    expect(res.headers.get('x-ratelimit-remaining')).toBe('1')
  })

  it('returns the 429 without calling the handler over the limit', async () => {
    const fn = vi.fn(() => ok())
    const handler = withHitLimit({ limit: 1, store: memoryStore() }, fn)
    await handler(req())
    const res = await handler(req())
    expect(res.status).toBe(429)
    expect((await res.json()).hitlimit).toBe(true)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('is synchronous when the limiter and the handler are', () => {
    const handler = withHitLimit({ limit: 1, store: memoryStore(), key: () => 'k' }, () => ok())
    const res = handler(req())
    expect(isThenable(res)).toBe(false)
    expect((res as Response).headers.get('ratelimit-remaining')).toBe('0')
    expect((handler(req()) as Response).status).toBe(429)
  })

  it('supports an async handler', async () => {
    const handler = withHitLimit({ limit: 3, store: memoryStore() }, async () => Response.json({ a: 1 }, { status: 201 }))
    const res = await handler(req())
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ a: 1 })
    expect(res.headers.get('ratelimit-remaining')).toBe('2')
    expect(res.headers.get('content-type')).toContain('application/json')
  })

  it('copies the response when its headers are immutable', async () => {
    const handler = withHitLimit({ limit: 3, store: memoryStore() }, () => Response.redirect('http://localhost/next', 302))
    const res = await handler(req())
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('http://localhost/next')
    expect(res.headers.get('ratelimit-limit')).toBe('3')
  })

  it('passes the extra handler arguments through and uses the first as context', async () => {
    const fn = vi.fn((_r: Request, env: { id: string }, _ctx: { n: number }) => new Response(env.id))
    const handler = withHitLimit({ limit: 1, store: memoryStore(), key: (_r, env) => env.id }, fn)
    const res = await handler(req(), { id: 'tenant-a' }, { n: 1 })
    expect(await res.text()).toBe('tenant-a')
    expect(fn.mock.calls[0][2]).toEqual({ n: 1 })
    expect((await handler(req(), { id: 'tenant-a' }, { n: 1 })).status).toBe(429)
    expect((await handler(req(), { id: 'tenant-b' }, { n: 1 })).status).toBe(200)
  })

  it('does not send handler errors to onStoreError and does not re-run the handler', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const fn = vi.fn(async () => { throw new Error('handler broke') })
    const handler = withHitLimit({ store: memoryStore(), onStoreError }, fn)
    await expect(async () => handler(req())).rejects.toThrow('handler broke')
    expect(fn).toHaveBeenCalledTimes(1)
    expect(onStoreError).not.toHaveBeenCalled()
  })

  it('calls the handler without headers when the store fails and onStoreError allows', async () => {
    const handler = withHitLimit({ store: failingSyncStore() }, () => ok())
    const res = await handler(req())
    expect(res.status).toBe(200)
    expect(res.headers.get('ratelimit-limit')).toBeNull()
  })

  it('works with the full path (tiers) and headers config', async () => {
    const handler = withHitLimit({
      store: memoryStore(),
      tiers: { free: { limit: 1 } },
      tier: () => 'free',
      headers: { legacy: false }
    }, () => ok())
    const res = await handler(req())
    expect(res.headers.get('ratelimit-limit')).toBe('1')
    expect(res.headers.get('x-ratelimit-limit')).toBeNull()
    expect((await handler(req())).status).toBe(429)
  })
})

describe('Web adapter: get, reset and consume with a string need no context', () => {
  // Compile-time checks (`npx tsc --noEmit --strict --target ES2022 --module ESNext
  // --moduleResolution bundler --skipLibCheck test/adapters/web.test.ts` fails if they drift):
  // a limiter whose context is required still takes a plain key without one, and still
  // requires the context with a request.
  type Env = { region: string }
  const typeChecks = (limiter: WebHitLimiter<Env>, request: Request, env: Env, keyOrRequest: string | Request) => [
    limiter.get('user:42'),
    limiter.reset('user:42'),
    limiter.consume('user:42', { cost: 2 }),
    limiter.get(request, env),
    limiter.reset(request, env),
    limiter.get(keyOrRequest, env),
    // @ts-expect-error a request still needs its context
    limiter.get(request),
    // @ts-expect-error a request still needs its context
    limiter.reset(request),
    // @ts-expect-error consume takes a key, not a request
    limiter.consume(request)
  ]

  it('a limiter with a required context: the string forms work without it', async () => {
    const limiter = createHitLimit<Env>({ limit: 2, store: memoryStore(), key: (_r, env) => env.region })
    expect(await limiter.check(req(), { region: 'eu' })).toBeNull()
    expect(await limiter.consume('eu')).toMatchObject({ allowed: true, info: { remaining: 0, key: 'eu' } })
    expect(await limiter.get('eu')).toMatchObject({ remaining: 0 })
    expect(await limiter.check(req(), { region: 'eu' })).not.toBeNull()
    await limiter.reset('eu')
    expect(await limiter.get('eu')).toBeNull()
    expect(typeof typeChecks).toBe('function')
  })

  it('consume with the limiter\'s own onStoreError: a ConfigError, as on every adapter', async () => {
    const limiter = createHitLimit({ store: failingSyncStore(), onStoreError: () => 'deny' })
    await expect(limiter.consume('k')).rejects.toThrow('consume() cannot call the onStoreError option')
    expect(await limiter.consume('k', { onStoreError: () => 'deny' })).toEqual({ allowed: false, info: null })
    expect(await createHitLimit({ store: failingSyncStore() }).consume('k')).toEqual({ allowed: true, info: null })
  })
})
