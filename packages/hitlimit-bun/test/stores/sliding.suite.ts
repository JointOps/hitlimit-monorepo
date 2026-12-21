// Shared, table-driven tests for the native sliding window store capability, hitSliding(),
// and for banExpiresAt(). The test framework is passed in so the Node (vitest) and Bun
// (bun:test) packages run this exact file.
import type { HitLimitStore, SlidingResult } from '@joint-ops/hitlimit-types'
import type { TestApi } from './cost-peek.suite.js'

export interface SlidingCase {
  name: string
  /** Connect to the service. Throw (or time out) when it is not available: the tests then return early. */
  setup?: () => Promise<void> | void
  teardown?: () => Promise<void> | void
  /** A fresh store with its own key space. */
  create: () => HitLimitStore
  /** Remove what `create` made (tables, collections). The store has been shut down already. */
  destroy?: (store: HitLimitStore) => Promise<void> | void
  /** ms of slack for times measured across a network round trip (default 50) */
  tolerance?: number
}

// Window boundaries are at multiples of the window length since the epoch, so a window of
// about 115 days is never crossed during a test.
const LONG = 10_000_000_000
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

let keySeq = 0
const freshKey = () => `sw-${Date.now().toString(36)}-${(keySeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

// Sleeps until `offset` ms into the next window of `windowMs` (on this process's clock,
// which the local services share).
const untilNextWindow = (windowMs: number, offset: number) =>
  sleep((Math.floor(Date.now() / windowMs) + 1) * windowMs + offset - Date.now())

function lifecycle(t: TestApi, c: SlidingCase): { ready: () => boolean; store: () => HitLimitStore } {
  let available = false
  let store: HitLimitStore
  t.beforeAll(async () => {
    try {
      await withTimeout(c.setup?.(), 3000)
      store = c.create()
      await withTimeout(store.hit(freshKey(), 1000, 1), 3000)
      available = true
    } catch {
      available = false
    }
  }, 10_000)
  t.afterAll(async () => {
    if (store) {
      try { await store.shutdown?.() } catch { /* unreachable service */ }
      if (available) await c.destroy?.(store)
    }
    await c.teardown?.()
  }, 10_000)
  return { ready: () => available, store: () => store }
}

export function describeSliding(t: TestApi, c: SlidingCase): void {
  const { describe, it, expect } = t

  describe(`${c.name}: sliding window (hitSliding)`, () => {
    const life = lifecycle(t, c)
    const tolerance = c.tolerance ?? 50
    // Copy the result, so a store that reuses its result object cannot change it later.
    const slide = async (key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> =>
      ({ ...(await life.store().hitSliding!(key, windowMs, limit, cost, window)) })

    it('advertises the capability', () => {
      if (!life.ready()) return
      expect(typeof life.store().hitSliding).toBe('function')
    })

    it('counts up to the limit, then denies without counting', async () => {
      if (!life.ready()) return
      const key = freshKey()
      for (let i = 1; i <= 5; i++) {
        const r = await slide(key, LONG, 5, 1)
        expect(r).toMatchObject({ allowed: true, current: i, previous: 0 })
      }
      const denied = await slide(key, LONG, 5, 1)
      expect(denied).toMatchObject({ allowed: false, current: 5, previous: 0 })
      expect((await slide(key, LONG, 5, 0)).current).toBe(5)
    })

    it('reports the window index and the time since it started', async () => {
      if (!life.ready()) return
      const windowMs = 60_000
      const before = Date.now()
      const r = await slide(freshKey(), windowMs, 5, 1)
      const after = Date.now()
      expect(Number.isInteger(r.window)).toBe(true)
      expect(Number.isInteger(r.elapsedMs)).toBe(true)
      expect(r.elapsedMs).toBeGreaterThanOrEqual(0)
      expect(r.elapsedMs).toBeLessThan(windowMs)
      // window * windowMs + elapsedMs is the store's clock: close to this process's
      const storeNow = r.window * windowMs + r.elapsedMs
      expect(storeNow).toBeGreaterThanOrEqual(before - tolerance)
      expect(storeNow).toBeLessThanOrEqual(after + tolerance)
    })

    it('a cost counts that much, and one that does not fit counts nothing', async () => {
      if (!life.ready()) return
      const key = freshKey()
      expect(await slide(key, LONG, 5, 3)).toMatchObject({ allowed: true, current: 3 })
      expect(await slide(key, LONG, 5, 3)).toMatchObject({ allowed: false, current: 3 })
      expect(await slide(key, LONG, 5, 2)).toMatchObject({ allowed: true, current: 5 })
      expect(await slide(key, LONG, 5, 1)).toMatchObject({ allowed: false, current: 5 })
      // larger than the limit: never fits, never counts
      expect(await slide(freshKey(), LONG, 5, 6)).toMatchObject({ allowed: false, current: 0, previous: 0 })
    })

    it('cost 0 reads without counting, on unknown and known keys', async () => {
      if (!life.ready()) return
      const key = freshKey()
      expect(await slide(key, LONG, 2, 0)).toMatchObject({ allowed: true, current: 0, previous: 0 })
      expect(await slide(key, LONG, 2, 0)).toMatchObject({ allowed: true, current: 0, previous: 0 })
      await slide(key, LONG, 2, 2)
      expect(await slide(key, LONG, 2, 0)).toMatchObject({ allowed: true, current: 2 })
      expect(await slide(key, LONG, 2, 0)).toMatchObject({ allowed: true, current: 2 })
    })

    it('50 concurrent requests on a limit of 20: exactly 20 allowed', async () => {
      if (!life.ready()) return
      const key = freshKey()
      const results = await Promise.all(Array.from({ length: 50 }, () => life.store().hitSliding!(key, LONG, 20, 1)))
      expect(results.filter(r => r.allowed).length).toBe(20)
      expect((await slide(key, LONG, 20, 0)).current).toBe(20)
    }, 15_000)

    // Many concurrent requests on a window of a few ms, so plenty of them straddle a
    // boundary: a request must never move the stored window backwards (and so wipe the
    // counts of a window another request already rolled over to). Every response that
    // reports window w was counted in w, so the counts reported for w are exactly 1..n.
    it('concurrent requests across window boundaries lose no counts', async () => {
      if (!life.ready()) return
      const key = freshKey()
      const windowMs = 20
      const seen = new Map<number, number[]>()
      for (let round = 0; round < 30; round++) {
        const results = await Promise.all(Array.from({ length: 32 }, () => life.store().hitSliding!(key, windowMs, 1_000_000, 1)))
        for (const r of results) {
          expect(r.allowed).toBe(true)
          const counts = seen.get(r.window) ?? []
          counts.push(r.current)
          seen.set(r.window, counts)
        }
      }
      const lost: string[] = []
      for (const [w, counts] of seen) {
        counts.sort((a, b) => a - b)
        if (counts.some((c, i) => c !== i + 1)) lost.push(`window ${w}: ${counts.length} requests, counts ${counts.join(',')}`)
      }
      expect(lost).toEqual([])
    }, 30_000)

    it('a refund gives back to the current window, never below 0', async () => {
      if (!life.ready()) return
      const key = freshKey()
      const counted = await slide(key, LONG, 10, 3)
      expect((await slide(key, LONG, 10, -1, counted.window)).current).toBe(2)
      // without a window: the current one
      expect((await slide(key, LONG, 10, -1)).current).toBe(1)
      expect((await slide(key, LONG, 10, -5, counted.window)).current).toBe(0)
      expect((await slide(key, LONG, 10, 0)).current).toBe(0)
      // a refund on an unknown key creates nothing
      expect(await slide(freshKey(), LONG, 10, -1)).toMatchObject({ allowed: true, current: 0, previous: 0 })
    })

    it('rolls over: the current count becomes the previous one, then both expire', async () => {
      if (!life.ready()) return
      const windowMs = 400
      let key = freshKey()
      let first!: SlidingResult
      // Four hits must land in one window; on a slow machine they can straddle two, so try again
      for (let attempt = 0; attempt < 5; attempt++) {
        key = freshKey()
        await untilNextWindow(windowMs, 30)
        for (let i = 0; i < 4; i++) first = await slide(key, windowMs, 10, 1)
        if (first.current === 4) break
      }
      expect(first).toMatchObject({ allowed: true, current: 4, previous: 0 })
      await untilNextWindow(windowMs, 200)
      const next = await slide(key, windowMs, 10, 0)
      expect(next).toMatchObject({ current: 0, previous: 4, window: first.window + 1 })
      // the previous window weighs about half now: 4 * 0.5 + 9 = 11 does not fit
      const big = await slide(key, windowMs, 10, 9)
      expect(big.allowed).toBe(Math.floor(4 * (1 - big.elapsedMs / windowMs) + 9) <= 10)
      expect(big.current).toBe(big.allowed ? 9 : 0)
      if (!big.allowed) {
        expect(await slide(key, windowMs, 10, 5)).toMatchObject({ allowed: true, current: 5, previous: 4 })
      }
      await sleep(2 * windowMs + 50)
      expect(await slide(key, windowMs, 10, 0)).toMatchObject({ allowed: true, current: 0, previous: 0 })
    }, 10_000)

    it('a refund after a rollover goes to the window that was counted', async () => {
      if (!life.ready()) return
      // wide enough that the four calls after the rollover stay inside one window on a busy machine
      const windowMs = 1500
      const key = freshKey()
      await untilNextWindow(windowMs, 30)
      const counted = await slide(key, windowMs, 10, 3)
      await untilNextWindow(windowMs, 100)
      await slide(key, windowMs, 10, 2)
      // the first request's window is now the previous one
      const refunded = await slide(key, windowMs, 10, -1, counted.window)
      expect(refunded).toMatchObject({ current: 2, previous: 2 })
      // a window older than the previous one is gone: nothing changes
      expect(await slide(key, windowMs, 10, -1, counted.window - 1)).toMatchObject({ current: 2, previous: 2 })
      expect(await slide(key, windowMs, 10, 0)).toMatchObject({ current: 2, previous: 2 })
    }, 10_000)

    it('a different window length starts afresh', async () => {
      if (!life.ready()) return
      const key = freshKey()
      await slide(key, LONG, 10, 4)
      expect(await slide(key, LONG / 2, 10, 0)).toMatchObject({ current: 0, previous: 0 })
    })

    it('is kept apart from the fixed-window counter, and reset clears both', async () => {
      if (!life.ready()) return
      const store = life.store()
      const key = freshKey()
      expect((await store.hit(key, 60_000, 100)).count).toBe(1)
      expect((await slide(key, LONG, 100, 1)).current).toBe(1)
      expect((await store.hit(key, 60_000, 100)).count).toBe(2)
      expect((await slide(key, LONG, 100, 1)).current).toBe(2)
      await store.reset(key)
      expect(await slide(key, LONG, 100, 0)).toMatchObject({ current: 0, previous: 0 })
      expect((await store.hit(key, 60_000, 100)).count).toBe(1)
    })
  })
}

export function describeBanExpiry(t: TestApi, c: SlidingCase): void {
  const { describe, it, expect } = t

  describe(`${c.name}: banExpiresAt`, () => {
    const life = lifecycle(t, c)
    const tolerance = c.tolerance ?? 50

    it('advertises the capability', () => {
      if (!life.ready()) return
      expect(typeof life.store().banExpiresAt).toBe('function')
    })

    it('is null for a key that is not banned', async () => {
      if (!life.ready()) return
      expect(await life.store().banExpiresAt!(freshKey())).toBeNull()
    })

    it('is when a ban() ends', async () => {
      if (!life.ready()) return
      const key = freshKey()
      const before = Date.now()
      await life.store().ban!(key, 60_000)
      const after = Date.now()
      const ends = await life.store().banExpiresAt!(key)
      expect(ends).not.toBeNull()
      expect(ends!).toBeGreaterThanOrEqual(before + 60_000 - tolerance)
      expect(ends!).toBeLessThanOrEqual(after + 60_000 + tolerance)
      // it does not move: asking again later gives the same time
      await sleep(30)
      expect(Math.abs((await life.store().banExpiresAt!(key))! - ends!)).toBeLessThanOrEqual(tolerance)
    })

    it('matches the expiry hitWithBan reports', async () => {
      if (!life.ready()) return
      const store = life.store()
      const key = freshKey()
      await store.hitWithBan!(key, 60_000, 0, 1, 30_000)
      const banned = await store.hitWithBan!(key, 60_000, 0, 1, 30_000)
      expect(banned.banned).toBe(true)
      expect(Math.abs((await store.banExpiresAt!(key))! - banned.banExpiresAt)).toBeLessThanOrEqual(tolerance)
    })

    it('is null once the ban has ended, and after reset', async () => {
      if (!life.ready()) return
      const store = life.store()
      const key = freshKey()
      await store.ban!(key, 150)
      expect(await store.banExpiresAt!(key)).not.toBeNull()
      await sleep(250)
      expect(await store.banExpiresAt!(key)).toBeNull()
      const other = freshKey()
      await store.ban!(other, 60_000)
      await store.reset(other)
      expect(await store.banExpiresAt!(other)).toBeNull()
    })
  })
}
