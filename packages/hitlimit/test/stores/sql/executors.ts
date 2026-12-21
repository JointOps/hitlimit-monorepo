// SqlExecutors over the plain drivers, for testing sqlStore. Shared by the Node and Bun
// packages (this file is identical in both): the SQLite one takes any database with
// better-sqlite3's or bun:sqlite's `prepare` and `exec`.
import type { SqlExecutor, SqlQuery } from '../../../src/stores/sql/store.js'

type Rows = Record<string, unknown>[]

/** pg.Pool: one statement per pool.query; a transaction pins one client. */
export function pgExecutor(pool: any): SqlExecutor {
  return {
    query: async (text, values) => (await pool.query(text, values)).rows,
    async transaction(fn) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const tx: SqlQuery = { query: async (text, values) => (await client.query(text, values)).rows }
        const result = await fn(tx)
        await client.query('COMMIT')
        return result
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    }
  }
}

const mysqlRows = (result: any): Rows => Array.isArray(result) ? result : []

/** mysql2/promise Pool: one statement per pool.query; a transaction pins one connection. */
export function mysqlExecutor(pool: any): SqlExecutor {
  return {
    query: async (text, values) => mysqlRows((await pool.query(text, values))[0]),
    async transaction(fn) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const tx: SqlQuery = { query: async (text, values) => mysqlRows((await conn.query(text, values))[0]) }
        const result = await fn(tx)
        await conn.commit()
        return result
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    }
  }
}

export interface SqliteLike {
  prepare(text: string): { all(...values: any[]): unknown[]; run(...values: any[]): unknown; reader?: boolean }
  exec(text: string): unknown
}

/**
 * A synchronous SQLite database (better-sqlite3 or bun:sqlite) behind promises. It is one
 * connection, so everything runs one at a time: a statement from another caller must not
 * land inside an open transaction. Transactions are BEGIN IMMEDIATE.
 */
export function sqliteExecutor(db: SqliteLike): SqlExecutor {
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const result = queue.then(f, f)
    queue = result.catch(() => {})
    return result
  }
  const run = async (text: string, values: readonly unknown[]): Promise<Rows> => {
    const stmt = db.prepare(text)
    // better-sqlite3 refuses all() on a statement that returns no rows; bun:sqlite has no `reader`
    if (stmt.reader === false) {
      stmt.run(...values)
      return []
    }
    return stmt.all(...values) as Rows
  }
  return {
    query: (text, values) => serial(() => run(text, values)),
    transaction: fn => serial(async () => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = await fn({ query: run })
        db.exec('COMMIT')
        return result
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
        throw err
      }
    })
  }
}
