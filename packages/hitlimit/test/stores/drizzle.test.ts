import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3'

const t = { describe, it, expect, beforeAll, afterAll }
/** The SQLite driver of this package, and Drizzle over it. */
const SQLITE_DRIVER = 'better-sqlite3'
const openSqlite = (path = ':memory:'): any => new Database(path)
const sqliteDrizzle = (client: any, config?: any): any => drizzleSqlite(client, config)
/** Rows of a statement run on the plain SQLite driver. */
const sqliteRun = (client: any, text: string, values: unknown[]): Rows => {
  const stmt = client.prepare(text)
  if (stmt.reader === false) { stmt.run(...values); return [] }
  return stmt.all(...values)
}

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2'
import { drizzle as drizzleProxy } from 'drizzle-orm/sqlite-proxy'
import { ConfigError, StoreError, type HitLimitStore } from '@joint-ops/hitlimit-types'
import { drizzleStore, type DrizzleStoreOptions } from '../../src/stores/drizzle.js'
import { isTransientError, type SqlDialect } from '../../src/stores/sql/store.js'
import { postgresStatements } from '../../src/stores/sql/postgres.js'
import { mysqlStatements } from '../../src/stores/sql/mysql.js'
import { sqliteStatements } from '../../src/stores/sql/sqlite.js'
import { ddl200 } from './mysql-keys.suite.js'
import { describeStore } from './store.suite.js'
import { describeAlgorithms } from './algorithms.suite.js'
import { describeTokenBucket } from './bucket.suite.js'
import { describeSliding, describeBanExpiry } from './sliding.suite.js'
import { describeCostAndPeek } from './cost-peek.suite.js'
import { describeDone } from './done.suite.js'

type Rows = Record<string, unknown>[]

const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'
const unique = () => `dz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const mysqlOptions = () => ({
  host: process.env.MYSQL_HOST || 'localhost',
  port: parseInt(process.env.MYSQL_PORT || '3306'),
  user: process.env.MYSQL_USER || 'hitlimit',
  password: process.env.MYSQL_PASSWORD || 'hitlimit',
  database: process.env.MYSQL_DATABASE || 'hitlimit_test',
  waitForConnections: true,
  connectionLimit: 20
})

interface Dialect {
  dialect: SqlDialect
  /** The Drizzle driver module. */
  driver: string
  /** A network database: the driver store's cases use a short cleanup interval and active bucket expiry. */
  server: boolean
  setup: () => Promise<void>
  close: () => Promise<void>
  /** Drizzle over the shared pool (SQLite: the shared connection), with `config` (a logger). */
  db: (config?: any) => any
  /** A statement on the plain driver, past Drizzle and the store. */
  run: (text: string, values?: unknown[]) => Promise<Rows>
  tables: (prefix: string) => string[]
  bucketExpiresSql: (prefix: string) => string
  violationSql: (prefix: string) => string
  key: string
}

let pgPool: any
let mysqlPool: any
let sqliteClient: any
let sqliteDb: any

const dialects: Dialect[] = [
  {
    dialect: 'postgres',
    driver: 'node-postgres',
    server: true,
    setup: async () => {
      if (pgPool) return
      const pg = await import('pg')
      const pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 20 })
      try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
      pgPool = pool
    },
    close: async () => { await pgPool?.end() },
    db: config => drizzlePg(pgPool, config),
    run: async (text, values = []) => (await pgPool.query(text, values)).rows,
    tables: p => ['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `${p}_${n}`),
    bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE key = $1`,
    violationSql: p => `SELECT count, reset_at FROM ${p}_violations WHERE key = $1`,
    key: 'key'
  },
  {
    dialect: 'mysql',
    driver: 'mysql2',
    server: true,
    setup: async () => {
      if (mysqlPool) return
      const mysql = await import('mysql2/promise')
      const pool = mysql.default.createPool(mysqlOptions())
      try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
      mysqlPool = pool
    },
    close: async () => { await mysqlPool?.end() },
    db: config => drizzleMysql(mysqlPool, config),
    run: async (text, values = []) => {
      const [rows] = await mysqlPool.query(text, values)
      return Array.isArray(rows) ? rows : []
    },
    tables: p => ['hits', 'bans', 'violations', 'buckets'].map(n => `${p}_${n}`),
    bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE \`key\` = ?`,
    violationSql: p => `SELECT count, reset_at FROM ${p}_violations WHERE \`key\` = ?`,
    key: '`key`'
  },
  {
    dialect: 'sqlite',
    driver: SQLITE_DRIVER,
    server: false,
    setup: async () => {
      sqliteClient ??= openSqlite()
      sqliteDb ??= sqliteDrizzle(sqliteClient)
    },
    close: async () => { sqliteClient?.close() },
    db: config => config === undefined ? sqliteDb : sqliteDrizzle(sqliteClient, config),
    run: async (text, values = []) => sqliteRun(sqliteClient, text, values),
    tables: p => [p, `${p}_bans`, `${p}_violations`, `${p}_buckets`, `${p}_sliding`],
    bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE key = ?`,
    violationSql: p => `SELECT count, reset_at FROM ${p}_violations WHERE key = ?`,
    key: 'key'
  }
]

const prefixes = new Map<HitLimitStore, string>()
const created: [Dialect, string][] = []

for (const d of dialects) {
  const name = `drizzleStore(${d.driver})`
  const create = (options: Partial<DrizzleStoreOptions> = {}): HitLimitStore => {
    const prefix = unique()
    const store = drizzleStore({ db: d.db(), tablePrefix: prefix, ...options })
    prefixes.set(store, prefix)
    created.push([d, prefix])
    return store
  }
  const destroy = async (store: HitLimitStore) => {
    for (const table of d.tables(prefixes.get(store)!)) await d.run(`DROP TABLE IF EXISTS ${table}`)
  }

  // The suites the generic SQL store runs, with the same case options.
  describeStore(t, { name, setup: d.setup, create: () => create() })
  describeAlgorithms(t, { name, setup: d.setup, create: () => create(), destroy })
  describeTokenBucket(t, {
    name,
    setup: d.setup,
    create: () => create(d.server ? { cleanupInterval: 100 } : {}),
    destroy,
    bucketExpiresAt: async (store, key) => {
      const rows = await d.run(d.bucketExpiresSql(prefixes.get(store)!), [key])
      return rows[0] ? Number(rows[0].expires_at) : null
    },
    expiresActively: d.server
  })
  // MySQL has no hitSliding (neither has its driver store): only banExpiresAt runs there.
  if (d.dialect !== 'mysql') describeSliding(t, { name, setup: d.setup, create: () => create(), destroy })
  describeBanExpiry(t, { name, setup: d.setup, create: () => create(), destroy })
  describeCostAndPeek(t, { name, setup: d.setup, create: () => create(), destroy })

  // The definition of done, with a peer on a second pool (SQLite: a second connection to
  // the same file), each in its own Drizzle database, and the same tablePrefix.
  const b = doneBackend(d)
  describe(`${name} and a peer on its own connection`, () => {
    let up = false
    let prefix = ''
    beforeAll(async () => {
      try { await b.up(); up = true } catch { up = false }
    }, 10_000)
    afterAll(async () => { await b.down().catch(() => {}) })
    describeDone(t, {
      name,
      // MySQL has no hitSliding, as its driver store.
      algorithms: d.dialect === 'mysql' ? ['hit', 'hitBucket'] : ['hit', 'hitSliding', 'hitBucket'],
      available: () => up,
      create: async () => {
        prefix = unique()
        if (d.server) created.push([d, prefix])
        const store = drizzleStore({ db: b.main(), tablePrefix: prefix })
        await store.isBanned!('ready')  // the tables are there before a peer starts on them
        return store
      },
      createPeer: () => drizzleStore({ db: b.second(), tablePrefix: prefix }),
      clientAlive: b.alive
    })
  })
}

interface DoneBackend {
  /** Connect both clients; throws when the database is not there. */
  up(): Promise<void>
  main(): any
  /** A Drizzle database on a second pool or connection. */
  second(): any
  /** The main client still answers a query. */
  alive(): Promise<boolean>
  down(): Promise<void>
}

function doneBackend(d: Dialect): DoneBackend {
  if (d.dialect === 'sqlite') {
    // Two connections to one file; a lock conflict is SQLITE_BUSY at once, for the store to retry.
    const path = join(tmpdir(), `${unique()}.db`)
    let a: any
    let b: any
    let dbA: any
    let dbB: any
    return {
      up: async () => {
        a = openSqlite(path)
        b = openSqlite(path)
        for (const client of [a, b]) client.exec('PRAGMA busy_timeout = 0')
        dbA = sqliteDrizzle(a)
        dbB = sqliteDrizzle(b)
      },
      main: () => dbA,
      second: () => dbB,
      alive: async () => Number(sqliteRun(a, 'SELECT 1 AS x', [])[0].x) === 1,
      down: async () => {
        a?.close()
        b?.close()
        for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(path + suffix, { force: true })
      }
    }
  }
  let pool: any
  return {
    up: async () => {
      await d.setup()
      if (d.dialect === 'postgres') {
        const pg = await import('pg')
        pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 20 })
      } else {
        const mysql = await import('mysql2/promise')
        pool = mysql.default.createPool(mysqlOptions())
      }
      await pool.query('SELECT 1')
    },
    main: () => d.db(),
    second: () => d.dialect === 'postgres' ? drizzlePg(pool) : drizzleMysql(pool),
    alive: async () => Number((await d.run('SELECT 1 AS x'))[0].x) === 1,
    down: async () => { await pool?.end() }
  }
}

afterAll(async () => {
  for (const [d, prefix] of created) {
    for (const table of d.tables(prefix)) await d.run(`DROP TABLE IF EXISTS ${table}`).catch(() => {})
  }
  for (const d of dialects) await d.close().catch(() => {})
})

describe('drizzleStore: options', () => {
  it('throws ConfigError when the dialect cannot be detected and none is given', () => {
    expect(() => drizzleStore({ db: {} })).toThrow(/dialect.*postgres.*mysql.*sqlite/s)
    expect(() => drizzleStore({ db: {} })).toThrow(ConfigError)
    expect(() => drizzleStore({ db: null })).toThrow(ConfigError)
    expect(() => drizzleStore({ db: {}, dialect: 'oracle' as any })).toThrow(/postgres.*mysql.*sqlite/s)
  })

  it('throws ConfigError when the given dialect is not the database\'s', () => {
    const db = sqliteDrizzle(openSqlite())
    expect(() => drizzleStore({ db, dialect: 'postgres' })).toThrow(ConfigError)
    expect(() => drizzleStore({ db, dialect: 'postgres' })).toThrow(/postgres.*sqlite/s)
    db.$client.close()
  })

  it('throws ConfigError for a dialect given with something that is not a Drizzle database of it', () => {
    expect(() => drizzleStore({ db: {}, dialect: 'postgres' })).toThrow(ConfigError)
    expect(() => drizzleStore({ db: {}, dialect: 'sqlite' })).toThrow(ConfigError)
  })

  it('throws ConfigError for an asynchronous SQLite driver, and sends it nothing', () => {
    const sent: string[] = []
    const db = drizzleProxy(async (text: string) => { sent.push(text); return { rows: [] } })
    expect(() => drizzleStore({ db })).toThrow(/synchronous SQLite drivers/)
    expect(sent).toEqual([])
  })

  it('throws ConfigError for a SQLite transaction (synchronous: it commits before the store runs)', () => {
    const db = sqliteDrizzle(openSqlite())
    db.transaction((tx: any) => {
      expect(() => drizzleStore({ db: tx })).toThrow(ConfigError)
    })
    db.$client.close()
  })
})

for (const d of dialects) {
  describe(`drizzleStore(${d.driver}) against the database`, () => {
    let available = false
    beforeAll(async () => {
      try { await d.setup(); available = true } catch { available = false }
    })

    const fresh = (options: Partial<DrizzleStoreOptions> = {}) => {
      const prefix = unique()
      created.push([d, prefix])
      return { prefix, store: drizzleStore({ db: d.db(), tablePrefix: prefix, cleanupInterval: 1e9, ...options }) }
    }

    it('detects the dialect from the database', async () => {
      if (!available) return
      const { store } = fresh()
      expect(typeof store.hitSliding).toBe(d.dialect === 'mysql' ? 'undefined' : 'function')
      expect((await store.hit('k', 60_000, 10)).count).toBe(1)
      store.shutdown?.()
    })

    if (d.dialect === 'sqlite') {
      it('the app\'s own code never runs inside one of the store\'s transactions', async () => {
        const client = openSqlite()
        const store = drizzleStore({ db: sqliteDrizzle(client), cleanupInterval: 1e9 })
        await store.hit('warm', 60_000, 5)
        const calls: (() => unknown)[] = [
          () => store.hit('k', 60_000, 5), () => store.hit('k', 60_000, 5, -1), () => store.hitBucket!('k', 5, 0.01, 1),
          () => store.hitSliding!('k', 60_000, 5, 1), () => store.hitWithBan!('k', 60_000, 0, 1, 60_000), () => store.recordViolation!('k', 60_000)
        ]
        for (const call of calls) {
          const done = call()
          for (let i = 0; i < 60; i++) {
            expect(client.inTransaction).toBe(false)
            await null
          }
          await done
        }
        store.shutdown?.()
        client.close()
      })
    }

    it('sends each statement\'s text as written, with its values bound in order', async () => {
      if (!available) return
      const log: [string, unknown[]][] = []
      const prefix = unique()
      created.push([d, prefix])
      const store = drizzleStore({ db: d.db({ logger: { logQuery: (q: string, p: unknown[]) => { log.push([q, p]) } } }), tablePrefix: prefix, cleanupInterval: 1e9 })
      await store.isBanned!('ready')
      // Postgres: `hit` uses $2 and $3 twice each, `refund` meets its values in the order $2, $1, $3.
      const statements = d.dialect === 'postgres'
        ? { hit: [postgresStatements(prefix).hit, 3], refund: [postgresStatements(prefix).refund, 3] }
        : d.dialect === 'mysql'
          ? { hit: [mysqlStatements(prefix).hit, 5], refund: [mysqlStatements(prefix).refund, 3] }
          : { hit: [sqliteStatements(prefix).hit, 4], refund: [sqliteStatements(prefix).refund, 3] }
      const sent = (text: string, n: number) => d.dialect === 'postgres'
        ? `${text}\n/* ${Array.from({ length: n }, (_, i) => `$${i + 1}`).join(' ')} */`
        : text
      for (const [op, [text, n]] of Object.entries(statements) as [string, [string, number]][]) {
        log.length = 0
        if (op === 'hit') {
          expect((await store.hit('k', 60_000, 10)).count).toBe(1)
          expect((await store.hit('k', 60_000, 10)).count).toBe(2)
        } else {
          expect((await store.hit('k', 60_000, 10, -1)).count).toBe(1)
        }
        const matching = log.filter(([q]) => q === sent(text, n))
        expect(matching.length).toBe(op === 'hit' ? 2 : 1)
        for (const [, params] of matching) {
          expect(params.length).toBe(n)
          expect(params).toContain('k')
        }
      }
      expect((await store.peek!('k'))!.count).toBe(1)
      store.shutdown?.()
    })

    it('does not close the database it was given', async () => {
      if (!available) return
      const db = d.db()
      const prefix = unique()
      created.push([d, prefix])
      const store = drizzleStore({ db, tablePrefix: prefix })
      await store.hit('k', 60_000, 10)
      await store.shutdown?.()
      expect(Number((await d.run('SELECT 1 AS one'))[0].one)).toBe(1)
      const rows = d.dialect === 'sqlite' ? db.all(sql`SELECT 1 AS one`) : await db.execute(sql`SELECT 1 AS one`)
      expect(rows).toBeTruthy()
    })

    it('recordViolation: the window\'s reset is set with the count and kept by later violations; an ended window starts again', async () => {
      if (!available) return
      const { prefix, store } = fresh()
      const row = async (key: string) => {
        const r = (await d.run(d.violationSql(prefix), [key]))[0]
        return r === undefined ? null : { count: Number(r.count), resetAt: Number(r.reset_at) }
      }
      const before = Date.now()
      expect(await store.recordViolation!('v', 60_000)).toBe(1)
      const first = (await row('v'))!
      expect(first.count).toBe(1)
      expect(first.resetAt).toBeGreaterThanOrEqual(before + 60_000)
      expect(first.resetAt).toBeLessThanOrEqual(Date.now() + 60_000)
      await sleep(5)
      expect(await store.recordViolation!('v', 60_000)).toBe(2)
      expect(await row('v')).toEqual({ count: 2, resetAt: first.resetAt })
      // A counter whose window has ended (as one left behind): the next violation starts a new window.
      await d.run(`UPDATE ${prefix}_violations SET count = 4, reset_at = ${Date.now() - 1} WHERE ${d.key} = ${d.dialect === 'postgres' ? '$1' : '?'}`, ['v'])
      const restart = Date.now()
      expect(await store.recordViolation!('v', 60_000)).toBe(1)
      expect((await row('v'))!.resetAt).toBeGreaterThanOrEqual(restart + 60_000)
      store.shutdown?.()
    })

    if (d.dialect === 'sqlite') {
      it('two stores on one connection: every transaction runs alone, no count is lost', async () => {
        if (!available) return
        const client = openSqlite()
        try {
          const db = sqliteDrizzle(client)
          const one = drizzleStore({ db, tablePrefix: 'hl', cleanupInterval: 1e9 })
          const two = drizzleStore({ db: sqliteDrizzle(client), tablePrefix: 'hl', cleanupInterval: 1e9 })
          await one.isBanned!('ready')
          const N = 200
          const hits = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2 ? one : two).hit('k', 60_000, N)))
          expect(hits.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: N }, (_, i) => i + 1))
          const buckets = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2 ? one : two).hitBucket!('b', 50, 1e-9, 1)))
          expect(buckets.filter(r => r.allowed).length).toBe(50)
          // Meanwhile a plain query on another prefix's store is queued behind them, never inside.
          const other = drizzleStore({ db, tablePrefix: 'hl2', cleanupInterval: 1e9 })
          const mixed = await Promise.all(Array.from({ length: N }, (_, i) => i % 3 ? one.hit('m', 60_000, N) : other.peek!('m')))
          expect(mixed.filter(r => r !== null).map(r => r!.count).sort((x, y) => x - y)).toEqual(Array.from({ length: mixed.filter(r => r !== null).length }, (_, i) => i + 1))
          expect(client.inTransaction).toBe(false)
          for (const s of [one, two, other]) s.shutdown?.()
        } finally {
          client.close()
        }
      })
    }

    if (d.dialect !== 'sqlite') {
      it('a single connection (no pool): concurrent calls never run inside another call\'s transaction', async () => {
        if (!available) return
        let connection: any
        let db: any
        if (d.dialect === 'postgres') {
          const pg = await import('pg')
          connection = new pg.default.Client({ connectionString: POSTGRES_URL })
          await connection.connect()
          db = drizzlePg(connection)
        } else {
          const mysql = await import('mysql2/promise')
          const { waitForConnections: _w, connectionLimit: _c, ...options } = mysqlOptions()
          connection = await mysql.default.createConnection(options)
          db = drizzleMysql(connection)
        }
        try {
          const prefix = unique()
          created.push([d, prefix])
          const store = drizzleStore({ db, tablePrefix: prefix, cleanupInterval: 1e9 })
          const N = 100
          const hits = await Promise.all(Array.from({ length: N }, () => store.hit('k', 60_000, N)))
          expect(hits.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: N }, (_, i) => i + 1))
          const banned = await Promise.all(Array.from({ length: N }, () => store.hitWithBan!('w', 60_000, 50, 1000, 60_000)))
          expect(banned.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: N }, (_, i) => i + 1))
          expect(banned.map(r => r.violations).filter(v => v > 0).sort((x, y) => x - y)).toEqual(Array.from({ length: N - 50 }, (_, i) => i + 1))
          store.shutdown?.()
        } finally {
          await connection.end()
        }
      }, 30_000)

      // The caller's transaction (`db: tx`): the store's work is part of it.
      const peekOutside = async (prefix: string, key: string) => {
        const store = drizzleStore({ db: d.db(), tablePrefix: prefix, skipTableCreation: true, cleanupInterval: 1e9 })
        try { return await store.peek!(key) } finally { store.shutdown?.() }
      }
      const ready = async () => {
        const { prefix, store } = fresh()
        await store.isBanned!('ready')
        store.shutdown?.()
        return prefix
      }
      const inTx = (prefix: string, tx: any) => drizzleStore({ db: tx, dialect: d.dialect, tablePrefix: prefix, skipTableCreation: d.dialect === 'mysql' })

      if (d.dialect === 'postgres') {
        it('works when called inside the caller\'s own transaction without committing it', async () => {
          if (!available) return
          const db = d.db()
          const prefix = unique()
          created.push([d, prefix])
          await expect(db.transaction(async (tx: any) => {
            await drizzleStore({ db: tx, dialect: 'postgres', tablePrefix: prefix }).hit('k', 60_000, 10)
            throw new Error('rollback')
          })).rejects.toThrow('rollback')
          expect(await drizzleStore({ db, tablePrefix: prefix }).peek!('k')).toBeNull()
        })

        it('200 concurrent hitWithBan on one key: a ban set mid-burst stops the counting', async () => {
          if (!available) return
          const { store } = fresh()
          const burst = await Promise.all(Array.from({ length: 200 }, () => store.hitWithBan!('x', 60_000, 100, 50, 60_000)))
          expect([burst.filter(r => r.count > 0).length, burst.filter(r => r.banned).length, Math.max(...burst.map(r => r.violations))]).toEqual([150, 51, 50])
          store.shutdown?.()
        }, 30_000)

        it('inside the caller\'s transaction: hitWithBan on one key counts every call once', async () => {
          if (!available) return
          const prefix = await ready()
          await d.db().transaction(async (tx: any) => {
            const store = inTx(prefix, tx)
            // The second call is the one whose statement is sent twice (the key has no bans row yet).
            const counts = []
            for (let i = 0; i < 3; i++) counts.push((await store.hitWithBan!('k', 60_000, 10, 3, 60_000)).count)
            expect(counts).toEqual([1, 2, 3])
            expect(await store.isBanned!('k')).toBe(false)
          })
          expect(await peekOutside(prefix, 'k')).toMatchObject({ count: 3 })
        })
      }

      it('inside the caller\'s transaction: nothing is visible before the caller commits, all of it after', async () => {
        if (!available) return
        const prefix = await ready()
        await d.db().transaction(async (tx: any) => {
          const store = inTx(prefix, tx)
          expect((await store.hit('k', 60_000, 10)).count).toBe(1)
          expect((await store.hit('k', 60_000, 10)).count).toBe(2)
          expect((await store.hitBucket!('b', 10, 0.001, 3)).tokens).toBe(7)
          await store.ban!('x', 60_000)
          expect(await store.isBanned!('x')).toBe(true)
          // Another connection sees none of it yet.
          expect(await peekOutside(prefix, 'k')).toBeNull()
          expect(await store.peek!('k')).toMatchObject({ count: 2 })
        })
        expect(await peekOutside(prefix, 'k')).toMatchObject({ count: 2 })
      })

      it('inside the caller\'s transaction: the caller\'s rollback undoes the store\'s writes, and the store has no timer', async () => {
        if (!available) return
        const prefix = await ready()
        let store: HitLimitStore | undefined
        await expect(d.db().transaction(async (tx: any) => {
          store = inTx(prefix, tx)
          await store.hit('k', 60_000, 10)
          await store.hitWithBan!('w', 60_000, 0, 1, 60_000)
          await store.recordViolation!('v', 60_000)
          throw new Error('rollback')
        })).rejects.toThrow('rollback')
        expect(await peekOutside(prefix, 'k')).toBeNull()
        expect(await peekOutside(prefix, 'w')).toBeNull()
        expect(await d.run(d.violationSql(prefix), ['v'])).toEqual([])
        expect((store as any).cleanupTimer).toBeNull()
      })

      it('inside the caller\'s transaction: parallel calls on the one transaction each count once', async () => {
        if (!available) return
        const prefix = await ready()
        await d.db().transaction(async (tx: any) => {
          const store = inTx(prefix, tx)
          const hits = await Promise.all(Array.from({ length: 20 }, () => store.hit('k', 60_000, 100)))
          expect(hits.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
        })
        expect(await peekOutside(prefix, 'k')).toMatchObject({ count: 20 })
      })

      it('inside the caller\'s transaction: a statement that fails leaves the caller\'s transaction usable', async () => {
        if (!available) return
        const prefix = await ready()
        // Postgres refuses a NUL byte in a key; MySQL a key longer than its column (refused before anything is sent).
        const bad = d.dialect === 'postgres' ? 'a\u0000b' : 'a'.repeat(1021)
        await d.db().transaction(async (tx: any) => {
          const store = inTx(prefix, tx)
          await store.hit('k', 60_000, 10)
          await expect(store.hit(bad, 60_000, 10)).rejects.toBeInstanceOf(StoreError)
          expect((await store.hit('k', 60_000, 10)).count).toBe(2)
        })
        expect(await peekOutside(prefix, 'k')).toMatchObject({ count: 2 })
      })

      it('inside the caller\'s transaction: a deadlock is a StoreError at once, not retried, with the database\'s error as its cause', async () => {
        if (!available) return
        const prefix = await ready()
        let arrived = 0
        let release!: () => void
        const bothHoldALock = new Promise<void>(resolve => { release = resolve })
        const caller = (first: string, then: string) => d.db().transaction(async (tx: any) => {
          const store = inTx(prefix, tx)
          await store.hit(first, 60_000, 10)
          if (++arrived === 2) release()
          await bothHoldALock
          await store.hit(then, 60_000, 10)
        })
        const results = await Promise.allSettled([caller('a', 'b'), caller('b', 'a')])
        const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => r.reason)
        expect(failed.length).toBe(1)
        expect(failed[0]).toBeInstanceOf(StoreError)
        expect(failed[0].message).toMatch(/lock conflict inside the caller's transaction/)
        expect(isTransientError(failed[0].cause)).toBe(true)
        // The other caller committed both of its hits.
        expect([(await peekOutside(prefix, 'a'))?.count, (await peekOutside(prefix, 'b'))?.count]).toEqual([1, 1])
      }, 30_000)

      if (d.dialect === 'mysql') {
        it('tables created by 2.0.0 are converted at start-up: keys that differ only by case are separate, rows are kept', async () => {
          if (!available) return
          const prefix = unique()
          created.push([d, prefix])
          for (const text of ddl200(prefix)) await d.run(text)
          await d.run(`INSERT INTO ${prefix}_hits (\`key\`, count, reset_at) VALUES ('a', 5, ?)`, [Date.now() + 600_000])
          const store = drizzleStore({ db: d.db(), tablePrefix: prefix, cleanupInterval: 1e9 })
          expect((await store.peek!('a'))!.count).toBe(5)
          expect((await store.hit('A', 60_000, 100)).count).toBe(1)
          expect((await store.hit('a', 60_000, 100)).count).toBe(6)
          expect(await d.run(
            `SELECT DATA_TYPE AS dt, CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE ? AND COLUMN_NAME = 'key'`,
            [`${prefix}\\_%`])).toEqual(Array.from({ length: 4 }, () => ({ dt: 'varbinary', len: 1020 })))
          store.shutdown?.()
        })

        it('a MySQL transaction needs skipTableCreation: CREATE TABLE would commit it', async () => {
          if (!available) return
          await d.db().transaction(async (tx: any) => {
            expect(() => drizzleStore({ db: tx, tablePrefix: unique() })).toThrow(/skipTableCreation/)
            expect(() => drizzleStore({ db: tx, tablePrefix: unique() })).toThrow(ConfigError)
          })
        })

        it('hitWithBan inside the caller\'s transaction does not see a ban deleted after the caller\'s snapshot', async () => {
          if (!available) return
          const prefix = await ready()
          const outside = drizzleStore({ db: d.db(), tablePrefix: prefix, skipTableCreation: true, cleanupInterval: 1e9 })
          await outside.ban!('k', 60_000)
          await d.db().transaction(async (tx: any) => {
            // The caller reads the bans table: its snapshot holds the ban.
            await tx.execute(sql.raw(`SELECT COUNT(*) AS n FROM ${prefix}_bans`))
            await outside.reset('k')
            const r = await inTx(prefix, tx).hitWithBan!('k', 60_000, 10, 3, 60_000)
            expect(r).toMatchObject({ count: 1, banned: false })
          })
          expect(await outside.isBanned!('k')).toBe(false)
          outside.shutdown?.()
        })
      }
    }
  })
}
