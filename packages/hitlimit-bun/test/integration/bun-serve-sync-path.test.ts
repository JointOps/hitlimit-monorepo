import { describe, it, expect, mock } from 'bun:test'
import { hitlimit, createHitLimit } from '../../src/index'
import { memoryStore } from '../../src/stores/memory'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

// Bun.serve adapter, simple path (no tiers, ban or group): when the key function,
// the skip function and the store all return plain values, nothing is awaited and
// the fetch handler returns the user handler's own result.

const serverFor = (address: string | null) => ({
  requestIP: () => (address === null ? null : { address })
})
const server = serverFor('1.1.1.1')
const req = (headers: Record<string, string> = {}, path = '/') =>
  new Request(`http://localhost${path}`, { headers })

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

const asyncStore = (): HitLimitStore => {
  const inner = memoryStore()
  return {
    hit: async (k, w, l) => ({ ...(inner.hit(k, w, l) as any) }),
    reset: async (k) => inner.reset(k)
  }
}

const isPromise = (x: unknown) => !!x && typeof (x as any).then === 'function'

describe('Bun.serve: synchronous with a custom key or skip', () => {
  it('returns a Response, not a Promise, with a sync custom key and a sync store', () => {
    const h = hitlimit({ limit: 2, key: (r) => r.headers.get('x-api-key') || 'anon' }, () => new Response('ok'))
    const ret = h(req({ 'x-api-key': 'a' }), server)
    expect(isPromise(ret)).toBe(false)
    expect(ret).toBeInstanceOf(Response)
    expect((ret as Response).headers.get('RateLimit-Remaining')).toBe('1')
  })

  it('returns the handler\'s own Response object when no rate limit headers are configured', () => {
    const own = new Response('ok')
    const h = hitlimit(
      { key: () => 'k', headers: { standard: false, legacy: false } },
      () => own
    )
    expect(h(req(), server)).toBe(own)
  })

  it('returns the handler\'s own Promise unchanged when no rate limit headers are configured', async () => {
    const own = Promise.resolve(new Response('ok'))
    const h = hitlimit(
      { key: () => 'k', skip: () => false, headers: { standard: false, legacy: false } },
      () => own
    )
    expect(h(req(), server)).toBe(own)
  })

  it('counts per custom key and blocks synchronously over the limit', async () => {
    const h = hitlimit({ limit: 1, key: (r) => r.headers.get('x-api-key') || 'anon' }, () => new Response('ok'))
    expect((h(req({ 'x-api-key': 'a' }), server) as Response).status).toBe(200)
    const blocked = h(req({ 'x-api-key': 'a' }), server)
    expect(isPromise(blocked)).toBe(false)
    expect((blocked as Response).status).toBe(429)
    expect(await (blocked as Response).json()).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
    expect(Number((blocked as Response).headers.get('Retry-After'))).toBeGreaterThan(0)
    expect((h(req({ 'x-api-key': 'b' }), server) as Response).status).toBe(200)
  })

  it('runs synchronously with a sync skip function and does not count skipped requests', () => {
    const handler = mock(() => new Response('ok'))
    const h = hitlimit({ limit: 1, skip: (r) => new URL(r.url).pathname === '/health' }, handler)
    for (let i = 0; i < 3; i++) {
      const ret = h(req({}, '/health'), server)
      expect(isPromise(ret)).toBe(false)
      expect((ret as Response).headers.get('RateLimit-Limit')).toBeNull()
    }
    expect((h(req({}, '/api'), server) as Response).status).toBe(200)
    expect((h(req({}, '/api'), server) as Response).status).toBe(429)
    expect(handler).toHaveBeenCalledTimes(4)
  })

  it('keeps the default key as the client IP from server.requestIP', () => {
    const h = hitlimit({ limit: 1, skip: () => false }, () => new Response('ok'))
    expect((h(req(), serverFor('10.0.0.1')) as Response).status).toBe(200)
    expect((h(req(), serverFor('10.0.0.1')) as Response).status).toBe(429)
    expect((h(req(), serverFor('10.0.0.2')) as Response).status).toBe(200)
    expect((h(req(), serverFor(null)) as Response).status).toBe(200)
    expect((h(req(), serverFor(null)) as Response).status).toBe(429)
  })

  it('snapshots remaining before an async handler resolves (custom key)', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const h = hitlimit({ limit: 10, key: () => 'k' }, async () => { await gate; return new Response('ok') })
    const first = h(req(), server)
    const second = h(req(), server)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a.headers.get('RateLimit-Remaining')).toBe('9')
    expect(b.headers.get('RateLimit-Remaining')).toBe('8')
  })

  it('propagates a sync handler error, runs the handler once, and does not call onStoreError', () => {
    let calls = 0
    const onStoreError = mock(() => 'allow' as const)
    const h = hitlimit({ key: () => 'k', onStoreError }, () => { calls++; throw new Error('boom') })
    expect(() => h(req(), server)).toThrow('boom')
    expect(calls).toBe(1)
    expect(onStoreError).not.toHaveBeenCalled()
  })
})

describe('Bun.serve: async key, skip and store still work', () => {
  it('supports an async key function', async () => {
    const h = hitlimit({ limit: 1, key: async (r) => r.headers.get('x-api-key') || 'anon' }, () => new Response('ok'))
    const first = h(req({ 'x-api-key': 'a' }), server)
    expect(isPromise(first)).toBe(true)
    expect((await first).status).toBe(200)
    expect((await h(req({ 'x-api-key': 'a' }), server)).status).toBe(429)
    expect((await h(req({ 'x-api-key': 'b' }), server)).status).toBe(200)
  })

  it('supports an async skip function', async () => {
    const h = hitlimit({ limit: 1, skip: async (r) => new URL(r.url).pathname === '/health' }, () => new Response('ok'))
    expect((await h(req({}, '/health'), server)).status).toBe(200)
    expect((await h(req({}, '/health'), server)).status).toBe(200)
    expect((await h(req({}, '/api'), server)).status).toBe(200)
    expect((await h(req({}, '/api'), server)).status).toBe(429)
  })

  it('supports an async store', async () => {
    const h = hitlimit({ limit: 1, store: asyncStore() }, () => new Response('ok'))
    const first = await h(req(), server)
    expect(first.status).toBe(200)
    expect(first.headers.get('RateLimit-Remaining')).toBe('0')
    expect((await h(req(), server)).status).toBe(429)
  })
})

describe('Bun.serve: errors on the simple path', () => {
  it('routes a throwing key function through onStoreError (deny)', async () => {
    const onStoreError = mock(() => 'deny' as const)
    const handler = mock(() => new Response('ok'))
    const h = hitlimit({ key: () => { throw new Error('bad key') }, onStoreError }, handler)
    const res = await h(req(), server)
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(handler).not.toHaveBeenCalled()
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('routes a rejecting async key function through onStoreError (allow runs the handler once)', async () => {
    const onStoreError = mock(() => 'allow' as const)
    const handler = mock(() => new Response('ok'))
    const h = hitlimit({ key: async () => { throw new Error('bad key') }, onStoreError }, handler)
    expect((await h(req(), server)).status).toBe(200)
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('allows by default when a sync store throws, synchronously', () => {
    const handler = mock(() => new Response('ok'))
    const h = hitlimit({ store: failingSyncStore() }, handler)
    const ret = h(req(), server)
    expect(isPromise(ret)).toBe(false)
    expect((ret as Response).status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('denies when onStoreError returns deny for a sync store error', async () => {
    const res = await hitlimit({ store: failingSyncStore(), onStoreError: () => 'deny' }, () => new Response('ok'))(req(), server)
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('supports an async onStoreError for a sync store error', async () => {
    expect((await hitlimit({ store: failingSyncStore(), onStoreError: async () => 'deny' }, () => new Response('ok'))(req(), server)).status).toBe(429)
    expect((await hitlimit({ store: failingSyncStore(), onStoreError: async () => 'allow' }, () => new Response('ok'))(req(), server)).status).toBe(200)
  })

  it('routes a rejecting async store through onStoreError', async () => {
    const onStoreError = mock(() => 'deny' as const)
    const store = { hit: async () => { throw new Error('down') }, reset: async () => {} } as unknown as HitLimitStore
    const res = await hitlimit({ store, onStoreError }, () => new Response('ok'))(req(), server)
    expect(res.status).toBe(429)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('routes a throwing response formatter through onStoreError without running the handler', async () => {
    const onStoreError = mock(() => 'deny' as const)
    const handler = mock(() => new Response('ok'))
    const h = hitlimit({ limit: 1, key: () => 'k', response: () => { throw new Error('fmt') }, onStoreError }, handler)
    await h(req(), server)
    const res = await h(req(), server)
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('lets errors thrown by skip propagate instead of calling onStoreError', async () => {
    const onStoreError = mock(() => 'allow' as const)
    const h = hitlimit({ skip: () => { throw new Error('skip broke') }, onStoreError }, () => new Response('ok'))
    await expect(Promise.resolve().then(() => h(req(), server))).rejects.toThrow('skip broke')
    expect(onStoreError).not.toHaveBeenCalled()
  })
})

describe('createHitLimit().check: synchronous when possible', () => {
  it('returns null synchronously with a sync custom key, and a 429 Response when blocked', async () => {
    const limiter = createHitLimit({ limit: 1, key: (r) => r.headers.get('x-api-key') || 'anon' })
    expect(limiter.check(req({ 'x-api-key': 'a' }), server)).toBeNull()
    const blocked = limiter.check(req({ 'x-api-key': 'a' }), server)
    expect(isPromise(blocked)).toBe(false)
    expect((blocked as Response).status).toBe(429)
    expect(await (blocked as Response).json()).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
    expect(limiter.check(req({ 'x-api-key': 'b' }), server)).toBeNull()
  })

  it('uses the client IP as the default key, sync, and falls back to unknown without a server', () => {
    const limiter = createHitLimit({ limit: 1 })
    expect(limiter.check(req(), serverFor('10.0.0.1'))).toBeNull()
    expect((limiter.check(req(), serverFor('10.0.0.1')) as Response).status).toBe(429)
    expect(limiter.check(req(), serverFor('10.0.0.2'))).toBeNull()
    expect(limiter.check(req(), undefined as any)).toBeNull()
    expect((limiter.check(req(), undefined as any) as Response).status).toBe(429)
  })

  it('returns null synchronously for skipped requests', () => {
    const limiter = createHitLimit({ limit: 1, skip: () => true })
    expect(limiter.check(req(), server)).toBeNull()
    expect(limiter.check(req(), server)).toBeNull()
  })

  it('returns a Promise with an async key and resolves to the same results', async () => {
    const limiter = createHitLimit({ limit: 1, key: async () => 'k' })
    const first = limiter.check(req(), server)
    expect(isPromise(first)).toBe(true)
    expect(await first).toBeNull()
    expect((await limiter.check(req(), server))!.status).toBe(429)
  })

  it('routes key and store errors through onStoreError', async () => {
    const deny = createHitLimit({ key: () => { throw new Error('x') }, onStoreError: () => 'deny' })
    const res = await deny.check(req(), server)
    expect(res!.status).toBe(429)
    expect(await res!.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
    expect(createHitLimit({ store: failingSyncStore() }).check(req(), server)).toBeNull()
    expect(await createHitLimit({ store: failingSyncStore(), onStoreError: async () => 'allow' }).check(req(), server)).toBeNull()
  })

  it('reset clears a key', () => {
    const limiter = createHitLimit({ limit: 1, key: () => 'k' })
    limiter.check(req(), server)
    expect(limiter.check(req(), server)).not.toBeNull()
    limiter.reset('k')
    expect(limiter.check(req(), server)).toBeNull()
  })
})
