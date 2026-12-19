import type { BucketResult, HitLimitStore, HitWithBanResult, StoreResult } from '@joint-ops/hitlimit-types'
import { SQL } from 'bun'

const VALID_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*$/

type PgPoolLike = {
  query(query: string, values?: any[]): Promise<{ rows: any[]; rowCount?: number | null }>
  query(query: { name?: string; text: string; values?: any[] }): Promise<{ rows: any[]; rowCount?: number | null }>
}

type DriverMode = 'bun' | 'pg'

export interface PostgresStoreOptions {
  /** Connection string. Store creates and owns a Bun native SQL client. */
  url?: string
  /** Caller-owned Bun native SQL client. Store uses it but does not close it. */
  client?: SQL
  /**
   * @deprecated Use `url` or `client` in @joint-ops/hitlimit-bun.
   * Legacy pg.Pool support. Store uses it but does not close it.
   */
  pool?: PgPoolLike
  tablePrefix?: string
  cleanupInterval?: number
  skipTableCreation?: boolean
}

function decodeHitWithBan(row: any, banExpiresAt: number): HitWithBanResult {
  if (row.ban_expires_at != null) {
    // Already banned: the request is blocked until the ban ends, so that is the reset.
    const expiresAt = Number(row.ban_expires_at)
    return { count: 0, resetAt: expiresAt, banned: true, violations: 0, banExpiresAt: expiresAt }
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
  private mode: DriverMode
  private client: SQL | null
  private pool: PgPoolLike | null
  private ownsClient: boolean
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private tablesReady: Promise<void> | null = null
  private ready: boolean

  // Pre-built query text strings (constructed once at init, reused every call)
  private readonly hitQText: string
  private readonly hitCostQText: string
  private readonly refundQText: string
  private readonly peekQText: string
  private readonly violationQText: string
  private readonly banSetQText: string
  private readonly isBannedQText: string
  private readonly resetHitsQ: string
  private readonly resetBansQ: string
  private readonly resetViolationsQ: string
  private readonly cleanupHitsQ: string
  private readonly cleanupBansQ: string
  private readonly cleanupViolationsQ: string

  // Named prepared statement objects (pg mode only — pg driver caches these server-side by name)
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

  constructor(options: PostgresStoreOptions) {
    const { url, client, pool } = options

    // Validate: exactly one connection source required
    const provided = [url, client, pool].filter(v => v !== undefined)
    if (provided.length === 0) {
      throw new Error('postgresStore requires exactly one of url, client, or pool')
    }
    if (provided.length > 1) {
      throw new Error('postgresStore accepts only one of url, client, or pool')
    }

    // Validate tablePrefix before any SQL interpolation
    const t = options.tablePrefix ?? 'hitlimit'
    if (!VALID_PREFIX.test(t)) {
      throw new Error(`Invalid tablePrefix: ${t}`)
    }

    // url: create and own a Bun native SQL client.
    // client: use a caller-owned Bun native SQL client.
    // pool: legacy pg.Pool path kept for backwards compatibility.
    if (url !== undefined) {
      this.mode = 'bun'
      this.client = new SQL(url)
      this.pool = null
      this.ownsClient = true
    } else if (client !== undefined) {
      this.mode = 'bun'
      this.client = client
      this.pool = null
      this.ownsClient = false
    } else {
      this.mode = 'pg'
      this.client = null
      this.pool = pool!
      this.ownsClient = false
    }

    // Table creation (deferred — resolved before first query)
    if (options.skipTableCreation) {
      this.ready = true
    } else {
      this.ready = false
      this.tablesReady = this.createTables(t).then(() => { this.ready = true })
    }

    // Pre-build all query text strings.
    // tablePrefix is validated above — safe to interpolate into SQL string literals.
    // User-supplied values (key, timestamps) are never in these strings; they go in the values array.
    this.hitQText = `INSERT INTO ${t}_hits (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3 THEN 1 ELSE ${t}_hits.count + 1 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3 THEN $2 ELSE ${t}_hits.reset_at END RETURNING count, reset_at`
    // a positive cost other than 1: the same upsert, adding $4 instead of 1.
    this.hitCostQText = `INSERT INTO ${t}_hits (key, count, reset_at) VALUES ($1, $4, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3 THEN $4 ELSE ${t}_hits.count + $4 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3 THEN $2 ELSE ${t}_hits.reset_at END RETURNING count, reset_at`
    // cost < 0 (a refund): only a live window changes, and never below 0.
    this.refundQText = `UPDATE ${t}_hits SET count = GREATEST(count + $2, 0) WHERE key = $1 AND reset_at > $3 RETURNING count, reset_at`
    // peek, and cost 0: read a live window.
    this.peekQText = `SELECT count, reset_at FROM ${t}_hits WHERE key = $1 AND reset_at > $2`
    this.violationQText = `INSERT INTO ${t}_violations (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_violations.reset_at <= $3 THEN 1 ELSE ${t}_violations.count + 1 END, reset_at = CASE WHEN ${t}_violations.reset_at <= $3 THEN $2 ELSE ${t}_violations.reset_at END RETURNING count`
    this.banSetQText = `INSERT INTO ${t}_bans (key, expires_at) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET expires_at = $2`
    this.isBannedQText = `SELECT 1 FROM ${t}_bans WHERE key = $1 AND expires_at > $2`
    this.resetHitsQ = `DELETE FROM ${t}_hits WHERE key = $1`
    this.resetBansQ = `DELETE FROM ${t}_bans WHERE key = $1`
    this.resetViolationsQ = `DELETE FROM ${t}_violations WHERE key = $1`
    this.cleanupHitsQ = `DELETE FROM ${t}_hits WHERE reset_at <= $1`
    this.cleanupBansQ = `DELETE FROM ${t}_bans WHERE expires_at <= $1`
    this.cleanupViolationsQ = `DELETE FROM ${t}_violations WHERE reset_at <= $1`

    // Named prepared statement descriptors (pg mode only — same text strings, with a cache name)
    this.hitQ = { name: `hl_hit_${t}`, text: this.hitQText }
    this.hitCostQ = { name: `hl_hitcost_${t}`, text: this.hitCostQText }
    this.refundQ = { name: `hl_refund_${t}`, text: this.refundQText }
    this.peekQ = { name: `hl_peek_${t}`, text: this.peekQText }
    this.violationQ = { name: `hl_viol_${t}`, text: this.violationQText }
    this.banSetQ = { name: `hl_banset_${t}`, text: this.banSetQText }
    // Ban check, hit, violation count and ban in one statement and one round
    // trip. Each step is a CTE that only runs when the one before it says so:
    // no hit while banned, no violation unless over the limit, no ban unless
    // the threshold is reached.
    this.hitWithBanQ = { name: `hl_hitban_${t}`, text: `WITH b AS (SELECT expires_at FROM ${t}_bans WHERE key = $1::text AND expires_at > $3::bigint), h AS (INSERT INTO ${t}_hits (key, count, reset_at) SELECT $1::text, 1, $2::bigint WHERE NOT EXISTS (SELECT 1 FROM b) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3::bigint THEN 1 ELSE ${t}_hits.count + 1 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3::bigint THEN $2::bigint ELSE ${t}_hits.reset_at END RETURNING count, reset_at), v AS (INSERT INTO ${t}_violations (key, count, reset_at) SELECT $1::text, 1, $4::bigint FROM h WHERE h.count > $5::int ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_violations.reset_at <= $3::bigint THEN 1 ELSE ${t}_violations.count + 1 END, reset_at = CASE WHEN ${t}_violations.reset_at <= $3::bigint THEN $4::bigint ELSE ${t}_violations.reset_at END RETURNING count), nb AS (INSERT INTO ${t}_bans (key, expires_at) SELECT $1::text, $4::bigint FROM v WHERE v.count >= $6::int ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at RETURNING expires_at) SELECT (SELECT expires_at FROM b) AS ban_expires_at, (SELECT count FROM h) AS count, (SELECT reset_at FROM h) AS reset_at, (SELECT count FROM v) AS violations, (SELECT 1 FROM nb) AS newly_banned` }
    this.isBannedQ = { name: `hl_isbanned_${t}`, text: this.isBannedQText }

    // Token bucket: one upsert does the refill, the decision and the take, using the
    // server's clock. `allowed` is stored with the row only so RETURNING can report the
    // decision. A row whose expires_at has passed is a full bucket; cleanup deletes it.
    const cap = '$2::float8'
    const rate = '$3::float8'
    const cost = '$4::float8'
    const avail = `LEAST(${cap}, b.tokens + GREATEST(0, EXCLUDED.updated_at - b.updated_at) * ${rate})`
    const taken = `CASE WHEN ${avail} >= ${cost} THEN LEAST(${cap}, ${avail} - ${cost}) ELSE ${avail} END`
    const fresh = `CASE WHEN ${cap} >= ${cost} THEN LEAST(${cap}, ${cap} - ${cost}) ELSE ${cap} END`
    const bucketText = `WITH c AS (SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now) INSERT INTO ${t}_buckets AS b (key, tokens, updated_at, expires_at, allowed) SELECT $1::text, ${fresh}, c.now, ceil(c.now + (${cap} - ${fresh}) / ${rate})::bigint, ${cap} >= ${cost} FROM c ON CONFLICT (key) DO UPDATE SET tokens = ${taken}, updated_at = GREATEST(b.updated_at, EXCLUDED.updated_at), expires_at = ceil(EXCLUDED.updated_at + (${cap} - ${taken}) / ${rate})::bigint, allowed = ${avail} >= ${cost} RETURNING tokens, allowed`
    // cost 0: read with the same refill, writing nothing.
    const bucketReadText = `SELECT LEAST($2::float8, tokens + GREATEST(0, (extract(epoch FROM clock_timestamp()) * 1000)::float8 - updated_at) * $3::float8) AS tokens FROM ${t}_buckets WHERE key = $1::text`
    this.bucketQ = { name: `hl_bucket_${t}`, text: bucketText }
    this.bucketReadQ = { name: `hl_bucketread_${t}`, text: bucketReadText }
    this.resetBucketsQ = `DELETE FROM ${t}_buckets WHERE key = $1`
    this.cleanupBucketsQ = `DELETE FROM ${t}_buckets WHERE expires_at <= (extract(epoch FROM clock_timestamp()) * 1000)`

    const interval = options.cleanupInterval ?? 60_000
    this.cleanupTimer = setInterval(() => this.cleanup(), interval)
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref()
    }
  }

  private async createTables(t: string): Promise<void> {
    const hitsDDL = `CREATE TABLE IF NOT EXISTS ${t}_hits (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL)`
    const bansDDL = `CREATE TABLE IF NOT EXISTS ${t}_bans (key TEXT PRIMARY KEY, expires_at BIGINT NOT NULL)`
    const violsDDL = `CREATE TABLE IF NOT EXISTS ${t}_violations (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL)`
    const bucketsDDL = `CREATE TABLE IF NOT EXISTS ${t}_buckets (key TEXT PRIMARY KEY, tokens DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL, expires_at BIGINT NOT NULL, allowed BOOLEAN NOT NULL DEFAULT TRUE)`

    if (this.mode === 'bun') {
      await this.client!.unsafe(hitsDDL)
      await this.client!.unsafe(bansDDL)
      await this.client!.unsafe(violsDDL)
      await this.client!.unsafe(bucketsDDL)
    } else {
      await this.pool!.query(hitsDDL)
      await this.pool!.query(bansDDL)
      await this.pool!.query(violsDDL)
      await this.pool!.query(bucketsDDL)
    }
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    if (!this.ready) await this.tablesReady
    const now = Date.now()
    const resetAt = now + windowMs

    if (this.mode === 'bun') {
      const rows = await this.client!.unsafe(this.hitQText, [key, resetAt, now])
      return { count: Number(rows[0].count), resetAt: Number(rows[0].reset_at) }
    }

    const result = await this.pool!.query({ name: this.hitQ.name, text: this.hitQ.text, values: [key, resetAt, now] })
    return { count: Number(result.rows[0].count), resetAt: Number(result.rows[0].reset_at) }
  }

  private async hitCost(key: string, windowMs: number, cost: number): Promise<StoreResult> {
    if (!this.ready) await this.tablesReady
    const now = Date.now()
    const resetAt = now + windowMs
    const q = cost > 0 ? this.hitCostQ : cost < 0 ? this.refundQ : this.peekQ
    const values = cost > 0 ? [key, resetAt, now, cost] : cost < 0 ? [key, cost, now] : [key, now]
    const rows = this.mode === 'bun'
      ? await this.client!.unsafe(q.text, values)
      : (await this.pool!.query({ name: q.name, text: q.text, values })).rows
    const row = rows[0]
    // 0 and refunds start nothing: an unknown or expired key reads as an empty window.
    if (row === undefined) return { count: 0, resetAt }
    return { count: Number(row.count), resetAt: Number(row.reset_at) }
  }

  async peek(key: string): Promise<StoreResult | null> {
    if (!this.ready) await this.tablesReady
    const values = [key, Date.now()]
    const rows = this.mode === 'bun'
      ? await this.client!.unsafe(this.peekQText, values)
      : (await this.pool!.query({ name: this.peekQ.name, text: this.peekQText, values })).rows
    const row = rows[0]
    if (row === undefined) return null
    return { count: Number(row.count), resetAt: Number(row.reset_at) }
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    if (!this.ready) await this.tablesReady
    if (cost === 0) {
      const values = [key, capacity, refillPerMs]
      const rows = this.mode === 'bun'
        ? await this.client!.unsafe(this.bucketReadQ.text, values)
        : (await this.pool!.query({ name: this.bucketReadQ.name, text: this.bucketReadQ.text, values })).rows
      return { allowed: true, tokens: rows[0] === undefined ? capacity : Number(rows[0].tokens), retryAfterMs: 0 }
    }
    const values = [key, capacity, refillPerMs, cost]
    const rows = this.mode === 'bun'
      ? await this.client!.unsafe(this.bucketQ.text, values)
      : (await this.pool!.query({ name: this.bucketQ.name, text: this.bucketQ.text, values })).rows
    const tokens = Number(rows[0].tokens)
    if (rows[0].allowed) return { allowed: true, tokens, retryAfterMs: 0 }
    // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { allowed: false, tokens, retryAfterMs }
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    if (!this.ready) await this.tablesReady
    const now = Date.now()
    const resetAt = now + windowMs
    const banExpiresAt = now + banDurationMs
    const values = [key, resetAt, now, banExpiresAt, limit, banThreshold]

    if (this.mode === 'bun') {
      const rows = await this.client!.unsafe(this.hitWithBanQ.text, values)
      return decodeHitWithBan(rows[0], banExpiresAt)
    }

    const result = await this.pool!.query({ name: this.hitWithBanQ.name, text: this.hitWithBanQ.text, values })
    return decodeHitWithBan(result.rows[0], banExpiresAt)
  }

  async isBanned(key: string): Promise<boolean> {
    if (!this.ready) await this.tablesReady
    const now = Date.now()

    if (this.mode === 'bun') {
      const rows = await this.client!.unsafe(this.isBannedQText, [key, now])
      return rows.length > 0
    }

    const result = await this.pool!.query({ name: this.isBannedQ.name, text: this.isBannedQ.text, values: [key, now] })
    return result.rows.length > 0
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (!this.ready) await this.tablesReady
    const expiresAt = Date.now() + durationMs

    if (this.mode === 'bun') {
      await this.client!.unsafe(this.banSetQText, [key, expiresAt])
    } else {
      await this.pool!.query({ name: this.banSetQ.name, text: this.banSetQ.text, values: [key, expiresAt] })
    }
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (!this.ready) await this.tablesReady
    const now = Date.now()
    const resetAt = now + windowMs

    if (this.mode === 'bun') {
      const rows = await this.client!.unsafe(this.violationQText, [key, resetAt, now])
      return Number(rows[0].count)
    }

    const result = await this.pool!.query({ name: this.violationQ.name, text: this.violationQ.text, values: [key, resetAt, now] })
    return Number(result.rows[0].count)
  }

  async reset(key: string): Promise<void> {
    if (!this.ready) await this.tablesReady

    if (this.mode === 'bun') {
      await this.client!.unsafe(this.resetHitsQ, [key])
      await this.client!.unsafe(this.resetBansQ, [key])
      await this.client!.unsafe(this.resetViolationsQ, [key])
      await this.client!.unsafe(this.resetBucketsQ, [key])
    } else {
      await this.pool!.query(this.resetHitsQ, [key])
      await this.pool!.query(this.resetBansQ, [key])
      await this.pool!.query(this.resetViolationsQ, [key])
      await this.pool!.query(this.resetBucketsQ, [key])
    }
  }

  private async cleanup(): Promise<void> {
    try {
      const now = Date.now()
      if (this.mode === 'bun') {
        await this.client!.unsafe(this.cleanupHitsQ, [now])
        await this.client!.unsafe(this.cleanupBansQ, [now])
        await this.client!.unsafe(this.cleanupViolationsQ, [now])
        await this.client!.unsafe(this.cleanupBucketsQ)
      } else {
        await this.pool!.query(this.cleanupHitsQ, [now])
        await this.pool!.query(this.cleanupBansQ, [now])
        await this.pool!.query(this.cleanupViolationsQ, [now])
        await this.pool!.query(this.cleanupBucketsQ)
      }
    } catch { /* Cleanup failures are non-fatal */ }
  }

  async shutdown(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
    // Only close a client the store created from url. Never close caller-owned client or pool.
    if (this.ownsClient && this.client) {
      await this.client.close()
    }
  }
}

export function postgresStore(options: PostgresStoreOptions): HitLimitStore {
  return new PostgresStore(options)
}
