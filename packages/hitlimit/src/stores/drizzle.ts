import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { DrizzleError, DrizzleQueryError, is, sql } from 'drizzle-orm'
import type { SQL, SQLChunk } from 'drizzle-orm'
import { PgDatabase, PgTransaction } from 'drizzle-orm/pg-core'
import { MySqlDatabase, MySqlTransaction } from 'drizzle-orm/mysql-core'
import { BaseSQLiteDatabase, SQLiteTransaction } from 'drizzle-orm/sqlite-core'
import { sqlStore } from './sql/store.js'
import type { SqlDialect, SqlExecutor, SqlQuery, SqlStoreOptions } from './sql/store.js'

export interface DrizzleStoreOptions extends SqlStoreOptions {
  /**
   * A Drizzle database: drizzle(pool), drizzle(connection), drizzle(sqliteDb). Never closed by the store.
   *
   * Tested with node-postgres (`drizzle-orm/node-postgres`), mysql2 (`drizzle-orm/mysql2`),
   * better-sqlite3 (`drizzle-orm/better-sqlite3`) and `drizzle-orm/bun-sqlite`.
   *
   * May also be a transaction (`tx` in `db.transaction(async tx => ...)`) on Postgres or
   * MySQL: the store then runs every statement in a savepoint of that transaction, so the
   * caller's commit or rollback decides, and never retries a lock conflict (it is thrown as
   * a StoreError for the caller to retry its transaction). Such a store does no periodic
   * cleanup. On MySQL it needs `skipTableCreation: true` (MySQL commits the open
   * transaction on CREATE TABLE): create the tables first with a store on the database.
   */
  db: any
  /** Needed only when the dialect cannot be detected from `db`. */
  dialect?: SqlDialect
}

const DIALECTS: readonly SqlDialect[] = ['postgres', 'mysql', 'sqlite']

type Rows = Record<string, unknown>[]

/**
 * The store's statement as a Drizzle SQL object, with `values` bound as parameters and the
 * statement's own text unchanged.
 *
 * - MySQL and SQLite: every `?` is a placeholder; each becomes a parameter, which Drizzle
 *   writes back as `?`, so the text sent is the statement's text exactly.
 * - Postgres: the statement refers to its values as `$1`, `$2`, ..., in any order and any
 *   number of times. Drizzle numbers parameters in the order it meets them, so they are
 *   placed after the statement, in a comment: `$1 ... $n` there carry the values in order,
 *   and the statement's own `$n` refer to them as written.
 */
function bind(dialect: SqlDialect, text: string, values: readonly unknown[]): SQL {
  if (values.length === 0) return sql.raw(text)
  if (dialect === 'postgres') {
    return sql.join([sql.raw(`${text}\n/* `), sql.join(values.map(v => sql.param(v)), sql.raw(' ')), sql.raw(' */')])
  }
  const parts = text.split('?')
  if (parts.length - 1 !== values.length) {
    throw new Error(`The statement has ${parts.length - 1} placeholders and ${values.length} values`)
  }
  const chunks: SQLChunk[] = [sql.raw(parts[0])]
  for (let i = 0; i < values.length; i++) chunks.push(sql.param(values[i]), sql.raw(parts[i + 1]))
  return sql.join(chunks)
}

/** The driver's error that Drizzle wrapped (it names the problem; Drizzle's message repeats the statement and its values). */
function unwrap(err: unknown): unknown {
  if ((err instanceof DrizzleQueryError || is(err, DrizzleError)) && (err as Error).cause !== undefined) return (err as Error).cause
  return err
}

/** node-postgres: `{ rows }`. */
const pgRows = (result: any): Rows => Array.isArray(result) ? result : Array.isArray(result?.rows) ? result.rows : []
/** mysql2: `[rows, fields]` for a SELECT, `[ResultSetHeader, undefined]` otherwise. */
const mysqlRows = (result: any): Rows => Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []

/**
 * One queue per connection: each call starts when the one before it has finished. Shared by
 * every store on the same connection (or the same caller's transaction).
 */
const queues = new WeakMap<object, Promise<unknown>>()
function serial<T>(on: object, f: () => Promise<T>): Promise<T> {
  const result = (queues.get(on) ?? Promise.resolve()).then(f, f)
  queues.set(on, result.catch(() => {}))
  return result
}

/**
 * Whether Drizzle runs a transaction on the client's one connection (a pg Client, a mysql2
 * Connection) rather than on a connection it takes from a pool. Drizzle's own test, as it
 * makes it when it starts a transaction.
 */
function singleConnection(dialect: SqlDialect, client: any): boolean {
  if (client === null || typeof client !== 'object') return false
  if (dialect === 'mysql') return !('getConnection' in client)
  return !String(Object.getPrototypeOf(client)?.constructor?.name ?? '').includes('Pool')
}

/**
 * Postgres and MySQL. `db.execute` runs a statement on its own; `db.transaction` runs fn on
 * one connection between `begin` and `commit` (rollback when fn rejects). On a caller's
 * transaction (`nested`), each statement and each fn runs in a savepoint of it instead.
 */
function asyncExecutor(dialect: 'postgres' | 'mysql', db: any, nested: boolean): SqlExecutor {
  const rows = dialect === 'postgres' ? pgRows : mysqlRows
  const run = async (on: any, text: string, values: readonly unknown[]): Promise<Rows> => {
    try {
      return rows(await on.execute(bind(dialect, text, values)))
    } catch (err) {
      throw unwrap(err)
    }
  }
  const transaction = async <T>(fn: (tx: SqlQuery) => Promise<T>): Promise<T> => {
    try {
      return await db.transaction((tx: any) => fn({ query: (text, values) => run(tx, text, values) }))
    } catch (err) {
      throw unwrap(err)
    }
  }
  if (nested) {
    // The caller's transaction: every statement in a savepoint, so that a failed one leaves
    // the caller's transaction as it was (on Postgres, usable), and one at a time, so that
    // two savepoints of the store never interleave on its one connection. The savepoint is
    // sent through `db.execute` rather than `db.transaction`, which, when its ROLLBACK TO
    // fails (a MySQL deadlock has already rolled back the whole transaction and its
    // savepoints), throws that error instead of the deadlock.
    const savepoint = async <T>(fn: (tx: SqlQuery) => Promise<T>): Promise<T> => {
      await run(db, 'SAVEPOINT hitlimit_sp', [])
      let result: T
      try {
        result = await fn({ query: (text, values) => run(db, text, values) })
      } catch (err) {
        await run(db, 'ROLLBACK TO SAVEPOINT hitlimit_sp', []).catch(() => {})
        await run(db, 'RELEASE SAVEPOINT hitlimit_sp', []).catch(() => {})
        throw err
      }
      await run(db, 'RELEASE SAVEPOINT hitlimit_sp', [])
      return result
    }
    return {
      nested: true,
      query: (text, values) => serial(db, () => savepoint(tx => tx.query(text, values))),
      transaction: fn => serial(db, () => savepoint(fn))
    }
  }
  if (singleConnection(dialect, db.$client)) {
    // One connection: a statement sent while a transaction is open would run inside it.
    return {
      query: (text, values) => serial(db.$client, () => run(db, text, values)),
      transaction: fn => serial(db.$client, () => transaction(fn))
    }
  }
  return { query: (text, values) => run(db, text, values), transaction }
}

/** The SQLite statements that return rows: `all`; every other one: `run` (better-sqlite3 refuses `all` there). */
const RETURNS_ROWS = /^\s*SELECT\b|\bRETURNING\b/i

/**
 * Synchronous SQLite drivers (better-sqlite3, bun:sqlite). Drizzle's `transaction` takes a
 * synchronous callback there, which the store's async fn is not, so the transaction is
 * `BEGIN IMMEDIATE` ... `COMMIT` (or `ROLLBACK`) sent through `db.run`. The connection is
 * one, so every call of every store on it goes through one queue: nothing of another call
 * runs between BEGIN and COMMIT.
 */
function sqliteExecutor(db: any): SqlExecutor {
  const connection: object = db.$client !== null && typeof db.$client === 'object' ? db.$client : db
  const run = (text: string, values: readonly unknown[] = []): Rows => {
    const query = bind('sqlite', text, values)
    try {
      if (RETURNS_ROWS.test(text)) return db.all(query) as Rows
      db.run(query)
      return []
    } catch (err) {
      throw unwrap(err)
    }
  }
  return {
    query: (text, values) => serial(connection, async () => run(text, values)),
    transaction: fn => serial(connection, async () => {
      run('BEGIN IMMEDIATE')
      try {
        const result = await fn({ query: async (text, values) => run(text, values) })
        run('COMMIT')
        return result
      } catch (err) {
        // Also when COMMIT failed (SQLITE_BUSY): the transaction is still open.
        try { run('ROLLBACK') } catch { /* already rolled back */ }
        throw err
      }
    })
  }
}

function detect(db: any): SqlDialect | undefined {
  if (is(db, PgDatabase)) return 'postgres'
  if (is(db, MySqlDatabase)) return 'mysql'
  if (is(db, BaseSQLiteDatabase)) return 'sqlite'
  return undefined
}

/**
 * A store over a Drizzle database you already have, in the tables of the built-in store of
 * its dialect (Postgres, MySQL or SQLite), with the same statements and results.
 *
 * ```ts
 * import { drizzle } from 'drizzle-orm/node-postgres'
 * import { drizzleStore } from '@joint-ops/hitlimit/stores/drizzle'
 *
 * const store = drizzleStore({ db: drizzle(pool) })
 * ```
 *
 * The dialect is read from `db`; pass `dialect` only when it cannot be (a ConfigError says
 * so). `shutdown()` stops the cleanup timer and never closes `db`.
 */
export function drizzleStore(options: DrizzleStoreOptions): HitLimitStore {
  const { db, dialect: given, ...storeOptions } = options ?? ({} as DrizzleStoreOptions)
  if (db === null || (typeof db !== 'object' && typeof db !== 'function')) {
    throw new ConfigError('drizzleStore: `db` must be a Drizzle database, as drizzle(...) returns it')
  }
  if (given !== undefined && !DIALECTS.includes(given)) {
    throw new ConfigError(`drizzleStore: unknown dialect ${JSON.stringify(given)}; use 'postgres', 'mysql' or 'sqlite'`)
  }
  const detected = detect(db)
  if (detected !== undefined && given !== undefined && detected !== given) {
    throw new ConfigError(`drizzleStore: dialect is '${given}', but \`db\` is a ${detected} database`)
  }
  const dialect = detected ?? given
  if (dialect === undefined) {
    throw new ConfigError("drizzleStore could not detect the dialect of `db`: pass dialect: 'postgres', 'mysql' or 'sqlite'")
  }

  if (dialect === 'sqlite') {
    if (is(db, SQLiteTransaction)) {
      throw new ConfigError('drizzleStore: a Drizzle SQLite transaction cannot be used: its callback is synchronous and commits before the store\'s calls run. Pass the database')
    }
    if (typeof db.all !== 'function' || typeof db.run !== 'function') {
      throw new ConfigError('drizzleStore: `db` is not a Drizzle SQLite database (no all/run)')
    }
    // A synchronous driver runs the statement now and returns its rows; an asynchronous
    // one (libsql, D1, ...) returns a query that runs only when awaited, so nothing runs here.
    let probe: unknown
    try { probe = db.all(sql.raw('SELECT 1')) } catch { /* sync: a closed database fails later, as a StoreError */ }
    if (probe !== null && typeof probe === 'object' && typeof (probe as any).then === 'function') {
      throw new ConfigError('drizzleStore supports synchronous SQLite drivers (better-sqlite3, bun:sqlite); this database\'s driver is asynchronous')
    }
    return sqlStore('sqlite', sqliteExecutor(db), storeOptions)
  }

  if (typeof db.execute !== 'function' || typeof db.transaction !== 'function') {
    throw new ConfigError(`drizzleStore: \`db\` is not a Drizzle ${dialect} database (no execute/transaction)`)
  }
  const nested = is(db, PgTransaction) || is(db, MySqlTransaction)
  if (nested && dialect === 'mysql' && storeOptions.skipTableCreation !== true) {
    throw new ConfigError('drizzleStore on a MySQL transaction needs skipTableCreation: true: MySQL commits the open transaction on CREATE TABLE. Create the tables first with a store on the database')
  }
  const store = sqlStore(dialect, asyncExecutor(dialect, db, nested), storeOptions)
  // A transaction ends long before any cleanup would run: no timer outlives it.
  if (nested) store.shutdown?.()
  return store
}
