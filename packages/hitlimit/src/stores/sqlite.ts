import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import Database from 'better-sqlite3'
import { sqliteStatements, slideStep, bucketStep } from './sql/sqlite.js'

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

    const s = sqliteStatements('hitlimit')
    for (const ddl of s.ddl) this.db.exec(ddl)

    this.hitStmt = this.db.prepare(s.hit)

    this.getStmt = this.db.prepare(s.hitRead)
    this.resetStmt = this.db.prepare(s.reset[0])

    // a positive cost other than 1: the same upsert, adding the cost instead of 1.
    this.hitCostStmt = this.db.prepare(s.hitCost)
    // cost < 0 (a refund): only a live window changes, and never below 0.
    this.refundStmt = this.db.prepare(s.refund)
    this.peekStmt = this.db.prepare(s.peek)

    this.isBannedStmt = this.db.prepare(s.isBanned)
    this.banStmt = this.db.prepare(s.ban)

    this.recordViolationStmt = this.db.prepare(s.violation)
    this.getViolationStmt = this.db.prepare(s.violationRead)

    this.resetBanStmt = this.db.prepare(s.reset[1])
    this.resetViolationStmt = this.db.prepare(s.reset[2])

    // Ban check, hit, violation and ban in one transaction, with the same result as
    // the Redis script: an already-banned key gets `count: 0` and the ban's real
    // expiry, and neither the hit nor a violation is counted.
    this.banExpiresStmt = this.db.prepare(s.banExpiresAt)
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
    this.bucketGetStmt = this.db.prepare(s.bucket.get)
    this.bucketSetStmt = this.db.prepare(s.bucket.set)
    this.bucketDeleteStmt = this.db.prepare(s.bucket.delete)
    this.hitBucketTx = this.db.transaction((key: string, capacity: number, refillPerMs: number, cost: number): BucketResult => {
      const now = Date.now()
      const row = this.bucketGetStmt.get(key) as { tokens: number; updated_at: number } | null | undefined
      const { result, write, remove } = bucketStep(row, now, capacity, refillPerMs, cost)
      if (remove) this.bucketDeleteStmt.run(key)
      else if (write) this.bucketSetStmt.run(key, ...write)
      return result
    }) as unknown as { immediate: (key: string, capacity: number, refillPerMs: number, cost: number) => BucketResult }

    // Sliding window: read, decide and write in one IMMEDIATE transaction (as the bucket).
    this.slidingGetStmt = this.db.prepare(s.sliding.get)
    this.slidingSetStmt = this.db.prepare(s.sliding.set)
    this.slidingDeleteStmt = this.db.prepare(s.sliding.delete)
    this.hitSlidingTx = this.db.transaction((key: string, windowMs: number, limit: number, cost: number, window: number | undefined): SlidingResult =>
      this.slide(key, windowMs, limit, cost, window)
    ) as unknown as { immediate: (key: string, windowMs: number, limit: number, cost: number, window: number | undefined) => SlidingResult }

    // Prepared once; the timer used to re-prepare all three on every tick.
    const [cleanupHits, cleanupBans, cleanupViolations, cleanupBuckets, cleanupSliding] = s.cleanup.map(text => this.db.prepare(text))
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
      return bucketStep(row, Date.now(), capacity, refillPerMs, 0).result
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
    const row = this.slidingGetStmt.get(key) as { win: number; ms: number; curr: number; prev: number } | null | undefined
    const { result, write } = slideStep(row, now, windowMs, limit, cost, window)
    if (write) this.slidingSetStmt.run(key, ...write)
    return result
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
