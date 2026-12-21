// Shared, table-driven tests for the store capabilities added in 2.0:
// the `cost` argument on hit() and peek(). The test framework is passed in so the
// Node (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

export interface TestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void, timeout?: number) => void
  expect: any
  beforeAll: (fn: () => Promise<void> | void, timeout?: number) => void
  afterAll: (fn: () => Promise<void> | void, timeout?: number) => void
}

export interface CostPeekCase {
  name: string
  /** Connect to the service. Throw (or time out) when it is not available: the tests then return early. */
  setup?: () => Promise<void> | void
  teardown?: () => Promise<void> | void
  /** A fresh store with its own key space. */
  create: () => HitLimitStore
  /** Remove what `create` made (tables, collections). The store has been shut down already. */
  destroy?: (store: HitLimitStore) => Promise<void> | void
  /**
   * How far `resetAt` from peek() may be from the one hit() returned. Stores that keep
   * the reset time (memory, SQL, MongoDB) return it exactly; Redis-family stores keep a
   * TTL and compute `Date.now() + ttl`, so it moves by a few ms.
   */
  resetAtTolerance?: number
}

const WINDOW = 60_000
const SHORT_WINDOW = 120
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

let keySeq = 0
const freshKey = () => `cp-${Date.now().toString(36)}-${(keySeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

export function describeCostAndPeek(t: TestApi, c: CostPeekCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t
  const tolerance = c.resetAtTolerance ?? 0

  describe(`${c.name}: cost argument and peek`, () => {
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

    const peek = (key: string) => store.peek!(key) as Promise<StoreResult | null> | StoreResult | null

    it('advertises the capabilities', () => {
      if (!available) return
      expect(store.supportsCost).toBe(true)
      expect(typeof store.peek).toBe('function')
    })

    it('hit with cost adds the cost', async () => {
      if (!available) return
      const key = freshKey()
      expect((await store.hit(key, WINDOW, 100, 3)).count).toBe(3)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(4)
      expect((await store.hit(key, WINDOW, 100, 1)).count).toBe(5)
      expect((await store.hit(key, WINDOW, 100, 10)).count).toBe(15)
    })

    it('hit with cost keeps the window', async () => {
      if (!available) return
      const key = freshKey()
      const first = { ...(await store.hit(key, WINDOW, 100)) }
      const second = await store.hit(key, WINDOW, 100, 5)
      expect(second.count).toBe(6)
      expect(Math.abs(second.resetAt - first.resetAt)).toBeLessThanOrEqual(tolerance + 5)
    })

    it('hit with cost 0 returns the current count without changing it', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100, 5)
      const last = { ...(await store.hit(key, WINDOW, 100)) }
      const zero = await store.hit(key, WINDOW, 100, 0)
      expect(zero.count).toBe(6)
      expect(Math.abs(zero.resetAt - last.resetAt)).toBeLessThanOrEqual(tolerance)
      expect((await store.hit(key, WINDOW, 100, 0)).count).toBe(6)
      expect((await peek(key))!.count).toBe(6)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(7)
    })

    it('hit with cost 0 on an unknown key returns count 0 and starts nothing', async () => {
      if (!available) return
      const key = freshKey()
      const before = Date.now()
      const zero = await store.hit(key, WINDOW, 100, 0)
      const after = Date.now()
      expect(zero.count).toBe(0)
      expect(zero.resetAt).toBeGreaterThanOrEqual(before + WINDOW)
      expect(zero.resetAt).toBeLessThanOrEqual(after + WINDOW + tolerance)
      expect(await peek(key)).toBeNull()
      expect((await store.hit(key, WINDOW, 100)).count).toBe(1)
    })

    it('negative cost subtracts', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100, 5)
      expect((await store.hit(key, WINDOW, 100, -2)).count).toBe(3)
      expect((await peek(key))!.count).toBe(3)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(4)
    })

    it('negative cost never goes below 0 and keeps the window', async () => {
      if (!available) return
      const key = freshKey()
      const first = { ...(await store.hit(key, WINDOW, 100, 2)) }
      const refunded = await store.hit(key, WINDOW, 100, -5)
      expect(refunded.count).toBe(0)
      expect(Math.abs(refunded.resetAt - first.resetAt)).toBeLessThanOrEqual(tolerance + 5)
      const peeked = await peek(key)
      expect(peeked).not.toBeNull()
      expect(peeked!.count).toBe(0)
      expect((await store.hit(key, WINDOW, 100, -1)).count).toBe(0)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(1)
    })

    it('negative cost on an unknown key returns count 0 and creates nothing', async () => {
      if (!available) return
      const key = freshKey()
      const result = await store.hit(key, WINDOW, 100, -3)
      expect(result.count).toBe(0)
      expect(await peek(key)).toBeNull()
      expect((await store.hit(key, WINDOW, 100)).count).toBe(1)
    })

    it('peek returns the count and resetAt of the last hit', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100)
      const last = { ...(await store.hit(key, WINDOW, 100, 2)) }
      const peeked = await peek(key)
      expect(peeked).not.toBeNull()
      expect(peeked!.count).toBe(last.count)
      expect(Math.abs(peeked!.resetAt - last.resetAt)).toBeLessThanOrEqual(tolerance)
    })

    it('peek does not consume', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100)
      await peek(key)
      await peek(key)
      expect((await peek(key))!.count).toBe(1)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(2)
    })

    it('peek returns its own object (later hits do not change it)', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100)
      const peeked = await peek(key)
      await store.hit(key, WINDOW, 100)
      expect(peeked!.count).toBe(1)
    })

    it('peek returns null for an unknown key and does not create a window', async () => {
      if (!available) return
      const key = freshKey()
      expect(await peek(key)).toBeNull()
      expect(await peek(key)).toBeNull()
      const before = Date.now()
      const first = await store.hit(key, WINDOW, 100)
      expect(first.count).toBe(1)
      expect(first.resetAt).toBeGreaterThanOrEqual(before + WINDOW - tolerance)
    })

    it('peek returns null after reset', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100, 4)
      await store.reset(key)
      expect(await peek(key)).toBeNull()
    })

    it('expired windows: peek is null, cost 0 and negative cost start nothing, positive cost starts a new window', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, SHORT_WINDOW, 100, 7)
      await sleep(SHORT_WINDOW + 80)
      expect(await peek(key)).toBeNull()
      const zero = await store.hit(key, WINDOW, 100, 0)
      expect(zero.count).toBe(0)
      expect(await peek(key)).toBeNull()
      expect((await store.hit(key, WINDOW, 100, -2)).count).toBe(0)
      expect(await peek(key)).toBeNull()
      const before = Date.now()
      const fresh = await store.hit(key, WINDOW, 100, 3)
      expect(fresh.count).toBe(3)
      expect(fresh.resetAt).toBeGreaterThanOrEqual(before + WINDOW - tolerance)
      expect((await peek(key))!.count).toBe(3)
    })

    it('expired window with the default cost still restarts at 1', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, SHORT_WINDOW, 100, 5)
      await sleep(SHORT_WINDOW + 80)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(1)
    })

    it('concurrent hits with mixed costs give exact counts', async () => {
      if (!available) return
      const key = freshKey()
      // Increments only: every hit sees a different running total, and the last one is the sum.
      const up: number[] = []
      for (let i = 0; i < 10; i++) up.push(3, 1, 2)
      // Read each count as soon as it is returned: sync stores (memory) reuse one result object.
      const counts = await Promise.all(up.map(cost => {
        const r = store.hit(key, WINDOW, 1000, cost)
        return r instanceof Promise ? r.then(x => x.count) : r.count
      }))
      expect(new Set(counts).size).toBe(counts.length)
      expect(Math.max(...counts)).toBe(60)
      // Mixed with refunds, from a base far enough above 0 that clamping never applies.
      await store.hit(key, WINDOW, 1000, 40)
      const costs: number[] = []
      for (let i = 0; i < 10; i++) costs.push(3, -1, 1, -2, 2)
      await Promise.all(costs.map(cost => store.hit(key, WINDOW, 1000, cost)))
      const total = 100 + costs.reduce((a, b) => a + b, 0)
      expect((await peek(key))!.count).toBe(total)
      expect((await store.hit(key, WINDOW, 1000, 0)).count).toBe(total)
    }, 15_000)
  })
}
