// Shared tests for request cost, several limits, sliding window and token bucket,
// run through the core (resolveConfig + checkLimit) on the memory store with a fake
// clock. The test framework is passed in so the Node (vitest) and Bun (bun:test)
// packages run this exact file.
import type { HitLimitOptions, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { resetKey, simpleCounter } from '../../src/core/strategy.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface FeaturesTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
  beforeEach: (fn: () => void) => void
  afterEach: (fn: () => void) => void
  /** Freeze Date.now() at `ms` (only Date; timers stay real). */
  setNow: (ms: number) => void
  /** Back to the real clock. */
  realTime: () => void
}

type Req = { cost?: unknown; tier?: string }

const START = Date.UTC(2026, 0, 1, 0, 0, 0)

// A 1.x custom store: hit() only, ignores the 4th argument, no peek
function legacyStore(): HitLimitStore {
  const counts = new Map<string, StoreResult>()
  return {
    hit(key, windowMs) {
      const now = Date.now()
      const entry = counts.get(key)
      if (entry && now < entry.resetAt) { entry.count++; return { ...entry } }
      const fresh = { count: 1, resetAt: now + windowMs }
      counts.set(key, fresh)
      return { ...fresh }
    },
    reset(key) { counts.delete(key) }
  }
}

export function describeFeatures(t: FeaturesTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t
  let now = START
  const at = (ms: number) => { now = START + ms; t.setNow(now) }
  const advance = (ms: number) => { now += ms; t.setNow(now) }

  beforeEach(() => at(0))
  afterEach(() => t.realTime())

  const make = (options: HitLimitOptions<Req>, store: HitLimitStore = memoryStore()) => {
    const config = resolveConfig<Req>({ key: () => 'k', ...options }, store, () => 'k')
    const check = (req: Req = {}) => checkLimit(config, req)
    return { config, store, check }
  }
  const statuses = async (check: (req?: Req) => Promise<HitLimitResult>, n: number, req: Req = {}) => {
    const out: boolean[] = []
    for (let i = 0; i < n; i++) out.push((await check(req)).allowed)
    return out
  }
  const configError = (fn: () => unknown, text: string | RegExp) => {
    expect(fn).toThrow(ConfigError)
    expect(fn).toThrow(text)
  }

  describe('start-up checks', () => {
    it('static cost must be a whole number of at least 1', () => {
      for (const cost of [0, -1, 1.5, NaN, Infinity, '2', null, {}]) {
        configError(() => make({ cost: cost as any }), 'cost must be a whole number of at least 1')
      }
    })

    it('static cost above the limit is refused', () => {
      configError(() => make({ limit: 3, cost: 5 }), 'cost: 5 is more than limit: 3')
      configError(() => make({ limits: [{ limit: 10, window: '1m' }, { limit: 2, window: '1s' }], cost: 3 }), 'cost: 3 is more than limit: 2')
      configError(() => make({ tiers: { free: { limit: 2 } }, tier: () => 'free', cost: 3 }), "tier 'free'")
    })

    it('cost needs a store that honours it', () => {
      configError(() => make({ cost: 2 }, legacyStore()), 'cost needs a store that supports the cost argument on hit()')
      configError(() => make({ cost: () => 2 }, legacyStore()), 'cost needs a store')
      // cost: 1 is the default and needs nothing
      expect(() => make({ cost: 1 }, legacyStore())).not.toThrow()
    })

    it('limits cannot be combined with limit, window or tiers', () => {
      const limits = [{ limit: 1, window: '1s' }]
      configError(() => make({ limits, limit: 5 }), 'Use either limits or limit')
      configError(() => make({ limits, window: '1m' }), 'Use either limits or window')
      configError(() => make({ limits, tiers: { a: { limit: 1 } } }), 'Use either limits or tiers')
    })

    it('limits rules are validated', () => {
      configError(() => make({ limits: [] }), 'limits must be a non-empty array')
      configError(() => make({ limits: 'x' as any }), 'limits must be a non-empty array')
      configError(() => make({ limits: [{ limit: 0, window: '1s' }] }), 'limits[0].limit must be a whole number of at least 1')
      configError(() => make({ limits: [{ limit: 1, window: '1s' }, { limit: 2.5, window: '1m' }] }), 'limits[1].limit')
      configError(() => make({ limits: [{ limit: 1, window: 'soon' }] }), "limits[0].window: 'soon' is not a window")
      configError(() => make({ limits: [{ limit: 1, window: '1m' }, { limit: 5, window: 60_000 }] }), 'two rules with the same window')
      configError(() => make({ limits: [{ limit: 1, window: '1s', name: 'a' }, { limit: 5, window: '1m', name: 'a' }] }), "two rules named 'a'")
    })

    it('limits needs peek and cost on the store', () => {
      configError(() => make({ limits: [{ limit: 1, window: '1s' }] }, legacyStore()), /^limits needs a store that supports/)
    })

    it('unknown algorithm lists the valid ones', () => {
      configError(() => make({ algorithm: 'leaky-bucket' as any }), "algorithm must be 'fixed-window', 'sliding-window' or 'token-bucket' (got 'leaky-bucket')")
    })

    it('sliding window and token bucket check the store', () => {
      configError(() => make({ algorithm: 'sliding-window' }, legacyStore()), "algorithm: 'sliding-window' needs a store that supports")
      configError(() => make({ algorithm: 'token-bucket' }, legacyStore()), "algorithm: 'token-bucket' needs a store that supports token buckets")
    })

    it('token bucket needs a whole-number limit', () => {
      configError(() => make({ algorithm: 'token-bucket', limit: Infinity }), "algorithm: 'token-bucket' needs limit to be a whole number")
    })

    it('burst only with token bucket, a whole number, not with tiers or limits', () => {
      configError(() => make({ burst: 5 }), "burst only applies to algorithm: 'token-bucket'")
      configError(() => make({ algorithm: 'token-bucket', burst: 0 }), 'burst must be a whole number of at least 1')
      configError(() => make({ algorithm: 'token-bucket', burst: 2.5 }), 'burst must be a whole number')
      configError(() => make({ algorithm: 'token-bucket', burst: 5, tiers: { a: { limit: 1 } }, tier: () => 'a' }), 'burst cannot be used with tiers')
      configError(() => make({ algorithm: 'token-bucket', burst: 5, limits: [{ limit: 1, window: '1s' }] }), 'burst cannot be used with limits')
    })

    it('ban with a new feature needs isBanned, recordViolation and ban on the store', () => {
      const inner = memoryStore()
      const noBan: HitLimitStore = {
        supportsCost: true,
        hit: (k, w, l, c) => inner.hit(k, w, l, c),
        peek: (k) => inner.peek!(k),
        reset: (k) => inner.reset(k)
      }
      configError(() => make({ cost: 2, ban: { threshold: 1, duration: '1m' } }, noBan), 'ban with cost needs a store with isBanned(), recordViolation() and ban()')
    })

    it('the default configuration uses the store itself on the simple path', () => {
      const store = memoryStore()
      const { config } = make({}, store)
      expect(simpleCounter(config)).toBe(store)
      expect(simpleCounter(make({ cost: () => 1 }).config)).toBeNull()
      expect(simpleCounter(make({ limits: [{ limit: 1, window: '1s' }] }).config)).toBeNull()
      expect(simpleCounter(make({ cost: 2 }).config)).not.toBeNull()
      expect(simpleCounter(make({ algorithm: 'sliding-window' }).config)).not.toBeNull()
      expect(simpleCounter(make({ algorithm: 'token-bucket' }).config)).not.toBeNull()
    })
  })

  describe('cost', () => {
    it('static cost 5 with limit 10: the third request is blocked', async () => {
      const { check } = make({ limit: 10, window: '1m', cost: 5 })
      const first = await check()
      expect(first.allowed).toBe(true)
      expect(first.info.remaining).toBe(5)
      expect(first.info.cost).toBe(5)
      expect((await check()).allowed).toBe(true)
      const third = await check()
      expect(third.allowed).toBe(false)
      expect(third.info.remaining).toBe(0)
      expect(third.headers['Retry-After']).toBe('60')
    })

    it('a function cost reads the request', async () => {
      const { check } = make({ limit: 10, window: '1m', cost: (req) => Number(req.cost) })
      expect((await check({ cost: 7 })).info.remaining).toBe(3)
      expect((await check({ cost: 3 })).info.remaining).toBe(0)
      expect((await check({ cost: 1 })).allowed).toBe(false)
    })

    it('an async function cost is awaited', async () => {
      const { check } = make({ limit: 10, window: '1m', cost: async () => 4 })
      expect((await check()).info.remaining).toBe(6)
      expect((await check()).info.cost).toBe(4)
    })

    it('a cost larger than what is left blocks without consuming', async () => {
      const { check, store } = make({ limit: 10, window: '1m', cost: (req) => req.cost as number })
      expect((await check({ cost: 8 })).allowed).toBe(true)
      const blocked = await check({ cost: 5 })
      expect(blocked.allowed).toBe(false)
      expect(blocked.info.cost).toBe(5)
      expect((store.peek!('k') as StoreResult).count).toBe(8)
      const fits = await check({ cost: 2 })
      expect(fits.allowed).toBe(true)
      expect(fits.info.remaining).toBe(0)
    })

    it('a cost larger than the limit is blocked and counts nothing', async () => {
      const { check, store } = make({ limit: 10, window: '1m', cost: () => 11 })
      expect((await check()).allowed).toBe(false)
      expect(store.peek!('k')?.count ?? 0).toBe(0)
    })

    it('cost 0 never blocks and never consumes', async () => {
      const { check, store } = make({ limit: 2, window: '1m', cost: (req) => req.cost as number })
      await check({ cost: 2 })
      expect((await check({ cost: 1 })).allowed).toBe(false)
      for (let i = 0; i < 5; i++) {
        const free = await check({ cost: 0 })
        expect(free.allowed).toBe(true)
        expect(free.info.remaining).toBe(0)
        expect(free.info.cost).toBe(0)
      }
      expect((store.peek!('k') as StoreResult).count).toBe(2)
      // on an unknown key it creates nothing either
      await make({ limit: 2, cost: () => 0 }, store).check()
      expect(store.peek!('k')!.count).toBe(2)
    })

    it('function results: fractions rounded down, negative / NaN / non-numbers count 0', async () => {
      const cases: Array<[unknown, number]> = [[2.7, 2], [-3, 0], [NaN, 0], ['5', 0], [undefined, 0], [Infinity, 0], [1e-9, 0]]
      for (const [value, counted] of cases) {
        const store = memoryStore()
        const { check } = make({ limit: 10, window: '1m', cost: () => value as number }, store)
        const result = await check()
        expect(result.allowed).toBe(true)
        expect(result.info.cost).toBe(counted)
        expect(store.peek!('k')?.count ?? 0).toBe(counted)
      }
    })

    it('a response formatter sees the cost on the simple path too', async () => {
      const { config } = make({ limit: 2, cost: 2, response: (info) => ({ cost: info.cost }) })
      const formatter = config.response as (info: any) => any
      expect(formatter({ limit: 2, remaining: 0, resetIn: 1, resetAt: 1, key: 'k' })).toEqual({ cost: 2 })
    })

    it('cost works with tiers', async () => {
      const { check } = make({ tiers: { pro: { limit: 6, window: '1h' } }, tier: () => 'pro', cost: 3 })
      expect(await statuses(check, 3)).toEqual([true, true, false])
    })

    it('cost works with ban: a blocked request is a violation, nothing is consumed', async () => {
      const { check, store } = make({ limit: 4, window: '1m', cost: (req) => req.cost as number, ban: { threshold: 2, duration: '10m' } })
      await check({ cost: 3 })
      expect((await check({ cost: 2 })).info.violations).toBe(1)
      const banning = await check({ cost: 2 })
      expect(banning.info.banned).toBe(true)
      expect(banning.info.resetIn).toBe(600)
      expect((store.peek!('k') as StoreResult).count).toBe(3)
      const banned = await check({ cost: 0 })
      expect(banned.allowed).toBe(false)
      expect(banned.info.banned).toBe(true)
    })

    it('the store sees cost through the simple-path counter, refunding a block', () => {
      const store = memoryStore()
      const { config } = make({ limit: 10, window: '1m', cost: 4 }, store)
      const counter = simpleCounter(config)!
      expect((counter.hit('k', 60_000, 10) as StoreResult).count).toBe(4)
      expect((counter.hit('k', 60_000, 10) as StoreResult).count).toBe(8)
      const blocked = counter.hit('k', 60_000, 10) as StoreResult
      expect(blocked.count).toBeGreaterThan(10)
      expect(store.peek!('k')!.count).toBe(8)
      expect(counter.isSync).toBe(true)
    })
  })

  describe('limits', () => {
    const rules = [{ limit: 2, window: '1s' }, { limit: 5, window: '1m' }]

    it('the per-second rule blocks the third request, Retry-After ≈ 1', async () => {
      const { check } = make({ limits: rules })
      expect(await statuses(check, 2)).toEqual([true, true])
      const third = await check()
      expect(third.allowed).toBe(false)
      expect(third.info.policy).toBe('1s')
      expect(third.headers['Retry-After']).toBe('1')
      expect(third.info.limit).toBe(2)
    })

    it('the per-minute rule blocks the sixth, with its own Retry-After', async () => {
      const { check, store } = make({ limits: rules })
      expect(await statuses(check, 3)).toEqual([true, true, false])
      advance(1000)
      expect(await statuses(check, 2)).toEqual([true, true])
      advance(1000)
      const fifth = await check()
      expect(fifth.allowed).toBe(true)
      expect(fifth.info.policy).toBe('1m')
      expect(fifth.info.remaining).toBe(0)
      const sixth = await check()
      expect(sixth.allowed).toBe(false)
      expect(sixth.info.policy).toBe('1m')
      expect(sixth.headers['Retry-After']).toBe('58')
      // the blocked requests counted against neither rule
      expect(store.peek!('k:60000')!.count).toBe(5)
      expect(store.peek!('k:1000')!.count).toBe(1)
    })

    it('headers describe the rule with the least left', async () => {
      const { check } = make({ limits: [{ limit: 3, window: '1s', name: 'burst' }, { limit: 100, window: '1h', name: 'hourly' }], headers: { standard: 'draft-8' } })
      const first = await check()
      expect(first.info.policy).toBe('burst')
      expect(first.headers['RateLimit']).toBe('"burst";r=2;t=1')
      expect(first.headers['RateLimit-Policy']).toBe('"burst";q=3;w=1')
    })

    it('a request blocked by one rule does not consume the others', async () => {
      const { check, store } = make({ limits: [{ limit: 1, window: '1s' }, { limit: 10, window: '1m' }] })
      await check()
      for (let i = 0; i < 5; i++) expect((await check()).allowed).toBe(false)
      expect(store.peek!('k:60000')!.count).toBe(1)
    })

    it('with cost', async () => {
      const { check } = make({ limits: [{ limit: 4, window: '1s' }, { limit: 10, window: '1m' }], cost: 2 })
      expect(await statuses(check, 3)).toEqual([true, true, false])
      advance(1000)
      expect(await statuses(check, 3)).toEqual([true, true, false])
      advance(1000)
      const last = await check()
      expect(last.allowed).toBe(true)
      expect(last.info.remaining).toBe(0)
      expect((await check()).info.policy).toBe('1m')
    })

    it('with ban', async () => {
      const { check } = make({ limits: [{ limit: 1, window: '1s' }], ban: { threshold: 2, duration: '1h' } })
      await check()
      expect((await check()).info.violations).toBe(1)
      expect((await check()).info.banned).toBe(true)
      advance(5000)
      expect((await check()).info.banned).toBe(true)
    })

    it('with sliding window and token bucket', async () => {
      const sliding = make({ limits: [{ limit: 2, window: '1s' }, { limit: 3, window: '1m' }], algorithm: 'sliding-window' })
      expect(await statuses(sliding.check, 3)).toEqual([true, true, false])
      advance(2000)
      expect(await statuses(sliding.check, 2)).toEqual([true, false])

      const bucket = make({ limits: [{ limit: 2, window: '1s' }, { limit: 3, window: '1m' }], algorithm: 'token-bucket' })
      expect(await statuses(bucket.check, 3)).toEqual([true, true, false])
      advance(1000)
      expect(await statuses(bucket.check, 2)).toEqual([true, false])
    })

    it('an async store checks the rules concurrently', async () => {
      const inner = memoryStore()
      let inFlight = 0
      let most = 0
      const slow = <T>(value: T) => {
        inFlight++
        most = Math.max(most, inFlight)
        return new Promise<T>(resolve => setTimeout(() => { inFlight--; resolve(value) }, 5))
      }
      const store: HitLimitStore = {
        supportsCost: true,
        hit: (k, w, l, c) => slow({ ...(inner.hit(k, w, l, c) as StoreResult) }),
        peek: (k) => slow(inner.peek!(k) as StoreResult | null),
        reset: (k) => inner.reset(k)
      }
      const { check } = make({ limits: [{ limit: 2, window: '1s' }, { limit: 5, window: '1m' }, { limit: 50, window: '1h' }] }, store)
      expect((await check()).allowed).toBe(true)
      expect(most).toBe(3)
    })

    it('reset clears every rule', async () => {
      const { check, config } = make({ limits: rules })
      await statuses(check, 3)
      await resetKey(config, 'k')
      expect(await statuses(check, 2)).toEqual([true, true])
    })
  })

  describe('sliding window', () => {
    it('a burst at the window boundary is not doubled', async () => {
      const { check } = make({ limit: 10, window: '1m', algorithm: 'sliding-window' })
      expect((await check()).allowed).toBe(true)
      at(59_000)
      expect((await statuses(check, 9)).every(Boolean)).toBe(true)
      at(61_000)
      const second = await statuses(check, 10)
      expect(second.filter(Boolean).length).toBeLessThanOrEqual(1)

      // fixed window lets all 10 through
      const fixed = make({ limit: 10, window: '1m' })
      at(0)
      await fixed.check()
      at(59_000)
      await statuses(fixed.check, 9)
      at(61_000)
      expect((await statuses(fixed.check, 10)).every(Boolean)).toBe(true)
    })

    it('a steady rate at the limit is never blocked', async () => {
      const { check } = make({ limit: 10, window: '1m', algorithm: 'sliding-window' })
      for (let i = 0; i < 60; i++) {
        at(3_000 + i * 6_000)
        expect((await check()).allowed).toBe(true)
      }
    })

    it('blocked requests do not push the reset later, and Retry-After is honest', async () => {
      const { check } = make({ limit: 5, window: '1m', algorithm: 'sliding-window' })
      at(30_000)
      await statuses(check, 5)
      const first = await check()
      expect(first.allowed).toBe(false)
      advance(10_000)
      const later = await check()
      expect(later.allowed).toBe(false)
      expect(later.info.resetAt).toBe(first.info.resetAt)
      expect(later.headers['Retry-After']).toBe(String(first.info.resetIn - 10))
      at(first.info.resetAt - START - 1_000)
      expect((await check()).allowed).toBe(false)
      at(first.info.resetAt - START)
      expect((await check()).allowed).toBe(true)
    })

    it('headers are consistent with the decision', async () => {
      const { check } = make({ limit: 3, window: '1m', algorithm: 'sliding-window', headers: { standard: 'draft-7' } })
      at(10_000)
      const first = await check()
      expect(first.headers['RateLimit']).toBe('limit=3, remaining=2, reset=50')
      expect(first.headers['RateLimit-Policy']).toBe('3;w=60')
      await statuses(check, 2)
      const blocked = await check()
      expect(blocked.headers['RateLimit']).toMatch(/^limit=3, remaining=0, reset=\d+$/)
      expect(blocked.headers['Retry-After']).toBe(String(blocked.info.resetIn))
      expect(blocked.info.resetIn).toBeGreaterThan(0)
    })

    it('works with cost', async () => {
      const { check } = make({ limit: 10, window: '1m', algorithm: 'sliding-window', cost: (req) => req.cost as number })
      expect((await check({ cost: 8 })).allowed).toBe(true)
      expect((await check({ cost: 3 })).allowed).toBe(false)
      expect((await check({ cost: 2 })).allowed).toBe(true)
      expect((await check({ cost: 0 })).allowed).toBe(true)
    })

    it('works with tiers: each tier its own limit and window', async () => {
      const { check } = make({ tiers: { free: { limit: 2, window: '1m' }, pro: { limit: 4, window: '1h' } }, tier: (req) => req.tier!, algorithm: 'sliding-window' })
      expect(await statuses(check, 3, { tier: 'free' })).toEqual([true, true, false])
      const pro = await check({ tier: 'pro' })
      expect(pro.info.limit).toBe(4)
    })

    it('works with ban', async () => {
      const { check } = make({ limit: 1, window: '1m', algorithm: 'sliding-window', ban: { threshold: 1, duration: '10m' } })
      await check()
      const banning = await check()
      expect(banning.info.banned).toBe(true)
      advance(120_000)
      expect((await check()).allowed).toBe(false)
    })

    it('reset clears both windows', async () => {
      const { check, config } = make({ limit: 2, window: '1m', algorithm: 'sliding-window' })
      at(50_000)
      await statuses(check, 2)
      at(61_000)
      expect(await statuses(check, 2)).toEqual([true, false])
      await resetKey(config, 'k')
      expect(await statuses(check, 2)).toEqual([true, true])
    })

    it('the simple-path counter is synchronous on a sync store', () => {
      const counter = simpleCounter(make({ limit: 2, algorithm: 'sliding-window' }).config)!
      expect(counter.isSync).toBe(true)
      const r = counter.hit('x', 60_000, 2)
      expect(typeof (r as Promise<StoreResult>).then).toBe('undefined')
    })
  })

  describe('token bucket', () => {
    it('limit tokens at once, then one per window/limit', async () => {
      const { check } = make({ limit: 10, window: '10s', algorithm: 'token-bucket' })
      const first = await check()
      expect(first.info.remaining).toBe(9)
      expect((await statuses(check, 9)).every(Boolean)).toBe(true)
      const blocked = await check()
      expect(blocked.allowed).toBe(false)
      expect(blocked.headers['Retry-After']).toBe('1')
      expect(blocked.info.remaining).toBe(0)
      advance(1_000)
      expect(await statuses(check, 2)).toEqual([true, false])
      advance(500)
      expect((await check()).allowed).toBe(false)
      advance(500)
      expect((await check()).allowed).toBe(true)
    })

    it('burst sets the bucket size; the refill rate stays limit per window', async () => {
      const { check } = make({ limit: 60, window: '1m', algorithm: 'token-bucket', burst: 5, headers: { standard: 'draft-7' } })
      const first = await check()
      expect(first.info.limit).toBe(5)
      expect(first.headers['RateLimit-Policy']).toBe('5;w=5')
      expect(first.headers['RateLimit']).toBe('limit=5, remaining=4, reset=1')
      expect(await statuses(check, 5)).toEqual([true, true, true, true, false])
      advance(2_000)
      expect(await statuses(check, 3)).toEqual([true, true, false])
    })

    it('Retry-After is the wait for enough tokens, at least 1 second', async () => {
      const { check } = make({ limit: 2, window: '1m', algorithm: 'token-bucket' })
      await statuses(check, 2)
      const blocked = await check()
      expect(blocked.headers['Retry-After']).toBe('30')
      expect(blocked.info.resetAt).toBe(now + 30_000)
    })

    it('works with cost: a cost above the tokens left takes nothing', async () => {
      const { check } = make({ limit: 10, window: '10s', algorithm: 'token-bucket', cost: (req) => req.cost as number })
      expect((await check({ cost: 8 })).info.remaining).toBe(2)
      const blocked = await check({ cost: 5 })
      expect(blocked.allowed).toBe(false)
      expect(blocked.headers['Retry-After']).toBe('3')
      expect((await check({ cost: 2 })).allowed).toBe(true)
      expect((await check({ cost: 0 })).allowed).toBe(true)
    })

    it('works with tiers', async () => {
      const { check } = make({ tiers: { free: { limit: 1, window: '1m' }, pro: { limit: 3, window: '1m' } }, tier: (req) => req.tier!, algorithm: 'token-bucket' })
      expect(await statuses(check, 2, { tier: 'free' })).toEqual([true, false])
    })

    it('works with ban', async () => {
      const { check } = make({ limit: 1, window: '1h', algorithm: 'token-bucket', ban: { threshold: 2, duration: '10m' } })
      expect(await statuses(check, 3)).toEqual([true, false, false])
      const banned = await check()
      expect(banned.info.banned).toBe(true)
    })

    it('reset refills the bucket', async () => {
      const { check, config } = make({ limit: 1, window: '1h', algorithm: 'token-bucket' })
      await statuses(check, 2)
      await resetKey(config, 'k')
      expect((await check()).allowed).toBe(true)
    })
  })
}
