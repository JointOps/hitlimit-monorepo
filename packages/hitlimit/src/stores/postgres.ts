import type { HitLimitStore, HitWithBanResult, StoreResult } from '@joint-ops/hitlimit-types'

export interface PostgresStoreOptions {
  pool: any  // pg.Pool — typed as any to avoid requiring pg at compile time
  tablePrefix?: string
  cleanupInterval?: number
  skipTableCreation?: boolean
}

function decodeHitWithBan(row: any, resetAt: number, banExpiresAt: number): HitWithBanResult {
  if (row.ban_expires_at != null) {
    return { count: 0, resetAt, banned: true, violations: 0, banExpiresAt: Number(row.ban_expires_at) }
  }
  const banned = row.newly_banned != null
  return {
    count: Number(row.count),
    resetAt: Number(row.reset_at),
    banned,
    violations: row.violations == null ? 0 : Number(row.violations),
    banExpiresAt: banned ? banExpiresAt : 0
  }
}

class PostgresStore implements HitLimitStore {
  readonly supportsCost = true
  private pool: any
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private tablesReady: Promise<void> | null = null
  private ready: boolean

  // Pre-built query strings (constructed once, reused every call)
  private readonly hitQ: { name: string; text: string }
  private readonly hitCostQ: { name: string; text: string }
  private readonly refundQ: { name: string; text: string }
  private readonly peekQ: { name: string; text: string }
  private readonly violationQ: { name: string; text: string }
  private readonly banSetQ: { name: string; text: string }
  private readonly hitWithBanQ: { name: string; text: string }
  private readonly isBannedQ: { name: string; text: string }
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
    const t = options.tablePrefix ?? 'hitlimit'
    const skipTableCreation = options.skipTableCreation ?? false

    // Phase A1: Eager table creation, boolean ready flag
    if (skipTableCreation) {
      this.ready = true
    } else {
      this.ready = false
      this.tablesReady = this.createTables(t).then(() => { this.ready = true })
    }

    // Phase A2: Pre-build all query strings + Phase B: named prepared statements
    this.hitQ = {
      name: `hl_hit_${t}`,
      text: `INSERT INTO ${t}_hits (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3 THEN 1 ELSE ${t}_hits.count + 1 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3 THEN $2 ELSE ${t}_hits.reset_at END RETURNING count, reset_at`
    }

    // a positive cost other than 1: the same upsert, adding $4 instead of 1.
    this.hitCostQ = {
      name: `hl_hitcost_${t}`,
      text: `INSERT INTO ${t}_hits (key, count, reset_at) VALUES ($1, $4, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3 THEN $4 ELSE ${t}_hits.count + $4 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3 THEN $2 ELSE ${t}_hits.reset_at END RETURNING count, reset_at`
    }

    // cost < 0 (a refund): only a live window changes, and never below 0.
    this.refundQ = {
      name: `hl_refund_${t}`,
      text: `UPDATE ${t}_hits SET count = GREATEST(count + $2, 0) WHERE key = $1 AND reset_at > $3 RETURNING count, reset_at`
    }

    // peek, and cost 0: read a live window.
    this.peekQ = {
      name: `hl_peek_${t}`,
      text: `SELECT count, reset_at FROM ${t}_hits WHERE key = $1 AND reset_at > $2`
    }

    this.violationQ = {
      name: `hl_viol_${t}`,
      text: `INSERT INTO ${t}_violations (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_violations.reset_at <= $3 THEN 1 ELSE ${t}_violations.count + 1 END, reset_at = CASE WHEN ${t}_violations.reset_at <= $3 THEN $2 ELSE ${t}_violations.reset_at END RETURNING count`
    }

    this.banSetQ = {
      name: `hl_banset_${t}`,
      text: `INSERT INTO ${t}_bans (key, expires_at) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET expires_at = $2`
    }

    // Ban check, hit, violation count and ban in one statement and one round
    // trip. Each step is a CTE that only runs when the one before it says so:
    // no hit while banned, no violation unless over the limit, no ban unless
    // the threshold is reached.
    this.hitWithBanQ = {
      name: `hl_hitban_${t}`,
      text: `WITH b AS (SELECT expires_at FROM ${t}_bans WHERE key = $1::text AND expires_at > $3::bigint), h AS (INSERT INTO ${t}_hits (key, count, reset_at) SELECT $1::text, 1, $2::bigint WHERE NOT EXISTS (SELECT 1 FROM b) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3::bigint THEN 1 ELSE ${t}_hits.count + 1 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3::bigint THEN $2::bigint ELSE ${t}_hits.reset_at END RETURNING count, reset_at), v AS (INSERT INTO ${t}_violations (key, count, reset_at) SELECT $1::text, 1, $4::bigint FROM h WHERE h.count > $5::int ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_violations.reset_at <= $3::bigint THEN 1 ELSE ${t}_violations.count + 1 END, reset_at = CASE WHEN ${t}_violations.reset_at <= $3::bigint THEN $4::bigint ELSE ${t}_violations.reset_at END RETURNING count), nb AS (INSERT INTO ${t}_bans (key, expires_at) SELECT $1::text, $4::bigint FROM v WHERE v.count >= $6::int ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at RETURNING expires_at) SELECT (SELECT expires_at FROM b) AS ban_expires_at, (SELECT count FROM h) AS count, (SELECT reset_at FROM h) AS reset_at, (SELECT count FROM v) AS violations, (SELECT 1 FROM nb) AS newly_banned`
    }

    this.isBannedQ = {
      name: `hl_isbanned_${t}`,
      text: `SELECT 1 FROM ${t}_bans WHERE key = $1 AND expires_at > $2`
    }

    this.banQ = this.banSetQ

    this.recordViolationQ = this.violationQ

    // Non-hot-path queries (reset, cleanup) — no prepared statement needed
    this.resetHitsQ = `DELETE FROM ${t}_hits WHERE key = $1`
    this.resetBansQ = `DELETE FROM ${t}_bans WHERE key = $1`
    this.resetViolationsQ = `DELETE FROM ${t}_violations WHERE key = $1`
    this.cleanupHitsQ = `DELETE FROM ${t}_hits WHERE reset_at <= $1`
    this.cleanupBansQ = `DELETE FROM ${t}_bans WHERE expires_at <= $1`
    this.cleanupViolationsQ = `DELETE FROM ${t}_violations WHERE reset_at <= $1`

    const interval = options.cleanupInterval ?? 60_000
    this.cleanupTimer = setInterval(() => this.cleanup(), interval)
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref()
    }
  }

  private async createTables(t: string): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${t}_hits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      )
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${t}_bans (
        key TEXT PRIMARY KEY,
        expires_at BIGINT NOT NULL
      )
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${t}_violations (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      )
    `)
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    if (!this.ready) await this.tablesReady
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
    if (!this.ready) await this.tablesReady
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
    if (!this.ready) await this.tablesReady
    const result = await this.pool.query({ name: this.peekQ.name, text: this.peekQ.text, values: [key, Date.now()] })
    const row = result.rows[0]
    if (row === undefined) return null
    return { count: Number(row.count), resetAt: Number(row.reset_at) }
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    if (!this.ready) await this.tablesReady
    const now = Date.now()
    const resetAt = now + windowMs
    const banExpiresAt = now + banDurationMs
    const result = await this.pool.query({
      name: this.hitWithBanQ.name,
      text: this.hitWithBanQ.text,
      values: [key, resetAt, now, banExpiresAt, limit, banThreshold]
    })
    return decodeHitWithBan(result.rows[0], resetAt, banExpiresAt)
  }

  async isBanned(key: string): Promise<boolean> {
    if (!this.ready) await this.tablesReady
    const result = await this.pool.query({
      name: this.isBannedQ.name,
      text: this.isBannedQ.text,
      values: [key, Date.now()]
    })
    return result.rowCount > 0
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (!this.ready) await this.tablesReady
    await this.pool.query({
      name: this.banQ.name,
      text: this.banQ.text,
      values: [key, Date.now() + durationMs]
    })
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (!this.ready) await this.tablesReady
    const now = Date.now()
    const result = await this.pool.query({
      name: this.recordViolationQ.name,
      text: this.recordViolationQ.text,
      values: [key, now + windowMs, now]
    })
    return result.rows[0].count
  }

  async reset(key: string): Promise<void> {
    if (!this.ready) await this.tablesReady
    await this.pool.query(this.resetHitsQ, [key])
    await this.pool.query(this.resetBansQ, [key])
    await this.pool.query(this.resetViolationsQ, [key])
  }

  private async cleanup(): Promise<void> {
    try {
      const now = Date.now()
      await this.pool.query(this.cleanupHitsQ, [now])
      await this.pool.query(this.cleanupBansQ, [now])
      await this.pool.query(this.cleanupViolationsQ, [now])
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
