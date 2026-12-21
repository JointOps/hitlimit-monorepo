import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { VALID_PREFIX, postgresStatements, slidingState, sendHitWithBan, tableCreator } from './sql/postgres.js'
import type { PostgresStatements } from './sql/postgres.js'

export interface PostgresStoreOptions {
  pool: any  // pg.Pool — typed as any to avoid requiring pg at compile time
  tablePrefix?: string
  cleanupInterval?: number
  skipTableCreation?: boolean
}

// pg caches a prepared statement by its name, so these never change.
function slidingNames(t: string): { write: string; read: string; refund: string } {
  return { write: `hl_sliding_${t}`, read: `hl_slidingread_${t}`, refund: `hl_slidingrefund_${t}` }
}

class PostgresStore implements HitLimitStore {
  readonly supportsCost = true
  private pool: any
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private tablesReady: Promise<void> | null = null
  private readonly creating = tableCreator()
  private prefix = ''
  private ready: boolean

  // Pre-built query strings (constructed once, reused every call)
  private readonly hitQ: { name: string; text: string }
  private readonly hitCostQ: { name: string; text: string }
  private readonly refundQ: { name: string; text: string }
  private readonly peekQ: { name: string; text: string }
  private readonly violationQ: { name: string; text: string }
  private readonly banSetQ: { name: string; text: string }
  private readonly hitWithBanQ: { name: string; text: string }
  private readonly bucketQ: { name: string; text: string }
  private readonly bucketReadQ: { name: string; text: string }
  private readonly resetBucketsQ: string
  private readonly cleanupBucketsQ: string
  private readonly isBannedQ: { name: string; text: string }
  private readonly banExpiresQ: { name: string; text: string }
  private readonly slidingQ: { write: string; read: string; refund: string; names: { write: string; read: string; refund: string }; reset: string; cleanup: string }
  private readonly banQ: { name: string; text: string }
  private readonly recordViolationQ: { name: string; text: string }
  private readonly resetHitsQ: string
  private readonly resetBansQ: string
  private readonly resetViolationsQ: string
  private readonly cleanupHitsQ: string
  private readonly cleanupBansQ: string
  private readonly cleanupViolationsQ: string

  constructor(options: PostgresStoreOptions) {
    this.pool = options.pool
    // Validate tablePrefix before any SQL interpolation
    const t = options.tablePrefix ?? 'hitlimit'
    if (typeof t !== 'string' || !VALID_PREFIX.test(t)) {
      throw new ConfigError(`Invalid tablePrefix: ${t}`)
    }
    const skipTableCreation = options.skipTableCreation ?? false

    // Phase A1: Eager table creation, boolean ready flag
    if (skipTableCreation) {
      this.ready = true
    } else {
      this.ready = false
      this.prefix = t
      void this.tables()
    }

    // Phase A2: Pre-build all query strings + Phase B: named prepared statements
    const s: PostgresStatements = postgresStatements(t)
    this.hitQ = {
      name: `hl_hit_${t}`,
      text: s.hit
    }

    // a positive cost other than 1: the same upsert, adding $4 instead of 1.
    this.hitCostQ = {
      name: `hl_hitcost_${t}`,
      text: s.hitCost
    }

    // cost < 0 (a refund): only a live window changes, and never below 0.
    this.refundQ = {
      name: `hl_refund_${t}`,
      text: s.refund
    }

    // peek, and cost 0: read a live window.
    this.peekQ = {
      name: `hl_peek_${t}`,
      text: s.peek
    }

    this.violationQ = {
      name: `hl_viol_${t}`,
      text: s.violation
    }

    this.banSetQ = {
      name: `hl_banset_${t}`,
      text: s.ban
    }

    this.hitWithBanQ = {
      name: `hl_hitban2_${t}`,
      text: s.hitWithBan
    }

    this.isBannedQ = {
      name: `hl_isbanned_${t}`,
      text: s.isBanned
    }

    this.banQ = this.banSetQ
    this.banExpiresQ = { name: `hl_banexp_${t}`, text: s.banExpiresAt }
    this.slidingQ = { names: slidingNames(t), ...s.sliding, reset: s.reset[4], cleanup: s.cleanup[4] }

    this.recordViolationQ = this.violationQ

    // Non-hot-path queries (reset, cleanup) — no prepared statement needed
    this.resetHitsQ = s.reset[0]
    this.resetBansQ = s.reset[1]
    this.resetViolationsQ = s.reset[2]
    this.cleanupHitsQ = s.cleanup[0]
    this.cleanupBansQ = s.cleanup[1]
    this.cleanupViolationsQ = s.cleanup[2]

    this.bucketQ = { name: `hl_bucket_${t}`, text: s.bucket.write }
    this.bucketReadQ = { name: `hl_bucketread_${t}`, text: s.bucket.read }
    this.resetBucketsQ = s.reset[3]
    this.cleanupBucketsQ = s.cleanup[3]


    const interval = options.cleanupInterval ?? 60_000
    this.cleanupTimer = setInterval(() => this.cleanup(), interval)
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref()
    }
  }

  // The schema is set up in the background from the constructor. A failed attempt (say the
  // database is unreachable at start-up) is never an unhandled rejection: it rejects the
  // calls waiting for it, so onStoreError or a fallback store handles them, and the next
  // call tries again. One attempt at a time.
  private tables(): Promise<void> {
    if (this.tablesReady === null) {
      const attempt = this.createTables(this.prefix).then(() => { this.ready = true }, (err: unknown) => {
        this.tablesReady = null
        throw err
      })
      attempt.catch(() => {})
      this.tablesReady = attempt
    }
    return this.tablesReady
  }

  // Each statement commits on its own. When another process creates the same tables at the
  // same moment, CREATE TABLE IF NOT EXISTS can fail on the system catalog's unique index:
  // the other process's table is committed by then, and the statements are sent again.
  // (A clash that is not a race, such as a type with the table's name, is given up once.)
  private createTables(t: string): Promise<void> {
    return this.creating(async () => {
      for (const ddl of postgresStatements(t).ddl) await this.pool.query(ddl)
    })
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    if (!this.ready) await this.tables()
    const now = Date.now()
    const result = await this.pool.query({
      name: this.hitQ.name,
      text: this.hitQ.text,
      values: [key, now + windowMs, now]
    })
    return {
      count: result.rows[0].count,
      resetAt: Number(result.rows[0].reset_at)
    }
  }

  private async hitCost(key: string, windowMs: number, cost: number): Promise<StoreResult> {
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const q = cost > 0 ? this.hitCostQ : cost < 0 ? this.refundQ : this.peekQ
    const values = cost > 0 ? [key, resetAt, now, cost] : cost < 0 ? [key, cost, now] : [key, now]
    const result = await this.pool.query({ name: q.name, text: q.text, values })
    const row = result.rows[0]
    // 0 and refunds start nothing: an unknown or expired key reads as an empty window.
    if (row === undefined) return { count: 0, resetAt }
    return { count: Number(row.count), resetAt: Number(row.reset_at) }
  }

  async peek(key: string): Promise<StoreResult | null> {
    if (!this.ready) await this.tables()
    const result = await this.pool.query({ name: this.peekQ.name, text: this.peekQ.text, values: [key, Date.now()] })
    const row = result.rows[0]
    if (row === undefined) return null
    return { count: Number(row.count), resetAt: Number(row.reset_at) }
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    if (!this.ready) await this.tables()
    const values = [key, capacity, refillPerMs, cost]
    if (cost === 0) {
      const result = await this.pool.query({ name: this.bucketReadQ.name, text: this.bucketReadQ.text, values: [key, capacity, refillPerMs] })
      const row = result.rows[0]
      return { allowed: true, tokens: row === undefined ? capacity : Number(row.tokens), retryAfterMs: 0 }
    }
    const row = (await this.pool.query({ name: this.bucketQ.name, text: this.bucketQ.text, values })).rows[0]
    const tokens = Number(row.tokens)
    if (row.allowed) return { allowed: true, tokens, retryAfterMs: 0 }
    // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { allowed: false, tokens, retryAfterMs }
  }

  private async rows(name: string, text: string, values: unknown[]): Promise<any[]> {
    return (await this.pool.query({ name, text, values })).rows
  }

  async hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    if (!this.ready) await this.tables()
    const q = this.slidingQ
    if (cost > 0) {
      const row = (await this.rows(q.names.write, q.write, [key, windowMs, limit, cost]))[0]
      return slidingState(row, windowMs, Number(row.ts), limit, cost, !!row.allowed)
    }
    if (cost === 0) {
      const row = (await this.rows(q.names.read, q.read, [key]))[0]
      return slidingState(row, windowMs, Number(row.now), limit, 0)
    }
    const row = (await this.rows(q.names.refund, q.refund, [key, windowMs, cost, window ?? null]))[0]
    return slidingState(row, windowMs, row === undefined ? Date.now() : Number(row.now), limit, cost, true)
  }

  async banExpiresAt(key: string): Promise<number | null> {
    if (!this.ready) await this.tables()
    const row = (await this.rows(this.banExpiresQ.name, this.banExpiresQ.text, [key, Date.now()]))[0]
    return row === undefined ? null : Number(row.expires_at)
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const banExpiresAt = now + banDurationMs
    const values = [key, resetAt, now, banExpiresAt, limit, banThreshold]
    return sendHitWithBan(async () => (await this.pool.query({ name: this.hitWithBanQ.name, text: this.hitWithBanQ.text, values })).rows, banExpiresAt)
  }

  async isBanned(key: string): Promise<boolean> {
    if (!this.ready) await this.tables()
    const result = await this.pool.query({
      name: this.isBannedQ.name,
      text: this.isBannedQ.text,
      values: [key, Date.now()]
    })
    return result.rowCount > 0
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (!this.ready) await this.tables()
    await this.pool.query({
      name: this.banQ.name,
      text: this.banQ.text,
      values: [key, Date.now() + durationMs]
    })
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (!this.ready) await this.tables()
    const now = Date.now()
    const result = await this.pool.query({
      name: this.recordViolationQ.name,
      text: this.recordViolationQ.text,
      values: [key, now + windowMs, now]
    })
    return result.rows[0].count
  }

  async reset(key: string): Promise<void> {
    if (!this.ready) await this.tables()
    await this.pool.query(this.resetHitsQ, [key])
    await this.pool.query(this.resetBansQ, [key])
    await this.pool.query(this.resetViolationsQ, [key])
    await this.pool.query(this.resetBucketsQ, [key])
    await this.pool.query(this.slidingQ.reset, [key])
  }

  private async cleanup(): Promise<void> {
    try {
      const now = Date.now()
      await this.pool.query(this.cleanupHitsQ, [now])
      await this.pool.query(this.cleanupBansQ, [now])
      await this.pool.query(this.cleanupViolationsQ, [now])
      await this.pool.query(this.cleanupBucketsQ)
      await this.pool.query(this.slidingQ.cleanup)
    } catch { /* Cleanup failures are non-fatal */ }
  }

  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }
}

export function postgresStore(options: PostgresStoreOptions): HitLimitStore {
  return new PostgresStore(options)
}
