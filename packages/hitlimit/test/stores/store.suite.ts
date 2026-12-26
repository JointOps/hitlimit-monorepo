// Shared tests for the basic store contract: hit, reset, bans, violations, hitWithBan and
// atomicity under concurrency. The test framework is passed in so the Node (vitest) and
// Bun (bun:test) packages run this exact file. Used by stores added in 2.0 (Upstash,
// Durable Objects); the older stores keep their own per-store tests.
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import type { TestApi } from './cost-peek.suite.js'

export interface StoreCase {
  name: string
  /** Connect to the service. Throw (or time out) when it is not available: the tests then return early. */
  setup?: () => Promise<void> | void
  teardown?: () => Promise<void> | void
  /** A fresh store with its own key space. */
  create: () => HitLimitStore
}

const WINDOW = 60_000
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

let keySeq = 0
const freshKey = () => `st-${Date.now().toString(36)}-${(keySeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

export function describeStore(t: TestApi, c: StoreCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(`${c.name}: store contract`, () => {
    let available = false
    let store: HitLimitStore

    beforeAll(async () => {
      try {
        await withTimeout(c.setup?.(), 3000)
        store = c.create()
        await withTimeout(store.hit(freshKey(), 1000, 1), 3000)
        available = true
      } catch {
        available = false
      }
    }, 10_000)

    afterAll(async () => {
      if (store) {
        try { await store.shutdown?.() } catch { /* unreachable service */ }
      }
      await c.teardown?.()
    }, 10_000)

    it('counts hits per key', async () => {
      if (!available) return
      const a = freshKey()
      const b = freshKey()
      expect((await store.hit(a, WINDOW, 100)).count).toBe(1)
      expect((await store.hit(a, WINDOW, 100)).count).toBe(2)
      expect((await store.hit(b, WINDOW, 100)).count).toBe(1)
      expect((await store.hit(a, WINDOW, 100)).count).toBe(3)
    })

    it('returns resetAt one window from the first hit and keeps it', async () => {
      if (!available) return
      const key = freshKey()
      const before = Date.now()
      const first = await store.hit(key, WINDOW, 100)
      const after = Date.now()
      expect(first.resetAt).toBeGreaterThanOrEqual(before + WINDOW - 50)
      expect(first.resetAt).toBeLessThanOrEqual(after + WINDOW + 50)
      const second = await store.hit(key, WINDOW, 100)
      expect(Math.abs(second.resetAt - first.resetAt)).toBeLessThanOrEqual(100)
    })

    it('starts a new window after the old one expires', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, 150, 100)
      await store.hit(key, 150, 100)
      await sleep(250)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(1)
    })

    it('reset clears the count', async () => {
      if (!available) return
      const key = freshKey()
      await store.hit(key, WINDOW, 100)
      await store.hit(key, WINDOW, 100)
      await store.reset(key)
      expect((await store.hit(key, WINDOW, 100)).count).toBe(1)
    })

    it('concurrent hits get distinct, consecutive counts', async () => {
      if (!available) return
      const key = freshKey()
      const results = await Promise.all(Array.from({ length: 25 }, () => store.hit(key, WINDOW, 1000)))
      const counts = results.map(r => r.count).sort((x, y) => x - y)
      expect(counts).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
    }, 15_000)

    describe('bans', () => {
      it('isBanned is false for an unknown key', async () => {
        if (!available) return
        expect(await store.isBanned!(freshKey())).toBe(false)
      })

      it('ban + isBanned round trip, and the ban expires', async () => {
        if (!available) return
        const key = freshKey()
        await store.ban!(key, 200)
        expect(await store.isBanned!(key)).toBe(true)
        await sleep(300)
        expect(await store.isBanned!(key)).toBe(false)
      })

      it('recordViolation counts within its window', async () => {
        if (!available) return
        const key = freshKey()
        // a window wide enough that two calls to a networked store on a busy machine stay inside it
        expect(await store.recordViolation!(key, 1500)).toBe(1)
        expect(await store.recordViolation!(key, 1500)).toBe(2)
        await sleep(1700)
        expect(await store.recordViolation!(key, 1500)).toBe(1)
      })

      it('reset clears hits, ban and violations', async () => {
        if (!available) return
        const key = freshKey()
        await store.hit(key, WINDOW, 10)
        await store.ban!(key, WINDOW)
        await store.recordViolation!(key, WINDOW)
        await store.reset(key)
        expect((await store.hit(key, WINDOW, 10)).count).toBe(1)
        expect(await store.isBanned!(key)).toBe(false)
        expect(await store.recordViolation!(key, WINDOW)).toBe(1)
      })
    })

    describe('hitWithBan', () => {
      it('counts like hit while under the limit', async () => {
        if (!available) return
        const key = freshKey()
        const r1 = await store.hitWithBan!(key, WINDOW, 10, 3, WINDOW)
        expect(r1).toMatchObject({ count: 1, banned: false, violations: 0, banExpiresAt: 0 })
        const r2 = await store.hitWithBan!(key, WINDOW, 10, 3, WINDOW)
        expect(r2.count).toBe(2)
        expect(Math.abs(r2.resetAt - r1.resetAt)).toBeLessThanOrEqual(100)
      })

      it('records a violation for every hit over the limit and bans at the threshold', async () => {
        if (!available) return
        const key = freshKey()
        await store.hitWithBan!(key, WINDOW, 2, 3, WINDOW)
        await store.hitWithBan!(key, WINDOW, 2, 3, WINDOW)
        const v1 = await store.hitWithBan!(key, WINDOW, 2, 3, WINDOW)
        expect(v1).toMatchObject({ count: 3, violations: 1, banned: false })
        const v2 = await store.hitWithBan!(key, WINDOW, 2, 3, WINDOW)
        expect(v2).toMatchObject({ count: 4, violations: 2, banned: false })
        const before = Date.now()
        const v3 = await store.hitWithBan!(key, WINDOW, 2, 3, WINDOW)
        expect(v3).toMatchObject({ count: 5, violations: 3, banned: true })
        expect(v3.banExpiresAt).toBeGreaterThanOrEqual(before + WINDOW - 50)
        expect(await store.isBanned!(key)).toBe(true)
      })

      it('reports an existing ban with count 0 and the ban expiry, without counting', async () => {
        if (!available) return
        const key = freshKey()
        await store.hitWithBan!(key, WINDOW, 1, 1, 30_000)
        const banned = await store.hitWithBan!(key, WINDOW, 1, 1, 30_000)
        expect(banned.banned).toBe(true)
        const again = await store.hitWithBan!(key, WINDOW, 1, 1, 30_000)
        expect(again).toMatchObject({ count: 0, banned: true, violations: 0 })
        expect(Math.abs(again.banExpiresAt - banned.banExpiresAt)).toBeLessThanOrEqual(100)
        expect(again.resetAt).toBe(again.banExpiresAt)
      })

      it('honours a ban set with ban()', async () => {
        if (!available) return
        const key = freshKey()
        await store.ban!(key, 30_000)
        const r = await store.hitWithBan!(key, WINDOW, 10, 3, WINDOW)
        expect(r).toMatchObject({ count: 0, banned: true })
        expect(r.banExpiresAt).toBeGreaterThan(Date.now() + 20_000)
      })

      it('keeps ban state per key', async () => {
        if (!available) return
        const a = freshKey()
        const b = freshKey()
        await store.hitWithBan!(a, WINDOW, 1, 1, WINDOW)
        await store.hitWithBan!(a, WINDOW, 1, 1, WINDOW)
        expect(await store.hitWithBan!(b, WINDOW, 1, 1, WINDOW)).toMatchObject({ count: 1, banned: false })
      })

      it('the ban ends after its duration', async () => {
        if (!available) return
        const key = freshKey()
        // The window is long enough that a slow first call cannot expire it
        // before the second one lands; the sleep outlasts both window and ban.
        await store.hitWithBan!(key, 1000, 1, 1, 300)
        expect((await store.hitWithBan!(key, 1000, 1, 1, 300)).banned).toBe(true)
        await sleep(1100)
        expect(await store.hitWithBan!(key, WINDOW, 1, 1, 200)).toMatchObject({ count: 1, banned: false })
      })

      it('concurrent hitWithBan gives exact counts and violations', async () => {
        if (!available) return
        const key = freshKey()
        const results = await Promise.all(Array.from({ length: 10 }, () => store.hitWithBan!(key, WINDOW, 1, 100, WINDOW)))
        expect(results.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1))
        expect(results.map(r => r.violations).sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
      }, 15_000)
    })
  })
}
