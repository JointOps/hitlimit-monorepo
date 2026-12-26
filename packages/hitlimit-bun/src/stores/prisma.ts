import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { sqlStore } from './sql/store.js'
import type { SqlDialect, SqlExecutor, SqlQuery, SqlStoreOptions } from './sql/store.js'
import { returnsRows } from './sql/rows.js'

export interface PrismaStoreOptions extends SqlStoreOptions {
  /**
   * A PrismaClient of Prisma 7 (made with a driver adapter). Never connected or
   * disconnected by the store.
   *
   * Tested with `@prisma/adapter-pg`, `@prisma/adapter-mariadb` (on MySQL) and
   * `@prisma/adapter-libsql` (a SQLite file).
   *
   * The store's transactions are `client.$transaction(async tx => ...)` with no options:
   * the client's own `transactionOptions` (maxWait, timeout, isolation level) apply. A
   * transaction Prisma could not start or finish in that time is a StoreError; it is not
   * retried.
   *
   * SQLite: a Prisma SQLite client is one connection, so every call of every store on the
   * same client waits for the one before it; your own statements on that client are not
   * part of that queue. Prisma begins a deferred transaction there, so each of the store's
   * transactions starts with a write that changes nothing (`DELETE FROM <tablePrefix>
   * WHERE 0`): it takes the write lock before the store reads.
   *
   * May also be the transaction client of your own `prisma.$transaction(async tx => ...)`:
   * the store's statements are then part of your transaction, so your commit or rollback
   * decides, and a lock conflict is never retried (it is thrown as a StoreError for you to
   * retry your transaction). Each statement runs in a nested `tx.$transaction` (a
   * savepoint), one at a time, so one that fails leaves your transaction usable; on a
   * transaction client without `$transaction` the statements run on it directly, and on
   * Postgres a failed one then leaves your transaction aborted. Such a store does no
   * periodic cleanup. On MySQL it needs `skipTableCreation: true` (MySQL commits the open
   * transaction on CREATE TABLE): create the tables first with a store on the PrismaClient.
   */
  client: any
  /** The database the client is for: 'postgres', 'mysql' or 'sqlite'. Prisma has no public property to read it from. */
  dialect: SqlDialect
}

const DIALECTS: readonly SqlDialect[] = ['postgres', 'mysql', 'sqlite']

/** Prisma's provider names, for the dialects of the store. */
const PROVIDERS: Record<string, SqlDialect> = { postgresql: 'postgres', postgres: 'postgres', mysql: 'mysql', sqlite: 'sqlite' }

type Rows = Record<string, unknown>[]

/**
 * The database's own error. Prisma rejects a raw statement with its own error (P2010, "Raw
 * query failed") and keeps the database's code and message in
 * `meta.driverAdapterError.cause`; some paths reject with that driver adapter error itself.
 * The error thrown here has the database's message and code, as a driver's has, and the
 * Prisma error as its `cause`. Any other error is returned as it is.
 */
function unwrap(err: any): unknown {
  const adapterError = err?.meta?.driverAdapterError ?? (err?.name === 'DriverAdapterError' ? err : undefined)
  const db = adapterError?.cause
  if (db !== null && typeof db === 'object' && typeof db.originalMessage === 'string') {
    return Object.assign(new Error(db.originalMessage, { cause: err }), { code: db.originalCode })
  }
  return err
}

/** One statement on a client or a transaction client: the call that returns rows where the statement has rows, the other one otherwise. */
async function run(on: any, text: string, values: readonly unknown[]): Promise<Rows> {
  try {
    if (returnsRows(text)) return await on.$queryRawUnsafe(text, ...values)
    await on.$executeRawUnsafe(text, ...values)
    return []
  } catch (err) {
    throw unwrap(err)
  }
}

/** `fn` in `on.$transaction`: Prisma commits when it resolves and rolls back when it rejects. `first` runs before it, in the transaction. */
async function within<T>(on: any, fn: (tx: SqlQuery) => Promise<T>, first?: string): Promise<T> {
  try {
    return await on.$transaction(async (tx: any) => {
      if (first !== undefined) await run(tx, first, [])
      return fn({ query: (text, values) => run(tx, text, values) })
    })
  } catch (err) {
    throw unwrap(err)
  }
}

/**
 * One queue per client: each call starts when the one before it has finished. Shared by
 * every store on the same client (or the same caller's transaction).
 */
const queues = new WeakMap<object, Promise<unknown>>()
function serial<T>(on: object, f: () => Promise<T>): Promise<T> {
  const result = (queues.get(on) ?? Promise.resolve()).then(f, f)
  queues.set(on, result.catch(() => {}))
  return result
}

function executor(dialect: SqlDialect, client: any, nested: boolean, prefix: string): SqlExecutor {
  if (nested) {
    if (typeof client.$transaction === 'function') {
      // The caller's transaction: every statement in a nested transaction of it (Prisma's
      // savepoint), so that a failed one leaves the caller's transaction usable, and one at
      // a time (Prisma refuses concurrent nested transactions).
      return {
        nested: true,
        query: (text, values) => serial(client, () => within(client, tx => tx.query(text, values))),
        transaction: fn => serial(client, () => within(client, fn))
      }
    }
    // A transaction client that cannot nest: its statements are the caller's transaction.
    const query: SqlQuery['query'] = (text, values) => serial(client, () => run(client, text, values))
    return { nested: true, query, transaction: fn => fn({ query }) }
  }
  if (dialect === 'sqlite') {
    // One connection: a statement sent while a transaction is open would run inside it. And
    // Prisma's BEGIN is deferred: the first statement takes the write lock, so that another
    // connection cannot read the row this transaction is about to change.
    const lock = `DELETE FROM ${prefix} WHERE 0`
    return {
      query: (text, values) => serial(client, () => run(client, text, values)),
      transaction: fn => serial(client, () => within(client, fn, lock))
    }
  }
  return { query: (text, values) => run(client, text, values), transaction: fn => within(client, fn) }
}

/**
 * A store over a PrismaClient you already have, in the tables of the built-in store of its
 * database (Postgres, MySQL or SQLite), with the same statements and results. The store
 * creates its tables itself; nothing is added to your Prisma schema.
 *
 * ```ts
 * import { prismaStore } from '@joint-ops/hitlimit/stores/prisma'
 *
 * const store = prismaStore({ client: prisma, dialect: 'postgres' })
 * ```
 *
 * `shutdown()` stops the cleanup timer and never disconnects `client`.
 */
export function prismaStore(options: PrismaStoreOptions): HitLimitStore {
  const { client, dialect, ...storeOptions } = options ?? ({} as PrismaStoreOptions)
  if (client === null || (typeof client !== 'object' && typeof client !== 'function')
    || typeof client.$queryRawUnsafe !== 'function' || typeof client.$executeRawUnsafe !== 'function') {
    throw new ConfigError('prismaStore: `client` must be a PrismaClient or a Prisma transaction client')
  }
  if (dialect === undefined) {
    throw new ConfigError("prismaStore needs dialect: 'postgres', 'mysql' or 'sqlite' (Prisma does not expose the client's provider)")
  }
  if (!DIALECTS.includes(dialect)) {
    throw new ConfigError(`prismaStore: unknown dialect ${JSON.stringify(dialect)}; use 'postgres', 'mysql' or 'sqlite'`)
  }
  // Not a public property: read only to refuse an evident mismatch, and ignored when absent.
  const provider = typeof client._activeProvider === 'string' ? PROVIDERS[client._activeProvider] : undefined
  if (provider !== undefined && provider !== dialect) {
    throw new ConfigError(`prismaStore: dialect is '${dialect}', but \`client\` is a ${provider} client`)
  }
  // A transaction client has no $connect (and, where Prisma cannot nest, no $transaction).
  const nested = typeof client.$connect !== 'function' || typeof client.$transaction !== 'function'
  if (nested && dialect === 'mysql' && storeOptions.skipTableCreation !== true) {
    throw new ConfigError('prismaStore on a MySQL transaction client needs skipTableCreation: true: MySQL commits the open transaction on CREATE TABLE. Create the tables first with a store on the PrismaClient')
  }
  // sqlStore validates the prefix before any statement is built from it here or sent.
  const prefix = storeOptions.tablePrefix ?? 'hitlimit'
  const store = sqlStore(dialect, executor(dialect, client, nested, prefix), storeOptions)
  // A transaction ends long before any cleanup would run: no timer outlives it.
  if (nested) store.shutdown?.()
  return store
}
