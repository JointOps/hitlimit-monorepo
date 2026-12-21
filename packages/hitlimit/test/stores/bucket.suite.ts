// Shared, table-driven tests for the token bucket store capability: hitBucket().
// The test framework is passed in so the Node (vitest) and Bun (bun:test) packages
// run this exact file.
import type { BucketResult, HitLimitStore } from '@joint-ops/hitlimit-types'

export interface TestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void, timeout?: number) => void
  expect: any
  beforeAll: (fn: () => Promise<void> | void, timeout?: number) => void
  afterAll: (fn: () => Promise<void> | void, timeout?: number) => void
}

export interface BucketCase {
  name: string
  /** Connect to the service. Throw (or time out) when it is not available: the tests then return early. */
  setup?: () => Promise<void> | void
  teardown?: () => Promise<void> | void
  /** A fresh store with its own key space. */
  create: () => HitLimitStore
  /** Remove what `create` made (tables, collections). The store has been shut down already. */
  destroy?: (store: HitLimitStore) => Promise<void> | void
  /**
   * When the stored bucket state for `key` expires (ms since epoch), or null when there is
   * none. Reads the store's own storage, so the tests can check that idle buckets go away.
   */
  bucketExpiresAt: (store: HitLimitStore, key: string) => Promise<number | null> | number | null
  /** The store deletes expired buckets within about 100 ms (Redis TTL, a short cleanup interval). */
  expiresActively?: boolean
}

// No state, or state that has already expired (SQL rows wait for the cleanup timer).
// A few ms of slack: network stores stamp expiry with the server's clock.
const gone = (expiresAt: number | null) => expiresAt === null || expiresAt <= Date.now() + 5
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
// Slow enough that refill during a test is far below one token.
const SLOW = 1 / 600_000

let keySeq = 0
const freshKey = () => `tb-${Date.now().toString(36)}-${(keySeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

export function describeTokenBucket(t: TestApi, c: BucketCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(`${c.name}: token bucket`, () => {
    let available = false
    let store: HitLimitStore

    beforeAll(async () => {
      try {
        await withTimeout(c.setup?.(), 3000)
        store = c.create()
        // One real round trip, so a missing service is detected here and not in every test.
        await withTimeout(store.hit(freshKey(), 1000, 1), 3000)
        available = true
      } catch {
        available = false
      }
    }, 10_000)

    afterAll(async () => {
      if (store) {
        try { await store.shutdown?.() } catch { /* unreachable service */ }
        if (available) await c.destroy?.(store)
      }
      await c.teardown?.()
    }, 10_000)

    // Copy the result, so a store that reuses its result object cannot change it later.
    const take = async (key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> =>
      ({ ...(await store.hitBucket!(key, capacity, refillPerMs, cost)) })

    it('advertises the capability', () => {
      if (!available) return
      expect(typeof store.hitBucket).toBe('function')
    })

    it('starts full', async () => {
      if (!available) return
      const key = freshKey()
      expect(await take(key, 10, SLOW, 0)).toEqual({ allowed: true, tokens: 10, retryAfterMs: 0 })
      const first = await take(key, 10, SLOW, 1)
      expect(first.allowed).toBe(true)
      expect(first.retryAfterMs).toBe(0)
      expect(first.tokens).toBeGreaterThanOrEqual(9)
      expect(first.tokens).toBeLessThan(9.01)
    })

    it('capacity requests pass at once, the next fails with the time to one token', async () => {
      if (!available) return
      const key = freshKey()
      const refillPerMs = 1 / 1000 // one token per second
      const start = Date.now()
      for (let i = 0; i < 5; i++) {
        const r = await take(key, 5, refillPerMs, 1)
        expect(r.allowed).toBe(true)
        expect(r.retryAfterMs).toBe(0)
      }
      const denied = await take(key, 5, refillPerMs, 1)
      const elapsed = Date.now() - start
      expect(denied.allowed).toBe(false)
      expect(denied.tokens).toBeLessThan(1)
      expect(denied.tokens).toBeGreaterThanOrEqual(0)
      expect(Number.isInteger(denied.retryAfterMs)).toBe(true)
      expect(denied.retryAfterMs).toBeLessThanOrEqual(1000)
      expect(denied.retryAfterMs).toBeGreaterThanOrEqual(1000 - elapsed - 5)
    })

    it('a denied request takes nothing', async () => {
      if (!available) return
      const key = freshKey()
      expect((await take(key, 10, SLOW, 7)).allowed).toBe(true)
      const denied = await take(key, 10, SLOW, 5)
      expect(denied.allowed).toBe(false)
      expect(denied.tokens).toBeGreaterThanOrEqual(3)
      expect(denied.tokens).toBeLessThan(3.01)
      // (5 - 3) tokens at SLOW rate, give or take the refill since the first call
      expect(denied.retryAfterMs).toBeLessThanOrEqual(2 / SLOW)
      expect(denied.retryAfterMs).toBeGreaterThan(2 / SLOW - 5000)
      for (let i = 0; i < 3; i++) await take(key, 10, SLOW, 5)
      const rest = await take(key, 10, SLOW, 3)
      expect(rest.allowed).toBe(true)
      expect(rest.tokens).toBeLessThan(0.01)
    })

    it('refills continuously', async () => {
      if (!available) return
      const key = freshKey()
      const refillPerMs = 1 / 20 // one token every 20 ms, full from empty in 200 ms
      // The store emptied the bucket some time between these two readings, so the refill is
      // bounded from the first: a slow response to the emptying call must not fail the test.
      const sentAt = Date.now()
      expect((await take(key, 10, refillPerMs, 10)).allowed).toBe(true)
      const emptiedAt = Date.now()
      expect((await take(key, 10, refillPerMs, 10)).allowed).toBe(false)
      await sleep(110)
      const read = await take(key, 10, refillPerMs, 0)
      const waited = Date.now() - sentAt
      expect(read.allowed).toBe(true)
      // Fractional tokens are kept: about 5.5 here, never rounded to a whole token.
      expect(read.tokens).toBeGreaterThanOrEqual(5)
      expect(read.tokens).toBeLessThanOrEqual(Math.min(10, (waited + 10) * refillPerMs))
      expect((await take(key, 10, refillPerMs, 5)).allowed).toBe(true)
      const after = await take(key, 10, refillPerMs, 5)
      if (Date.now() - emptiedAt < 190) expect(after.allowed).toBe(false)
    })

    it('never holds more than capacity, however long it was idle', async () => {
      if (!available) return
      const key = freshKey()
      const refillPerMs = 1 / 10 // full from empty in 30 ms
      expect((await take(key, 3, refillPerMs, 3)).allowed).toBe(true)
      await sleep(150)
      expect(await take(key, 3, refillPerMs, 0)).toEqual({ allowed: true, tokens: 3, retryAfterMs: 0 })
      // 3 at once pass, a 4th in the same instant does not (at most 0.4 token refilled meanwhile on a slow run)
      const r = await take(key, 3, refillPerMs, 3)
      expect(r.allowed).toBe(true)
      expect((await take(key, 3, refillPerMs, 4)).allowed).toBe(false)
    })

    it('cost 0 reads without taking anything and creates nothing', async () => {
      if (!available) return
      const key = freshKey()
      expect(await take(key, 4, SLOW, 0)).toEqual({ allowed: true, tokens: 4, retryAfterMs: 0 })
      expect(await c.bucketExpiresAt(store, key)).toBeNull()
      await take(key, 4, SLOW, 3)
      const read = await take(key, 4, SLOW, 0)
      expect(read.allowed).toBe(true)
      expect(read.tokens).toBeGreaterThanOrEqual(1)
      expect(read.tokens).toBeLessThan(1.01)
      expect((await take(key, 4, SLOW, 0)).tokens).toBeLessThan(1.01)
      expect((await take(key, 4, SLOW, 1)).allowed).toBe(true)
      expect((await take(key, 4, SLOW, 1)).allowed).toBe(false)
    })

    it('a cost larger than capacity is always denied, takes nothing, and retries after a full refill', async () => {
      if (!available) return
      const key = freshKey()
      const refillPerMs = 1 / 1000
      const r = await take(key, 5, refillPerMs, 6)
      expect(r).toEqual({ allowed: false, tokens: 5, retryAfterMs: 5000 })
      expect(Number.isFinite(r.retryAfterMs)).toBe(true)
      expect(await take(key, 5, refillPerMs, 0)).toEqual({ allowed: true, tokens: 5, retryAfterMs: 0 })
      await take(key, 5, refillPerMs, 2)
      const again = await take(key, 5, refillPerMs, 100)
      expect(again.allowed).toBe(false)
      expect(again.retryAfterMs).toBe(5000)
      // 3 left after taking 2, plus what refilled since (one token a second; a slow machine can take a while)
      expect(again.tokens).toBeGreaterThanOrEqual(3)
      expect(again.tokens).toBeLessThan(4)
    })

    it('a negative cost puts tokens back, never above capacity', async () => {
      if (!available) return
      const key = freshKey()
      await take(key, 10, SLOW, 8)
      const refund = await take(key, 10, SLOW, -3)
      expect(refund.allowed).toBe(true)
      expect(refund.retryAfterMs).toBe(0)
      expect(refund.tokens).toBeGreaterThanOrEqual(5)
      expect(refund.tokens).toBeLessThan(5.01)
      const over = await take(key, 10, SLOW, -50)
      expect(over).toEqual({ allowed: true, tokens: 10, retryAfterMs: 0 })
      expect(await take(key, 10, SLOW, -1)).toEqual({ allowed: true, tokens: 10, retryAfterMs: 0 })
    })

    it('concurrent requests never over-admit', async () => {
      if (!available) return
      const key = freshKey()
      const results = await Promise.all(Array.from({ length: 50 }, () => take(key, 20, SLOW, 1)))
      expect(results.filter(r => r.allowed).length).toBe(20)
      for (const r of results.filter(r => !r.allowed)) expect(r.retryAfterMs).toBeGreaterThan(0)
      // Mixed costs on a fresh bucket: the admitted costs never add up to more than capacity.
      const key2 = freshKey()
      const costs = Array.from({ length: 40 }, (_, i) => 1 + (i % 3))
      const mixed = await Promise.all(costs.map(cost => take(key2, 30, SLOW, cost)))
      const admitted = mixed.reduce((sum, r, i) => sum + (r.allowed ? costs[i] : 0), 0)
      expect(admitted).toBeLessThanOrEqual(30)
      expect(admitted).toBeGreaterThanOrEqual(28)
      const left = await take(key2, 30, SLOW, 0)
      expect(left.tokens).toBeGreaterThanOrEqual(30 - admitted)
      expect(left.tokens).toBeLessThan(30 - admitted + 0.01)
    }, 15_000)

    it('keeps bucket state apart from the fixed-window counter for the same key', async () => {
      if (!available) return
      const key = freshKey()
      expect((await store.hit(key, 60_000, 100, 5)).count).toBe(5)
      const b = await take(key, 10, SLOW, 3)
      expect(b.allowed).toBe(true)
      expect(b.tokens).toBeLessThan(7.01)
      expect(b.tokens).toBeGreaterThanOrEqual(7)
      expect((await store.hit(key, 60_000, 100)).count).toBe(6)
      expect((await take(key, 10, SLOW, 0)).tokens).toBeLessThan(7.01)
    })

    it('reset empties the bucket state: the next call sees a full bucket', async () => {
      if (!available) return
      const key = freshKey()
      await take(key, 10, SLOW, 9)
      await store.reset(key)
      expect(await c.bucketExpiresAt(store, key)).toBeNull()
      expect(await take(key, 10, SLOW, 0)).toEqual({ allowed: true, tokens: 10, retryAfterMs: 0 })
    })

    it('an idle bucket expires once it would be full again', async () => {
      if (!available) return
      const key = freshKey()
      const refillPerMs = 1 / 40 // full from empty in 80 ms
      const before = Date.now()
      await take(key, 2, refillPerMs, 2)
      const after = Date.now()
      const expiresAt = await c.bucketExpiresAt(store, key)
      expect(expiresAt).not.toBeNull()
      expect(expiresAt!).toBeGreaterThanOrEqual(before + 80 - 15)
      expect(expiresAt!).toBeLessThanOrEqual(after + 80 + 15)
      await sleep(250)
      let later = await c.bucketExpiresAt(store, key)
      if (c.expiresActively) {
        // The store's cleanup runs on a timer; give a slow machine a few more ticks.
        for (let i = 0; i < 20 && later !== null; i++) {
          await sleep(100)
          later = await c.bucketExpiresAt(store, key)
        }
        expect(later).toBeNull()
      } else expect(gone(later)).toBe(true)
      // A refill that tops the bucket up leaves no state behind either.
      const key2 = freshKey()
      await take(key2, 10, SLOW, 1)
      expect(await c.bucketExpiresAt(store, key2)).not.toBeNull()
      await take(key2, 10, SLOW, -1)
      expect(gone(await c.bucketExpiresAt(store, key2))).toBe(true)
    })
  })
}
