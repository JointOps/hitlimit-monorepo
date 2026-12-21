import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

export interface MemoryStoreOptions {
  /**
   * Most keys the store keeps at once (counted separately for hits, bans, violations, token buckets and sliding windows).
   * When a new key arrives and the store is full, the oldest key is dropped to make room,
   * so a flood of distinct keys cannot grow memory without limit.
   * Default `100_000`. `Infinity` turns the cap off.
   */
  maxKeys?: number
}

const DEFAULT_MAX_KEYS = 100_000

// Map iterates in insertion order, so the first key is the oldest one inserted.
function evictOldest(map: Map<string, unknown>): void {
  map.delete(map.keys().next().value as string)
}

interface Entry {
  count: number
  resetAt: number
}

interface BanEntry {
  expiresAt: number
}

interface ViolationEntry {
  count: number
  resetAt: number
}

interface BucketEntry {
  /** Tokens at `updatedAt`, unrounded. */
  tokens: number
  updatedAt: number
  /** When the bucket is full again; the sweep drops it then (a missing bucket is a full one). */
  fullAt: number
}

interface SlidingEntry {
  /** Index of the current window, floor(now / windowMs) */
  window: number
  windowMs: number
  current: number
  previous: number
}

class MemoryStore implements HitLimitStore {
  isSync = true as const
  supportsCost = true as const
  private readonly hits: Map<string, Entry> = new Map()
  private readonly bans: Map<string, BanEntry> = new Map()
  private readonly violations: Map<string, ViolationEntry> = new Map()
  private readonly buckets: Map<string, BucketEntry> = new Map()
  private readonly slides: Map<string, SlidingEntry> = new Map()
  private readonly _result: StoreResult = { count: 0, resetAt: 0 }
  private sweepInterval: ReturnType<typeof setInterval> | undefined
  private readonly maxKeys: number

  constructor(options: MemoryStoreOptions = {}) {
    const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS
    if (typeof maxKeys !== 'number' || !(maxKeys > 0)) {
      throw new ConfigError('memoryStore: maxKeys must be a positive number or Infinity')
    }
    this.maxKeys = maxKeys

    try {
      this.startSweep()
    } catch {
      // Some runtimes (Cloudflare Workers) refuse timers outside a request.
      // Start the sweep on the first hit instead, then get out of the way.
      this.hit = (key, windowMs, limit, cost) => {
        delete (this as { hit?: unknown }).hit
        try { this.startSweep() } catch { /* no sweep: entries are still replaced when they expire */ }
        return this.hit(key, windowMs, limit, cost)
      }
    }
  }

  private startSweep(): void {
    this.sweepInterval = setInterval(() => {
      const now = Date.now()
      for (const [key, entry] of this.hits) {
        if (now >= entry.resetAt) this.hits.delete(key)
      }
      for (const [key, ban] of this.bans) {
        if (now >= ban.expiresAt) this.bans.delete(key)
      }
      for (const [key, violation] of this.violations) {
        if (now >= violation.resetAt) this.violations.delete(key)
      }
      for (const [key, bucket] of this.buckets) {
        if (now >= bucket.fullAt) this.buckets.delete(key)
      }
      for (const [key, slide] of this.slides) {
        // Both counted windows are over once two windows have passed
        if (now >= (slide.window + 2) * slide.windowMs) this.slides.delete(key)
      }
    }, 10_000)
    if (typeof this.sweepInterval.unref === 'function') {
      this.sweepInterval.unref()
    }
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): StoreResult {
    // The default cost of 1 stays on the fast path below; anything else branches off here.
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    const entry = this.hits.get(key)

    if (entry !== undefined) {
      const now = Date.now()
      if (now >= entry.resetAt) {
        entry.count = 1
        entry.resetAt = now + windowMs
      } else {
        entry.count++
      }
      this._result.count = entry.count
      this._result.resetAt = entry.resetAt
      return this._result
    }

    const now = Date.now()
    const resetAt = now + windowMs
    if (this.hits.size >= this.maxKeys) evictOldest(this.hits)
    this.hits.set(key, { count: 1, resetAt })
    this._result.count = 1
    this._result.resetAt = resetAt
    return this._result
  }

  private hitCost(key: string, windowMs: number, cost: number): StoreResult {
    const now = Date.now()
    const entry = this.hits.get(key)
    const result = this._result

    if (entry !== undefined && now < entry.resetAt) {
      // Live window: add the cost (0 reads, negative refunds), never below 0.
      const count = entry.count + cost
      entry.count = count > 0 ? count : 0
      result.count = entry.count
      result.resetAt = entry.resetAt
      return result
    }

    const resetAt = now + windowMs
    if (cost > 0) {
      // Unknown or expired: start a new window counting `cost`.
      if (entry !== undefined) {
        entry.count = cost
        entry.resetAt = resetAt
      } else {
        if (this.hits.size >= this.maxKeys) evictOldest(this.hits)
        this.hits.set(key, { count: cost, resetAt })
      }
      result.count = cost
    } else {
      // Nothing to read or refund: report an empty window and create nothing.
      result.count = 0
    }
    result.resetAt = resetAt
    return result
  }

  peek(key: string): StoreResult | null {
    const entry = this.hits.get(key)
    if (entry === undefined || Date.now() >= entry.resetAt) return null
    return { count: entry.count, resetAt: entry.resetAt }
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): BucketResult {
    const now = Date.now()
    const entry = this.buckets.get(key)
    let tokens = capacity
    if (entry !== undefined) {
      tokens = entry.tokens + (now - entry.updatedAt) * refillPerMs
      if (tokens > capacity) tokens = capacity
    }

    if (tokens < cost) {
      // Denied: nothing is taken (a cost above capacity never fits; it waits a full refill).
      const retryAfterMs = cost > capacity
        ? Math.ceil(capacity / refillPerMs)
        : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
      return { allowed: false, tokens, retryAfterMs }
    }
    if (cost === 0) return { allowed: true, tokens, retryAfterMs: 0 }

    tokens -= cost
    if (tokens >= capacity) {
      // Full again (a refund): a missing bucket reads as full, so keep nothing.
      if (entry !== undefined) this.buckets.delete(key)
      return { allowed: true, tokens: capacity, retryAfterMs: 0 }
    }
    const fullAt = now + Math.ceil((capacity - tokens) / refillPerMs)
    if (entry !== undefined) {
      entry.tokens = tokens
      entry.updatedAt = now
      entry.fullAt = fullAt
    } else {
      if (this.buckets.size >= this.maxKeys) evictOldest(this.buckets)
      this.buckets.set(key, { tokens, updatedAt: now, fullAt })
    }
    return { allowed: true, tokens, retryAfterMs: 0 }
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): SlidingResult {
    const now = Date.now()
    const w = Math.floor(now / windowMs)
    const elapsedMs = now - w * windowMs
    let entry = this.slides.get(key)
    let current = 0
    let previous = 0
    if (entry !== undefined && entry.windowMs === windowMs) {
      if (entry.window === w) {
        current = entry.current
        previous = entry.previous
      } else if (entry.window === w - 1) {
        previous = entry.current
      }
    }

    if (cost < 0) {
      // A refund goes to the window the request was counted in, if it is still one of the two
      if (entry !== undefined && entry.windowMs === windowMs) {
        const target = window ?? w
        if (target === entry.window) {
          const count = entry.current + cost
          entry.current = count > 0 ? count : 0
        } else if (target === entry.window - 1) {
          const count = entry.previous + cost
          entry.previous = count > 0 ? count : 0
        }
        if (entry.window === w) {
          current = entry.current
          previous = entry.previous
        } else if (entry.window === w - 1) {
          previous = entry.current
        }
      }
      return { allowed: true, current, previous, window: w, elapsedMs }
    }

    const allowed = Math.floor(previous * (1 - elapsedMs / windowMs) + (current + cost)) <= limit
    if (!allowed || cost === 0) return { allowed, current, previous, window: w, elapsedMs }

    current += cost
    if (entry !== undefined) {
      entry.window = w
      entry.windowMs = windowMs
      entry.current = current
      entry.previous = previous
    } else {
      if (this.slides.size >= this.maxKeys) evictOldest(this.slides)
      entry = { window: w, windowMs, current, previous }
      this.slides.set(key, entry)
    }
    return { allowed, current, previous, window: w, elapsedMs }
  }

  banExpiresAt(key: string): number | null {
    const ban = this.bans.get(key)
    if (ban === undefined) return null
    if (Date.now() >= ban.expiresAt) {
      this.bans.delete(key)
      return null
    }
    return ban.expiresAt
  }

  isBanned(key: string): boolean {
    const ban = this.bans.get(key)
    if (!ban) return false
    if (Date.now() >= ban.expiresAt) {
      this.bans.delete(key)
      return false
    }
    return true
  }

  ban(key: string, durationMs: number): void {
    const expiresAt = Date.now() + durationMs
    const ban = this.bans.get(key)
    if (ban !== undefined) {
      ban.expiresAt = expiresAt
      return
    }
    if (this.bans.size >= this.maxKeys) evictOldest(this.bans)
    this.bans.set(key, { expiresAt })
  }

  recordViolation(key: string, windowMs: number): number {
    const entry = this.violations.get(key)
    if (entry && Date.now() < entry.resetAt) {
      entry.count++
      return entry.count
    }

    const resetAt = Date.now() + windowMs
    if (entry !== undefined) {
      entry.count = 1
      entry.resetAt = resetAt
      return 1
    }
    if (this.violations.size >= this.maxKeys) evictOldest(this.violations)
    this.violations.set(key, { count: 1, resetAt })
    return 1
  }

  // Same result as the Redis script: an already-banned key gets `count: 0` and the
  // ban's real expiry, and neither the hit nor a violation is counted.
  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): HitWithBanResult {
    const ban = this.bans.get(key)
    if (ban !== undefined) {
      if (Date.now() < ban.expiresAt) {
        return { count: 0, resetAt: ban.expiresAt, banned: true, violations: 0, banExpiresAt: ban.expiresAt }
      }
      this.bans.delete(key)
    }

    const result = this.hit(key, windowMs, limit)
    const count = result.count
    const resetAt = result.resetAt
    if (count <= limit) {
      return { count, resetAt, banned: false, violations: 0, banExpiresAt: 0 }
    }

    const violations = this.recordViolation(key, banDurationMs)
    if (violations >= banThreshold) {
      this.ban(key, banDurationMs)
      return { count, resetAt, banned: true, violations, banExpiresAt: this.bans.get(key)!.expiresAt }
    }
    return { count, resetAt, banned: false, violations, banExpiresAt: 0 }
  }

  reset(key: string): void {
    this.hits.delete(key)
    this.bans.delete(key)
    this.violations.delete(key)
    this.buckets.delete(key)
    this.slides.delete(key)
  }

  shutdown(): void {
    clearInterval(this.sweepInterval)
    this.hits.clear()
    this.bans.clear()
    this.violations.clear()
    this.buckets.clear()
    this.slides.clear()
  }
}

export function memoryStore(options?: MemoryStoreOptions): HitLimitStore {
  return new MemoryStore(options)
}
