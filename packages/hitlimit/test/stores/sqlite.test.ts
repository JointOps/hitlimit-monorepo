import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { sqliteStore } from '../../src/stores/sqlite.js'
import type { HitLimitStore, HitWithBanResult } from '@joint-ops/hitlimit-types'

describe('SqliteStore', () => {
  let store: HitLimitStore

  beforeEach(() => {
    store = sqliteStore()
  })

  afterEach(() => {
    store.shutdown?.()
  })

  it('increments count on hit', () => {
    const result1 = store.hit('key1', 60000, 100)
    expect(result1.count).toBe(1)

    const result2 = store.hit('key1', 60000, 100)
    expect(result2.count).toBe(2)
  })

  it('resets count after window expires', async () => {
    const result1 = store.hit('key1', 100, 100)
    expect(result1.count).toBe(1)

    await new Promise(resolve => setTimeout(resolve, 150))

    const result2 = store.hit('key1', 100, 100)
    expect(result2.count).toBe(1)
  })

  it('handles multiple keys independently', () => {
    store.hit('key1', 60000, 100)
    store.hit('key1', 60000, 100)
    store.hit('key2', 60000, 100)

    expect(store.hit('key1', 60000, 100).count).toBe(3)
    expect(store.hit('key2', 60000, 100).count).toBe(2)
  })

  it('resets specific key', () => {
    store.hit('key1', 60000, 100)
    store.hit('key1', 60000, 100)
    store.reset('key1')

    expect(store.hit('key1', 60000, 100).count).toBe(1)
  })

  it('returns correct resetAt', () => {
    const before = Date.now()
    const result = store.hit('key1', 60000, 100)
    const after = Date.now()

    expect(result.resetAt).toBeGreaterThanOrEqual(before + 60000)
    expect(result.resetAt).toBeLessThanOrEqual(after + 60000)
  })

  it('maintains resetAt on subsequent hits', () => {
    const result1 = store.hit('key1', 60000, 100)
    const result2 = store.hit('key1', 60000, 100)

    expect(result1.resetAt).toBe(result2.resetAt)
  })

  it('persists data across multiple operations', () => {
    for (let i = 0; i < 100; i++) {
      store.hit('key1', 60000, 100)
    }

    expect(store.hit('key1', 60000, 100).count).toBe(101)
  })

  describe('ban methods', () => {
    it('isBanned returns false by default', () => {
      expect(store.isBanned!('key1')).toBe(false)
    })

    it('ban + isBanned works', () => {
      store.ban!('key1', 60000)
      expect(store.isBanned!('key1')).toBe(true)
    })

    it('ban expires', async () => {
      store.ban!('key1', 100)
      expect(store.isBanned!('key1')).toBe(true)

      await new Promise(resolve => setTimeout(resolve, 150))

      expect(store.isBanned!('key1')).toBe(false)
    })

    it('reset clears ban', () => {
      store.ban!('key1', 60000)
      store.reset('key1')
      expect(store.isBanned!('key1')).toBe(false)
    })
  })

  describe('violation methods', () => {
    it('recordViolation increments count', () => {
      expect(store.recordViolation!('key1', 60000)).toBe(1)
      expect(store.recordViolation!('key1', 60000)).toBe(2)
      expect(store.recordViolation!('key1', 60000)).toBe(3)
    })

    it('violation window resets after expiry', async () => {
      store.recordViolation!('key1', 100)
      store.recordViolation!('key1', 100)

      await new Promise(resolve => setTimeout(resolve, 150))

      expect(store.recordViolation!('key1', 100)).toBe(1)
    })

    it('reset clears violations', () => {
      store.recordViolation!('key1', 60000)
      store.recordViolation!('key1', 60000)
      store.reset('key1')
      expect(store.recordViolation!('key1', 60000)).toBe(1)
    })
  })

  describe('hitWithBan', () => {
    it('is synchronous', () => {
      const r = store.hitWithBan!('k1', 60000, 10, 3, 60000)
      expect(r).not.toBeInstanceOf(Promise)
    })

    it('counts hits atomically', () => {
      const r1 = store.hitWithBan!('k1', 60000, 10, 3, 60000) as HitWithBanResult
      expect(r1.count).toBe(1)
      expect(r1.banned).toBe(false)
      expect(r1.violations).toBe(0)

      const r2 = store.hitWithBan!('k1', 60000, 10, 3, 60000) as HitWithBanResult
      expect(r2.count).toBe(2)
      expect(r2.banned).toBe(false)
    })

    it('tracks violations when over limit', () => {
      for (let i = 0; i < 5; i++) store.hitWithBan!('k1', 60000, 5, 3, 60000)

      const r = store.hitWithBan!('k1', 60000, 5, 3, 60000) as HitWithBanResult
      expect(r.count).toBe(6)
      expect(r.violations).toBe(1)
      expect(r.banned).toBe(false)
    })

    it('bans after reaching threshold', () => {
      store.hitWithBan!('k1', 60000, 2, 3, 60000)
      store.hitWithBan!('k1', 60000, 2, 3, 60000)

      store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 1
      store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 2
      const before = Date.now()
      const r = store.hitWithBan!('k1', 60000, 2, 3, 60000) as HitWithBanResult // violation 3 → banned

      expect(r.violations).toBe(3)
      expect(r.banned).toBe(true)
      expect(r.banExpiresAt).toBeGreaterThanOrEqual(before + 60000)
      expect(store.isBanned!('k1')).toBe(true)
    })

    it('returns banned status for already-banned keys with the original expiry', () => {
      store.hitWithBan!('k1', 60000, 1, 1, 60000)
      const banning = store.hitWithBan!('k1', 60000, 1, 1, 60000) as HitWithBanResult
      const banExpiresAt = banning.banExpiresAt

      const r = store.hitWithBan!('k1', 60000, 1, 1, 60000) as HitWithBanResult
      expect(r.count).toBe(0) // count=0 signals "already banned"
      expect(r.banned).toBe(true)
      expect(r.violations).toBe(0)
      expect(r.banExpiresAt).toBe(banExpiresAt)
      expect(r.resetAt).toBe(banExpiresAt)
    })

    it('does not count hits while banned', async () => {
      store.hitWithBan!('k1', 60000, 1, 2, 100) // count 1
      store.hitWithBan!('k1', 60000, 1, 2, 100) // count 2, violation 1
      store.hitWithBan!('k1', 60000, 1, 2, 100) // count 3, violation 2 → banned for 100ms
      for (let i = 0; i < 5; i++) {
        expect((store.hitWithBan!('k1', 60000, 1, 2, 100) as HitWithBanResult).count).toBe(0)
      }

      await new Promise(resolve => setTimeout(resolve, 150))

      const r = store.hitWithBan!('k1', 60000, 1, 2, 100) as HitWithBanResult
      expect(r.count).toBe(4) // the five banned requests were not counted
      expect(r.banned).toBe(false)
    })

    it('independent keys do not share ban state', () => {
      store.hitWithBan!('k1', 60000, 1, 1, 60000)
      store.hitWithBan!('k1', 60000, 1, 1, 60000)

      const r = store.hitWithBan!('k2', 60000, 1, 1, 60000) as HitWithBanResult
      expect(r.count).toBe(1)
      expect(r.banned).toBe(false)
    })

    it('returns correct resetAt', () => {
      const before = Date.now()
      const r = store.hitWithBan!('k1', 10000, 10, 3, 60000) as HitWithBanResult
      const after = Date.now()

      expect(r.resetAt).toBeGreaterThanOrEqual(before + 10000)
      expect(r.resetAt).toBeLessThanOrEqual(after + 10000)
    })

    it('shares counters with hit()', () => {
      store.hit('k1', 60000, 10)
      const r = store.hitWithBan!('k1', 60000, 10, 3, 60000) as HitWithBanResult
      expect(r.count).toBe(2)
    })
  })
})
