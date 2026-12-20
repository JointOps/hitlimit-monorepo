// Shared tests for skipSuccessfulRequests / skipFailedRequests (refunds), run through the
// core (resolveConfig + checkLimit + settle) on the memory store with a fake clock. The
// test framework is passed in so the Node (vitest) and Bun (bun:test) packages run this
// exact file.
import type { HitLimitLogger, HitLimitOptions, HitLimitStore, StoreResult, SlidingResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { simpleCounter } from '../../src/core/strategy.js'
import { receiptOf, settle, settleResult } from '../../src/core/refund.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface RefundTestApi {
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

type Req = { cost?: number; tier?: string }

const START = Date.UTC(2026, 0, 1, 0, 0, 0)

// A 1.x custom store: hit() only, ignores the 4th argument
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

function recordingLogger() {
  const warns: Array<[string, any]> = []
  const logger: HitLimitLogger = {
    debug() {}, info() {}, error() {},
    warn(message, meta) { warns.push([message, meta]) }
  }
  return { logger, warns }
}

export function describeRefunds(t: RefundTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t
  let now = START
  const at = (ms: number) => { now = START + ms; t.setNow(now) }
  const advance = (ms: number) => { now += ms; t.setNow(now) }

  beforeEach(() => at(0))
  afterEach(() => t.realTime())

  const make = (options: HitLimitOptions<Req>, store: HitLimitStore = memoryStore()) => {
    const config = resolveConfig<Req>({ key: () => 'k', ...options }, store, () => 'k')
    /** One request whose response has `status` (undefined: never finishes) */
    const request = async (status: number | undefined, req: Req = {}) => {
      const result = await checkLimit(config, req)
      if (status !== undefined) await settleResult(config, result, status)
      return result
    }
    const run = async (statuses: Array<number | undefined>, req: Req = {}) => {
      const allowed: boolean[] = []
      for (const status of statuses) allowed.push((await request(status, req)).allowed)
      return allowed
    }
    return { config, store, request, run }
  }
  const configError = (fn: () => unknown, text: string | RegExp) => {
    expect(fn).toThrow(ConfigError)
    expect(fn).toThrow(text)
  }
  const times = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value)

  describe('start-up checks', () => {
    it('both options together are refused', () => {
      configError(() => make({ skipSuccessfulRequests: true, skipFailedRequests: true }), 'cannot both be true')
    })

    it('values are checked', () => {
      configError(() => make({ skipFailedRequests: 'yes' as any }), "skipFailedRequests must be true or false (got 'yes')")
      configError(() => make({ skipSuccessfulRequests: 1 as any }), 'skipSuccessfulRequests must be true or false')
      configError(() => make({ skipFailedRequests: true, isFailure: 500 as any }), 'isFailure must be a function')
      configError(() => make({ isFailure: (s) => s >= 500 }), 'isFailure only applies with skipSuccessfulRequests or skipFailedRequests')
    })

    it('false is the same as unset', () => {
      const { config } = make({ skipSuccessfulRequests: false, skipFailedRequests: false })
      expect(config.refundWhen).toBeNull()
      expect(simpleCounter(config)).toBe(config.store)
    })

    it('needs a store that honours cost', () => {
      configError(() => make({ skipFailedRequests: true }, legacyStore()), /^skipFailedRequests needs a store that supports the cost argument/)
      configError(() => make({ skipSuccessfulRequests: true }, legacyStore()), /^skipSuccessfulRequests needs a store/)
    })

    it('takes the full path (the simple path stays as it was without the options)', () => {
      expect(simpleCounter(make({ skipFailedRequests: true }).config)).toBeNull()
      expect(simpleCounter(make({}).config)).not.toBeNull()
    })
  })

  describe('skipFailedRequests', () => {
    it('five 500s then a 200 leaves the count at 1', async () => {
      const { run, store } = make({ limit: 3, window: '1m', skipFailedRequests: true })
      expect(await run([...times(5, 500), 200])).toEqual(times(6, true))
      expect((store.peek!('k') as StoreResult).count).toBe(1)
    })

    it('4xx counts as a failure by default; isFailure changes that', async () => {
      const a = make({ limit: 2, skipFailedRequests: true })
      expect(await a.run([404, 404, 404])).toEqual([true, true, true])
      const b = make({ limit: 2, skipFailedRequests: true, isFailure: (status) => status >= 500 })
      expect(await b.run([404, 404, 404])).toEqual([true, true, false])
    })

    it('a request that never finishes is not refunded', async () => {
      const { run } = make({ limit: 2, skipFailedRequests: true })
      expect(await run([undefined, undefined, 500])).toEqual([true, true, false])
    })
  })

  describe('skipSuccessfulRequests (login)', () => {
    it('five 401s with limit 5 then blocked; 200s never count', async () => {
      const { run, request } = make({ limit: 5, window: '15m', skipSuccessfulRequests: true })
      expect(await run(times(20, 200))).toEqual(times(20, true))
      expect(await run(times(5, 401))).toEqual(times(5, true))
      const blocked = await request(200)
      expect(blocked.allowed).toBe(false)
      // A blocked request has nothing to refund, even with a status that would
      expect(receiptOf(blocked)).toBeUndefined()
      expect((await request(200)).allowed).toBe(false)
    })

    it('a blocked request is never refunded', async () => {
      const { request, store } = make({ limit: 1, skipSuccessfulRequests: true })
      await request(401)
      for (let i = 0; i < 3; i++) await request(200)
      // The fixed window's store count includes blocked hits (as in 1.x); none was given back
      expect((store.peek!('k') as StoreResult).count).toBe(4)
    })
  })

  describe('every strategy refunds exactly what it counted', () => {
    it('fixed window: no refund into a window that started after the request', async () => {
      const { config, store } = make({ limit: 5, window: '1m', skipFailedRequests: true })
      const early = await checkLimit(config, {})
      advance(61_000)
      await checkLimit(config, {}) // a new window, count 1
      await settleResult(config, early, 500)
      expect((store.peek!('k') as StoreResult).count).toBe(1)
    })

    it('static cost gives back the cost', async () => {
      const { run, store } = make({ limit: 10, cost: 4, skipFailedRequests: true })
      expect(await run([500, 500, 500, 200])).toEqual(times(4, true))
      expect((store.peek!('k') as StoreResult).count).toBe(4)
    })

    it('cost function gives back what this request cost', async () => {
      const { request, store } = make({ limit: 10, cost: (req) => req.cost ?? 1, skipFailedRequests: true })
      await request(200, { cost: 3 })
      await request(500, { cost: 6 })
      expect((store.peek!('k') as StoreResult).count).toBe(3)
      // cost 0 counted nothing and refunds nothing
      await request(500, { cost: 0 })
      expect((store.peek!('k') as StoreResult).count).toBe(3)
    })

    it('sliding window: the slot that was counted, even after the window moved on', async () => {
      const windowMs = 60_000
      const { config, store } = make({ limit: 10, window: windowMs, algorithm: 'sliding-window', skipFailedRequests: true })
      at(59_000)
      const late = await checkLimit(config, {})
      await checkLimit(config, {})
      at(61_000)
      await checkLimit(config, {})
      await settleResult(config, late, 500)
      // The memory store keeps the sliding window natively: the previous window holds what
      // was counted at 0:59 (2, one refunded), the current one what was counted at 1:01
      const state = store.hitSliding!('k', windowMs, 10, 0) as SlidingResult
      expect([state.previous, state.current]).toEqual([1, 1])
    })

    it('sliding window: failures never fill the window', async () => {
      const { run } = make({ limit: 3, window: '1m', algorithm: 'sliding-window', skipFailedRequests: true })
      expect(await run([...times(10, 500), 200, 200, 200, 200])).toEqual([...times(13, true), false])
    })

    it('token bucket: the tokens go back', async () => {
      const { run } = make({ limit: 2, window: '1h', algorithm: 'token-bucket', skipFailedRequests: true })
      expect(await run([500, 500, 500, 200, 200, 200])).toEqual([true, true, true, true, true, false])
    })

    it('token bucket: never above the bucket size', async () => {
      const { config, request } = make({ limit: 2, window: '1h', algorithm: 'token-bucket', skipFailedRequests: true })
      const first = await checkLimit(config, {})
      advance(3_600_000) // refilled
      await settleResult(config, first, 500)
      expect(await Promise.all([request(200), request(200), request(200)]).then(r => r.map(x => x.allowed))).toEqual([true, true, false])
    })

    it('limits: every rule is refunded', async () => {
      const { run, store } = make({ limits: [{ limit: 2, window: '1s' }, { limit: 5, window: '1m' }], skipFailedRequests: true })
      expect(await run(times(8, 500))).toEqual(times(8, true))
      expect((store.peek!('k:1000') as StoreResult).count).toBe(0)
      expect((store.peek!('k:60000') as StoreResult).count).toBe(0)
      expect(await run([200, 200, 200])).toEqual([true, true, false])
    })

    it('limits with sliding window: every rule, in the slot counted', async () => {
      const { run } = make({ limits: [{ limit: 2, window: '1s' }, { limit: 3, window: '1m' }], algorithm: 'sliding-window', skipFailedRequests: true })
      expect(await run([...times(6, 500), 200, 200, 200])).toEqual([...times(8, true), false])
    })

    it('tiers: the tier window is refunded', async () => {
      const { run, store } = make({
        tiers: { free: { limit: 2, window: '10s' } }, tier: (req) => req.tier ?? 'free', skipFailedRequests: true
      })
      expect(await run([500, 500, 500, 200, 200, 200])).toEqual([true, true, true, true, true, false])
      // two successes and the blocked hit
      expect((store.peek!('k') as StoreResult).count).toBe(3)
    })

    it('group: the grouped key is refunded', async () => {
      const { run, store } = make({ limit: 2, group: 'team', skipFailedRequests: true })
      expect(await run([500, 500, 200, 200, 200])).toEqual([true, true, true, true, false])
      expect((store.peek!('group:team:k') as StoreResult).count).toBe(3)
    })

    it('ban: a refunded request is not a violation; blocked ones still are', async () => {
      const { run } = make({ limit: 1, skipSuccessfulRequests: true, ban: { threshold: 2, duration: '1h' } })
      expect(await run([200, 200, 401, 401, 401, 200])).toEqual([true, true, true, false, false, false])
    })
  })

  describe('errors', () => {
    it('a store that fails to refund is logged, never thrown', async () => {
      const { logger, warns } = recordingLogger()
      const inner = memoryStore()
      const store: HitLimitStore = {
        supportsCost: true,
        hit: (k, w, l, c = 1) => { if (c < 0) throw new Error('refund down'); return inner.hit(k, w, l, c) },
        peek: (k) => inner.peek!(k),
        reset: (k) => inner.reset(k)
      }
      const { request } = make({ limit: 5, skipFailedRequests: true, logger }, store)
      await request(500)
      expect(warns.map(([m]) => m)).toContain('hitlimit: refund failed')
      const asyncStore: HitLimitStore = {
        supportsCost: true,
        hit: async (k, w, l, c = 1) => { if (c < 0) throw new Error('refund down'); return inner.hit(k, w, l, c) },
        reset: (k) => inner.reset(k)
      }
      const b = make({ limit: 5, skipFailedRequests: true, logger }, asyncStore)
      warns.length = 0
      await b.request(500)
      expect(warns.map(([m]) => m)).toContain('hitlimit: refund failed')
    })

    it('an isFailure that throws is logged and refunds nothing', async () => {
      const { logger, warns } = recordingLogger()
      const { config, store } = make({ limit: 5, skipFailedRequests: true, logger, isFailure: () => { throw new Error('bad') } })
      const result = await checkLimit(config, {})
      await settle(config, receiptOf(result)!, 500)
      expect(warns.map(([m]) => m)).toContain('hitlimit: isFailure threw')
      expect((store.peek!('k') as StoreResult).count).toBe(1)
    })
  })
}
