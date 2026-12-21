import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitStore, HitWithBanResult } from '@joint-ops/hitlimit-types'

describe('MemoryStore', () => {
  let store: HitLimitStore

  beforeEach(() => {
    store = memoryStore()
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

  it('can be shutdown', () => {
    store.hit('key1', 60000, 100)
    store.shutdown?.()

    const result = store.hit('key1', 60000, 100)
    expect(result.count).toBe(1)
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

  describe('zero-allocation result reuse', () => {
    it('returns same object reference from consecutive hits', () => {
      const result1 = store.hit('key1', 60000, 100)
      const result2 = store.hit('key1', 60000, 100)
      expect(result1).toBe(result2)
    })

    it('result values are correct when consumed immediately', () => {
      const r1 = store.hit('key1', 60000, 100)
      const count1 = r1.count
      expect(count1).toBe(1)

      store.hit('key1', 60000, 100)
      expect(r1.count).toBe(2)

      const r2 = store.hit('key2', 60000, 100)
      expect(r2.count).toBe(1)
      expect(r1.count).toBe(1) // r1 === r2, now shows key2's data
    })

    it('subsequent hit overwrites previous result reference', () => {
      const result = store.hit('key1', 60000, 100)
      expect(result.count).toBe(1)

      store.hit('key2', 60000, 100)
      // result now points to key2's data
      expect(result.count).toBe(1)

      store.hit('key1', 60000, 100)
      // result now points to key1's updated data
      expect(result.count).toBe(2)
    })
  })

  describe('sweep timer and inline expiry', () => {
    it('handles expired entry on access before sweep runs', async () => {
      store.hit('key1', 50, 100)
      expect(store.hit('key1', 50, 100).count).toBe(2)

      await new Promise(resolve => setTimeout(resolve, 100))

      // Entry expired between sweeps — inline check resets it
      expect(store.hit('key1', 50, 100).count).toBe(1)
    })

    it('expired entry gets fresh resetAt', async () => {
      store.hit('key1', 50, 100)

      await new Promise(resolve => setTimeout(resolve, 100))

      const before = Date.now()
      const result = store.hit('key1', 60000, 100)
      expect(result.count).toBe(1)
      expect(result.resetAt).toBeGreaterThanOrEqual(before + 60000)
    })
  })

  describe('memory bounded', () => {
    it('100K unique keys do not leak after expiry and re-access', async () => {
      const window = 50
      for (let i = 0; i < 100_000; i++) {
        store.hit(`ip-${i}`, window, 100)
      }

      await new Promise(resolve => setTimeout(resolve, 100))

      // Re-access a subset — they should all reset to count 1
      for (let i = 0; i < 100; i++) {
        expect(store.hit(`ip-${i}`, window, 100).count).toBe(1)
      }
    })
  })

  describe('maxKeys', () => {
    const sizes = (s: HitLimitStore) => {
      const m = s as unknown as { hits: Map<string, unknown>; bans: Map<string, unknown>; violations: Map<string, unknown> }
      return [m.hits.size, m.bans.size, m.violations.size]
    }

    it('evicts the oldest key when a new key arrives at the cap', () => {
      const s = memoryStore({ maxKeys: 3 })
      try {
        for (const k of ['a', 'b', 'c', 'd']) {
          s.hit(k, 60000, 100)
          for (const n of sizes(s)) expect(n).toBeLessThanOrEqual(3)
        }
        expect(s.hit('d', 60000, 100).count).toBe(2)
        expect(s.hit('a', 60000, 100).count).toBe(1) // evicted, starts over
        for (const n of sizes(s)) expect(n).toBeLessThanOrEqual(3)
      } finally {
        s.shutdown?.()
      }
    })

    it('caps bans and violations the same way', () => {
      const s = memoryStore({ maxKeys: 3 })
      try {
        for (const k of ['a', 'b', 'c', 'd']) {
          s.ban!(k, 60000)
          s.recordViolation!(k, 60000)
          s.hitWithBan!(`hwb-${k}`, 60000, 0, 1, 60000)
          for (const n of sizes(s)) expect(n).toBeLessThanOrEqual(3)
        }
        expect(s.isBanned!('a')).toBe(false)
        expect(s.isBanned!('d')).toBe(true)
        expect(s.recordViolation!('d', 60000)).toBe(2)
      } finally {
        s.shutdown?.()
      }
    })

    it('hitting an existing key never evicts anything', () => {
      const s = memoryStore({ maxKeys: 3 })
      try {
        s.hit('a', 60000, 100)
        s.hit('b', 60000, 100)
        s.hit('c', 60000, 100)
        for (let i = 0; i < 10; i++) s.hit('c', 60000, 100)
        expect(sizes(s)[0]).toBe(3)
        expect(s.hit('a', 60000, 100).count).toBe(2)
      } finally {
        s.shutdown?.()
      }
    })

    it('stays bounded under a flood of new keys and keeps the newest half', () => {
      const s = memoryStore({ maxKeys: 1000 })
      try {
        for (let i = 0; i < 1000; i++) s.hit(`old-${i}`, 60000, 100)
        for (let i = 500; i < 1000; i++) s.hit(`old-${i}`, 60000, 100) // active, newest half
        for (let i = 0; i < 100_000; i++) {
          s.hit(`flood-${i}`, 60000, 100)
          s.recordViolation!(`flood-${i}`, 60000)
          s.ban!(`flood-${i}`, 60000)
        }
        for (const n of sizes(s)) expect(n).toBe(1000)

        const t = memoryStore({ maxKeys: 1000 })
        try {
          for (let i = 0; i < 1000; i++) t.hit(`old-${i}`, 60000, 100)
          for (let i = 0; i < 499; i++) t.hit(`flood-${i}`, 60000, 100)
          for (let i = 500; i < 1000; i++) expect(t.hit(`old-${i}`, 60000, 100).count).toBe(2)
        } finally {
          t.shutdown?.()
        }
      } finally {
        s.shutdown?.()
      }
    })

    it('holds 100_000 keys by default', () => {
      for (let i = 0; i <= 100_000; i++) store.hit(`ip-${i}`, 60000, 100)
      expect(sizes(store)[0]).toBe(100_000)
      expect(store.hit('ip-100000', 60000, 100).count).toBe(2)
      expect(store.hit('ip-0', 60000, 100).count).toBe(1)
    })

    it('Infinity disables the cap', () => {
      const s = memoryStore({ maxKeys: Infinity })
      try {
        for (let i = 0; i <= 100_000; i++) s.hit(`ip-${i}`, 60000, 100)
        expect(sizes(s)[0]).toBe(100_001)
      } finally {
        s.shutdown?.()
      }
    })

    it.each([0, -1, NaN, '10' as unknown as number])('rejects maxKeys %p', (maxKeys) => {
      expect(() => memoryStore({ maxKeys })).toThrow(ConfigError)
      expect(() => memoryStore({ maxKeys })).toThrow('memoryStore: maxKeys must be a positive number or Infinity')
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

describe('MemoryStore without timers at construction (Cloudflare Workers)', () => {
  it('passes the cost through the first hit, which starts the sweep', () => {
    const original = globalThis.setInterval
    globalThis.setInterval = (() => { throw new Error('timers not allowed here') }) as unknown as typeof setInterval
    let store: HitLimitStore
    try {
      store = memoryStore()
    } finally {
      globalThis.setInterval = original
    }
    expect(store.hit('k', 60000, 10, 3).count).toBe(3)
    expect(store.hit('k', 60000, 10, 2).count).toBe(5)
    store.shutdown?.()
  })
})
