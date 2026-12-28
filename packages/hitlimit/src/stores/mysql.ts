import type { BucketResult, HitLimitStore, HitWithBanResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { VALID_PREFIX } from './sql/postgres.js'
import { mysqlStatements, convertMySQLKeyColumns, checkMySQLKey } from './sql/mysql.js'
import type { MySQLStatements } from './sql/mysql.js'

export interface MySQLStoreOptions {
  /** mysql2/promise Pool instance */
  pool: any
  /** Table name prefix. Default: 'hitlimit' */
  tablePrefix?: string
  /** Cleanup interval in ms. Default: 60000 (1 minute) */
  cleanupInterval?: number
  /** Skip table creation (if you manage schema yourself). Default: false */
  skipTableCreation?: boolean
}

// No hitSliding: MySQL has no single statement that updates a row and returns the result
// (the token bucket needs a transaction of four round trips), so the sliding window uses the
// generic hit + peek path here, which costs no more.
class MySQLStore implements HitLimitStore {
  readonly supportsCost = true
  private pool: any
  private s: MySQLStatements
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private tablesReady: Promise<void> | null = null
  private ready: boolean

  constructor(options: MySQLStoreOptions) {
    this.pool = options.pool
    // Validate tablePrefix before any SQL interpolation
    const prefix = options.tablePrefix ?? 'hitlimit'
    if (typeof prefix !== 'string' || !VALID_PREFIX.test(prefix)) {
      throw new ConfigError(`Invalid tablePrefix: ${prefix}`)
    }
    this.s = mysqlStatements(prefix)

    if (options.skipTableCreation) {
      this.ready = true
    } else {
      this.ready = false
      void this.tables()
    }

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
      const attempt = this.createTables().then(() => { this.ready = true }, (err: unknown) => {
        this.tablesReady = null
        throw err
      })
      attempt.catch(() => {})
      this.tablesReady = attempt
    }
    return this.tablesReady
  }

  private async createTables(): Promise<void> {
    for (const ddl of this.s.ddl) await this.createTable(ddl)
    // Tables created before 2.1 have a VARCHAR key column: made binary here (never rejects).
    await convertMySQLKeyColumns(this.s, async text => (await this.pool.execute(text))[0])
  }

  // When several processes create the same table at the same moment, the server may refuse
  // one CREATE TABLE IF NOT EXISTS as a deadlock victim (seldom). Nothing was created by
  // it, and it is sent again.
  private async createTable(ddl: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.pool.execute(ddl)
        return
      } catch (err: any) {
        if ((err?.code !== 'ER_LOCK_DEADLOCK' && err?.errno !== 1213) || attempt >= 5) throw err
      }
    }
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    // A key longer than the key column is refused here, before anything is sent (see checkMySQLKey).
    checkMySQLKey(key)
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const conn = await this.pool.getConnection()
    try {
      await conn.execute(this.s.hit, [key, resetAt, now, now, resetAt])
      const [rows] = await conn.execute(this.s.hitRead, [key])
      return { count: Number((rows as any)[0].count), resetAt: Number((rows as any)[0].reset_at) }
    } finally {
      conn.release()
    }
  }

  private async hitCost(key: string, windowMs: number, cost: number): Promise<StoreResult> {
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs

    // 0 reads: nothing to write.
    if (cost === 0) return (await this.peek(key)) ?? { count: 0, resetAt }

    const conn = await this.pool.getConnection()
    try {
      if (cost > 0) {
        // The same upsert as hit(), adding the cost instead of 1.
        await conn.execute(this.s.hitCost, [key, cost, resetAt, now, cost, cost, now, resetAt])
      } else {
        // A refund changes only a live window, and never below 0. No matching row
        // (unknown or expired key) leaves LAST_INSERT_ID() as it was, so read the row instead.
        const [updated] = await conn.execute(this.s.refund, [cost, key, now])
        if ((updated as any).affectedRows === 0) {
          // Not matched, or (without the FOUND_ROWS client flag) matched at 0 and left at 0.
          const [rows] = await conn.execute(this.s.peek, [key, now])
          const row = (rows as any)[0]
          return row ? { count: Number(row.count), resetAt: Number(row.reset_at) } : { count: 0, resetAt }
        }
      }
      const [rows] = await conn.execute(this.s.hitRead, [key])
      return { count: Number((rows as any)[0].count), resetAt: Number((rows as any)[0].reset_at) }
    } finally {
      conn.release()
    }
  }

  async peek(key: string): Promise<StoreResult | null> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    const [rows] = await this.pool.execute(this.s.peek, [key, Date.now()])
    const row = (rows as any)[0]
    return row ? { count: Number(row.count), resetAt: Number(row.reset_at) } : null
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    if (cost === 0) {
      // A read: the same refill, nothing written and nothing created.
      const [rows] = await this.pool.execute(
        { sql: this.s.bucket.named.read, namedPlaceholders: true },
        { key, cap: capacity, rate: refillPerMs }
      )
      const row = (rows as any)[0]
      return { allowed: true, tokens: row ? Number(row.tokens) : capacity, retryAfterMs: 0 }
    }

    // One upsert does the refill, the decision and the take with the server's clock (see
    // mysqlStatements). The transaction keeps the row locked until the result is read back.
    const params = { key, cap: capacity, rate: refillPerMs, cost }
    for (let attempt = 1; ; attempt++) {
      const conn = await this.pool.getConnection()
      try {
        await conn.beginTransaction()
        await conn.execute({ sql: this.s.bucket.named.write, namedPlaceholders: true }, params)
        const [rows] = await conn.execute(this.s.bucket.select, [key])
        await conn.commit()
        const tokens = Number((rows as any)[0].tokens)
        if ((rows as any)[0].allowed) return { allowed: true, tokens, retryAfterMs: 0 }
        // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
        const retryAfterMs = cost > capacity
          ? Math.ceil(capacity / refillPerMs)
          : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
        return { allowed: false, tokens, retryAfterMs }
      } catch (err: any) {
        try { await conn.rollback() } catch { /* connection lost */ }
        // InnoDB may pick this transaction as a deadlock victim; nothing was applied, so retry.
        if (err?.code !== 'ER_LOCK_DEADLOCK' || attempt >= 3) throw err
      } finally {
        conn.release()
      }
    }
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const banExpiresAt = now + banDurationMs

    // Ban check and hit share two round trips on one connection: the insert
    // is skipped while a ban is active, and the read that follows returns the
    // ban (if any) alongside the count.
    const conn = await this.pool.getConnection()
    try {
      const [inserted] = await conn.execute(this.s.hitWithBan.write, [key, resetAt, key, now, now, now, resetAt])
      const [hitRows] = await conn.execute(this.s.hitWithBan.read, [key, key, now])

      if ((hitRows as any)[0].ban_expires_at != null) {
        // Already banned: the request is blocked until the ban ends, so that is the reset.
        const expiresAt = Number((hitRows as any)[0].ban_expires_at)
        return { count: 0, resetAt: expiresAt, banned: true, violations: 0, banExpiresAt: expiresAt }
      }

      // The insert was skipped for a ban that was lifted (reset or cleanup)
      // before the read: nothing was counted, so count this request now.
      if ((inserted as any).affectedRows === 0) {
        const hit = await this.hit(key, windowMs, limit)
        return { count: hit.count, resetAt: hit.resetAt, banned: false, violations: 0, banExpiresAt: 0 }
      }

      const hitCount = Number((hitRows as any)[0].count)
      const hitResetAt = Number((hitRows as any)[0].reset_at)

      // Track violations if over limit
      if (hitCount > limit) {
        await conn.execute(this.s.hitWithBan.violation, [key, banExpiresAt, now, now, banExpiresAt])
        const [violRows] = await conn.execute(this.s.violationRead, [key])

        const violations = Number((violRows as any)[0].count)
        const shouldBan = violations >= banThreshold

        if (shouldBan) {
          await conn.execute(this.s.hitWithBan.ban, [key, banExpiresAt, banExpiresAt])
        }

        return {
          count: hitCount,
          resetAt: hitResetAt,
          banned: shouldBan,
          violations,
          banExpiresAt: shouldBan ? banExpiresAt : 0
        }
      }

      return {
        count: hitCount,
        resetAt: hitResetAt,
        banned: false,
        violations: 0,
        banExpiresAt: 0
      }
    } finally {
      conn.release()
    }
  }

  async isBanned(key: string): Promise<boolean> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    const [rows] = await this.pool.execute(this.s.isBanned, [key, Date.now()])
    return rows.length > 0
  }

  async banExpiresAt(key: string): Promise<number | null> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    const [rows] = await this.pool.execute(this.s.banExpiresAt, [key, Date.now()])
    return rows.length > 0 ? Number(rows[0].expires_at) : null
  }

  async ban(key: string, durationMs: number): Promise<void> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    const expiresAt = Date.now() + durationMs
    await this.pool.execute(this.s.ban, [key, expiresAt, expiresAt])
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const conn = await this.pool.getConnection()
    try {
      await conn.execute(this.s.violation, [key, resetAt, now, now, resetAt])
      const [rows] = await conn.execute(this.s.violationRead, [key])
      return Number((rows as any)[0].count)
    } finally {
      conn.release()
    }
  }

  async reset(key: string): Promise<void> {
    checkMySQLKey(key)
    if (!this.ready) await this.tables()
    await Promise.all([
      this.pool.execute(this.s.reset[0], [key]),
      this.pool.execute(this.s.reset[1], [key]),
      this.pool.execute(this.s.reset[2], [key]),
      this.pool.execute(this.s.reset[3], [key])
    ])
  }

  private async cleanup(): Promise<void> {
    try {
      const now = Date.now()
      await this.pool.execute(this.s.cleanup[0], [now])
      await this.pool.execute(this.s.cleanup[1], [now])
      await this.pool.execute(this.s.cleanup[2], [now])
      await this.pool.execute(this.s.cleanup[3])
    } catch { /* Cleanup failures are non-fatal */ }
  }

  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }
}

export function mysqlStore(options: MySQLStoreOptions): HitLimitStore {
  return new MySQLStore(options)
}
