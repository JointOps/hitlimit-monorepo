import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { postgresStatements, slidingState, sendHitWithBan, tableCreator, errorChain } from './postgres.js'
import type { PostgresStatements } from './postgres.js'
import { mysqlStatements, bucketValues, convertMySQLKeyColumns, checkMySQLKey } from './mysql.js'
import type { MySQLStatements } from './mysql.js'
import { sqliteStatements, slideStep, bucketStep } from './sqlite.js'
import type { SqliteStatements } from './sqlite.js'

export type SqlDialect = 'postgres' | 'mysql' | 'sqlite'

type Rows = Record<string, unknown>[]

export interface SqlQuery {
  /**
   * Run one statement and resolve with its rows.
   *
   * - `text` is sent verbatim, with `values` bound to its positional placeholders: `$1`,
   *   `$2`, ... for Postgres, `?` for MySQL and SQLite. Do not re-parameterise it, rewrite
   *   the placeholders or interpolate the values into the text.
   * - Each row is an object keyed by the column aliases exactly as the statement writes them
   *   (`count`, `reset_at`, `ban_expires_at`, ...). Values may come back as numbers, bigints,
   *   numeric strings or driver booleans: the store converts them.
   * - SELECT and `RETURNING` statements resolve with their rows (`[]` when none match);
   *   every other statement resolves with `[]`.
   * - Outside `transaction`, each call commits on its own (autocommit).
   */
  query(text: string, values: readonly unknown[]): Promise<Record<string, unknown>[]>
}

export interface SqlExecutor extends SqlQuery {
  /**
   * Run fn on one pinned connection, in a transaction that commits when fn resolves.
   *
   * What the store relies on:
   * - Begin a plain read-write transaction (`BEGIN` / `START TRANSACTION`) at the default or
   *   READ COMMITTED isolation. SQLite: a write transaction (`BEGIN IMMEDIATE`): the store
   *   reads a row, computes in JavaScript and writes it back, and a deferred transaction
   *   would let two connections read the same row before either writes. MySQL: a count is
   *   read back from the row this transaction has just written, and hitWithBan reads the ban
   *   with a locking read, so a snapshot taken early (WITH CONSISTENT SNAPSHOT, or a read of
   *   your own before fn) does not change a count or miss a ban.
   * - Every `tx.query` inside fn runs on that one connection, inside that transaction, and
   *   nothing else runs on the connection meanwhile. (A single-connection driver such as
   *   SQLite must queue other calls, `query` included, until the transaction ends.)
   * - When fn resolves, commit, then resolve with fn's value. When fn rejects, roll back,
   *   then reject with that same error (as it is, or as the `cause` of a wrapper); when the
   *   commit fails, reject with the commit's error. A rejected transaction must have left
   *   nothing behind: the store runs the whole transaction again after a deadlock, a lock
   *   wait timeout or SQLITE_BUSY / SQLITE_LOCKED (unless `nested` is set).
   *
   * The store never nests transactions and never calls `query` from inside fn.
   *
   * Postgres also creates its tables in one (`skipTableCreation` aside): an advisory lock,
   * then each CREATE TABLE IF NOT EXISTS. An executor that has no transactions (an HTTP or
   * proxy driver) may reject from `transaction` without calling fn: the store then creates
   * the tables with `query`, one statement at a time, and every other Postgres operation
   * is a single `query` anyway. Not when `nested` is set: there the rejection is the
   * store's error.
   */
  transaction<T>(fn: (tx: SqlQuery) => Promise<T>): Promise<T>
  /**
   * SQLite, for a synchronous driver: the same transaction from BEGIN to COMMIT in one go. The
   * store then uses it instead of `transaction`. The connection is usually the application's
   * own, and with a transaction left open across an `await` the application's statements would
   * run inside it, and be undone when it is rolled back.
   */
  transactionSync?<T>(fn: (query: (text: string, values: readonly unknown[]) => Record<string, unknown>[]) => T): T
  /**
   * Set to true when this executor runs inside a transaction its caller already opened
   * (its `transaction` is a savepoint, or reuses the caller's transaction). The store then
   * never retries: a deadlock may have rolled back the caller's whole transaction, and a
   * retry would run outside it and report success. A lock conflict is thrown at once as a
   * StoreError (its `cause` is the driver's error), for the caller to retry its own
   * transaction. Default: false.
   */
  readonly nested?: boolean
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
const chain = errorChain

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

/**
 * Runs `attempt` again, after a short random delay, while it fails with a lock conflict: up
 * to RETRIES times. Never inside a caller's transaction (`nested`): the first lock conflict
 * is thrown as a StoreError.
 */
async function retrying<T>(attempt: () => Promise<T>, nested: boolean): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt()
    } catch (err) {
      if (!isTransientError(err)) throw err
      if (nested) {
        throw new StoreError(`The database reported a lock conflict inside the caller's transaction, which may have been rolled back; not retried: ${message(err)}`, err as Error)
      }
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
  /** Postgres: taken before `ddl`, in one transaction with it. */
  ddlLock?: string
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
  /** Postgres: the executor's transaction rejected before fn ran, and `query` works. */
  private noTransaction = false
  private readonly creating = tableCreator()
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
    await this.createSchema()
    await this.afterCreate()
  }

  // Each statement on its own, but for Postgres (`ddlLock`). There, stores that start
  // together (several processes, a new database) would all find no table and all create
  // it, and all but one would fail on the system catalog's unique index. So the tables are
  // created in one transaction that first takes an advisory lock on the prefix (only while
  // a table is missing: a store made later locks nothing). The stores create in turn, and
  // each one after the first finds the tables there. Nothing fails, which matters inside a
  // caller's transaction (`nested`), where the lock is held until that transaction ends and
  // an error would have had to be rolled back. A store that creates without the lock (the
  // driver stores, hitlimit 2.0.0) can still win the race: that error rolled the
  // transaction (or the executor's savepoint) back, and the creation runs again.
  //
  // An executor without transactions (Drizzle's HTTP and proxy drivers) rejects before
  // anything was sent. The tables are then created as the driver stores create them: each
  // statement on its own, and the creation sent again when it lost the race. Once a
  // statement has gone through that way, the transaction is not tried again by this store.
  // (A database that is down fails both ways and decides nothing.) Never inside a caller's
  // transaction: without a savepoint, a lost race would abort it.
  private async createSchema(): Promise<void> {
    const { ddl, ddlLock } = this.common
    if (ddlLock === undefined) {
      for (const text of ddl) await this.q(text, [])
      return
    }
    if (!this.noTransaction) {
      let sent = false
      try {
        await this.creating(() => this.tx(async tx => {
          sent = true
          await tx.query(ddlLock, [])
          for (const text of ddl) await tx.query(text, [])
        }))
        return
      } catch (err) {
        if (sent || this.ex.nested === true) throw err
      }
    }
    await this.creating(async () => {
      for (const text of ddl) {
        await this.q(text, [])
        this.noTransaction = true
      }
    })
  }

  /** Runs once the tables are there, before the store is ready. */
  protected async afterCreate(): Promise<void> {}

  /**
   * Runs a store operation on `key` once the tables are there. Every error leaves as a
   * StoreError (or the ConfigError it is): a missing table is named, and any other error
   * keeps its message and is the StoreError's `cause`.
   */
  protected async run<T>(key: string, op: () => Promise<T>): Promise<T> {
    try {
      this.checkKey(key)
      if (!this.ready) await this.tables()
      return await op()
    } catch (err) {
      const e = this.translate(err)
      if (e instanceof StoreError || e instanceof ConfigError) throw e
      throw new StoreError(`The database call failed: ${message(e) || String(e)}`, e as Error)
    }
  }

  /** Throws a StoreError for a key the tables cannot hold. */
  protected checkKey(_key: string): void {}

  /** One statement on its own, retried on a lock conflict. */
  protected q(text: string, values: readonly unknown[]): Promise<Rows> {
    return retrying(() => this.ex.query(text, values), this.ex.nested === true)
  }

  /** One transaction, retried as a whole on a lock conflict. */
  protected tx<T>(fn: (tx: SqlQuery) => Promise<T>): Promise<T> {
    return retrying(() => this.ex.transaction(fn), this.ex.nested === true)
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
    return this.run(key, () => this.peekAt(key, Date.now()))
  }

  isBanned(key: string): Promise<boolean> {
    return this.run(key, async () => (await this.q(this.common.isBanned, [key, Date.now()])).length > 0)
  }

  banExpiresAt(key: string): Promise<number | null> {
    return this.run(key, async () => {
      const row = (await this.q(this.common.banExpiresAt, [key, Date.now()]))[0]
      return row === undefined ? null : Number(row.expires_at)
    })
  }

  reset(key: string): Promise<void> {
    return this.run(key, async () => { for (const text of this.common.reset) await this.q(text, [key]) })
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
// sliding window, token bucket and cleanup use the server's clock). hitWithBan's is sent
// again when the key had a hits row but no bans row to read: usually the second call for a key.
class PostgresSqlStore extends BaseSqlStore implements HitLimitStore {
  constructor(ex: SqlExecutor, private readonly s: PostgresStatements, prefix: string, skip: boolean, interval: number) {
    super(ex, s, ['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `${prefix}_${n}`), skip, interval)
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    return this.run(key, async () => {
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
    return this.run(key, async () => {
      if (cost === 0) {
        const row = (await this.q(this.s.bucket.read, [key, capacity, refillPerMs]))[0]
        return { allowed: true, tokens: row === undefined ? capacity : Number(row.tokens), retryAfterMs: 0 }
      }
      const row = (await this.q(this.s.bucket.write, [key, capacity, refillPerMs, cost]))[0]
      return bucketResult(Number(row.tokens), flag(row.allowed), capacity, refillPerMs, cost)
    })
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    return this.run(key, async () => {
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
    return this.run(key, async () => {
      const now = Date.now()
      const banExpiresAt = now + banDurationMs
      const values = [key, now + windowMs, now, banExpiresAt, limit, banThreshold]
      return sendHitWithBan(() => this.q(this.s.hitWithBan, values), banExpiresAt)
    })
  }

  ban(key: string, durationMs: number): Promise<void> {
    return this.run(key, async () => { await this.q(this.s.ban, [key, Date.now() + durationMs]) })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.run(key, async () => {
      const now = Date.now()
      return Number((await this.q(this.s.violation, [key, now + windowMs, now]))[0].count)
    })
  }

  protected async cleanup(): Promise<void> {
    const now = Date.now()
    for (const [i, text] of this.s.cleanup.entries()) await this.q(text, i < 3 ? [now] : [])
  }
}

/** A request refused because the key is banned: blocked until the ban ends, so that is the reset. */
const bannedUntil = (expiresAt: number): HitWithBanResult =>
  ({ count: 0, resetAt: expiresAt, banned: true, violations: 0, banExpiresAt: expiresAt })

// MySQL: the same statements as the MySQL store. A count is read back with LAST_INSERT_ID(),
// which belongs to the connection, so each upsert and its read run in one transaction; the
// upsert keeps the row locked until the read is done. No hitSliding, as the MySQL store.
class MySqlSqlStore extends BaseSqlStore implements HitLimitStore {
  // hitWithBan's two bans statements, sent only by this store (not by the MySQL store); each
  // reads the latest committed ban, whenever the transaction's snapshot was taken.
  /** [key, now]: a live ban, as a locking read (FOR UPDATE runs on every MySQL and MariaDB version). */
  private readonly banLocked: string
  /**
   * [key, banExpiresAt, now, banExpiresAt]: sets the ban unless a live one is there. Then
   * LAST_INSERT_ID() is that live ban's expiry, or 0 when this statement set the ban.
   */
  private readonly banUnlessBanned: string
  /** [key, now]: a refund's result, as a locking read (the refund's UPDATE has locked the row or its gap). */
  private readonly peekLocked: string
  /**
   * hitWithBan's hit and violation, per table (`hits`, `violations`), so that either can be
   * undone exactly without a rollback:
   * - `count` [key, resetAt, now, now, resetAt]: the upsert of the MySQL store's `hit`, but
   *   LAST_INSERT_ID() is 0 when it started the window (a new row, or an expired one) and the
   *   new count otherwise.
   * - `read` [key]: `restarted` (1 when it started the window), count, reset_at of that row.
   * - `undo` [restarted, restarted, key]: the window it started becomes an expired row (which
   *   reads as no row everywhere); otherwise the count goes back down by one.
   */
  private readonly counted: Record<'hits' | 'violations', { count: string; read: string; undo: string }>

  constructor(ex: SqlExecutor, private readonly s: MySQLStatements, prefix: string, skip: boolean, interval: number) {
    super(ex, s, ['hits', 'bans', 'violations', 'buckets'].map(n => `${prefix}_${n}`), skip, interval)
    this.banLocked = `SELECT expires_at FROM ${prefix}_bans WHERE \`key\` = ? AND expires_at > ? FOR UPDATE`
    this.banUnlessBanned = `
      INSERT INTO ${prefix}_bans (\`key\`, expires_at) VALUES (?, ? + LAST_INSERT_ID(0))
      ON DUPLICATE KEY UPDATE expires_at = IF(expires_at > ?, LAST_INSERT_ID(expires_at), ?)
    `
    this.peekLocked = `${s.peek} FOR UPDATE`
    const counted = (table: string) => ({
      count: `
        INSERT INTO ${table} (\`key\`, count, reset_at) VALUES (?, 1 + LAST_INSERT_ID(0), ?)
        ON DUPLICATE KEY UPDATE
          count = IF(reset_at <= ?, 1 + LAST_INSERT_ID(0), LAST_INSERT_ID(count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `,
      read: `SELECT LAST_INSERT_ID() = 0 AS restarted, count, reset_at FROM ${table} WHERE \`key\` = ?`,
      undo: `UPDATE ${table} SET count = IF(?, 0, count - 1), reset_at = IF(?, 0, reset_at) WHERE \`key\` = ?`
    })
    this.counted = { hits: counted(`${prefix}_hits`), violations: counted(`${prefix}_violations`) }
  }

  // Tables created before 2.1 have a VARCHAR key column: made binary here (never rejects).
  protected afterCreate(): Promise<void> {
    return convertMySQLKeyColumns(this.s, text => this.q(text, []))
  }

  // A longer key would be refused by a strict server and cut short (onto another key's row)
  // by a non-strict one: refused here, before anything is sent.
  protected checkKey(key: string): void {
    checkMySQLKey(key)
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    return this.run(key, async () => {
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
          // read back under its lock, with a locking read: the latest committed row whenever
          // the snapshot was taken. It locks nothing the UPDATE did not, so it never waits.
          await tx.query(this.s.refund, [cost, key, now])
          const row = (await tx.query(this.peekLocked, [key, now]))[0]
          return row === undefined ? { count: 0, resetAt } : stored(row)
        }
        return stored((await tx.query(this.s.hitRead, [key]))[0])
      })
    })
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    return this.run(key, async () => {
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
    return this.run(key, async () => {
      // A ban already there is found with a plain read, before anything is locked or written:
      // a banned key's requests then touch no row. The transaction below is the authority,
      // for a ban set since (or hidden by the executor's snapshot). Not inside a caller's
      // transaction (`nested`): there the plain read uses the caller's snapshot, which can
      // still hold a ban deleted since; the locking read in the transaction is enough.
      if (this.ex.nested !== true) {
        const known = (await this.q(this.s.banExpiresAt, [key, Date.now()]))[0]
        if (known !== undefined) return bannedUntil(Number(known.expires_at))
      }

      return this.tx(async tx => {
        const now = Date.now()
        const resetAt = now + windowMs
        const banExpiresAt = now + banDurationMs
        // The hit first: its row lock orders this request after any other on the key, so the
        // ban read that follows sees a ban one of them set. (The store's insert-unless-banned
        // statement cannot be used: whether it counted is only in the affected-row count,
        // which the executor does not return.) The ban is read with a locking read, or by the
        // upsert that sets it: either sees the latest committed ban whenever the snapshot was
        // taken.
        //
        // Deadlock-free by construction:
        // - Locks are taken in the order hits(key), violations(key), bans, and the bans
        //   statement is the last one that can wait: a locking read of a missing ban locks the
        //   gap where it would go, so a transaction that then inserted into bans could deadlock
        //   with another doing the same. After it come only the undo UPDATEs below, on the two
        //   rows this transaction has already locked.
        // - Nothing is rolled back on purpose. A banned request's hit and violation are undone
        //   with an UPDATE and the transaction commits, because rolling back the insert of a
        //   new row deletes it, and the requests queued on that row inherit gap locks whose
        //   insert intentions then deadlock with each other.
        const h = this.counted.hits
        await tx.query(h.count, [key, resetAt, now, now, resetAt])
        const hitRow = (await tx.query(h.read, [key]))[0]
        const hit = stored(hitRow)
        const banned = async (expiresAt: number, violationRow?: Record<string, unknown>) => {
          const undo = async (table: 'hits' | 'violations', row: Record<string, unknown>) => {
            const restarted = flag(row.restarted) ? 1 : 0
            await tx.query(this.counted[table].undo, [restarted, restarted, key])
          }
          await undo('hits', hitRow)
          if (violationRow !== undefined) await undo('violations', violationRow)
          return bannedUntil(expiresAt)
        }

        let violations = 0
        let violationRow: Record<string, unknown> | undefined
        if (hit.count > limit) {
          const v = this.counted.violations
          await tx.query(v.count, [key, banExpiresAt, now, now, banExpiresAt])
          violationRow = (await tx.query(v.read, [key]))[0]
          violations = Number(violationRow.count)
          if (violations >= banThreshold) {
            await tx.query(this.banUnlessBanned, [key, banExpiresAt, now, banExpiresAt])
            const live = Number((await tx.query('SELECT LAST_INSERT_ID() AS expires_at', []))[0].expires_at)
            if (live > 0) return banned(live, violationRow)
            return { ...hit, banned: true, violations, banExpiresAt }
          }
        }
        const ban = (await tx.query(this.banLocked, [key, now]))[0]
        if (ban !== undefined) return banned(Number(ban.expires_at), violationRow)
        return { ...hit, banned: false, violations, banExpiresAt: 0 }
      })
    })
  }

  ban(key: string, durationMs: number): Promise<void> {
    return this.run(key, async () => {
      const expiresAt = Date.now() + durationMs
      await this.q(this.s.ban, [key, expiresAt, expiresAt])
    })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.run(key, () => this.tx(async tx => {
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
// The statements of a transaction are written as a generator, so that a synchronous driver can
// run them without an await in between.
type Statement = [text: string, values: readonly unknown[]]
type Steps<T> = Generator<Statement, T, Rows>

function* violationSteps(s: SqliteStatements, key: string, windowMs: number, now: number): Steps<number> {
  yield [s.violation, [key, now + windowMs, now, now]]
  const row = (yield [s.violationRead, [key]])[0]
  return row === undefined ? 1 : Number(row.count)
}

class SqliteSqlStore extends BaseSqlStore implements HitLimitStore {
  constructor(ex: SqlExecutor, private readonly s: SqliteStatements, prefix: string, skip: boolean, interval: number) {
    super(ex, s, [prefix, ...['bans', 'violations', 'sliding', 'buckets'].map(n => `${prefix}_${n}`)], skip, interval)
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    const { s } = this
    return this.run(key, async () => {
      if (cost === 0) {
        const now = Date.now()
        return (await this.peekAt(key, now)) ?? { count: 0, resetAt: now + windowMs }
      }
      return this.steps(function* (): Steps<StoreResult> {
        const now = Date.now()
        const resetAt = now + windowMs
        if (cost === undefined || cost === 1) {
          yield [s.hit, [key, resetAt, now, now]]
        } else if (cost > 0) {
          yield [s.hitCost, [key, cost, resetAt, now, now]]
        } else {
          // Refunds start nothing for an unknown or expired key.
          yield [s.refund, [cost, key, now]]
          const row = (yield [s.peek, [key, now]])[0]
          return row === undefined ? { count: 0, resetAt } : stored(row)
        }
        return stored((yield [s.hitRead, [key]])[0])
      })
    })
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    const { s } = this
    return this.run(key, async () => {
      if (cost === 0) {
        // A read: no transaction, no write, and nothing created for an unknown key.
        const row = (await this.q(this.s.bucket.get, [key]))[0]
        return bucketStep(row, Date.now(), capacity, refillPerMs, 0).result
      }
      return this.steps(function* (): Steps<BucketResult> {
        const now = Date.now()
        const row = (yield [s.bucket.get, [key]])[0]
        const { result, write, remove } = bucketStep(row, now, capacity, refillPerMs, cost)
        if (remove) yield [s.bucket.delete, [key]]
        else if (write) yield [s.bucket.set, [key, ...write]]
        return result
      })
    })
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    const { s } = this
    return this.run(key, async () => {
      if (cost === 0) {
        // A read needs no transaction and writes nothing
        const now = Date.now()
        const row = (await this.q(this.s.sliding.get, [key]))[0]
        return slideStep(row, now, windowMs, limit, 0, undefined).result
      }
      return this.steps(function* (): Steps<SlidingResult> {
        const now = Date.now()
        const row = (yield [s.sliding.get, [key]])[0]
        const { result, write } = slideStep(row, now, windowMs, limit, cost, window)
        if (write) yield [s.sliding.set, [key, ...write]]
        return result
      })
    })
  }

  /** One transaction, retried as a whole on a lock conflict. */
  private steps<T>(run: () => Steps<T>): Promise<T> {
    if (this.ex.transactionSync === undefined) {
      return this.tx(async tx => {
        const steps = run()
        let step = steps.next()
        while (!step.done) step = steps.next(await tx.query(...step.value))
        return step.value
      })
    }
    return retrying(async () => this.ex.transactionSync!(query => {
      const steps = run()
      let step = steps.next()
      while (!step.done) step = steps.next(query(...step.value))
      return step.value
    }), this.ex.nested === true)
  }

  // Ban check, hit, violation and ban in one transaction, as the SQLite store.
  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    const { s } = this
    return this.run(key, () => this.steps(function* (): Steps<HitWithBanResult> {
      const now = Date.now()
      const ban = (yield [s.banExpiresAt, [key, now]])[0]
      if (ban !== undefined) {
        const expiresAt = Number(ban.expires_at)
        return { count: 0, resetAt: expiresAt, banned: true, violations: 0, banExpiresAt: expiresAt }
      }
      yield [s.hit, [key, now + windowMs, now, now]]
      const hit = stored((yield [s.hitRead, [key]])[0])
      if (hit.count <= limit) return { ...hit, banned: false, violations: 0, banExpiresAt: 0 }

      const banExpiresAt = now + banDurationMs
      const violations = yield* violationSteps(s, key, banDurationMs, now)
      if (violations >= banThreshold) {
        yield [s.ban, [key, banExpiresAt]]
        return { ...hit, banned: true, violations, banExpiresAt }
      }
      return { ...hit, banned: false, violations, banExpiresAt: 0 }
    }))
  }

  ban(key: string, durationMs: number): Promise<void> {
    return this.run(key, async () => { await this.q(this.s.ban, [key, Date.now() + durationMs]) })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.run(key, () => this.steps(() => violationSteps(this.s, key, windowMs, Date.now())))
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
