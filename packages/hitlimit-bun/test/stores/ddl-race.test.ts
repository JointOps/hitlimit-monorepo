import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { SQL } from 'bun'
// The generated clients and their generator live in the Node package.
import { loadPrismaClients } from '../../../hitlimit/test/fixtures/prisma/load.ts'

const t = { describe, it, expect, beforeAll, afterAll }
const openSqlite = (path: string): any => new Database(path)
/** See prisma.test.ts: the mysql2 of this package fetches the server's key without the option. */
const MYSQL2_PUBLIC_KEY = {}
/** The Postgres driver store's other connection kind: Bun's native SQL client, one connection each. */
const EXTRA_POSTGRES: DdlRaceCase[] = [{
  name: 'postgresStore (Bun.sql client)',
  connect: async () => {
    const client = new SQL({ url: process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test', max: 1 })
    try { await client.unsafe('SELECT 1') } catch (err) { await client.close().catch(() => {}); throw err }
    return client
  },
  store: (client, tablePrefix) => postgresStore({ client, tablePrefix, cleanupInterval: 3_600_000 }),
  drop: async (client, prefixes) => {
    for (const p of prefixes) await client.unsafe(`DROP TABLE IF EXISTS ${['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `${p}_${n}`).join(', ')}`)
  },
  close: client => client.close()
}]

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import mysql from 'mysql2/promise'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2'
import { postgresStore } from '../../src/stores/postgres.js'
import { mysqlStore } from '../../src/stores/mysql.js'
import { drizzleStore } from '../../src/stores/drizzle.js'
import { prismaStore } from '../../src/stores/prisma.js'
import { sqlStore, type SqlExecutor } from '../../src/stores/sql/store.js'
import { postgresStatements } from '../../src/stores/sql/postgres.js'
import { pgExecutor, mysqlExecutor, sqliteExecutor } from './sql/executors.js'
import { describeDdlRace, describeCreatingTables, type DdlRaceCase } from './ddl-race.suite.js'

const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'
const mysqlServer = () => ({
  host: process.env.MYSQL_HOST || 'localhost',
  port: parseInt(process.env.MYSQL_PORT || '3306'),
  user: process.env.MYSQL_USER || 'hitlimit',
  password: process.env.MYSQL_PASSWORD || 'hitlimit',
  database: process.env.MYSQL_DATABASE || 'hitlimit_test'
})
const HOUR = 3_600_000
const PG_TABLES = ['hits', 'bans', 'violations', 'buckets', 'sliding']
const MYSQL_TABLES = ['hits', 'bans', 'violations', 'buckets']

// Every store of a round has a connection of its own: a pool of one, connected before the
// round starts, so that the stores' CREATE TABLE statements reach the server together.

/** A pg.Pool of one connection. */
async function pgPool(): Promise<any> {
  const pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 1, idleTimeoutMillis: 0 })
  try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
  return pool
}
const pgDrop = async (pool: any, prefixes: string[]): Promise<void> => {
  for (const p of prefixes) await pool.query(`DROP TABLE IF EXISTS ${PG_TABLES.map(n => `${p}_${n}`).join(', ')}`)
}
const pgCase = (name: string, store: DdlRaceCase['store']): DdlRaceCase => ({
  name, connect: pgPool, store, drop: pgDrop, close: pool => pool.end()
})

/** A mysql2 pool of one connection. */
async function mysqlPool(): Promise<any> {
  const pool = mysql.createPool({ ...mysqlServer(), ...MYSQL2_PUBLIC_KEY, connectionLimit: 1 })
  try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
  return pool
}
const mysqlDrop = async (pool: any, prefixes: string[]): Promise<void> => {
  for (const p of prefixes) await pool.query(`DROP TABLE IF EXISTS ${MYSQL_TABLES.map(n => `${p}_${n}`).join(', ')}`)
}
const mysqlCase = (name: string, store: DdlRaceCase['store']): DdlRaceCase => ({
  name, connect: mysqlPool, store, drop: mysqlDrop, close: pool => pool.end()
})

// --- Postgres ---------------------------------------------------------------------------

describeDdlRace(t, pgCase('postgresStore (pg.Pool)', (pool, tablePrefix) => postgresStore({ pool, tablePrefix, cleanupInterval: HOUR })))

describeDdlRace(t, pgCase("sqlStore('postgres')", (pool, tablePrefix) => sqlStore('postgres', pgExecutor(pool), { tablePrefix, cleanupInterval: HOUR })))

describeDdlRace(t, pgCase('drizzleStore (node-postgres)', (pool, tablePrefix) => drizzleStore({ db: drizzlePg(pool), tablePrefix, cleanupInterval: HOUR })))

for (const c of EXTRA_POSTGRES) describeDdlRace(t, c)

// --- MySQL ------------------------------------------------------------------------------

describeDdlRace(t, mysqlCase('mysqlStore', (pool, tablePrefix) => mysqlStore({ pool, tablePrefix, cleanupInterval: HOUR })))

describeDdlRace(t, mysqlCase("sqlStore('mysql')", (pool, tablePrefix) => sqlStore('mysql', mysqlExecutor(pool), { tablePrefix, cleanupInterval: HOUR })))

describeDdlRace(t, mysqlCase('drizzleStore (mysql2)', (pool, tablePrefix) => drizzleStore({ db: drizzleMysql(pool), tablePrefix, cleanupInterval: HOUR })))

// --- SQLite -----------------------------------------------------------------------------

// Several connections to one file, in this process. The driver is synchronous, so two
// statements never run at the same moment here: this checks that the stores' schema
// statements can interleave, connection by connection, and not a race between processes.
// No busy timeout (better-sqlite3 waits 5 seconds by default): a connection that waited
// for a lock would block the event loop the lock's holder needs. SQLITE_BUSY is returned
// at once and the store sends the call again.
const sqlitePath = join(tmpdir(), `hl_race_${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}.db`)
describeDdlRace(t, {
  name: "sqlStore('sqlite'), connections to one file",
  stores: 4,
  rounds: 5,
  connect: async () => {
    const db = openSqlite(sqlitePath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 0')
    return db
  },
  store: (db, tablePrefix) => sqlStore('sqlite', sqliteExecutor(db), { tablePrefix, cleanupInterval: HOUR }),
  drop: async () => { /* the file is removed */ },
  close: db => {
    db.close()
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(sqlitePath + suffix, { force: true })
  }
})

// --- without a database -----------------------------------------------------------------

describeCreatingTables(t)

describe('sqlStore: how the tables are created', () => {
  /** Records every statement, and which transaction (0: none) it was sent in. */
  const recording = (nested = false) => {
    const sent: [number, string][] = []
    let transactions = 0
    const ex: SqlExecutor = {
      nested,
      query: async text => { sent.push([0, text]); return [] },
      transaction: async fn => {
        const n = ++transactions
        return fn({ query: async text => { sent.push([n, text]); return [] } })
      }
    }
    return { ex, sent }
  }

  for (const nested of [false, true]) {
    it(`postgres${nested ? ', in a caller\'s transaction' : ''}: the lock, then the tables, in one transaction, once`, async () => {
      const { ex, sent } = recording(nested)
      const s = postgresStatements('hl')
      const store = sqlStore('postgres', ex, { tablePrefix: 'hl', cleanupInterval: HOUR })
      expect(await store.isBanned!('k')).toBe(false)
      store.shutdown?.()
      expect(sent).toEqual([[1, s.ddlLock], ...s.ddl.map((text): [number, string] => [1, text]), [0, s.isBanned]])
    })
  }

  it('postgres: no lock and no table with skipTableCreation', async () => {
    const { ex, sent } = recording()
    const store = sqlStore('postgres', ex, { tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: HOUR })
    await store.isBanned!('k')
    store.shutdown?.()
    expect(sent).toEqual([[0, postgresStatements('hl').isBanned]])
  })

  it('postgres: a creation that lost the race is run again, in a new transaction', async () => {
    const s = postgresStatements('hl')
    const sent: [number, string][] = []
    let transactions = 0
    const ex: SqlExecutor = {
      query: async text => { sent.push([0, text]); return [] },
      transaction: async fn => {
        const n = ++transactions
        return fn({
          query: async text => {
            sent.push([n, text])
            if (n === 1 && text === s.ddl[1]) throw Object.assign(new Error('duplicate key value violates unique constraint "pg_type_typname_nsp_index"'), { code: '23505' })
            return []
          }
        })
      }
    }
    const store = sqlStore('postgres', ex, { tablePrefix: 'hl', cleanupInterval: HOUR })
    expect(await store.isBanned!('k')).toBe(false)
    store.shutdown?.()
    expect(sent).toEqual([
      [1, s.ddlLock], [1, s.ddl[0]], [1, s.ddl[1]],
      [2, s.ddlLock], ...s.ddl.map((text): [number, string] => [2, text]),
      [0, s.isBanned]
    ])
  })

  it('the lock is one per prefix and schema, whatever the case of the prefix', () => {
    expect(postgresStatements('HL_App').ddlLock).toBe(postgresStatements('hl_app').ddlLock)
    expect(postgresStatements('hl_app').ddlLock).not.toBe(postgresStatements('hl').ddlLock)
    expect(postgresStatements('hl').ddlLock).toContain("pg_advisory_xact_lock(1751935348, hashtext(current_schema() || '.hl'))")
  })

  it('the lock is taken only while one of the five tables is missing', () => {
    const lock = postgresStatements('hl').ddlLock
    expect(lock.startsWith('SELECT CASE WHEN to_regclass(')).toBe(true)
    for (const table of ['hl_hits', 'hl_bans', 'hl_violations', 'hl_buckets', 'hl_sliding']) {
      expect(lock).toContain(`to_regclass(quote_ident(current_schema()) || '.${table}') IS NULL`)
    }
    expect(lock.indexOf(' THEN pg_advisory_xact_lock(')).toBeGreaterThan(lock.lastIndexOf('IS NULL'))
  })

  for (const dialect of ['mysql', 'sqlite'] as const) {
    it(`${dialect}: each statement on its own, as before`, async () => {
      const { ex, sent } = recording()
      const store = sqlStore(dialect, ex, { tablePrefix: 'hl', cleanupInterval: HOUR })
      await store.isBanned!('k')
      store.shutdown?.()
      const created = sent.filter(([, text]) => /CREATE TABLE/.test(text))
      expect(created.length).toBe(dialect === 'mysql' ? 4 : 5)
      expect(created.every(([n]) => n === 0)).toBe(true)
    })
  }
})

describe('mysqlStore: how the tables are created', () => {
  /** A pool whose CREATE TABLE for `_bans` is refused as a deadlock victim the first `times` times. */
  const deadlocking = (times: number) => {
    const sent: string[] = []
    let refused = 0
    const execute = async (text: string) => {
      sent.push(text)
      if (/CREATE TABLE IF NOT EXISTS hl_bans /.test(text) && refused < times) {
        refused++
        throw Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 })
      }
      return [[], []]
    }
    return { sent, pool: { execute } }
  }
  const creates = (sent: string[]) => sent.filter(text => /CREATE TABLE/.test(text)).map(text => /EXISTS (\w+)/.exec(text)![1])

  it('a CREATE TABLE refused as a deadlock victim is sent again', async () => {
    const { sent, pool } = deadlocking(2)
    const store = mysqlStore({ pool, tablePrefix: 'hl', cleanupInterval: HOUR })
    expect(await store.isBanned!('k')).toBe(false)
    store.shutdown?.()
    expect(creates(sent)).toEqual(['hl_hits', 'hl_bans', 'hl_bans', 'hl_bans', 'hl_violations', 'hl_buckets'])
  })

  it('one that is refused every time fails the call, and the next call starts again', async () => {
    const { sent, pool } = deadlocking(5)
    const store = mysqlStore({ pool, tablePrefix: 'hl', cleanupInterval: HOUR })
    const thrown: any = await store.isBanned!('k').catch((err: unknown) => err)
    expect(thrown?.code).toBe('ER_LOCK_DEADLOCK')
    expect(creates(sent)).toEqual(['hl_hits', ...Array(5).fill('hl_bans')])
    expect(await store.isBanned!('k')).toBe(false)
    store.shutdown?.()
  })
})

// --- Postgres: a store in a caller's transaction ----------------------------------------

// The store creates its tables in the caller's transaction while other stores, on their
// own connections, create the same ones. An error in a Postgres transaction aborts it, so
// the store's call must succeed and the caller's transaction must still be usable.
for (const [peers, peer] of [
  ['driver stores (no lock)', (pool: any, tablePrefix: string) => postgresStore({ pool, tablePrefix, cleanupInterval: HOUR })],
  ['drizzle stores (the lock)', (pool: any, tablePrefix: string) => drizzleStore({ db: drizzlePg(pool), tablePrefix, cleanupInterval: HOUR })]
] as const) {
  describe(`drizzleStore in a caller's Postgres transaction, with ${peers} creating the same tables`, () => {
    let pools: any[] = []
    const prefixes: string[] = []

    beforeAll(async () => {
      try {
        for (let i = 0; i < 5; i++) pools.push(await pgPool())
      } catch {
        for (const pool of pools) await pool.end().catch(() => {})
        pools = []
      }
    }, 30_000)

    afterAll(async () => {
      if (pools.length > 0) await pgDrop(pools[0], prefixes).catch(() => {})
      for (const pool of pools) await pool.end().catch(() => {})
    }, 60_000)

    it('the call in the transaction succeeds and the transaction commits, 10 times', async () => {
      if (pools.length === 0) return
      const [own, ...others] = pools
      for (let round = 0; round < 10; round++) {
        const prefix = `hl_race_tx_${Date.now().toString(36)}_${process.pid}_${round}_${Math.random().toString(36).slice(2, 8)}`
        prefixes.push(prefix)
        const stores = others.map(pool => peer(pool, prefix))
        let outside: Promise<PromiseSettledResult<unknown>[]> | undefined
        try {
          await drizzlePg(own).transaction(async tx => {
            const inside = drizzleStore({ db: tx, tablePrefix: prefix })
            // not awaited in the transaction: a peer may wait for it to end
            outside = Promise.allSettled(stores.map(store => store.hit('k', 60_000, 1000)))
            expect((await inside.hit('caller', 60_000, 1000)).count).toBe(1)
            // the caller's transaction is not aborted
            expect((await tx.execute(sql`SELECT 1 AS one`)).rows[0].one).toBe(1)
          })
          const settled = await outside!
          expect(settled.filter(result => result.status === 'rejected').map((result: any) => String(result.reason?.message))).toEqual([])
          // committed: the caller's hit is in the table every store uses
          expect((await stores[0].peek!('caller'))?.count).toBe(1)
          expect((await stores[0].peek!('k'))?.count).toBe(others.length)
        } finally {
          await outside
          for (const store of stores) await store.shutdown?.()
        }
      }
    }, 120_000)
  })
}

describe('the Postgres table creation lock, against the database', () => {
  let pools: any[] = []
  const prefixes: string[] = []
  const fresh = (): string => {
    const prefix = `hl_race_lock_${Date.now().toString(36)}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
    prefixes.push(prefix)
    return prefix
  }
  /** The advisory locks of this library that the connection holds. */
  const held = async (client: any): Promise<number> =>
    Number((await client.query('SELECT count(*) AS n FROM pg_locks WHERE locktype = \'advisory\' AND classid = 1751935348 AND pid = pg_backend_pid()')).rows[0].n)

  beforeAll(async () => {
    try {
      for (let i = 0; i < 2; i++) pools.push(await pgPool())
    } catch {
      for (const pool of pools) await pool.end().catch(() => {})
      pools = []
    }
  }, 30_000)

  afterAll(async () => {
    if (pools.length > 0) await pgDrop(pools[0], prefixes).catch(() => {})
    for (const pool of pools) await pool.end().catch(() => {})
  }, 60_000)

  it('is taken while a table is missing, until the transaction ends, and not once they are all there', async () => {
    if (pools.length === 0) return
    const prefix = fresh()
    const lock = postgresStatements(prefix).ddlLock
    const client = await pools[0].connect()
    try {
      await client.query('BEGIN')
      expect((await client.query(lock)).rows).toEqual([{ locked: '' }])
      expect(await held(client)).toBe(1)
      await client.query('ROLLBACK')
      expect(await held(client)).toBe(0)

      // four of the five tables: still taken
      for (const ddl of postgresStatements(prefix).ddl.slice(0, 4)) await client.query(ddl)
      await client.query('BEGIN')
      expect((await client.query(lock)).rows).toEqual([{ locked: '' }])
      expect(await held(client)).toBe(1)
      await client.query('ROLLBACK')

      await client.query(postgresStatements(prefix).ddl[4])
      await client.query('BEGIN')
      expect((await client.query(lock)).rows).toEqual([{ locked: null }])
      expect(await held(client)).toBe(0)
      await client.query('ROLLBACK')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('a mixed-case prefix names the tables as the database does', async () => {
    if (pools.length === 0) return
    const prefix = fresh().replace('hl_race_lock', 'HL_Race_Lock')
    const store = sqlStore('postgres', pgExecutor(pools[0]), { tablePrefix: prefix, cleanupInterval: HOUR })
    try {
      expect((await store.hit('k', 60_000, 10)).count).toBe(1)
      expect((await pools[0].query(postgresStatements(prefix).ddlLock)).rows).toEqual([{ locked: null }])
    } finally {
      store.shutdown?.()
    }
  })

  it('stores made in two callers\' transactions, with the tables there, do not wait for each other', async () => {
    if (pools.length === 0) return
    const prefix = fresh()
    const first = drizzleStore({ db: drizzlePg(pools[0]), tablePrefix: prefix, cleanupInterval: HOUR })
    await first.isBanned!('ready')
    first.shutdown?.()
    await drizzlePg(pools[0]).transaction(async one => {
      expect((await drizzleStore({ db: one, tablePrefix: prefix }).hit('a', 60_000, 10)).count).toBe(1)
      // the first transaction is still open: a second one, on another connection, starts and ends
      await drizzlePg(pools[1]).transaction(async two => {
        expect((await drizzleStore({ db: two, tablePrefix: prefix }).hit('b', 60_000, 10)).count).toBe(1)
      })
    })
  }, 20_000)
})

// --- Prisma -----------------------------------------------------------------------------

const loaded = await loadPrismaClients()
let adapter: any
try { adapter = await import('@prisma/adapter-pg') } catch { /* skipped below */ }

if ('reason' in loaded || adapter === undefined) {
  console.warn(`prismaStore: the table creation race test is skipped: ${'reason' in loaded ? loaded.reason : 'the pg driver adapter could not be loaded'}`)
} else {
  const { PrismaPg } = adapter
  const PrismaClient = loaded.clients.postgres
  describeDdlRace<{ client: any; pool: any }>(t, {
    name: 'prismaStore (pg)',
    stores: 6,
    connect: async () => {
      const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: POSTGRES_URL, max: 1, idleTimeoutMillis: 0 }), transactionOptions: { maxWait: 10_000, timeout: 10_000 } })
      try { await client.$queryRawUnsafe('SELECT 1') } catch (err) { await client.$disconnect().catch(() => {}); throw err }
      return { client, pool: undefined }
    },
    store: ({ client }, tablePrefix) => prismaStore({ client, dialect: 'postgres', tablePrefix, cleanupInterval: HOUR }),
    drop: async ({ client }, prefixes) => {
      for (const p of prefixes) await client.$executeRawUnsafe(`DROP TABLE IF EXISTS ${PG_TABLES.map(n => `${p}_${n}`).join(', ')}`)
    },
    close: ({ client }) => client.$disconnect()
  })
}
