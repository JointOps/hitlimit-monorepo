import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { postgresStatements, slidingState, decodeHitWithBan } from './postgres.js'
import type { PostgresStatements } from './postgres.js'
import { mysqlStatements, bucketValues } from './mysql.js'
import type { MySQLStatements } from './mysql.js'
import { sqliteStatements, slideStep, bucketStep } from './sqlite.js'
import type { SqliteStatements } from './sqlite.js'

export type SqlDialect = 'postgres' | 'mysql' | 'sqlite'

type Rows = Record<string, unknown>[]

export interface SqlQuery {
  /** Run one statement. Rows for SELECT / RETURNING, [] otherwise. */
  query(text: string, values: readonly unknown[]): Promise<Record<string, unknown>[]>
}

export interface SqlExecutor extends SqlQuery {
  /**
   * Run fn on one pinned connection, in a transaction that commits when fn resolves.
   *
   * What the store relies on:
   * - Every `tx.query` inside fn runs on that one connection, inside that transaction, and
   *   nothing else runs on the connection meanwhile. (A single-connection driver such as
   *   SQLite must queue other calls, `query` included, until the transaction ends.)
   * - When fn rejects, or the commit fails, the transaction is rolled back before the
   *   returned promise rejects with that error (as it is, or as the `cause` of a wrapper).
   *   The store runs the whole transaction again after a deadlock, a lock wait timeout or
   *   SQLITE_BUSY / SQLITE_LOCKED, so a rejected transaction must have left nothing behind.
   * - SQLite: begin it as a write transaction (`BEGIN IMMEDIATE`). The store reads a row,
   *   computes in JavaScript and writes it back; a deferred transaction would let two
   *   connections read the same row before either writes.
   * - MySQL: REPEATABLE READ (the default) and READ COMMITTED both work: the statements
   *   lock the rows they change, and each count is read back while the lock is held. Begin
   *   with a plain START TRANSACTION / BEGIN, not WITH CONSISTENT SNAPSHOT: hitWithBan reads
   *   the ban after it holds the row lock and needs a snapshot taken then.
   *
   * The store never nests transactions and never calls `query` from inside fn.
   */
  transaction<T>(fn: (tx: SqlQuery) => Promise<T>): Promise<T>
}

export interface SqlStoreOptions {
  /** Table name prefix, a plain SQL identifier. Default: 'hitlimit' */
  tablePrefix?: string
  /** Skip table creation (if you manage the schema yourself). Default: false */
  skipTableCreation?: boolean
  /** Interval in ms for deleting expired rows. Default: 60000 (1 minute) */
  cleanupInterval?: number
}

// --- errors -------------------------------------------------------------------------------

/** The error and the errors it wraps (`cause`), as ORMs wrap the driver's error. */
function chain(err: unknown): any[] {
  const errors: any[] = []
  let e: any = err
  while (e !== null && typeof e === 'object' && !errors.includes(e) && errors.length < 10) {
    errors.push(e)
    e = e.cause
  }
  return errors
}

/** code, errno, and the code an ORM reports for the database (Prisma's `meta.code`), as strings. */
const codes = (e: any): string[] => [e.code, e.errno, e.meta?.code].filter(c => c != null).map(String)
const message = (e: any): string => typeof e.message === 'string' ? e.message : ''

// MySQL deadlock / lock wait timeout, Postgres deadlock / serialization failure, Prisma's
// "write conflict or deadlock".
const TRANSIENT_CODES = new Set(['ER_LOCK_DEADLOCK', '1213', 'ER_LOCK_WAIT_TIMEOUT', '1205', '40P01', '40001', 'P2034'])
const TRANSIENT_MESSAGE = /deadlock|lock wait timeout|database (table )?is locked|SQLITE_(BUSY|LOCKED)/i

/** A lock conflict: the statement or transaction was rolled back and can run again. */
export function isTransientError(err: unknown): boolean {
  return chain(err).some(e =>
    codes(e).some(c => TRANSIENT_CODES.has(c) || /^SQLITE_(BUSY|LOCKED)/.test(c)) || TRANSIENT_MESSAGE.test(message(e)))
}

// Postgres undefined_table, MySQL ER_NO_SUCH_TABLE, Prisma "table does not exist".
const MISSING_CODES = new Set(['42P01', 'ER_NO_SUCH_TABLE', '1146', 'P2021'])
const MISSING_MESSAGE = /no such table|relation "[^"]*" does not exist|table \S+ does(n't| not) exist/i

export function isMissingTableError(err: unknown): boolean {
  return chain(err).some(e => codes(e).some(c => MISSING_CODES.has(c)) || MISSING_MESSAGE.test(message(e)))
}

const RETRIES = 5
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Runs `attempt` again, after a short random delay, while it fails with a lock conflict: up to RETRIES times. */
async function retrying<T>(attempt: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt()
    } catch (err) {
      if (!isTransientError(err)) throw err
      if (retry >= RETRIES) {
        throw new StoreError(`The database kept reporting a lock conflict (tried ${RETRIES + 1} times): ${message(err)}`, err as Error)
      }
      await sleep(1 + Math.random() * 10 * (retry + 1))
    }
  }
}

/** A flag as drivers and ORMs return it: true, 1, 1n, '1', 't', 'true'. */
function flag(x: unknown): boolean {
  if (typeof x === 'string') return x === '1' || x.toLowerCase() === 't' || x.toLowerCase() === 'true'
  if (typeof x === 'number') return x !== 0
  if (typeof x === 'bigint') return x !== 0n
  return x === true
}

const stored = (row: any): StoreResult => ({ count: Number(row.count), resetAt: Number(row.reset_at) })

function bucketResult(tokens: number, allowed: boolean, capacity: number, refillPerMs: number, cost: number): BucketResult {
  if (allowed) return { allowed: true, tokens, retryAfterMs: 0 }
  // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
  const retryAfterMs = cost > capacity
    ? Math.ceil(capacity / refillPerMs)
    : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
  return { allowed: false, tokens, retryAfterMs }
}

// --- the store ----------------------------------------------------------------------------

/** The statements every dialect has in the same shape: [key, now] for the reads, [key] for reset. */
interface Common {
  ddl: string[]
  peek: string
  isBanned: string
  banExpiresAt: string
  reset: string[]
}

/** Table setup, cleanup timer, retries, error translation and the common reads, shared by the three dialects. */
abstract class BaseSqlStore {
  readonly supportsCost = true
  private ready: boolean
  private tablesReady: Promise<void> | null = null
  private cleanupTimer: ReturnType<typeof setInterval> | null

  constructor(
    protected readonly ex: SqlExecutor,
    private readonly common: Common,
    private readonly tableNames: string[],
    private readonly skipTableCreation: boolean,
    cleanupInterval: number
  ) {
    this.ready = skipTableCreation
    if (!skipTableCreation) void this.tables()
    this.cleanupTimer = setInterval(() => { void this.cleanup().catch(() => { /* non-fatal */ }) }, cleanupInterval)
    if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref()
  }

  // As the driver stores: the schema is set up in the background from the constructor. A
  // failed attempt is never an unhandled rejection: it rejects the calls waiting for it,
  // and the next call tries again. One attempt at a time.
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
    for (const ddl of this.common.ddl) await this.q(ddl, [])
  }

  /** Runs a store operation once the tables are there, translating a missing table. */
  protected async run<T>(op: () => Promise<T>): Promise<T> {
    try {
      if (!this.ready) await this.tables()
      return await op()
    } catch (err) {
      throw this.translate(err)
    }
  }

  /** One statement on its own, retried on a lock conflict. */
  protected q(text: string, values: readonly unknown[]): Promise<Rows> {
    return retrying(() => this.ex.query(text, values))
  }

  /** One transaction, retried as a whole on a lock conflict. */
  protected tx<T>(fn: (tx: SqlQuery) => Promise<T>): Promise<T> {
    return retrying(() => this.ex.transaction(fn))
  }

  private translate(err: unknown): unknown {
    if (!this.skipTableCreation || !isMissingTableError(err)) return err
    const text = chain(err).map(e => `${message(e)} ${e.meta?.message ?? ''}`).join(' ')
    const named = this.tableNames.filter(t => new RegExp(`(?<![A-Za-z0-9_])${t}(?![A-Za-z0-9_])`).test(text))
    const table = named.length > 0 ? named.join(', ') : this.tableNames.join(', ')
    return new StoreError(
      `Table ${table} does not exist, and skipTableCreation is set: create the tables yourself, or leave skipTableCreation off and the store creates them. (${message(err)})`,
      err as Error
    )
  }

  protected async peekAt(key: string, now: number): Promise<StoreResult | null> {
    const row = (await this.q(this.common.peek, [key, now]))[0]
    return row === undefined ? null : stored(row)
  }

  peek(key: string): Promise<StoreResult | null> {
    return this.run(() => this.peekAt(key, Date.now()))
  }

  isBanned(key: string): Promise<boolean> {
    return this.run(async () => (await this.q(this.common.isBanned, [key, Date.now()])).length > 0)
  }

  banExpiresAt(key: string): Promise<number | null> {
    return this.run(async () => {
      const row = (await this.q(this.common.banExpiresAt, [key, Date.now()]))[0]
      return row === undefined ? null : Number(row.expires_at)
    })
  }

  reset(key: string): Promise<void> {
    return this.run(async () => { for (const text of this.common.reset) await this.q(text, [key]) })
  }

  protected abstract cleanup(): Promise<void>

  shutdown(): void {
    // The executor belongs to whoever created it: nothing of it is closed here.
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }
}

// Postgres: every operation is one statement, the same ones the Postgres store sends (its
// sliding window, token bucket and cleanup use the server's clock).
class PostgresSqlStore extends BaseSqlStore implements HitLimitStore {
  constructor(ex: SqlExecutor, private readonly s: PostgresStatements, prefix: string, skip: boolean, interval: number) {
    super(ex, s, ['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `${prefix}_${n}`), skip, interval)
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    return this.run(async () => {
      const now = Date.now()
      const resetAt = now + windowMs
      if (cost === undefined || cost === 1) return stored((await this.q(this.s.hit, [key, resetAt, now]))[0])
      const text = cost > 0 ? this.s.hitCost : cost < 0 ? this.s.refund : this.s.peek
      const values = cost > 0 ? [key, resetAt, now, cost] : cost < 0 ? [key, cost, now] : [key, now]
      const row = (await this.q(text, values))[0]
      // 0 and refunds start nothing: an unknown or expired key reads as an empty window.
      return row === undefined ? { count: 0, resetAt } : stored(row)
    })
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    return this.run(async () => {
      if (cost === 0) {
        const row = (await this.q(this.s.bucket.read, [key, capacity, refillPerMs]))[0]
        return { allowed: true, tokens: row === undefined ? capacity : Number(row.tokens), retryAfterMs: 0 }
      }
      const row = (await this.q(this.s.bucket.write, [key, capacity, refillPerMs, cost]))[0]
      return bucketResult(Number(row.tokens), flag(row.allowed), capacity, refillPerMs, cost)
    })
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    return this.run(async () => {
      if (cost > 0) {
        const row = (await this.q(this.s.sliding.write, [key, windowMs, limit, cost]))[0]
        return slidingState(row, windowMs, Number(row.ts), limit, cost, flag(row.allowed))
      }
      if (cost === 0) {
        const row = (await this.q(this.s.sliding.read, [key]))[0]
        return slidingState(row, windowMs, Number(row.now), limit, 0)
      }
      const row = (await this.q(this.s.sliding.refund, [key, windowMs, cost, window ?? null]))[0]
      return slidingState(row, windowMs, row === undefined ? Date.now() : Number(row.now), limit, cost, true)
    })
  }

  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    return this.run(async () => {
      const now = Date.now()
      const banExpiresAt = now + banDurationMs
      const rows = await this.q(this.s.hitWithBan, [key, now + windowMs, now, banExpiresAt, limit, banThreshold])
      return decodeHitWithBan(rows[0], banExpiresAt)
    })
  }

  ban(key: string, durationMs: number): Promise<void> {
    return this.run(async () => { await this.q(this.s.ban, [key, Date.now() + durationMs]) })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.run(async () => {
      const now = Date.now()
      return Number((await this.q(this.s.violation, [key, now + windowMs, now]))[0].count)
    })
  }

  protected async cleanup(): Promise<void> {
    const now = Date.now()
    for (const [i, text] of this.s.cleanup.entries()) await this.q(text, i < 3 ? [now] : [])
  }
}

/** Thrown inside a transaction to roll it back: the key turned out to be banned. */
class Banned extends Error {
  constructor(readonly expiresAt: number) {
    super('banned')
  }
}

// MySQL: the same statements as the MySQL store. A count is read back with LAST_INSERT_ID(),
// which belongs to the connection, so each upsert and its read run in one transaction; the
// upsert keeps the row locked until the read is done. No hitSliding, as the MySQL store.
class MySqlSqlStore extends BaseSqlStore implements HitLimitStore {
  constructor(ex: SqlExecutor, private readonly s: MySQLStatements, prefix: string, skip: boolean, interval: number) {
    super(ex, s, ['hits', 'bans', 'violations', 'buckets'].map(n => `${prefix}_${n}`), skip, interval)
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    return this.run(async () => {
      const now = Date.now()
      const resetAt = now + windowMs
      if (cost === 0) return (await this.peekAt(key, now)) ?? { count: 0, resetAt }
      return this.tx(async tx => {
        if (cost === undefined || cost === 1) {
          await tx.query(this.s.hit, [key, resetAt, now, now, resetAt])
        } else if (cost > 0) {
          await tx.query(this.s.hitCost, [key, cost, resetAt, now, cost, cost, now, resetAt])
        } else {
          // A refund changes only a live window, never below 0; the row it left (if any) is
          // read back under its lock.
          await tx.query(this.s.refund, [cost, key, now])
          const row = (await tx.query(this.s.peek, [key, now]))[0]
          return row === undefined ? { count: 0, resetAt } : stored(row)
        }
        return stored((await tx.query(this.s.hitRead, [key]))[0])
      })
    })
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    return this.run(async () => {
      const b = this.s.bucket
      const params = { key, cap: capacity, rate: refillPerMs, cost }
      if (cost === 0) {
        // A read: the same refill, nothing written and nothing created.
        const row = (await this.q(b.read, bucketValues(b.readOrder, params)))[0]
        return { allowed: true, tokens: row === undefined ? capacity : Number(row.tokens), retryAfterMs: 0 }
      }
      const row = await this.tx(async tx => {
        await tx.query(b.write, bucketValues(b.writeOrder, params))
        return (await tx.query(b.select, [key]))[0]
      })
      return bucketResult(Number(row.tokens), flag(row.allowed), capacity, refillPerMs, cost)
    })
  }

  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    return this.run(async () => {
      try {
        return await this.tx(async tx => {
          const now = Date.now()
          const resetAt = now + windowMs
          const banExpiresAt = now + banDurationMs
          // The hit first: its row lock orders this request after any other on the key, so
          // the ban read next (the transaction's first plain read, so its snapshot starts
          // here) sees a ban that one of them set. When there is one, the hit is undone by
          // rolling the transaction back. (The store's insert-unless-banned statement cannot
          // be used: whether it counted is only in the affected-row count, which the
          // executor does not return.)
          await tx.query(this.s.hit, [key, resetAt, now, now, resetAt])
          const row = (await tx.query(this.s.hitWithBan.read, [key, key, now]))[0]
          if (row.ban_expires_at != null) throw new Banned(Number(row.ban_expires_at))
          const hit = stored(row)
          if (hit.count <= limit) return { ...hit, banned: false, violations: 0, banExpiresAt: 0 }

          await tx.query(this.s.hitWithBan.violation, [key, banExpiresAt, now, now, banExpiresAt])
          const violations = Number((await tx.query(this.s.violationRead, [key]))[0].count)
          const banned = violations >= banThreshold
          if (banned) await tx.query(this.s.hitWithBan.ban, [key, banExpiresAt, banExpiresAt])
          return { ...hit, banned, violations, banExpiresAt: banned ? banExpiresAt : 0 }
        })
      } catch (err) {
        const ban = chain(err).find(e => e instanceof Banned) as Banned | undefined
        if (ban === undefined) throw err
        // Already banned: the request is blocked until the ban ends, so that is the reset.
        return { count: 0, resetAt: ban.expiresAt, banned: true, violations: 0, banExpiresAt: ban.expiresAt }
      }
    })
  }

  ban(key: string, durationMs: number): Promise<void> {
    return this.run(async () => {
      const expiresAt = Date.now() + durationMs
      await this.q(this.s.ban, [key, expiresAt, expiresAt])
    })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.run(() => this.tx(async tx => {
      const now = Date.now()
      const resetAt = now + windowMs
      await tx.query(this.s.violation, [key, resetAt, now, now, resetAt])
      return Number((await tx.query(this.s.violationRead, [key]))[0].count)
    }))
  }

  protected async cleanup(): Promise<void> {
    const now = Date.now()
    for (const [i, text] of this.s.cleanup.entries()) await this.q(text, i < 3 ? [now] : [])
  }
}

// SQLite: the SQLite store's statements and arithmetic (slideStep, bucketStep) with the
// application's clock. Each read-compute-write runs in one (immediate) transaction; the
// clock is read inside it, once the write lock is held.
class SqliteSqlStore extends BaseSqlStore implements HitLimitStore {
  constructor(ex: SqlExecutor, private readonly s: SqliteStatements, prefix: string, skip: boolean, interval: number) {
    super(ex, s, [prefix, ...['bans', 'violations', 'sliding', 'buckets'].map(n => `${prefix}_${n}`)], skip, interval)
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    return this.run(async () => {
      if (cost === 0) {
        const now = Date.now()
        return (await this.peekAt(key, now)) ?? { count: 0, resetAt: now + windowMs }
      }
      return this.tx(async tx => {
        const now = Date.now()
        const resetAt = now + windowMs
        if (cost === undefined || cost === 1) {
          await tx.query(this.s.hit, [key, resetAt, now, now])
        } else if (cost > 0) {
          await tx.query(this.s.hitCost, [key, cost, resetAt, now, now])
        } else {
          // Refunds start nothing for an unknown or expired key.
          await tx.query(this.s.refund, [cost, key, now])
          const row = (await tx.query(this.s.peek, [key, now]))[0]
          return row === undefined ? { count: 0, resetAt } : stored(row)
        }
        return stored((await tx.query(this.s.hitRead, [key]))[0])
      })
    })
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    return this.run(async () => {
      if (cost === 0) {
        // A read: no transaction, no write, and nothing created for an unknown key.
        const row = (await this.q(this.s.bucket.get, [key]))[0]
        return bucketStep(row, Date.now(), capacity, refillPerMs, 0).result
      }
      return this.tx(async tx => {
        const now = Date.now()
        const row = (await tx.query(this.s.bucket.get, [key]))[0]
        const { result, write, remove } = bucketStep(row, now, capacity, refillPerMs, cost)
        if (remove) await tx.query(this.s.bucket.delete, [key])
        else if (write) await tx.query(this.s.bucket.set, [key, ...write])
        return result
      })
    })
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    return this.run(async () => {
      if (cost === 0) {
        // A read needs no transaction and writes nothing
        const now = Date.now()
        const row = (await this.q(this.s.sliding.get, [key]))[0]
        return slideStep(row, now, windowMs, limit, 0, undefined).result
      }
      return this.tx(async tx => {
        const now = Date.now()
        const row = (await tx.query(this.s.sliding.get, [key]))[0]
        const { result, write } = slideStep(row, now, windowMs, limit, cost, window)
        if (write) await tx.query(this.s.sliding.set, [key, ...write])
        return result
      })
    })
  }

  // Ban check, hit, violation and ban in one transaction, as the SQLite store.
  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    return this.run(() => this.tx(async tx => {
      const now = Date.now()
      const ban = (await tx.query(this.s.banExpiresAt, [key, now]))[0]
      if (ban !== undefined) {
        const expiresAt = Number(ban.expires_at)
        return { count: 0, resetAt: expiresAt, banned: true, violations: 0, banExpiresAt: expiresAt }
      }
      await tx.query(this.s.hit, [key, now + windowMs, now, now])
      const hit = stored((await tx.query(this.s.hitRead, [key]))[0])
      if (hit.count <= limit) return { ...hit, banned: false, violations: 0, banExpiresAt: 0 }

      const banExpiresAt = now + banDurationMs
      const violations = await this.violationIn(tx, key, banDurationMs, now)
      if (violations >= banThreshold) {
        await tx.query(this.s.ban, [key, banExpiresAt])
        return { ...hit, banned: true, violations, banExpiresAt }
      }
      return { ...hit, banned: false, violations, banExpiresAt: 0 }
    }))
  }

  private async violationIn(tx: SqlQuery, key: string, windowMs: number, now: number): Promise<number> {
    await tx.query(this.s.violation, [key, now + windowMs, now, now])
    const row = (await tx.query(this.s.violationRead, [key]))[0]
    return row === undefined ? 1 : Number(row.count)
  }

  ban(key: string, durationMs: number): Promise<void> {
    return this.run(async () => { await this.q(this.s.ban, [key, Date.now() + durationMs]) })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.run(() => this.tx(tx => this.violationIn(tx, key, windowMs, Date.now())))
  }

  protected async cleanup(): Promise<void> {
    const now = Date.now()
    for (const text of this.s.cleanup) await this.q(text, [now])
  }
}

/**
 * A store over any SQL client that can run a statement and a transaction (an ORM, a pool,
 * a driver of your own). The statements, clock and capabilities are those of the built-in
 * store of the dialect: Postgres and MySQL count on the database server's clock where their
 * stores do, SQLite on this process's clock; `sqlStore('mysql', ...)` has no hitSliding.
 * A tablePrefix that is not a plain identifier throws a ConfigError before any query runs.
 * `shutdown()` stops the cleanup timer and closes nothing: the executor's owner does that.
 */
export function sqlStore(dialect: SqlDialect, executor: SqlExecutor, options: SqlStoreOptions = {}): HitLimitStore {
  const prefix = options.tablePrefix ?? 'hitlimit'
  const skip = options.skipTableCreation ?? false
  const interval = options.cleanupInterval ?? 60_000
  switch (dialect) {
    case 'postgres': return new PostgresSqlStore(executor, postgresStatements(prefix), prefix, skip, interval)
    case 'mysql': return new MySqlSqlStore(executor, mysqlStatements(prefix), prefix, skip, interval)
    case 'sqlite': return new SqliteSqlStore(executor, sqliteStatements(prefix), prefix, skip, interval)
    default: throw new ConfigError(`Unknown SQL dialect: ${String(dialect)}`)
  }
}
