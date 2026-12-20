import type { BucketResult, HitLimitStore, HitWithBanResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

// tablePrefix is interpolated into SQL as an identifier, so it must be a plain one.
const VALID_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*$/

// The server's clock in ms since the epoch (UTC_TIMESTAMP is fixed for the whole statement).
// Not UNIX_TIMESTAMP(NOW()): it reads NOW() back through the session time zone, which maps
// the repeated hour of a DST fall-back to one epoch. Not UNIX_TIMESTAMP(UTC_TIMESTAMP())
// either: that is off by the zone's offset. The difference between two UTC datetimes
// involves no time zone.
const SERVER_NOW_MS = "(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(6)) DIV 1000)"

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
  private prefix: string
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
    this.prefix = prefix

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
    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS ${this.prefix}_hits (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `)
    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS ${this.prefix}_bans (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        expires_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `)
    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS ${this.prefix}_violations (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `)
    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS ${this.prefix}_buckets (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        tokens DOUBLE NOT NULL,
        updated_at DOUBLE NOT NULL,
        expires_at BIGINT NOT NULL,
        allowed BOOLEAN NOT NULL DEFAULT TRUE
      ) ENGINE=InnoDB
    `)
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const conn = await this.pool.getConnection()
    try {
      await conn.execute(`
        INSERT INTO ${this.prefix}_hits (\`key\`, count, reset_at)
        VALUES (?, LAST_INSERT_ID(1), ?)
        ON DUPLICATE KEY UPDATE
          count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `, [key, resetAt, now, now, resetAt])
      const [rows] = await conn.execute(
        `SELECT LAST_INSERT_ID() AS count, reset_at FROM ${this.prefix}_hits WHERE \`key\` = ?`, [key]
      )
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
        await conn.execute(`
          INSERT INTO ${this.prefix}_hits (\`key\`, count, reset_at)
          VALUES (?, LAST_INSERT_ID(?), ?)
          ON DUPLICATE KEY UPDATE
            count = LAST_INSERT_ID(IF(reset_at <= ?, ?, count + ?)),
            reset_at = IF(reset_at <= ?, ?, reset_at)
        `, [key, cost, resetAt, now, cost, cost, now, resetAt])
      } else {
        // A refund changes only a live window, and never below 0. No matching row
        // (unknown or expired key) leaves LAST_INSERT_ID() as it was, so read the row instead.
        const [updated] = await conn.execute(`
          UPDATE ${this.prefix}_hits SET count = LAST_INSERT_ID(GREATEST(count + ?, 0))
          WHERE \`key\` = ? AND reset_at > ?
        `, [cost, key, now])
        if ((updated as any).affectedRows === 0) {
          // Not matched, or (without the FOUND_ROWS client flag) matched at 0 and left at 0.
          const [rows] = await conn.execute(
            `SELECT count, reset_at FROM ${this.prefix}_hits WHERE \`key\` = ? AND reset_at > ?`, [key, now]
          )
          const row = (rows as any)[0]
          return row ? { count: Number(row.count), resetAt: Number(row.reset_at) } : { count: 0, resetAt }
        }
      }
      const [rows] = await conn.execute(
        `SELECT LAST_INSERT_ID() AS count, reset_at FROM ${this.prefix}_hits WHERE \`key\` = ?`, [key]
      )
      return { count: Number((rows as any)[0].count), resetAt: Number((rows as any)[0].reset_at) }
    } finally {
      conn.release()
    }
  }

  async peek(key: string): Promise<StoreResult | null> {
    if (!this.ready) await this.tables()
    const [rows] = await this.pool.execute(
      `SELECT count, reset_at FROM ${this.prefix}_hits WHERE \`key\` = ? AND reset_at > ?`, [key, Date.now()]
    )
    const row = (rows as any)[0]
    return row ? { count: Number(row.count), resetAt: Number(row.reset_at) } : null
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    if (!this.ready) await this.tables()
    const table = `${this.prefix}_buckets`
    const refilled = `LEAST(:cap, tokens + GREATEST(0, ${SERVER_NOW_MS} - updated_at) * :rate)`

    if (cost === 0) {
      // A read: the same refill, nothing written and nothing created.
      const [rows] = await this.pool.execute(
        { sql: `SELECT ${refilled} AS tokens FROM ${table} WHERE \`key\` = :key`, namedPlaceholders: true },
        { key, cap: capacity, rate: refillPerMs }
      )
      const row = (rows as any)[0]
      return { allowed: true, tokens: row ? Number(row.tokens) : capacity, retryAfterMs: 0 }
    }

    // One upsert does the refill, the decision and the take with the server's clock. The
    // ON DUPLICATE KEY UPDATE assignments run left to right, each seeing the ones before:
    // `allowed` from the old row, then `tokens` from `allowed`, then `expires_at` from the
    // new `tokens`, and `updated_at` last. The transaction keeps the row locked until the
    // result is read back. A row whose expires_at has passed is a full bucket.
    const fresh = 'IF(:cap >= :cost, LEAST(:cap, :cap - :cost), :cap)'
    const upsert = `
      INSERT INTO ${table} (\`key\`, tokens, updated_at, expires_at, allowed)
      VALUES (:key, ${fresh}, ${SERVER_NOW_MS}, CEIL(${SERVER_NOW_MS} + (:cap - ${fresh}) / :rate), :cap >= :cost)
      ON DUPLICATE KEY UPDATE
        allowed = ${refilled} >= :cost,
        tokens = IF(allowed, LEAST(:cap, ${refilled} - :cost), ${refilled}),
        expires_at = CEIL(${SERVER_NOW_MS} + (:cap - tokens) / :rate),
        updated_at = GREATEST(updated_at, ${SERVER_NOW_MS})
    `
    const params = { key, cap: capacity, rate: refillPerMs, cost }
    for (let attempt = 1; ; attempt++) {
      const conn = await this.pool.getConnection()
      try {
        await conn.beginTransaction()
        await conn.execute({ sql: upsert, namedPlaceholders: true }, params)
        const [rows] = await conn.execute(`SELECT tokens, allowed FROM ${table} WHERE \`key\` = ?`, [key])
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
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const banExpiresAt = now + banDurationMs

    // Ban check and hit share two round trips on one connection: the insert
    // is skipped while a ban is active, and the read that follows returns the
    // ban (if any) alongside the count.
    const conn = await this.pool.getConnection()
    try {
      const [inserted] = await conn.execute(`
        INSERT INTO ${this.prefix}_hits (\`key\`, count, reset_at)
        SELECT ?, LAST_INSERT_ID(1), ? FROM DUAL
        WHERE NOT EXISTS (SELECT 1 FROM ${this.prefix}_bans WHERE \`key\` = ? AND expires_at > ?)
        ON DUPLICATE KEY UPDATE
          count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `, [key, resetAt, key, now, now, now, resetAt])
      const [hitRows] = await conn.execute(
        `SELECT LAST_INSERT_ID() AS count,
          (SELECT reset_at FROM ${this.prefix}_hits WHERE \`key\` = ?) AS reset_at,
          (SELECT expires_at FROM ${this.prefix}_bans WHERE \`key\` = ? AND expires_at > ?) AS ban_expires_at`,
        [key, key, now]
      )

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
        await conn.execute(`
          INSERT INTO ${this.prefix}_violations (\`key\`, count, reset_at)
          VALUES (?, LAST_INSERT_ID(1), ?)
          ON DUPLICATE KEY UPDATE
            count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
            reset_at = IF(reset_at <= ?, ?, reset_at)
        `, [key, banExpiresAt, now, now, banExpiresAt])
        const [violRows] = await conn.execute(
          `SELECT LAST_INSERT_ID() AS count FROM ${this.prefix}_violations WHERE \`key\` = ?`, [key]
        )

        const violations = Number((violRows as any)[0].count)
        const shouldBan = violations >= banThreshold

        if (shouldBan) {
          await conn.execute(`
            INSERT INTO ${this.prefix}_bans (\`key\`, expires_at) VALUES (?, ?)
            ON DUPLICATE KEY UPDATE expires_at = ?
          `, [key, banExpiresAt, banExpiresAt])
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
    if (!this.ready) await this.tables()
    const [rows] = await this.pool.execute(
      `SELECT 1 FROM ${this.prefix}_bans WHERE \`key\` = ? AND expires_at > ?`,
      [key, Date.now()]
    )
    return rows.length > 0
  }

  async banExpiresAt(key: string): Promise<number | null> {
    if (!this.ready) await this.tables()
    const [rows] = await this.pool.execute(
      `SELECT expires_at FROM ${this.prefix}_bans WHERE \`key\` = ? AND expires_at > ?`,
      [key, Date.now()]
    )
    return rows.length > 0 ? Number(rows[0].expires_at) : null
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (!this.ready) await this.tables()
    const expiresAt = Date.now() + durationMs
    await this.pool.execute(`
      INSERT INTO ${this.prefix}_bans (\`key\`, expires_at) VALUES (?, ?)
      ON DUPLICATE KEY UPDATE expires_at = ?
    `, [key, expiresAt, expiresAt])
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (!this.ready) await this.tables()
    const now = Date.now()
    const resetAt = now + windowMs
    const conn = await this.pool.getConnection()
    try {
      await conn.execute(`
        INSERT INTO ${this.prefix}_violations (\`key\`, count, reset_at) VALUES (?, LAST_INSERT_ID(1), ?)
        ON DUPLICATE KEY UPDATE
          count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `, [key, resetAt, now, now, resetAt])
      const [rows] = await conn.execute(
        `SELECT LAST_INSERT_ID() AS count FROM ${this.prefix}_violations WHERE \`key\` = ?`, [key]
      )
      return Number((rows as any)[0].count)
    } finally {
      conn.release()
    }
  }

  async reset(key: string): Promise<void> {
    if (!this.ready) await this.tables()
    await Promise.all([
      this.pool.execute(`DELETE FROM ${this.prefix}_hits WHERE \`key\` = ?`, [key]),
      this.pool.execute(`DELETE FROM ${this.prefix}_bans WHERE \`key\` = ?`, [key]),
      this.pool.execute(`DELETE FROM ${this.prefix}_violations WHERE \`key\` = ?`, [key]),
      this.pool.execute(`DELETE FROM ${this.prefix}_buckets WHERE \`key\` = ?`, [key])
    ])
  }

  private async cleanup(): Promise<void> {
    try {
      const now = Date.now()
      await this.pool.execute(`DELETE FROM ${this.prefix}_hits WHERE reset_at <= ?`, [now])
      await this.pool.execute(`DELETE FROM ${this.prefix}_bans WHERE expires_at <= ?`, [now])
      await this.pool.execute(`DELETE FROM ${this.prefix}_violations WHERE reset_at <= ?`, [now])
      await this.pool.execute(`DELETE FROM ${this.prefix}_buckets WHERE expires_at <= ${SERVER_NOW_MS}`)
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
