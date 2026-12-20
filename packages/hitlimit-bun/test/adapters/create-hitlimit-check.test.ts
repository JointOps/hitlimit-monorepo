// What createHitLimit().check(req, server) returns, pinned against its declared type and the
// docs (README.md, docs/src/pages/docs/bun/api/hitlimit.astro): the 429 Response or null,
// directly when the key function, the skip function and the store all answer synchronously,
// and as a promise otherwise.
import { describe, it, expect } from 'bun:test'
import { createHitLimit, type HitLimiter } from '../../src/index'
import { memoryStore } from '../../src/stores/memory'
import type { HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

// Type level (checked by tsc, see the note in the last test): the declared type is exactly
// what the docs print.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type CheckReturn = ReturnType<HitLimiter['check']>
type CheckArgs = Parameters<HitLimiter['check']>
const returnTypeIsDocumented: Equal<CheckReturn, Response | null | Promise<Response | null>> = true
const takesRequestAndServer: Equal<CheckArgs['length'], 2> = true
const firstArgIsRequest: Equal<CheckArgs[0], Request> = true
// @ts-expect-error check() may return a plain value, so it is not always a promise
const notAlwaysAPromise: Equal<CheckReturn, Promise<Response | null>> = true

const server = { requestIP: () => ({ address: '10.0.0.1', family: 'IPv4', port: 1 }) }
const req = (headers?: Record<string, string>) => new Request('http://localhost/', { headers })
const isPromise = (value: unknown): value is Promise<unknown> => value instanceof Promise

function asyncStore(): HitLimitStore {
  const base = memoryStore()
  return {
    supportsCost: true,
    hit: async (key, windowMs, limit, cost) => ({ ...(base.hit(key, windowMs, limit, cost) as StoreResult) }),
    reset: async (key) => { await base.reset(key) }
  }
}

describe('createHitLimit().check(req, server)', () => {
  it('returns null or the 429 Response directly when everything is synchronous', async () => {
    const limiter = createHitLimit({ limit: 1, window: '1m' })
    const allowed = limiter.check(req(), server)
    expect(isPromise(allowed)).toBe(false)
    expect(allowed).toBeNull()
    const blocked = limiter.check(req(), server)
    expect(isPromise(blocked)).toBe(false)
    expect(blocked).toBeInstanceOf(Response)
    const response = blocked as Response
    expect(response.status).toBe(429)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('retry-after')).not.toBeNull()
    expect(await response.json()).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
  })

  it('stays synchronous with a sync key, a sync skip, a static cost and the other algorithms', () => {
    const variants = [
      createHitLimit({ limit: 1, key: (r) => r.headers.get('x-api-key') ?? 'anon' }),
      createHitLimit({ limit: 1, skip: () => false }),
      createHitLimit({ limit: 2, cost: 2 }),
      createHitLimit({ limit: 1, algorithm: 'sliding-window' }),
      createHitLimit({ limit: 1, algorithm: 'token-bucket' })
    ]
    for (const limiter of variants) {
      const first = limiter.check(req(), server)
      const second = limiter.check(req(), server)
      expect(first).toBeNull()
      expect(isPromise(second)).toBe(false)
      expect((second as Response).status).toBe(429)
    }
    expect(createHitLimit({ limit: 1, skip: () => true }).check(req(), server)).toBeNull()
  })

  it('returns a promise of the same values once the key, skip or store is asynchronous', async () => {
    const variants = [
      createHitLimit({ limit: 1, key: async () => 'k' }),
      createHitLimit({ limit: 1, skip: async () => false }),
      createHitLimit({ limit: 1, store: asyncStore() })
    ]
    for (const limiter of variants) {
      const first = limiter.check(req(), server)
      expect(isPromise(first)).toBe(true)
      expect(await first).toBeNull()
      const second = limiter.check(req(), server)
      expect(isPromise(second)).toBe(true)
      expect((await second)!.status).toBe(429)
    }
  })

  it('returns a promise with tiers, ban, group, limits, a cost function and the refund options', async () => {
    const variants = [
      createHitLimit({ tiers: { free: { limit: 1 } }, tier: () => 'free' }),
      createHitLimit({ limit: 1, ban: { threshold: 5, duration: '1m' } }),
      createHitLimit({ limit: 1, group: 'team' }),
      createHitLimit({ limits: [{ limit: 1, window: '1s' }, { limit: 10, window: '1m' }] }),
      createHitLimit({ limit: 1, cost: () => 1 }),
      createHitLimit({ limit: 1, skipFailedRequests: true })
    ]
    for (const limiter of variants) {
      const first = limiter.check(req(), server)
      expect(isPromise(first)).toBe(true)
      expect(await first).toBeNull()
      const second = await limiter.check(req(), server)
      expect(second).toBeInstanceOf(Response)
      expect(second!.status).toBe(429)
    }
  })

  it('awaiting the result works on every path, as the docs tell callers to do', async () => {
    for (const limiter of [createHitLimit({ limit: 1 }), createHitLimit({ limit: 1, store: asyncStore() })]) {
      expect(await limiter.check(req(), server)).toBeNull()
      const blocked = await limiter.check(req(), server)
      expect(blocked!.status).toBe(429)
    }
  })

  it('the server is what the default key reads the client address from', () => {
    const limiter = createHitLimit({ limit: 1 })
    const from = (address: string) => ({ requestIP: () => ({ address, family: 'IPv4', port: 1 }) })
    expect(limiter.check(req(), from('10.0.0.1'))).toBeNull()
    expect(limiter.check(req(), from('10.0.0.2'))).toBeNull()
    expect((limiter.check(req(), from('10.0.0.1')) as Response).status).toBe(429)
  })

  it('the type-level assertions at the top of this file hold', () => {
    // They are compile-time checks: `bunx tsc --noEmit` over this file fails if the declared
    // type of check() drifts from `Response | null | Promise<Response | null>`.
    expect([returnTypeIsDocumented, takesRequestAndServer, firstArgIsRequest, notAlwaysAPromise]).toEqual([true, true, true, true])
  })
})
