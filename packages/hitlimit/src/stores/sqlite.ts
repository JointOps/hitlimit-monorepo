import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import Database from 'better-sqlite3'

export interface SqliteStoreOptions {
  path?: string
}

class SqliteStore implements HitLimitStore {
  isSync = true as const
  supportsCost = true as const
  private db: Database.Database
  private hitStmt: Database.Statement
  private getStmt: Database.Statement
  private hitCostStmt: Database.Statement
  private refundStmt: Database.Statement
  private peekStmt: Database.Statement
  private resetStmt: Database.Statement
  private isBannedStmt: Database.Statement
  private banStmt: Database.Statement
  private recordViolationStmt: Database.Statement
  private getViolationStmt: Database.Statement
  private resetBanStmt: Database.Statement
  private resetViolationStmt: Database.Statement
  private banExpiresStmt: Database.Statement
  private bucketGetStmt: Database.Statement
  private bucketSetStmt: Database.Statement
  private bucketDeleteStmt: Database.Statement
  private slidingGetStmt: Database.Statement
  private slidingSetStmt: Database.Statement
  private slidingDeleteStmt: Database.Statement
  private hitSlidingTx: { immediate: (key: string, windowMs: number, limit: number, cost: number, window: number | undefined) => SlidingResult }
  private hitBucketTx: { immediate: (key: string, capacity: number, refillPerMs: number, cost: number) => BucketResult }
  private hitWithBanTx: (key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number) => HitWithBanResult
  private cleanupTimer: ReturnType<typeof setInterval>

  constructor(options: SqliteStoreOptions = {}) {
    this.db = new Database(options.path ?? ':memory:')
    this.db.pragma('journal_mode = WAL')

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hitlimit (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      )
    `)

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hitlimit_bans (
        key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `)

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hitlimit_violations (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 1,
        reset_at INTEGER NOT NULL
      )
    `)

    // Sliding windows: the current window's index, length and count, and the previous
    // window's count. The row can go once both windows are over (expires_at).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hitlimit_sliding (
        key TEXT PRIMARY KEY,
        win INTEGER NOT NULL,
        ms INTEGER NOT NULL,
        curr INTEGER NOT NULL,
        prev INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `)

    // Token buckets: tokens (unrounded) as of updated_at; the row can go once expires_at
    // passes, because by then the bucket is full and a missing bucket reads as full.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hitlimit_buckets (
        key TEXT PRIMARY KEY,
        tokens REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `)

    this.hitStmt = this.db.prepare(`
      INSERT INTO hitlimit (key, count, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
        reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    `)

    this.getStmt = this.db.prepare('SELECT count, reset_at FROM hitlimit WHERE key = ?')
    this.resetStmt = this.db.prepare('DELETE FROM hitlimit WHERE key = ?')

    // a positive cost other than 1: the same upsert, adding the cost instead of 1.
    this.hitCostStmt = this.db.prepare(`
      INSERT INTO hitlimit (key, count, reset_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN reset_at <= ? THEN excluded.count ELSE count + excluded.count END,
        reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    `)
    // cost < 0 (a refund): only a live window changes, and never below 0.
    this.refundStmt = this.db.prepare('UPDATE hitlimit SET count = MAX(count + ?, 0) WHERE key = ? AND reset_at > ?')
    this.peekStmt = this.db.prepare('SELECT count, reset_at FROM hitlimit WHERE key = ? AND reset_at > ?')

    this.isBannedStmt = this.db.prepare('SELECT 1 FROM hitlimit_bans WHERE key = ? AND expires_at > ?')
    this.banStmt = this.db.prepare('INSERT OR REPLACE INTO hitlimit_bans (key, expires_at) VALUES (?, ?)')

    this.recordViolationStmt = this.db.prepare(`
      INSERT INTO hitlimit_violations (key, count, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
        reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    `)
    this.getViolationStmt = this.db.prepare('SELECT count FROM hitlimit_violations WHERE key = ?')

    this.resetBanStmt = this.db.prepare('DELETE FROM hitlimit_bans WHERE key = ?')
    this.resetViolationStmt = this.db.prepare('DELETE FROM hitlimit_violations WHERE key = ?')

    // Ban check, hit, violation and ban in one transaction, with the same result as
    // the Redis script: an already-banned key gets `count: 0` and the ban's real
    // expiry, and neither the hit nor a violation is counted.
    this.banExpiresStmt = this.db.prepare('SELECT expires_at FROM hitlimit_bans WHERE key = ? AND expires_at > ?')
    this.hitWithBanTx = this.db.transaction((key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): HitWithBanResult => {
      const ban = this.banExpiresStmt.get(key, Date.now()) as { expires_at: number } | null | undefined
      if (ban) {
        return { count: 0, resetAt: ban.expires_at, banned: true, violations: 0, banExpiresAt: ban.expires_at }
      }

      const { count, resetAt } = this.hit(key, windowMs, limit)
      if (count <= limit) {
        return { count, resetAt, banned: false, violations: 0, banExpiresAt: 0 }
      }

      const violations = this.recordViolation(key, banDurationMs)
      if (violations >= banThreshold) {
        const banExpiresAt = Date.now() + banDurationMs
        this.banStmt.run(key, banExpiresAt)
        return { count, resetAt, banned: true, violations, banExpiresAt }
      }
      return { count, resetAt, banned: false, violations, banExpiresAt: 0 }
    })

    // Token bucket: read, decide and write in one IMMEDIATE transaction, so another
    // process sharing the database file cannot take the same tokens in between.
    this.bucketGetStmt = this.db.prepare('SELECT tokens, updated_at FROM hitlimit_buckets WHERE key = ?')
    this.bucketSetStmt = this.db.prepare('INSERT OR REPLACE INTO hitlimit_buckets (key, tokens, updated_at, expires_at) VALUES (?, ?, ?, ?)')
    this.bucketDeleteStmt = this.db.prepare('DELETE FROM hitlimit_buckets WHERE key = ?')
    this.hitBucketTx = this.db.transaction((key: string, capacity: number, refillPerMs: number, cost: number): BucketResult => {
      const now = Date.now()
      const row = this.bucketGetStmt.get(key) as { tokens: number; updated_at: number } | null | undefined
      let tokens = capacity
      if (row) tokens = Math.min(capacity, row.tokens + Math.max(0, now - row.updated_at) * refillPerMs)

      if (tokens < cost) {
        // Denied: nothing is taken (a cost above capacity never fits; it waits a full refill).
        const retryAfterMs = cost > capacity
          ? Math.ceil(capacity / refillPerMs)
          : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
        return { allowed: false, tokens, retryAfterMs }
      }

      tokens -= cost
      if (tokens >= capacity) {
        // Full again (a refund): a missing bucket reads as full, so keep nothing.
        if (row) this.bucketDeleteStmt.run(key)
        return { allowed: true, tokens: capacity, retryAfterMs: 0 }
      }
      this.bucketSetStmt.run(key, tokens, now, now + Math.ceil((capacity - tokens) / refillPerMs))
      return { allowed: true, tokens, retryAfterMs: 0 }
    }) as unknown as { immediate: (key: string, capacity: number, refillPerMs: number, cost: number) => BucketResult }

    // Sliding window: read, decide and write in one IMMEDIATE transaction (as the bucket).
    this.slidingGetStmt = this.db.prepare('SELECT win, ms, curr, prev FROM hitlimit_sliding WHERE key = ?')
    this.slidingSetStmt = this.db.prepare('INSERT OR REPLACE INTO hitlimit_sliding (key, win, ms, curr, prev, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    this.slidingDeleteStmt = this.db.prepare('DELETE FROM hitlimit_sliding WHERE key = ?')
    this.hitSlidingTx = this.db.transaction((key: string, windowMs: number, limit: number, cost: number, window: number | undefined): SlidingResult =>
      this.slide(key, windowMs, limit, cost, window)
    ) as unknown as { immediate: (key: string, windowMs: number, limit: number, cost: number, window: number | undefined) => SlidingResult }

    // Prepared once; the timer used to re-prepare all three on every tick.
    const cleanupHits = this.db.prepare('DELETE FROM hitlimit WHERE reset_at <= ?')
    const cleanupBans = this.db.prepare('DELETE FROM hitlimit_bans WHERE expires_at <= ?')
    const cleanupViolations = this.db.prepare('DELETE FROM hitlimit_violations WHERE reset_at <= ?')
    const cleanupBuckets = this.db.prepare('DELETE FROM hitlimit_buckets WHERE expires_at <= ?')
    const cleanupSliding = this.db.prepare('DELETE FROM hitlimit_sliding WHERE expires_at <= ?')
    this.cleanupTimer = setInterval(() => {
      const now = Date.now()
      cleanupHits.run(now)
      cleanupBans.run(now)
      cleanupViolations.run(now)
      cleanupBuckets.run(now)
      cleanupSliding.run(now)
    }, 60000)
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref()
    }
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): StoreResult {
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    const now = Date.now()
    const resetAt = now + windowMs

    // Upsert, then a primary-key read. A single statement with RETURNING was
    // measured and is 5-15% slower on both better-sqlite3 and bun:sqlite.
    this.hitStmt.run(key, resetAt, now, now)
    const row = this.getStmt.get(key) as { count: number; reset_at: number }

    return { count: row.count, resetAt: row.reset_at }
  }

  private hitCost(key: string, windowMs: number, cost: number): StoreResult {
    const now = Date.now()
    const resetAt = now + windowMs
    if (cost > 0) {
      this.hitCostStmt.run(key, cost, resetAt, now, now)
      const row = this.getStmt.get(key) as { count: number; reset_at: number }
      return { count: row.count, resetAt: row.reset_at }
    }
    // 0 reads, negative refunds; neither starts a window for an unknown or expired key.
    if (cost < 0) this.refundStmt.run(cost, key, now)
    const row = this.peekStmt.get(key, now) as { count: number; reset_at: number } | undefined
    return row ? { count: row.count, resetAt: row.reset_at } : { count: 0, resetAt }
  }

  peek(key: string): StoreResult | null {
    const row = this.peekStmt.get(key, Date.now()) as { count: number; reset_at: number } | undefined
    return row ? { count: row.count, resetAt: row.reset_at } : null
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): BucketResult {
    if (cost === 0) {
      // A read: no transaction, no write, and nothing created for an unknown key.
      const row = this.bucketGetStmt.get(key) as { tokens: number; updated_at: number } | null | undefined
      const tokens = row ? Math.min(capacity, row.tokens + Math.max(0, Date.now() - row.updated_at) * refillPerMs) : capacity
      return { allowed: true, tokens, retryAfterMs: 0 }
    }
    return this.hitBucketTx.immediate(key, capacity, refillPerMs, cost)
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): SlidingResult {
    // A read needs no transaction and writes nothing
    if (cost === 0) return this.slide(key, windowMs, limit, 0, undefined)
    return this.hitSlidingTx.immediate(key, windowMs, limit, cost, window)
  }

  /** The sliding window step; runs inside hitSlidingTx except for reads. */
  private slide(key: string, windowMs: number, limit: number, cost: number, window: number | undefined): SlidingResult {
    const now = Date.now()
    const w = Math.floor(now / windowMs)
    const elapsedMs = now - w * windowMs
    const row = this.slidingGetStmt.get(key) as { win: number; ms: number; curr: number; prev: number } | null | undefined
    const known = row != null && row.ms === windowMs
    let current = known && row.win === w ? row.curr : 0
    let previous = known ? (row.win === w ? row.prev : row.win === w - 1 ? row.curr : 0) : 0

    if (cost < 0) {
      if (known) {
        // A refund goes to the window the request was counted in, if it is still one of the two
        const target = window ?? w
        let curr = row.curr
        let prev = row.prev
        if (target === row.win) curr = Math.max(0, curr + cost)
        else if (target === row.win - 1) prev = Math.max(0, prev + cost)
        if (curr !== row.curr || prev !== row.prev) {
          this.slidingSetStmt.run(key, row.win, windowMs, curr, prev, (row.win + 2) * windowMs)
        }
        current = row.win === w ? curr : 0
        previous = row.win === w ? prev : row.win === w - 1 ? curr : 0
      }
      return { allowed: true, current, previous, window: w, elapsedMs }
    }

    const allowed = Math.floor(previous * (1 - elapsedMs / windowMs) + (current + cost)) <= limit
    if (allowed && cost > 0) {
      current += cost
      this.slidingSetStmt.run(key, w, windowMs, current, previous, (w + 2) * windowMs)
    }
    return { allowed, current, previous, window: w, elapsedMs }
  }

  banExpiresAt(key: string): number | null {
    const row = this.banExpiresStmt.get(key, Date.now()) as { expires_at: number } | null | undefined
    return row ? row.expires_at : null
  }

  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): HitWithBanResult {
    return this.hitWithBanTx(key, windowMs, limit, banThreshold, banDurationMs)
  }

  isBanned(key: string): boolean {
    return this.isBannedStmt.get(key, Date.now()) !== undefined
  }

  ban(key: string, durationMs: number): void {
    this.banStmt.run(key, Date.now() + durationMs)
  }

  recordViolation(key: string, windowMs: number): number {
    const now = Date.now()
    const resetAt = now + windowMs
    this.recordViolationStmt.run(key, resetAt, now, now)
    const row = this.getViolationStmt.get(key) as { count: number } | undefined
    return row?.count ?? 1
  }

  reset(key: string): void {
    this.resetStmt.run(key)
    this.resetBanStmt.run(key)
    this.resetViolationStmt.run(key)
    this.bucketDeleteStmt.run(key)
    this.slidingDeleteStmt.run(key)
  }

  shutdown(): void {
    clearInterval(this.cleanupTimer)
    this.db.close()
  }
}

export function sqliteStore(options?: SqliteStoreOptions): HitLimitStore {
  return new SqliteStore(options)
}
