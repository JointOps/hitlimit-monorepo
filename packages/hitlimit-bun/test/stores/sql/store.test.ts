import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { ConfigError, StoreError, type HitLimitStore } from '@joint-ops/hitlimit-types'
import { sqlStore, isTransientError, isMissingTableError, type SqlDialect, type SqlExecutor, type SqlStoreOptions } from '../../../src/stores/sql/store.js'
import { postgresStatements, HIT_WITH_BAN_ATTEMPTS } from '../../../src/stores/sql/postgres.js'
import { pgExecutor, mysqlExecutor, sqliteExecutor } from './executors.js'
import { describeStore } from '../store.suite.js'
import { describeAlgorithms } from '../algorithms.suite.js'
import { describeTokenBucket } from '../bucket.suite.js'
import { describeSliding, describeBanExpiry } from '../sliding.suite.js'
import { describeCostAndPeek } from '../cost-peek.suite.js'
import { describeSetupRetry, type SetupState } from '../setup-retry.suite.js'
import { describeDone, HOSTILE_KEYS, KEY_PROBLEM, type DoneCase } from '../done.suite.js'
import { describeKeyColumns, transcodedWarning, type Tap, type WarnSpy } from '../mysql-keys.suite.js'
import { mysqlStatements } from '../../../src/stores/sql/mysql.js'

const t = { describe, it, expect, beforeAll, afterAll }
const warnSpy = (): WarnSpy => {
  const spy = spyOn(console, 'warn').mockImplementation(() => {})
  return { messages: () => spy.mock.calls.map(call => String(call[0])), restore: () => spy.mockRestore() }
}
const openSqlite = (path = ':memory:') => new Database(path)

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'
const unique = () => `sq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
type Rows = Record<string, unknown>[]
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
  /** A network database: the driver store's cases use a short cleanup interval and active bucket expiry. */
  server: boolean
  setup: () => Promise<void>
  close: () => Promise<void>
  executor: () => SqlExecutor
  run: (text: string, values?: unknown[]) => Promise<Rows>
  tables: (prefix: string) => string[]
  bucketExpiresSql: (prefix: string) => string
}

let pgPool: any
let mysqlPool: any
let sqliteDb: any
let sqliteEx: SqlExecutor | undefined

const dialects: Dialect[] = [
  {
    dialect: 'postgres',
    server: true,
    setup: async () => {
      if (pgPool) return
      const pg = await import('pg')
      const pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 20 })
      try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
      pgPool = pool
    },
    close: async () => { await pgPool?.end() },
    executor: () => pgExecutor(pgPool),
    run: async (text, values = []) => (await pgPool.query(text, values)).rows,
    tables: p => ['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `${p}_${n}`),
    bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE key = $1`
  },
  {
    dialect: 'mysql',
    server: true,
    setup: async () => {
      if (mysqlPool) return
      const mysql = await import('mysql2/promise')
      const pool = mysql.default.createPool(mysqlOptions())
      try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
      mysqlPool = pool
    },
    close: async () => { await mysqlPool?.end() },
    executor: () => mysqlExecutor(mysqlPool),
    run: async (text, values = []) => (await mysqlPool.query(text, values))[0],
    tables: p => ['hits', 'bans', 'violations', 'buckets'].map(n => `${p}_${n}`),
    bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE \`key\` = ?`
  },
  {
    dialect: 'sqlite',
    server: false,
    setup: async () => { sqliteDb ??= openSqlite() },
    close: async () => { sqliteDb?.close() },
    // one connection: every store shares its one queue
    executor: () => (sqliteEx ??= sqliteExecutor(sqliteDb)),
    run: async (text, values = []) => (sqliteEx ??= sqliteExecutor(sqliteDb)).query(text, values),
    tables: p => [p, `${p}_bans`, `${p}_violations`, `${p}_buckets`, `${p}_sliding`],
    bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE key = ?`
  }
]

const prefixes = new Map<HitLimitStore, string>()
const created: [Dialect, string][] = []

for (const d of dialects) {
  const name = `sqlStore(${d.dialect})`
  const create = (options: SqlStoreOptions = {}): HitLimitStore => {
    const prefix = unique()
    const store = sqlStore(d.dialect, d.executor(), { tablePrefix: prefix, ...options })
    prefixes.set(store, prefix)
    created.push([d, prefix])
    return store
  }
  const destroy = async (store: HitLimitStore) => {
    for (const table of d.tables(prefixes.get(store)!)) await d.run(`DROP TABLE IF EXISTS ${table}`)
  }

  // The same suites, with the same case options, as the driver store of the dialect.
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
  describeSetupRetry(t, { name, stub: state => sqlStore(d.dialect, stubExecutor(state), { cleanupInterval: 3_600_000 }) })

  // The definition of done, with a peer on a second pool (SQLite: a second connection to
  // the same file) and the same tablePrefix, as a second process would have.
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
        const store = sqlStore(d.dialect, b.main(), { tablePrefix: prefix })
        await store.isBanned!('ready')  // the tables are there before a peer starts on them
        return store
      },
      createPeer: () => sqlStore(d.dialect, b.second(), { tablePrefix: prefix }),
      clientAlive: b.alive
    })
  })
}

interface DoneBackend {
  /** Connect both clients; throws when the database is not there. */
  up(): Promise<void>
  main(): SqlExecutor
  /** An executor on a second pool or connection. */
  second(): SqlExecutor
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
    let exA: SqlExecutor | undefined
    let exB: SqlExecutor | undefined
    return {
      up: async () => {
        a = openSqlite(path)
        b = openSqlite(path)
        for (const db of [a, b]) db.exec('PRAGMA busy_timeout = 0')
      },
      main: () => (exA ??= sqliteExecutor(a)),
      second: () => (exB ??= sqliteExecutor(b)),
      alive: async () => Number((a.prepare('SELECT 1 AS x').all()[0] as any).x) === 1,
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
    main: () => d.executor(),
    second: () => d.dialect === 'postgres' ? pgExecutor(pool) : mysqlExecutor(pool),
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

/** Schema statements fail while the state says the database is down; everything else returns no rows. */
function stubExecutor(state: SetupState): SqlExecutor {
  const query = async (text: string): Promise<Rows> => {
    if (/^\s*CREATE /i.test(text)) {
      if (state.down) {
        state.failed++
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
      }
      state.succeeded++
    }
    return []
  }
  return { query, transaction: fn => fn({ query }) }
}

/** Records every statement; answers with `rows`. */
function recording(rows: Rows = []): SqlExecutor & { texts: string[]; closed: boolean; end(): void; close(): void } {
  const texts: string[] = []
  const query = async (text: string): Promise<Rows> => { texts.push(text); return rows }
  return {
    texts,
    closed: false,
    end() { this.closed = true },
    close() { this.closed = true },
    query,
    transaction: fn => fn({ query })
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('sqlStore: options and capabilities', () => {
  // Postgres hitWithBan: a row with `retry` set counted nothing and the statement is sent again.
  const answering = (answer: (n: number) => Rows) => {
    const sent: [string, unknown[]][] = []
    const text = postgresStatements('hitlimit').hitWithBan
    const ex: SqlExecutor = {
      query: async (q, values) => {
        if (q !== text) return []
        sent.push([q, [...values]])
        return answer(sent.length)
      },
      transaction: async fn => fn({ query: async () => [] })
    }
    return { sent, store: sqlStore('postgres', ex, { skipTableCreation: true, cleanupInterval: 1e9 }) }
  }

  it('postgres: hitWithBan sends its statement again, with the same values, when the answer says retry', async () => {
    const final = { ban_expires_at: null, count: 1, reset_at: 5, violations: null, newly_banned: null, retry: null }
    const { sent, store } = answering(n => n === 1 ? [{ retry: 1 }] : [final])
    expect(await store.hitWithBan!('k', 60_000, 10, 3, 60_000)).toEqual({ count: 1, resetAt: 5, banned: false, violations: 0, banExpiresAt: 0 })
    expect(sent.length).toBe(2)
    expect(sent[1][1]).toEqual(sent[0][1])
    store.shutdown?.()
  })

  it('postgres: hitWithBan gives up with a StoreError when every answer says retry', async () => {
    const { sent, store } = answering(() => [{ retry: '1' }])
    const err = await store.hitWithBan!('k', 60_000, 10, 3, 60_000).then(() => null, e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.message).toMatch(/could not read the ban row/)
    expect(sent.length).toBe(HIT_WITH_BAN_ATTEMPTS)
    expect(HIT_WITH_BAN_ATTEMPTS).toBe(20)
    store.shutdown?.()
  })

  it('postgres: a hitWithBan answer without a retry field is final after one send', async () => {
    const { sent, store } = answering(() => [{ ban_expires_at: null, count: 2, reset_at: 7, violations: 1, newly_banned: null }])
    expect(await store.hitWithBan!('k', 60_000, 1, 3, 60_000)).toEqual({ count: 2, resetAt: 7, banned: false, violations: 1, banExpiresAt: 0 })
    expect(sent.length).toBe(1)
    store.shutdown?.()
  })

  for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
    it(`${dialect}: a tablePrefix that is not a plain identifier is a ConfigError before any query`, async () => {
      for (const bad of ['', 'a b', 'a;drop table x', '1a', 'a-b', 'a"b', 'a`b']) {
        const ex = recording()
        expect(() => sqlStore(dialect, ex, { tablePrefix: bad })).toThrow(ConfigError)
        await sleep(0)
        expect(ex.texts).toEqual([])
      }
    })

    it(`${dialect}: declares the capabilities of the ${dialect} driver store`, () => {
      const store = sqlStore(dialect, recording(), { skipTableCreation: true, cleanupInterval: 1e9 })
      expect(store.supportsCost).toBe(true)
      expect(store.isSync).toBeUndefined()
      for (const m of ['hit', 'peek', 'hitBucket', 'hitWithBan', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation', 'reset', 'shutdown'] as const) {
        expect(typeof store[m]).toBe('function')
      }
      expect(typeof store.hitSliding).toBe(dialect === 'mysql' ? 'undefined' : 'function')
      store.shutdown?.()
    })

    it(`${dialect}: cleanup runs on its interval, the timer does not hold the process open, and shutdown closes nothing of the executor`, async () => {
      const ex = recording()
      const store = sqlStore(dialect, ex, { skipTableCreation: true, cleanupInterval: 20 })
      expect((store as any).cleanupTimer.hasRef()).toBe(false)
      await sleep(70)
      const deletes = ex.texts.filter(s => s.startsWith('DELETE'))
      expect(deletes.length).toBeGreaterThan(0)
      await store.shutdown?.()
      const after = ex.texts.length
      await sleep(60)
      expect(ex.texts.length).toBe(after)
      expect(ex.closed).toBe(false)
    })

    it(`${dialect}: creates its tables from the constructor, unless skipTableCreation`, async () => {
      const ex = recording()
      const store = sqlStore(dialect, ex, { tablePrefix: 'hl', cleanupInterval: 1e9 })
      await store.isBanned!('k')
      expect(ex.texts.filter(s => /CREATE TABLE/.test(s)).length).toBe(dialect === 'mysql' ? 4 : 5)
      store.shutdown?.()
      const skip = recording()
      const skipped = sqlStore(dialect, skip, { tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
      await skipped.isBanned!('k')
      expect(skip.texts.some(s => /CREATE TABLE/.test(s))).toBe(false)
      skipped.shutdown?.()
    })
  }
})

describe('sqlStore(mysql): the key columns of tables created by 2.0.0', () => {
  // No database. Each case has its own table prefix: a set-up warning is printed once per
  // process per message text.
  const started = async (prefix: string, rows: Rows) => {
    const ex = recording(rows)
    const spy = warnSpy()
    try {
      const store = sqlStore('mysql', ex, { tablePrefix: prefix, cleanupInterval: 1e9 })
      await store.isBanned!('k')
      store.shutdown?.()
      return { k: mysqlStatements(prefix).keyColumns, ddl: mysqlStatements(prefix).ddl, isBanned: mysqlStatements(prefix).isBanned, texts: ex.texts, warned: spy.messages() }
    } finally {
      spy.restore()
    }
  }

  it('table creation ends with the check, and sends no ALTER when it returns nothing', async () => {
    const r = await started('sk_none', [])
    expect(r.texts).toEqual([...r.ddl, r.k.check, r.isBanned])
    expect(r.warned).toEqual([])
  })

  it('a 2.0.0 table gets the one ALTER; a row for another table is ignored; names match in any case', async () => {
    const r = await started('sk_one', [{ t: 'SK_ONE_HITS', cs: 'utf8mb4', dt: 'varchar', len: 255 }, { t: 'other_hits', cs: 'utf8mb4', dt: 'varchar', len: 255 }])
    expect(r.texts.filter(s => s.startsWith('ALTER'))).toEqual([r.k.alter[0]])
    expect(r.warned).toEqual([])
  })

  it('a column in another character set is transcoded first; a column that is not text is left alone and named', async () => {
    // The recording executor answers every check alike, so after its first step a latin1
    // column still reads latin1 and is not made binary: that table ends in the warning too.
    const r = await started('sk_mix', [
      { t: 'sk_mix_hits', cs: 'UTF8MB4', dt: 'varchar', len: 255 },
      { t: 'sk_mix_bans', cs: 'utf8mb4', dt: 'char', len: 64 },
      { t: 'sk_mix_violations', cs: 'utf8mb3', dt: 'char', len: 64 },
      { t: 'sk_mix_buckets', cs: null, dt: 'binary', len: 16 }
    ])
    expect(r.texts.filter(s => s.startsWith('ALTER'))).toEqual([r.k.alter[0], r.k.alter[1], r.k.transcode[2]])
    expect(r.warned.length).toBe(1)
    expect(r.warned[0]).toContain('sk_mix_buckets: key column is binary(16)')
    expect(r.warned[0]).toContain('could not make the MySQL key column binary on sk_mix_hits, sk_mix_bans, sk_mix_violations (the key column of sk_mix_violations is still utf8mb3 after the conversion to utf8mb4).')
    expect(r.warned[0]).not.toContain(r.k.transcode[3])
    expect(r.warned[0]).not.toContain(r.k.alter[3])
  })

  it('a column wider than 255 characters gets no ALTER and one warning; the store is ready', async () => {
    const r = await started('sk_wide', [{ t: 'sk_wide_hits', cs: 'utf8mb4', dt: 'varchar', len: 400 }])
    expect(r.texts).toEqual([...r.ddl, r.k.check, r.isBanned])
    expect(r.warned.length).toBe(1)
    expect(r.warned[0]).toContain('sk_wide_hits: key column is varchar(400)')
  })

  it('transcodedWarning is the text a store prints, and skipTableCreation sends no check', async () => {
    let columns: Rows = [{ t: 'sk_latin_bans', cs: 'latin1', dt: 'varchar', len: 255 }]
    const texts: string[] = []
    const query = async (text: string): Promise<Rows> => {
      texts.push(text)
      if (text.includes('information_schema')) return columns
      if (text.includes('CONVERT TO')) columns = [{ t: 'sk_latin_bans', cs: 'utf8mb4', dt: 'varchar', len: 255 }]
      if (text.includes('MODIFY')) columns = []
      return []
    }
    const k = mysqlStatements('sk_latin').keyColumns
    const spy = warnSpy()
    try {
      const store = sqlStore('mysql', { query, transaction: fn => fn({ query }) }, { tablePrefix: 'sk_latin', cleanupInterval: 1e9 })
      await store.isBanned!('k')
      store.shutdown?.()
      expect(texts.filter(s => /information_schema|^ALTER/.test(s))).toEqual([k.check, k.transcode[1], k.check, k.alter[1]])
      expect(spy.messages()).toEqual([transcodedWarning(['sk_latin_bans'])])
      const skip = recording([{ t: 'sk_skip_hits', cs: 'utf8mb4', dt: 'varchar', len: 255 }])
      const skipped = sqlStore('mysql', skip, { tablePrefix: 'sk_skip', skipTableCreation: true, cleanupInterval: 1e9 })
      await skipped.isBanned!('k')
      skipped.shutdown?.()
      expect(skip.texts).toEqual([mysqlStatements('sk_skip').isBanned])
      expect(spy.messages().length).toBe(1)
    } finally {
      spy.restore()
    }
  })

  for (const dialect of ['postgres', 'sqlite'] as const) {
    it(`${dialect}: nothing is checked or altered`, async () => {
      const ex = recording([{ t: 'sk_pg_hits', cs: 'utf8mb4', dt: 'varchar', len: 255 }])
      const store = sqlStore(dialect, ex, { tablePrefix: 'sk_pg', cleanupInterval: 1e9 })
      await store.isBanned!('k')
      store.shutdown?.()
      expect(ex.texts.filter(s => /information_schema|ALTER/.test(s))).toEqual([])
    })
  }
})

/** The executor with its single statements going through the tap; transactions are passed on as they are. */
function tappedExecutor(ex: SqlExecutor, tap: Tap): SqlExecutor {
  return {
    query: async (text, values) => {
      tap.texts.push(text)
      const err = tap.refuse?.(text)
      if (err !== undefined) throw err
      return ex.query(text, values)
    },
    transaction: fn => ex.transaction(fn)
  }
}

describeKeyColumns(t, {
  name: "sqlStore('mysql')",
  create: (pool, options, tap) => sqlStore('mysql', tap ? tappedExecutor(mysqlExecutor(pool), tap) : mysqlExecutor(pool), { ...options, cleanupInterval: 1e9 }),
  warnSpy
})

describe('sqlStore: error classification', () => {
  const deadlock = { code: 'ER_LOCK_DEADLOCK', errno: 1213, message: 'Deadlock found when trying to get lock; try restarting transaction' }
  it('recognises lock conflicts by code, errno and message', () => {
    for (const err of [
      deadlock,
      { errno: 1213 },
      { errno: 1205 },
      { code: 'ER_LOCK_WAIT_TIMEOUT' },
      { message: 'Lock wait timeout exceeded; try restarting transaction' },
      { code: 'SQLITE_BUSY' },
      { code: 'SQLITE_BUSY_SNAPSHOT' },
      { code: 'SQLITE_LOCKED' },
      { message: 'database is locked' },
      { message: 'database table is locked' },
      { code: '40P01' },
      { code: '40001' },
      { code: 'P2034', message: 'Transaction failed due to a write conflict or a deadlock. Please retry your transaction' },
      { code: 'P2010', meta: { code: '1213' } },
      new Error('SQLITE_BUSY: database is locked')
    ]) expect(isTransientError(err)).toBe(true)
  })

  it('looks through wrapping errors (an ORM around the driver)', () => {
    expect(isTransientError({ message: 'Failed query: INSERT ...', cause: deadlock })).toBe(true)
    expect(isTransientError(new Error('outer', { cause: new Error('middle', { cause: { errno: 1205 } }) }))).toBe(true)
    expect(isTransientError({ message: 'x', cause: { message: 'y', cause: { code: 'SQLITE_BUSY' } } })).toBe(true)
    const cyclic: any = { message: 'a' }
    cyclic.cause = cyclic
    expect(isTransientError(cyclic)).toBe(false)
  })

  it('leaves every other error alone', () => {
    for (const err of [
      new Error('boom'),
      { code: 'ER_DUP_ENTRY', errno: 1062 },
      { code: 'ECONNREFUSED' },
      { code: '23505' },
      { code: 'SQLITE_CONSTRAINT' },
      { errno: 5 },
      { code: 'P2002' },
      null,
      undefined,
      'database is locked',
      42
    ]) expect(isTransientError(err)).toBe(false)
  })

  it('recognises a missing table on every dialect, wrapped or not', () => {
    for (const err of [
      { code: '42P01', message: 'relation "hl_hits" does not exist' },
      { code: 'ER_NO_SUCH_TABLE', errno: 1146, message: "Table 'db.hl_hits' doesn't exist" },
      { errno: 1146 },
      { message: 'no such table: hl' },
      { code: 'SQLITE_ERROR', message: 'no such table: hl_bans' },
      { code: 'P2021', message: 'The table `main.hl_hits` does not exist in the current database.' },
      { code: 'P2010', meta: { code: '42P01' } },
      { message: 'Failed query', cause: { code: '42P01' } }
    ]) expect(isMissingTableError(err)).toBe(true)
    for (const err of [new Error('boom'), { code: '42703', message: 'column "x" does not exist' }, deadlock, null]) {
      expect(isMissingTableError(err)).toBe(false)
    }
  })
})

describe('sqlStore: retrying lock conflicts', () => {
  const busy = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })

  /** Fails the first `failures` transactions with `error`, then runs them over an in-memory counter. */
  function flaky(failures: number, error: () => unknown) {
    let count = 0
    const state = { attempts: 0, statements: 0 }
    const query = async (text: string): Promise<Rows> => {
      state.statements++
      if (text.trim().startsWith('INSERT')) count++
      return text.startsWith('SELECT count') ? [{ count: BigInt(count) }] : []
    }
    const executor: SqlExecutor = {
      query,
      async transaction(fn) {
        state.attempts++
        if (state.attempts <= failures) {
          await fn({ query: async () => [{ count: 0 }] })  // work that the rollback throws away
          throw error()
        }
        return fn({ query })
      }
    }
    return { executor, state }
  }

  it('retries a transaction that hit a lock conflict, counting the request once', async () => {
    const { executor, state } = flaky(3, busy)
    const store = sqlStore('sqlite', executor, { skipTableCreation: true, cleanupInterval: 1e9 })
    expect(await store.recordViolation!('k', 60_000)).toBe(1)
    expect(state.attempts).toBe(4)
    store.shutdown?.()
  })

  it('gives up after 5 retries with a StoreError that carries the last error', async () => {
    const { executor, state } = flaky(Infinity, () => ({ message: 'Failed query', cause: { errno: 1213, code: 'ER_LOCK_DEADLOCK' } }))
    const store = sqlStore('mysql', executor, { skipTableCreation: true, cleanupInterval: 1e9 })
    const err = await Promise.resolve(store.recordViolation!('k', 60_000)).catch(e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.cause).toMatchObject({ message: 'Failed query' })
    expect(state.attempts).toBe(6)
    store.shutdown?.()
  })

  it('does not retry any other error', async () => {
    const boom = new Error('boom')
    const { executor, state } = flaky(Infinity, () => boom)
    const store = sqlStore('sqlite', executor, { skipTableCreation: true, cleanupInterval: 1e9 })
    // Thrown as a StoreError with the error as its cause (follow-up 1: was the error itself).
    const err = await Promise.resolve(store.recordViolation!('k', 60_000)).catch(e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.cause).toBe(boom)
    expect(state.attempts).toBe(1)
    store.shutdown?.()
  })

  it('inside a caller\'s transaction (nested), never retries: the first lock conflict is a StoreError', async () => {
    const deadlock = () => ({ message: 'Deadlock found when trying to get lock', errno: 1213, code: 'ER_LOCK_DEADLOCK' })
    const { executor, state } = flaky(Infinity, deadlock)
    const nested: SqlExecutor = { query: executor.query, transaction: fn => executor.transaction(fn), nested: true }
    const store = sqlStore('mysql', nested, { skipTableCreation: true, cleanupInterval: 1e9 })
    const err = await Promise.resolve(store.recordViolation!('k', 60_000)).catch(e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.cause).toMatchObject({ errno: 1213 })
    expect(state.attempts).toBe(1)
    store.shutdown?.()

    // A single statement too.
    let calls = 0
    const single = sqlStore('sqlite', {
      nested: true,
      query: async () => { calls++; throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }) },
      transaction: () => { throw new Error('not used') }
    }, { skipTableCreation: true, cleanupInterval: 1e9 })
    await expect(single.isBanned!('k')).rejects.toBeInstanceOf(StoreError)
    expect(calls).toBe(1)
    single.shutdown?.()

    // Any other error is not retried either, and is the StoreError's cause.
    const boom = new Error('boom')
    const other = flaky(Infinity, () => boom)
    const plain = sqlStore('sqlite', { query: other.executor.query, transaction: other.executor.transaction, nested: true }, { skipTableCreation: true, cleanupInterval: 1e9 })
    const plainErr = await Promise.resolve(plain.recordViolation!('k', 60_000)).catch(e => e)
    expect(plainErr).toBeInstanceOf(StoreError)
    expect(plainErr.cause).toBe(boom)
    expect(other.state.attempts).toBe(1)
    plain.shutdown?.()
  })

  it('every error leaves as a StoreError that keeps the message and has the error as its cause, tried once', async () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })
      let calls = 0
      const executor: SqlExecutor = {
        query: async () => { calls++; throw refused },
        transaction: async () => { calls++; throw refused }
      }
      const store = sqlStore(dialect, executor, { skipTableCreation: true, cleanupInterval: 1e9 })
      for (const call of [
        () => store.hit('k', 60_000, 10), () => store.hit('k', 60_000, 10, 3), () => store.hit('k', 60_000, 10, -1),
        () => store.peek!('k'), () => store.hitBucket!('k', 10, 0.01, 1), () => store.hitWithBan!('k', 60_000, 10, 3, 60_000),
        () => store.isBanned!('k'), () => store.banExpiresAt!('k'), () => store.ban!('k', 1000),
        () => store.recordViolation!('k', 1000), () => store.reset('k'),
        ...(store.hitSliding ? [() => store.hitSliding!('k', 60_000, 10, 1)] : [])
      ]) {
        calls = 0
        const err = await Promise.resolve().then(call).catch(e => e)
        expect(err).toBeInstanceOf(StoreError)
        expect(err.cause).toBe(refused)
        expect(err.message).toContain('connect ECONNREFUSED 127.0.0.1:5432')
        expect(calls).toBe(1)
      }
      store.shutdown?.()
    }
    // Table creation failing too (not skipTableCreation).
    const failing = sqlStore('postgres', { query: async () => { throw new Error('connect ECONNREFUSED') }, transaction: async () => { throw new Error('unused') } }, { cleanupInterval: 1e9 })
    await expect(failing.hit('k', 1000, 1)).rejects.toBeInstanceOf(StoreError)
    failing.shutdown?.()
  })

  it('MySQL: a key longer than the key column is a StoreError before anything is sent', async () => {
    const ex = recording()
    const store = sqlStore('mysql', ex, { skipTableCreation: true, cleanupInterval: 1e9 })
    for (const key of ['a'.repeat(1021), 'é'.repeat(511), '😀'.repeat(256)]) {
      for (const call of [() => store.hit(key, 1000, 1), () => store.peek!(key), () => store.reset(key), () => store.hitWithBan!(key, 1000, 1, 1, 1000)]) {
        const err = await Promise.resolve().then(call).catch(e => e)
        expect(err).toBeInstanceOf(StoreError)
        expect(err.message).toMatch(/^Key is (1021|1022|1024) bytes long in UTF-8; the MySQL key column holds at most 1020 bytes \(VARBINARY\(1020\)\)$/)
        expect(err.message).toMatch(KEY_PROBLEM)
      }
    }
    expect(ex.texts).toEqual([])
    // 1020 bytes are sent: 255 characters of 4 bytes, or 1020 of 1.
    await store.peek!('😀'.repeat(255))
    expect(ex.texts.length).toBe(1)
    await store.peek!('a'.repeat(1020))
    expect(ex.texts.length).toBe(2)
    store.shutdown?.()
  })

  it('nested: false retries as before', async () => {
    const { executor, state } = flaky(3, busy)
    const store = sqlStore('sqlite', { query: executor.query, transaction: executor.transaction, nested: false }, { skipTableCreation: true, cleanupInterval: 1e9 })
    expect(await store.recordViolation!('k', 60_000)).toBe(1)
    expect(state.attempts).toBe(4)
    store.shutdown?.()
  })

  it('retries a single statement that hit a lock conflict', async () => {
    let calls = 0
    const executor: SqlExecutor = {
      query: async () => { if (++calls <= 2) throw busy(); return [{ 1: 1 }] },
      transaction: () => { throw new Error('not used') }
    }
    const store = sqlStore('sqlite', executor, { skipTableCreation: true, cleanupInterval: 1e9 })
    expect(await store.isBanned!('k')).toBe(true)
    expect(calls).toBe(3)
    store.shutdown?.()
  })

  it('SQLite: two connections to one file contending for the write lock lose no count', async () => {
    const path = join(tmpdir(), `${unique()}.db`)
    const a = openSqlite(path)
    const b = openSqlite(path)
    try {
      for (const db of [a, b]) db.exec('PRAGMA busy_timeout = 0')
      let conflicts = 0
      const counting = (ex: SqlExecutor): SqlExecutor => ({
        query: ex.query,
        transaction: fn => ex.transaction(fn).catch(err => { if (isTransientError(err)) conflicts++; throw err })
      })
      const one = sqlStore('sqlite', counting(sqliteExecutor(a)), { tablePrefix: 'hl', cleanupInterval: 1e9 })
      await one.isBanned!('k')
      const two = sqlStore('sqlite', counting(sqliteExecutor(b)), { tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? one : two).hit('k', 60_000, 1000)))
      expect(results.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
      expect(conflicts).toBeGreaterThan(0)
      one.shutdown?.()
      two.shutdown?.()
    } finally {
      a.close()
      b.close()
      rmSync(path, { force: true })
    }
  })
})

/** The executor, counting the lock conflicts (deadlocks, lock wait timeouts) it reports. */
function conflictCounting(ex: SqlExecutor): { executor: SqlExecutor; conflicts: number } {
  const counted = { executor: ex, conflicts: 0 }
  const count = (err: unknown) => { if (isTransientError(err)) counted.conflicts++; throw err }
  counted.executor = {
    query: (text, values) => ex.query(text, values).catch(count),
    transaction: fn => ex.transaction(fn).catch(count)
  }
  return counted
}

/** The executor, with every plain read of a live ban outside a transaction answered "none". */
function hidingBanReads(ex: SqlExecutor): SqlExecutor {
  return {
    query: async (text, values) => /^SELECT expires_at FROM \w+_bans WHERE `key` = \? AND expires_at > \?$/.test(text) ? [] : ex.query(text, values),
    transaction: fn => ex.transaction(fn)
  }
}

/** mysql2 Pool with `sql_mode = ''` (not strict) on the connection for each statement and transaction. */
function nonStrict(pool: any): SqlExecutor {
  const rows = (result: any): Rows => Array.isArray(result) ? result : []
  const on = async <T>(f: (conn: any) => Promise<T>): Promise<T> => {
    const conn = await pool.getConnection()
    try {
      await conn.query("SET SESSION sql_mode = ''")
      return await f(conn)
    } finally {
      await conn.query('SET SESSION sql_mode = DEFAULT').catch(() => {})
      conn.release()
    }
  }
  return {
    query: (text, values) => on(async conn => rows((await conn.query(text, values))[0])),
    transaction: fn => on(async conn => {
      await conn.query('START TRANSACTION')
      try {
        const result = await fn({ query: async (text, values) => rows((await conn.query(text, values))[0]) })
        await conn.query('COMMIT')
        return result
      } catch (err) {
        await conn.query('ROLLBACK').catch(() => {})
        throw err
      }
    })
  }
}

/** mysql2 Pool: transactions that run `begin` (which may take the snapshot early) before the store's statements. */
function mysqlEarlySnapshot(pool: any, begin: readonly string[], afterBegin?: () => Promise<void>): SqlExecutor {
  const rows = (result: any): Rows => Array.isArray(result) ? result : []
  return {
    query: async (text, values) => rows((await pool.query(text, values))[0]),
    async transaction(fn) {
      const conn = await pool.getConnection()
      try {
        for (const text of begin) await conn.query(text)
        await afterBegin?.()
        const result = await fn({ query: async (text, values) => rows((await conn.query(text, values))[0]) })
        await conn.query('COMMIT')
        return result
      } catch (err) {
        await conn.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    }
  }
}

// --- describeDone itself ---------------------------------------------------------------
// The suite run outside the test framework against an in-memory fake store, healthy and with
// one fault at a time, to see each of its tests pass and fail. No sqlStore case has an
// outage, so this is where the outage test is seen to work.

/** Runs describeDone's tests in order: each test's name and its failure message, or null when it passed. */
async function runDone(c: DoneCase): Promise<Record<string, string | null>> {
  const tests: [string, () => unknown][] = []
  const before: (() => unknown)[] = []
  const after: (() => unknown)[] = []
  describeDone({
    describe: (_name, fn) => fn(),
    it: (name, fn) => { tests.push([name, fn]) },
    expect,
    beforeAll: fn => { before.push(fn) },
    afterAll: fn => { after.push(fn) }
  }, c)
  for (const f of before) await f()
  const results: Record<string, string | null> = {}
  for (const [name, f] of tests) {
    try {
      await f()
      results[name] = null
    } catch (err: any) {
      results[name] = String(err?.message ?? err)
    }
  }
  for (const f of after) await f()
  return results
}

interface Fault {
  /** What a call throws while the backend is stopped. Default: a StoreError. */
  downError?: () => unknown
  /** Keys are cut to this many characters. */
  truncate?: number
  /** The count is read, then written back a tick later: concurrent hits lose updates. */
  racy?: boolean
  /** shutdown() leaves a referenced timer running. */
  leakTimer?: boolean
  /** What hit() throws for a key with a NUL byte. */
  refuseNul?: () => unknown
}

/** A fixed-window store over a Map shared by every store on the same backend. */
function fakeStore(backend: { down: boolean; counts: Map<string, number> }, fault: Fault = {}): HitLimitStore & { timer?: any } {
  const check = () => {
    if (backend.down) throw fault.downError ? fault.downError() : new StoreError('the fake backend is down')
  }
  const store: HitLimitStore & { timer?: any } = {
    async hit(key: string, windowMs: number) {
      await Promise.resolve()
      check()
      if (fault.refuseNul && key.includes('\u0000')) throw fault.refuseNul()
      const k = fault.truncate === undefined ? key : key.slice(0, fault.truncate)
      const count = (backend.counts.get(k) ?? 0) + 1
      if (fault.racy) await new Promise(resolve => setTimeout(resolve, 1))
      backend.counts.set(k, count)
      return { count, resetAt: Date.now() + windowMs }
    },
    async reset(key: string) {
      check()
      backend.counts.delete(key)
    },
    shutdown() {
      if (!fault.leakTimer) clearInterval(store.timer)
    }
  }
  store.timer = setInterval(() => {}, 60_000)
  return store
}

describe('describeDone over a fake store', () => {
  // The fake store has hit only: the case declares that one algorithm.
  const CONCURRENCY = '200 parallel hits with limit 50 allow exactly 50: fixed window (hit), 100 from each of two stores'
  const HOSTILE = 'hostile keys keep separate counts'
  const SHUTDOWN = 'shutdown leaves nothing open'
  const OUTAGE = 'fails with StoreError while the backend is down and recovers after'
  const ALL = [CONCURRENCY, HOSTILE, SHUTDOWN, OUTAGE]
  const leaked: any[] = []

  /** The case for a fake backend; `alive` answers clientAlive. */
  function fakeCase(fault: Fault = {}, alive = true): DoneCase {
    const backend = { down: false, counts: new Map<string, number>() }
    const make = () => {
      const s = fakeStore(backend, fault)
      if (fault.leakTimer) leaked.push(s.timer)
      return s
    }
    return {
      name: 'fake',
      algorithms: ['hit'],
      available: () => true,
      create: make,
      createPeer: make,
      clientAlive: async () => alive,
      outage: {
        stop: async () => { backend.down = true },
        start: async () => { backend.down = false }
      }
    }
  }

  afterAll(() => { for (const timer of leaked) clearInterval(timer) })

  it('a healthy store passes every test, the outage test included', async () => {
    const results = await runDone(fakeCase())
    expect(Object.keys(results)).toEqual(ALL)
    expect(results).toEqual(Object.fromEntries(ALL.map(name => [name, null])))
  })

  it('without outage the outage test is not there; with available() false every test returns early', async () => {
    const { outage: _, ...noOutage } = fakeCase()
    expect(Object.keys(await runDone(noOutage))).toEqual(ALL.slice(0, 3))
    let created = 0
    const down = await runDone({ ...fakeCase({ racy: true, truncate: 3 }, false), available: () => false, create: () => { created++; return fakeStore({ down: false, counts: new Map() }) } })
    expect(Object.values(down).every(r => r === null)).toBe(true)
    expect(created).toBe(0)
  })

  it('fails the outage test when a call during the outage throws anything but a StoreError', async () => {
    const results = await runDone(fakeCase({ downError: () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }) }))
    expect(results[OUTAGE]).toMatch(/StoreError/)
    expect(Object.values(results).filter(r => r !== null).length).toBe(1)
  })

  it('fails the concurrency test for a store that loses concurrent updates', async () => {
    const results = await runDone(fakeCase({ racy: true }))
    // Every request read the count before any wrote it back: all 200 were let in.
    expect(results[CONCURRENCY]).toMatch(/\b200\b/)
  })

  it('fails the hostile-keys test for a store that cuts keys short', async () => {
    const results = await runDone(fakeCase({ truncate: 255 }))
    expect(results[HOSTILE]).toMatch(/1000 chars/)
    expect(results[CONCURRENCY]).toBeNull()
  })

  it('a key refused with a StoreError naming the problem passes; refused with any other error, it fails', async () => {
    expect((await runDone(fakeCase({ refuseNul: () => new StoreError('the key contains a NUL byte') })))[HOSTILE]).toBeNull()
    expect((await runDone(fakeCase({ refuseNul: () => new Error('the key contains a NUL byte') })))[HOSTILE]).toMatch(/not a StoreError/)
    expect((await runDone(fakeCase({ refuseNul: () => new StoreError('no') })))[HOSTILE]).toMatch(/does not name the key problem/)
  })

  it('runs the concurrency test for each declared algorithm, and fails it when the store lacks the method', async () => {
    const results = await runDone({ ...fakeCase(), algorithms: ['hit', 'hitSliding', 'hitBucket'] })
    const sliding = '200 parallel hits with limit 50 allow exactly 50: sliding window (hitSliding), 100 from each of two stores'
    const bucket = '200 parallel hits with limit 50 allow exactly 50: token bucket (hitBucket), 100 from each of two stores'
    expect(Object.keys(results)).toEqual([CONCURRENCY, sliding, bucket, HOSTILE, SHUTDOWN, OUTAGE])
    expect(results[CONCURRENCY]).toBeNull()
    expect(results[sliding]).toMatch(/declares hitSliding, but the store has no hitSliding/)
    expect(results[bucket]).toMatch(/declares hitBucket, but the store has no hitBucket/)
  })

  it('fails the shutdown test for a store that leaves its timer running, or a client that no longer answers', async () => {
    expect((await runDone(fakeCase({ leakTimer: true })))[SHUTDOWN]).toMatch(/timer/)
    expect((await runDone(fakeCase({}, false)))[SHUTDOWN]).toMatch(/true/)
  })
})

/** Every number in every row becomes a bigint, as Prisma returns BIGINT and COUNT columns. */
const asBigint = (ex: SqlExecutor): SqlExecutor => {
  const map = (rows: Rows): Rows => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, x]) => [k, typeof x === 'number' ? BigInt(Math.trunc(x)) : x])))
  return {
    query: async (text, values) => map(await ex.query(text, values)),
    transaction: fn => ex.transaction(tx => fn({ query: async (text, values) => map(await tx.query(text, values)) }))
  }
}

/** Booleans arrive as 't'/'f' and numbers as strings, as some drivers and ORMs return them. */
const asText = (ex: SqlExecutor): SqlExecutor => {
  const map = (rows: Rows): Rows => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, x]) => [k, typeof x === 'boolean' ? (x ? 't' : 'f') : typeof x === 'number' ? String(x) : x])))
  return {
    query: async (text, values) => map(await ex.query(text, values)),
    transaction: fn => ex.transaction(tx => fn({ query: async (text, values) => map(await tx.query(text, values)) }))
  }
}

for (const d of dialects) {
  describe(`sqlStore(${d.dialect}) against the database`, () => {
    let available = false
    beforeAll(async () => {
      try { await d.setup(); available = true } catch { available = false }
    })

    const allNumbers = (r: object) => {
      for (const [k, v] of Object.entries(r)) if (typeof v !== 'boolean') expect([k, typeof v]).toEqual([k, 'number'])
    }

    for (const [label, wrap] of [['bigint', asBigint], ['text', asText]] as const) {
      it(`every result field is a number, and every flag a boolean, when the driver returns ${label} values`, async () => {
        if (!available) return
        const prefix = unique()
        created.push([d, prefix])
        const store = sqlStore(d.dialect, wrap(d.executor()), { tablePrefix: prefix, cleanupInterval: 1e9 })
        const r = await store.hit('k', 60_000, 10)
        expect(typeof r.count).toBe('number')
        expect(typeof r.resetAt).toBe('number')
        expect(r.count).toBe(1)
        allNumbers(await store.hit('k', 60_000, 10, 3))
        allNumbers(await store.hit('k', 60_000, 10, -1))
        allNumbers(await store.hit('k', 60_000, 10, 0))
        allNumbers((await store.peek!('k'))!)
        const taken = await store.hitBucket!('b', 1, 0.0001, 1)
        allNumbers(taken)
        expect(taken.allowed).toBe(true)
        const denied = await store.hitBucket!('b', 1, 0.0001, 1)
        allNumbers(denied)
        expect(denied.allowed).toBe(false)
        allNumbers(await store.hitBucket!('b', 1, 0.0001, 0))
        if (store.hitSliding) {
          const first = await store.hitSliding('s', 60_000, 1, 1)
          allNumbers(first)
          expect(first.allowed).toBe(true)
          const second = await store.hitSliding('s', 60_000, 1, 1)
          expect(second.allowed).toBe(false)
          expect(second.current).toBe(1)
          allNumbers(await store.hitSliding('s', 60_000, 1, 0))
          allNumbers(await store.hitSliding('s', 60_000, 1, -1, first.window))
        }
        const wb = await store.hitWithBan!('w', 60_000, 0, 1, 60_000)
        allNumbers(wb)
        expect(wb.banned).toBe(true)
        expect(wb.violations).toBe(1)
        allNumbers(await store.hitWithBan!('w', 60_000, 0, 1, 60_000))
        expect(typeof await store.recordViolation!('v', 60_000)).toBe('number')
        expect(typeof await store.banExpiresAt!('w')).toBe('number')
        expect(await store.isBanned!('w')).toBe(true)
        store.shutdown?.()
      })
    }

    it('200 concurrent requests on one key: exact counts, no over-admission, no lost violation', async () => {
      if (!available) return
      const prefix = unique()
      created.push([d, prefix])
      const store = sqlStore(d.dialect, d.executor(), { tablePrefix: prefix, cleanupInterval: 1e9 })
      const N = 200
      const hits = await Promise.all(Array.from({ length: N }, () => store.hit('k', 60_000, N)))
      expect(hits.map(r => r.count).sort((a, b) => a - b)).toEqual(Array.from({ length: N }, (_, i) => i + 1))
      const buckets = await Promise.all(Array.from({ length: N }, () => store.hitBucket!('b', 50, 1e-9, 1)))
      expect(buckets.filter(r => r.allowed).length).toBe(50)
      const banned = await Promise.all(Array.from({ length: N }, () => store.hitWithBan!('w', 60_000, 100, 1000, 60_000)))
      expect(banned.map(r => r.count).sort((a, b) => a - b)).toEqual(Array.from({ length: N }, (_, i) => i + 1))
      expect(banned.map(r => r.violations).filter(v => v > 0).sort((a, b) => a - b)).toEqual(Array.from({ length: N - 100 }, (_, i) => i + 1))
      // A ban set in the middle of the burst stops the counting for every request after it.
      const burst = await Promise.all(Array.from({ length: N }, () => store.hitWithBan!('x', 60_000, 100, 50, 60_000)))
      expect([burst.filter(r => r.count > 0).length, burst.filter(r => r.banned).length, Math.max(...burst.map(r => r.violations))]).toEqual([150, 51, 50])
      if (store.hitSliding) {
        const sliding = await Promise.all(Array.from({ length: N }, () => store.hitSliding!('s', 3_600_000, 70, 1)))
        expect(sliding.filter(r => r.allowed).length).toBe(70)
      }
      store.shutdown?.()
    }, 30_000)

    it('200 concurrent hitWithBan on 200 keys, each setting its own ban: none fails, none is lost', async () => {
      if (!available) return
      const prefix = unique()
      created.push([d, prefix])
      const store = sqlStore(d.dialect, d.executor(), { tablePrefix: prefix, cleanupInterval: 1e9 })
      const N = 200
      const results = await Promise.all(Array.from({ length: N }, (_, i) => store.hitWithBan!(`k${i}`, 60_000, 0, 1, 60_000)))
      expect(results.filter(r => r.count === 1 && r.banned && r.violations === 1).length).toBe(N)
      expect((await Promise.all(Array.from({ length: N }, (_, i) => store.isBanned!(`k${i}`)))).every(Boolean)).toBe(true)
      store.shutdown?.()
    }, 30_000)

    it('hitWithBan at its ban threshold: a live ban is kept and nothing is counted; an expired one is replaced', async () => {
      if (!available) return
      const prefix = unique()
      created.push([d, prefix])
      const store = sqlStore(d.dialect, d.executor(), { tablePrefix: prefix, cleanupInterval: 1e9 })
      await store.ban!('live', 30_000)
      const expiry = (await store.banExpiresAt!('live'))!
      expect(await store.hitWithBan!('live', 60_000, 0, 1, 60_000)).toEqual({ count: 0, resetAt: expiry, banned: true, violations: 0, banExpiresAt: expiry })
      expect(await store.peek!('live')).toBeNull()
      expect(await store.recordViolation!('live', 60_000)).toBe(1)
      await store.ban!('expired', 1)
      await sleep(20)
      const before = Date.now()
      const r = await store.hitWithBan!('expired', 60_000, 0, 1, 60_000)
      expect(r).toMatchObject({ count: 1, banned: true, violations: 1 })
      expect(r.banExpiresAt).toBeGreaterThanOrEqual(before + 60_000)
      expect(await store.banExpiresAt!('expired')).toBe(r.banExpiresAt)
      store.shutdown?.()
    })

    if (d.dialect === 'mysql') {
      // A banned key with no hits row (the window ended, the ban did not). Every request is
      // banned, and none meets a lock conflict, even when each one has to find the ban after
      // its hit (the store's quick ban read is hidden from it).
      for (const hide of [false, true]) {
        it(`200 concurrent hitWithBan from a banned key with no hits row, 60 connections${hide ? ', every ban found after the hit' : ''}: all banned, no lock conflict`, async () => {
          if (!available) return
          const mysql = await import('mysql2/promise')
          const pool = mysql.default.createPool({ ...mysqlOptions(), connectionLimit: 60 })
          const prefix = unique()
          created.push([d, prefix])
          const counted = conflictCounting(hide ? hidingBanReads(mysqlExecutor(pool)) : mysqlExecutor(pool))
          const store = sqlStore(d.dialect, counted.executor, { tablePrefix: prefix, cleanupInterval: 1e9 })
          try {
            await store.ban!('k', 60_000)
            const expiry = Number((await d.run(`SELECT expires_at FROM ${prefix}_bans WHERE \`key\` = ?`, ['k']))[0].expires_at)
            const results = await Promise.all(Array.from({ length: 200 }, () => store.hitWithBan!('k', 60_000, 10, 3, 60_000)))
            expect(results.filter(r => r.banned && r.count === 0 && r.banExpiresAt === expiry).length).toBe(200)
            expect(counted.conflicts).toBe(0)
            expect(await store.peek!('k')).toBeNull()
            expect(await store.recordViolation!('k', 60_000)).toBe(1)
          } finally {
            store.shutdown?.()
            await pool.end()
          }
        }, 60_000)
      }

      // A ban that lands between the store's quick ban read and its hit: the hit (and any
      // violation) is undone, exactly, and the transaction commits.
      it('hitWithBan finding a ban after its hit leaves hits and violations exactly as they were', async () => {
        if (!available) return
        const prefix = unique()
        created.push([d, prefix])
        let afterBegin: (() => Promise<void>) | undefined
        const ex = mysqlEarlySnapshot(mysqlPool, ['START TRANSACTION'], async () => {
          const f = afterBegin
          afterBegin = undefined
          await f?.()
        })
        const store = sqlStore(d.dialect, ex, { tablePrefix: prefix, cleanupInterval: 1e9 })
        const banLater = (key: string) => {
          afterBegin = async () => { await d.run(`INSERT INTO ${prefix}_bans (\`key\`, expires_at) VALUES (?, ?)`, [key, Date.now() + 60_000]) }
        }
        const unban = (key: string) => d.run(`DELETE FROM ${prefix}_bans WHERE \`key\` = ?`, [key])
        const row = async (table: string, key: string) => (await d.run(`SELECT count, reset_at FROM ${prefix}_${table} WHERE \`key\` = ?`, [key])).map(r => [Number(r.count), Number(r.reset_at)])

        // No hits row: none is left that counts (an expired one reads as none).
        banLater('fresh')
        expect(await store.hitWithBan!('fresh', 60_000, 10, 3, 60_000)).toMatchObject({ count: 0, banned: true, violations: 0 })
        expect(await store.peek!('fresh')).toBeNull()
        await unban('fresh')
        expect((await store.hit('fresh', 60_000, 10)).count).toBe(1)

        // A live window keeps its count and reset.
        for (let i = 0; i < 3; i++) await store.hit('live', 60_000, 10)
        const before = await store.peek!('live')
        banLater('live')
        expect((await store.hitWithBan!('live', 60_000, 10, 3, 60_000)).banned).toBe(true)
        expect(await store.peek!('live')).toEqual(before)

        // A live window refunded to 0 stays a live window at 0.
        await store.hit('zero', 60_000, 10)
        await store.hit('zero', 60_000, 10, -1)
        const zero = await row('hits', 'zero')
        banLater('zero')
        expect((await store.hitWithBan!('zero', 60_000, 10, 3, 60_000)).banned).toBe(true)
        expect(await row('hits', 'zero')).toEqual(zero)

        // Over the limit: the violation is undone too, live or new.
        for (let i = 0; i < 2; i++) await store.hit('over', 60_000, 10)
        await store.recordViolation!('over', 60_000)
        const [hitsBefore, violationsBefore] = [await row('hits', 'over'), await row('violations', 'over')]
        banLater('over')
        expect((await store.hitWithBan!('over', 60_000, 1, 10, 60_000)).banned).toBe(true)
        expect([await row('hits', 'over'), await row('violations', 'over')]).toEqual([hitsBefore, violationsBefore])
        banLater('new-over')
        expect((await store.hitWithBan!('new-over', 60_000, 0, 10, 60_000)).banned).toBe(true)
        await unban('new-over')
        expect(await store.recordViolation!('new-over', 60_000)).toBe(1)
        expect(await store.peek!('new-over')).toBeNull()

        // At the threshold, with a live ban: the ban is kept, hit and violation undone.
        for (let i = 0; i < 2; i++) await store.hit('threshold', 60_000, 10)
        const thresholdHits = await row('hits', 'threshold')
        banLater('threshold')
        const banned = await store.hitWithBan!('threshold', 60_000, 1, 1, 60_000)
        expect(banned).toMatchObject({ count: 0, banned: true, violations: 0 })
        expect(banned.banExpiresAt).toBe(await store.banExpiresAt!('threshold'))
        expect(await row('hits', 'threshold')).toEqual(thresholdHits)
        // The violation the request recorded is undone (an expired row reads as none).
        expect(await store.recordViolation!('threshold', 60_000)).toBe(1)
        store.shutdown?.()
      })

      it('refund: the result is read from committed state when the executor takes its snapshot early', async () => {
        if (!available) return
        const prefix = unique()
        created.push([d, prefix])
        let afterBegin: (() => Promise<void>) | undefined
        const ex = mysqlEarlySnapshot(mysqlPool, ['START TRANSACTION WITH CONSISTENT SNAPSHOT'], async () => {
          const f = afterBegin
          afterBegin = undefined
          await f?.()
        })
        const store = sqlStore(d.dialect, ex, { tablePrefix: prefix, cleanupInterval: 1e9 })
        for (let i = 0; i < 5; i++) await store.hit('k', 60_000, 10)
        // After the refund's snapshot is taken, another connection resets the key.
        afterBegin = async () => { await d.run(`DELETE FROM ${prefix}_hits WHERE \`key\` = ?`, ['k']) }
        expect((await store.hit('k', 60_000, 10, -1)).count).toBe(0)
        expect(await store.peek!('k')).toBeNull()
        // And a live window is refunded and read back as it is now.
        for (let i = 0; i < 3; i++) await store.hit('k', 60_000, 10)
        afterBegin = async () => { await d.run(`UPDATE ${prefix}_hits SET count = 7 WHERE \`key\` = ?`, ['k']) }
        expect((await store.hit('k', 60_000, 10, -2)).count).toBe(5)
        store.shutdown?.()
      })

      it('a key longer than the key column never reaches the table, also with a non-strict sql_mode', async () => {
        if (!available) return
        const prefix = unique()
        created.push([d, prefix])
        const store = sqlStore(d.dialect, nonStrict(mysqlPool), { tablePrefix: prefix, cleanupInterval: 1e9 })
        // 255 characters of 4 bytes fill the VARBINARY(1020) key column exactly.
        const short = '\u{1F600}'.repeat(255)
        expect((await store.hit(short, 60_000, 10)).count).toBe(1)
        // The hole: a non-strict server cuts a longer key to 1020 bytes, onto `short`'s row.
        await nonStrict(mysqlPool).query(
          `INSERT INTO ${prefix}_hits (\`key\`, count, reset_at) VALUES (?, 1, ?) ON DUPLICATE KEY UPDATE count = count + 1`,
          ['\u{1F600}'.repeat(300), Date.now() + 60_000])
        expect((await store.peek!(short))!.count).toBe(2)
        for (const long of ['a'.repeat(1021), 'a'.repeat(1020) + 'b', '\u{1F600}'.repeat(256)]) {
          for (const call of [() => store.hit(long, 60_000, 10), () => store.hitBucket!(long, 10, 0.01, 1), () => store.hitWithBan!(long, 60_000, 10, 3, 60_000), () => store.recordViolation!(long, 60_000), () => store.ban!(long, 60_000)]) {
            const err = await Promise.resolve().then(call).catch(e => e)
            expect(err).toBeInstanceOf(StoreError)
            expect(err.message).toMatch(/^Key is \d+ bytes long in UTF-8; the MySQL key column holds at most 1020 bytes/)
          }
        }
        expect((await store.hit(short, 60_000, 10)).count).toBe(3)
        expect(await store.isBanned!(short)).toBe(false)
        expect(await d.run(`SELECT COUNT(*) AS n FROM ${prefix}_buckets`)).toEqual([{ n: 0 }])
        store.shutdown?.()
      })

      // An executor may take the transaction's snapshot before the store's first statement:
      // the ban read must still see a ban committed while the request waited for the row lock.
      for (const [label, begin] of [
        ['begins WITH CONSISTENT SNAPSHOT', () => ['START TRANSACTION WITH CONSISTENT SNAPSHOT']],
        ['reads the bans table first', (p: string) => ['START TRANSACTION', `SELECT 1 FROM ${p}_bans LIMIT 1`]]
      ] as const) {
        it(`hitWithBan burst: a ban set mid-burst stops the counting when the executor ${label}`, async () => {
          if (!available) return
          const prefix = unique()
          created.push([d, prefix])
          const store = sqlStore(d.dialect, mysqlEarlySnapshot(mysqlPool, begin(prefix)), { tablePrefix: prefix, cleanupInterval: 1e9 })
          const N = 200
          const burst = await Promise.all(Array.from({ length: N }, () => store.hitWithBan!('x', 60_000, 100, 50, 60_000)))
          expect([burst.filter(r => r.count > 0).length, burst.filter(r => r.banned).length, Math.max(...burst.map(r => r.violations))]).toEqual([150, 51, 50])
          store.shutdown?.()
        }, 30_000)
      }
    }

    // What every method does with each hostile key today, pinned. A key either works like any
    // other or is refused by the database, on every write, with an error naming the problem.
    it('hostile keys: every method works, or the database refuses the key on every write', async () => {
      if (!available) return
      const prefix = unique()
      created.push([d, prefix])
      const store = sqlStore(d.dialect, d.executor(), { tablePrefix: prefix, cleanupInterval: 1e9 })
      const outcome = async (f: () => Promise<unknown>) => {
        try {
          const v = await f()
          return v === undefined ? 'ok' : v
        } catch (err: any) {
          expect(err).toBeInstanceOf(StoreError)
          expect(err.message).toMatch(KEY_PROBLEM)
          return `error: ${err.message}`
        }
      }
      const methods = (key: string) => [
        ['hit', () => store.hit(key, 60_000, 10).then(r => r.count)],
        ['hitBucket', () => store.hitBucket!(key, 10, 0.001, 1).then(r => r.tokens)],
        ...(store.hitSliding ? [['hitSliding', () => store.hitSliding!(key, 60_000, 10, 1).then(r => r.current)] as const] : []),
        ['hitWithBan', () => store.hitWithBan!(key, 60_000, 10, 3, 60_000).then(r => r.count)],
        ['peek', () => store.peek!(key).then(r => r?.count ?? null)],
        ['recordViolation', () => store.recordViolation!(key, 60_000)],
        ['ban', () => store.ban!(key, 60_000)],
        ['isBanned', () => store.isBanned!(key)],
        ['banExpiresAt', () => store.banExpiresAt!(key).then(r => r === null ? null : typeof r)],
        ['reset', () => store.reset(key)],
        ['peek after reset', () => store.peek!(key).then(r => r?.count ?? null)]
      ] as const
      const works = { hit: 1, hitBucket: 9, ...(store.hitSliding ? { hitSliding: 1 } : {}), hitWithBan: 2, peek: 2, recordViolation: 1, ban: 'ok', isBanned: true, banExpiresAt: 'number', reset: 'ok', 'peek after reset': null }
      const refused = (error: string, reads: 'refused' | 'empty') => {
        const read = (empty: unknown) => reads === 'refused' ? error : empty
        return Object.fromEntries(Object.keys(works).map(m => [m,
          m === 'peek' || m === 'peek after reset' || m === 'banExpiresAt' ? read(null)
            : m === 'isBanned' ? read(false)
              : m === 'reset' ? read('ok')
                : error]))
      }
      const pinned: Record<SqlDialect, Record<string, object>> = {
        // Postgres refuses a NUL byte in any text parameter, on reads too.
        postgres: { 'a\u0000b': refused('error: The database call failed: invalid byte sequence for encoding "UTF8": 0x00', 'refused') },
        // Up to 1020 bytes fit the key column: the 1000-byte keys work like any other.
        mysql: {},
        sqlite: {}
      }
      const seen: Record<string, object> = {}
      const expected: Record<string, object> = {}
      for (const key of HOSTILE_KEYS) {
        const got: Record<string, unknown> = {}
        for (const [m, f] of methods(key)) got[m] = await outcome(f as () => Promise<unknown>)
        const name = key.length > 20 ? `${key.slice(0, 3)}…${key.slice(-3)} (${key.length})` : JSON.stringify(key)
        seen[name] = got
        expected[name] = pinned[d.dialect][key] ?? works
      }
      expect(seen).toEqual(expected)
      store.shutdown?.()
    }, 30_000)

    it('skipTableCreation with no tables fails with a StoreError naming the table and the option', async () => {
      if (!available) return
      const store = sqlStore(d.dialect, d.executor(), { tablePrefix: 'hl_missing', skipTableCreation: true, cleanupInterval: 1e9 })
      const hits = d.tables('hl_missing')[0]
      const err = await Promise.resolve(store.hit('k', 60_000, 10)).catch(e => e)
      expect(err).toBeInstanceOf(StoreError)
      expect(err.message).toMatch(new RegExp(`${hits}\\b.*skipTableCreation`, 's'))
      await expect(store.isBanned!('k')).rejects.toThrow(/hl_missing_bans.*skipTableCreation/s)
      store.shutdown?.()
    })
  })
}

describe('sqlStore(mysql) inside a caller\'s transaction (nested)', () => {
  it('hitWithBan sends no ban read outside its transaction: the caller\'s snapshot may hold a ban deleted since', async () => {
    const outside: string[] = []
    const inside: string[] = []
    const store = sqlStore('mysql', {
      nested: true,
      query: async text => { outside.push(text); return [{ expires_at: Date.now() + 60_000 }] },
      transaction: fn => fn({
        query: async text => {
          inside.push(text)
          return /^\s*SELECT LAST_INSERT_ID\(\) = 0 AS restarted/.test(text) ? [{ restarted: 1, count: 1, reset_at: Date.now() + 60_000 }] : []
        }
      })
    }, { skipTableCreation: true, cleanupInterval: 1e9 })
    expect(await store.hitWithBan!('k', 60_000, 10, 3, 60_000)).toMatchObject({ count: 1, banned: false, violations: 0 })
    expect(outside).toEqual([])
    expect(inside.some(text => /FOR UPDATE/.test(text))).toBe(true)
    store.shutdown?.()
  })
})
