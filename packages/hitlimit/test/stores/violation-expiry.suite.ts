// Shared tests for recordViolation on the Redis-protocol stores (Redis family, Redis
// Cluster, Upstash): the count and its expiry are set in one atomic script, so a failure
// between two round trips can never leave a violations counter that never expires. The
// test framework is passed in so the Node (vitest) and Bun (bun:test) packages run this
// exact file.
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import type { TestApi } from './cost-peek.suite.js'

export interface ViolationExpiryCase {
  name: string
  /** Connect to the service. Throw (or time out) when it is not available: the tests then return early. */
  setup?: () => Promise<void> | void
  teardown?: () => Promise<void> | void
  /** A fresh store with its own key space. */
  create: () => HitLimitStore
  /** The violations key the store uses for `key`. */
  violationsKey: (key: string) => string
  /** Direct access to the server, past the store. */
  raw: {
    /** SET without an expiry */
    set: (redisKey: string, value: string) => Promise<void>
    pttl: (redisKey: string) => Promise<number>
    del: (redisKey: string) => Promise<void>
  }
  /** Requests (round trips) the store has sent to the server so far. */
  calls: () => number
}

let keySeq = 0
const freshKey = () => `ve-${Date.now().toString(36)}-${(keySeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

export function describeViolationExpiry(t: TestApi, c: ViolationExpiryCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(`${c.name}: recordViolation expiry`, () => {
    let available = false
    let store: HitLimitStore
    const used: string[] = []
    const key = () => { const k = freshKey(); used.push(k); return k }

    beforeAll(async () => {
      try {
        await withTimeout(c.setup?.(), 3000)
        store = c.create()
        // also caches the script on the server, so later calls are one round trip each
        await withTimeout(store.recordViolation!(key(), 1000), 3000)
        available = true
      } catch {
        available = false
      }
    }, 10_000)

    afterAll(async () => {
      if (store) {
        if (available) for (const k of used) await c.raw.del(c.violationsKey(k)).catch(() => {})
        try { await store.shutdown?.() } catch { /* unreachable service */ }
      }
      await c.teardown?.()
    }, 10_000)

    it('counts and sets the expiry in one round trip', async () => {
      if (!available) return
      const k = key()
      const before = c.calls()
      expect(await store.recordViolation!(k, 60_000)).toBe(1)
      expect(c.calls() - before).toBe(1)
      const ttl = await c.raw.pttl(c.violationsKey(k))
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(60_000)
      // a later violation keeps the window's expiry
      expect(await store.recordViolation!(k, 60_000)).toBe(2)
      expect(await c.raw.pttl(c.violationsKey(k))).toBeLessThanOrEqual(ttl)
    })

    it('a counter left without an expiry gets one on the next violation', async () => {
      if (!available) return
      const k = key()
      await c.raw.set(c.violationsKey(k), '4')
      expect(await c.raw.pttl(c.violationsKey(k))).toBe(-1)
      expect(await store.recordViolation!(k, 60_000)).toBe(5)
      const ttl = await c.raw.pttl(c.violationsKey(k))
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(60_000)
    })
  })
}
