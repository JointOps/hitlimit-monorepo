import { describe, it, expect } from 'vitest'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { requireCapabilities } from '../../src/core/capabilities.js'
import { memoryStore } from '../../src/stores/memory.js'
import { sqliteStore } from '../../src/stores/sqlite.js'

// A store written for 1.x: no peek, no supportsCost, ignores a 4th hit() argument.
function legacyStore(): HitLimitStore {
  const counts = new Map<string, number>()
  return {
    hit(key: string) {
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      return { count, resetAt: Date.now() + 1000 }
    },
    reset(key: string) { counts.delete(key) }
  }
}

function catchError(fn: () => void): Error {
  try {
    fn()
  } catch (err) {
    return err as Error
  }
  throw new Error('expected a throw')
}

describe('requireCapabilities', () => {
  it('accepts every built-in store for every capability', () => {
    for (const store of [memoryStore(), sqliteStore()]) {
      expect(() => requireCapabilities(store, { cost: true, peek: true, bucket: true }, 'cost')).not.toThrow()
      store.shutdown?.()
    }
  })

  it('does nothing when nothing is needed', () => {
    expect(() => requireCapabilities(legacyStore(), {}, 'anything')).not.toThrow()
  })

  it('throws ConfigError naming the feature when the store has no supportsCost', () => {
    const err = catchError(() => requireCapabilities(legacyStore(), { cost: true }, 'cost'))
    expect(err).toBeInstanceOf(ConfigError)
    expect(err.message).toContain('cost needs a store that supports')
    expect(err.message).toContain('supportsCost')
    expect(err.message).toContain('Built-in stores do')
    expect(err.message).not.toContain('peek')
  })

  it('throws ConfigError naming the feature when the store has no peek', () => {
    const err = catchError(() => requireCapabilities(legacyStore(), { peek: true }, "algorithm: 'sliding-window'"))
    expect(err).toBeInstanceOf(ConfigError)
    expect(err.message).toContain("algorithm: 'sliding-window' needs a store that supports")
    expect(err.message).toContain('peek(key)')
    expect(err.message).not.toContain('supportsCost')
  })

  it('names both missing capabilities at once', () => {
    const err = catchError(() => requireCapabilities(legacyStore(), { cost: true, peek: true }, 'limits'))
    expect(err).toBeInstanceOf(ConfigError)
    expect(err.message).toContain('supportsCost')
    expect(err.message).toContain('peek(key)')
  })

  it('only names what is missing', () => {
    const store = { ...legacyStore(), supportsCost: true }
    const err = catchError(() => requireCapabilities(store, { cost: true, peek: true }, 'skipFailedRequests'))
    expect(err.message).toContain('peek(key)')
    expect(err.message).not.toContain('supportsCost')
  })

  it('treats supportsCost: false and a non-function peek as missing', () => {
    const store = { ...legacyStore(), supportsCost: false, peek: 'nope' } as unknown as HitLimitStore
    expect(() => requireCapabilities(store, { cost: true }, 'cost')).toThrow(ConfigError)
    expect(() => requireCapabilities(store, { peek: true }, 'peek')).toThrow(ConfigError)
  })

  it('throws ConfigError naming the feature when the store has no hitBucket', () => {
    const err = catchError(() => requireCapabilities(legacyStore(), { bucket: true }, "algorithm: 'token-bucket'"))
    expect(err).toBeInstanceOf(ConfigError)
    expect(err.message).toContain("algorithm: 'token-bucket' needs a store that supports token buckets")
    expect(err.message).toContain('hitBucket(key, capacity, refillPerMs, cost)')
    expect(err.message).toContain('Built-in stores do')
    expect(err.message).not.toContain('supportsCost')
    expect(err.message).not.toContain('peek(key)')
  })

  it('treats a non-function hitBucket as missing and names it with the others', () => {
    const store = { ...legacyStore(), hitBucket: true } as unknown as HitLimitStore
    expect(() => requireCapabilities(store, { bucket: true }, 'bucket')).toThrow(ConfigError)
    const err = catchError(() => requireCapabilities(legacyStore(), { peek: true, bucket: true }, 'x'))
    expect(err.message).toContain('peek(key)')
    expect(err.message).toContain('hitBucket(')
  })

  it('accepts a custom store with hitBucket', () => {
    const store: HitLimitStore = { ...legacyStore(), hitBucket: () => ({ allowed: true, tokens: 1, retryAfterMs: 0 }) }
    expect(() => requireCapabilities(store, { bucket: true }, "algorithm: 'token-bucket'")).not.toThrow()
  })

  it('accepts a custom store that declares both', () => {
    const store: HitLimitStore = { ...legacyStore(), supportsCost: true, peek: () => null }
    expect(() => requireCapabilities(store, { cost: true, peek: true }, 'cost')).not.toThrow()
  })
})
