import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

export interface StoreCapabilities {
  /** `hit()` honours its 4th `cost` argument, including 0 and negative values. */
  cost?: boolean
  /** The store has `peek(key)`. */
  peek?: boolean
  /** The store has `hitBucket(key, capacity, refillPerMs, cost)` (token bucket). */
  bucket?: boolean
}

/**
 * Check at start-up that `store` can do what `feature` needs, so a custom store written
 * for 1.x fails loudly with a `ConfigError` instead of miscounting at request time.
 * Every built-in store has every capability.
 */
export function requireCapabilities(store: HitLimitStore, needs: StoreCapabilities, feature: string): void {
  const what: string[] = []
  const method: string[] = []
  if (needs.cost && store.supportsCost !== true) {
    what.push('the cost argument on hit()')
    method.push('`supportsCost: true` (with a hit() that adds its 4th argument, `cost`, which can be 0 or negative)')
  }
  if (needs.peek && typeof store.peek !== 'function') {
    what.push('reading a key without consuming it')
    method.push('a peek(key) method (returns { count, resetAt } or null)')
  }
  if (needs.bucket && typeof store.hitBucket !== 'function') {
    what.push('token buckets')
    method.push('a hitBucket(key, capacity, refillPerMs, cost) method (returns { allowed, tokens, retryAfterMs })')
  }
  if (what.length === 0) return
  throw new ConfigError(
    `${feature} needs a store that supports ${what.join(' and ')}. Built-in stores do; add ${method.join(' and ')} to your custom store.`
  )
}
