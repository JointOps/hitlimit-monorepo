import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { SQL } from 'bun'
import { VALID_PREFIX, postgresStatements, slidingState, sendHitWithBan, tableCreator } from './sql/postgres.js'
import type { PostgresStatements } from './sql/postgres.js'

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

// pg caches a prepared statement by its name, so these never change.
function slidingNames(t: string): { write: string; read: string; refund: string } {
  return { write: `hl_sliding_${t}`, read: `hl_slidingread_${t}`, refund: `hl_slidingrefund_${t}` }
}

class PostgresStore implements HitLimitStore {
  readonly supportsCost = true
  private mode: DriverMode
  private client: SQL | null
  private pool: PgPoolLike | null
  private ownsClient: boolean
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private tablesReady: Promise<void> | null = null
  private readonly creating = tableCreator()
  private prefix = ''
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
  private readonly banExpiresQ: { name: string; text: string }
  private readonly slidingQ: { write: string; read: string; refund: string; names: { write: string; read: string; refund: string }; reset: string; cleanup: string }

  constructor(options: PostgresStoreOptions) {
    const { url, client, pool } = options

    // Validate: exactly one connection source required
    const provided = [url, client, pool].filter(v => v !== undefined)
    if (provided.length === 0) {
      throw new ConfigError('postgresStore requires exactly one of url, client, or pool')
    }
    if (provided.length > 1) {
      throw new ConfigError('postgresStore accepts only one of url, client, or pool')
    }

    // Validate tablePrefix before any SQL interpolation
    const t = options.tablePrefix ?? 'hitlimit'
    if (typeof t !== 'string' || !VALID_PREFIX.test(t)) {
      throw new ConfigError(`Invalid tablePrefix: ${t}`)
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
      this.prefix = t
      void this.tables()
    }

    // Pre-build all query text strings.
    // tablePrefix is validated above — safe to interpolate into SQL string literals.
    // User-supplied values (key, timestamps) are never in these strings; they go in the values array.
    const s: PostgresStatements = postgresStatements(t)
    this.hitQText = s.hit
    // a positive cost other than 1: the same upsert, adding $4 instead of 1.
    this.hitCostQText = s.hitCost
    // cost < 0 (a refund): only a live window changes, and never below 0.
    this.refundQText = s.refund
    // peek, and cost 0: read a live window.
    this.peekQText = s.peek
    this.violationQText = s.violation
    this.banSetQText = s.ban
    this.isBannedQText = s.isBanned
    this.resetHitsQ = s.reset[0]
    this.resetBansQ = s.reset[1]
    this.resetViolationsQ = s.reset[2]
    this.cleanupHitsQ = s.cleanup[0]
    this.cleanupBansQ = s.cleanup[1]
    this.cleanupViolationsQ = s.cleanup[2]


    // Named prepared statement descriptors (pg mode only — same text strings, with a cache name)
    this.hitQ = { name: `hl_hit_${t}`, text: this.hitQText }
    this.hitCostQ = { name: `hl_hitcost_${t}`, text: this.hitCostQText }
    this.refundQ = { name: `hl_refund_${t}`, text: this.refundQText }
    this.peekQ = { name: `hl_peek_${t}`, text: this.peekQText }
    this.violationQ = { name: `hl_viol_${t}`, text: this.violationQText }
    this.banSetQ = { name: `hl_banset_${t}`, text: this.banSetQText }
    this.hitWithBanQ = { name: `hl_hitban2_${t}`, text: s.hitWithBan }
    this.isBannedQ = { name: `hl_isbanned_${t}`, text: this.isBannedQText }
    this.banExpiresQ = { name: `hl_banexp_${t}`, text: s.banExpiresAt }
    this.slidingQ = { names: slidingNames(t), ...s.sliding, reset: s.reset[4], cleanup: s.cleanup[4] }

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
    return this.creating(() => this.sendDDL(t))
  }

  private async sendDDL(t: string): Promise<void> {
    const hitsDDL = `CREATE TABLE IF NOT EXISTS ${t}_hits (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL)`
    const bansDDL = `CREATE TABLE IF NOT EXISTS ${t}_bans (key TEXT PRIMARY KEY, expires_at BIGINT NOT NULL)`
    const violsDDL = `CREATE TABLE IF NOT EXISTS ${t}_violations (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL)`
    const bucketsDDL = `CREATE TABLE IF NOT EXISTS ${t}_buckets (key TEXT PRIMARY KEY, tokens DOUBLE PRECISION NOT NULL, updated_at DOUBLE PRECISION NOT NULL, expires_at BIGINT NOT NULL, allowed BOOLEAN NOT NULL DEFAULT TRUE)`
    const slidingDDL = postgresStatements(t).ddl[4]

    if (this.mode === 'bun') {
      await this.client!.unsafe(hitsDDL)
      await this.client!.unsafe(bansDDL)
      await this.client!.unsafe(violsDDL)
      await this.client!.unsafe(bucketsDDL)
      await this.client!.unsafe(slidingDDL)
    } else {
      await this.pool!.query(hitsDDL)
      await this.pool!.query(bansDDL)
      await this.pool!.query(violsDDL)
      await this.pool!.query(bucketsDDL)
      await this.pool!.query(slidingDDL)
    }
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (cost !== undefined && cost !== 1) return this.hitCost(key, windowMs, cost)
    if (!this.ready) await this.tables()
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
    if (!this.ready) await this.tables()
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
    if (!this.ready) await this.tables()
    const values = [key, Date.now()]
    const rows = this.mode === 'bun'
      ? await this.client!.unsafe(this.peekQText, values)
      : (await this.pool!.query({ name: this.peekQ.name, text: this.peekQText, values })).rows
    const row = rows[0]
    if (row === undefined) return null
    return { count: Number(row.count), resetAt: Number(row.reset_at) }
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    if (!this.ready) await this.tables()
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

  private async rows(name: string, text: string, values: unknown[]): Promise<any[]> {
    return this.mode === 'bun'
      ? await this.client!.unsafe(text, values)
      : (await this.pool!.query({ name, text, values })).rows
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
    return sendHitWithBan(async () => this.mode === 'bun'
      ? await this.client!.unsafe(this.hitWithBanQ.text, values)
      : (await this.pool!.query({ name: this.hitWithBanQ.name, text: this.hitWithBanQ.text, values })).rows, banExpiresAt)
  }

  async isBanned(key: string): Promise<boolean> {
    if (!this.ready) await this.tables()
    const now = Date.now()

    if (this.mode === 'bun') {
      const rows = await this.client!.unsafe(this.isBannedQText, [key, now])
      return rows.length > 0
    }

    const result = await this.pool!.query({ name: this.isBannedQ.name, text: this.isBannedQ.text, values: [key, now] })
    return result.rows.length > 0
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (!this.ready) await this.tables()
    const expiresAt = Date.now() + durationMs

    if (this.mode === 'bun') {
      await this.client!.unsafe(this.banSetQText, [key, expiresAt])
    } else {
      await this.pool!.query({ name: this.banSetQ.name, text: this.banSetQ.text, values: [key, expiresAt] })
    }
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (!this.ready) await this.tables()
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
    if (!this.ready) await this.tables()

    if (this.mode === 'bun') {
      await this.client!.unsafe(this.resetHitsQ, [key])
      await this.client!.unsafe(this.resetBansQ, [key])
      await this.client!.unsafe(this.resetViolationsQ, [key])
      await this.client!.unsafe(this.resetBucketsQ, [key])
      await this.client!.unsafe(this.slidingQ.reset, [key])
    } else {
      await this.pool!.query(this.resetHitsQ, [key])
      await this.pool!.query(this.resetBansQ, [key])
      await this.pool!.query(this.resetViolationsQ, [key])
      await this.pool!.query(this.resetBucketsQ, [key])
      await this.pool!.query(this.slidingQ.reset, [key])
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
        await this.client!.unsafe(this.slidingQ.cleanup)
      } else {
        await this.pool!.query(this.cleanupHitsQ, [now])
        await this.pool!.query(this.cleanupBansQ, [now])
        await this.pool!.query(this.cleanupViolationsQ, [now])
        await this.pool!.query(this.cleanupBucketsQ)
        await this.pool!.query(this.slidingQ.cleanup)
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
