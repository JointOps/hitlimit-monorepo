import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
// The generated clients and their generator live in the Node package.
import { loadPrismaClients, type PrismaClients } from '../../../hitlimit/test/fixtures/prisma/load.ts'

const t = { describe, it, expect, beforeAll, afterAll }
/**
 * For the mysql2 pool the tests check rows with: see mysql2Options below. The mysql2 this
 * package's lockfile holds (3.18) fetches the server's key without being asked and warns
 * about the option, so none is passed.
 */
const MYSQL2_PUBLIC_KEY = {}

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { ConfigError, StoreError, type HitLimitStore } from '@joint-ops/hitlimit-types'
import { prismaStore, type PrismaStoreOptions } from '../../src/stores/prisma.js'
import { returnsRows } from '../../src/stores/sql/rows.js'
import { isTransientError, type SqlDialect } from '../../src/stores/sql/store.js'
import { postgresStatements } from '../../src/stores/sql/postgres.js'
import { mysqlStatements } from '../../src/stores/sql/mysql.js'
import { sqliteStatements } from '../../src/stores/sql/sqlite.js'
import { describeStore } from './store.suite.js'
import { describeAlgorithms } from './algorithms.suite.js'
import { describeTokenBucket } from './bucket.suite.js'
import { describeSliding, describeBanExpiry } from './sliding.suite.js'
import { describeCostAndPeek } from './cost-peek.suite.js'
import { describeDone } from './done.suite.js'

type Rows = Record<string, unknown>[]

const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'
const unique = () => `pr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const mysqlServer = () => ({
  host: process.env.MYSQL_HOST || 'localhost',
  port: parseInt(process.env.MYSQL_PORT || '3306'),
  user: process.env.MYSQL_USER || 'hitlimit',
  password: process.env.MYSQL_PASSWORD || 'hitlimit',
  database: process.env.MYSQL_DATABASE || 'hitlimit_test'
})
// allowPublicKeyRetrieval: the test user is caching_sha2_password and the connection has no
// TLS; on a freshly started server (CI's service container) the first login needs the
// server's RSA key, which the mariadb driver (and mysql2, from the version that knows the
// option) refuses to fetch unless told to. Local Docker test database only: do not copy
// this into an application.
/** Every MySQL connection of this file is made from one of these two. */
const mariadbOptions = () => ({ ...mysqlServer(), allowPublicKeyRetrieval: true, connectionLimit: 5 })
const mysql2Options = () => ({ ...mysqlServer(), ...MYSQL2_PUBLIC_KEY, connectionLimit: 1 })

// ---------------------------------------------------------------------------------------
// Part A: no Prisma needed.
// ---------------------------------------------------------------------------------------

describe('returnsRows', () => {
  it('is true for a SELECT and for any statement with RETURNING', () => {
    for (const text of [
      'SELECT 1',
      '  select count FROM t',
      '\n      SELECT x',
      'INSERT INTO t (a) VALUES ($1) RETURNING count',
      'UPDATE t SET a = 1 returning a',
      'WITH c AS (SELECT 1) INSERT INTO t (a) SELECT * FROM c RETURNING a'
    ]) expect([text, returnsRows(text)]).toEqual([text, true])
  })

  it('is false for every other statement', () => {
    for (const text of [
      'INSERT INTO t (a) VALUES (?)',
      'INSERT INTO t (a) SELECT ?, 1',
      'DELETE FROM t WHERE a = ?',
      'UPDATE t SET a = 1',
      'CREATE TABLE IF NOT EXISTS t (a INT)',
      'SAVEPOINT s'
    ]) expect([text, returnsRows(text)]).toEqual([text, false])
  })

  it('sorts every statement of the three dialects', () => {
    const check = (rows: string[], none: string[]) => {
      expect(rows.length).toBeGreaterThan(0)
      expect(none.length).toBeGreaterThan(0)
      for (const text of rows) expect([text, returnsRows(text)]).toEqual([text, true])
      for (const text of none) expect([text, returnsRows(text)]).toEqual([text, false])
    }
    const pg = postgresStatements('hl')
    check(
      [pg.hit, pg.hitCost, pg.refund, pg.hitWithBan, pg.violation, pg.bucket.write, pg.sliding.write, pg.sliding.refund, pg.peek, pg.bucket.read, pg.sliding.read, pg.banExpiresAt, pg.isBanned],
      [pg.ban, ...pg.reset, ...pg.cleanup, ...pg.ddl]
    )
    const my = mysqlStatements('hl')
    check(
      [my.hitRead, my.peek, my.violationRead, my.bucket.select, my.bucket.read, my.hitWithBan.read, my.banExpiresAt, my.isBanned],
      [my.hit, my.hitCost, my.refund, my.violation, my.ban, my.bucket.write, my.hitWithBan.write, my.hitWithBan.violation, my.hitWithBan.ban, ...my.reset, ...my.cleanup, ...my.ddl]
    )
    const sq = sqliteStatements('hl')
    check(
      [sq.hitRead, sq.peek, sq.violationRead, sq.banExpiresAt, sq.isBanned, sq.bucket.get, sq.sliding.get],
      [sq.hit, sq.hitCost, sq.refund, sq.violation, sq.ban, sq.bucket.set, sq.bucket.delete, sq.sliding.set, sq.sliding.delete, ...sq.reset, ...sq.cleanup, ...sq.ddl]
    )
  })
})

describe('the Prisma test clients', () => {
  it('are not loaded below Prisma\'s Node floor, and the reason says so', async () => {
    for (const version of ['18.20.8', '20.18.0', '21.7.3', '22.11.0', '23.11.0']) {
      const result = await loadPrismaClients(version)
      expect('reason' in result && result.reason).toMatch(/20\.19/)
      expect('reason' in result && result.reason).toContain(version)
    }
  })

  it('are loaded on a supported Node when they can be generated', async () => {
    for (const version of ['20.19.0', '22.12.0', '24.0.0']) {
      const result = await loadPrismaClients(version)
      if ('reason' in result) expect(result.reason).not.toMatch(/20\.19/)
      else expect(typeof result.clients.postgres).toBe('function')
    }
  })
})

type Call = [method: 'query' | 'execute', text: string, values: unknown[]]

interface Fake {
  calls: Call[]
  connects: number
  disconnects: number
  client: any
}

/**
 * A client with the methods the store uses. `answer` gives each statement's rows (or
 * throws). `base: false` makes it a transaction client that cannot nest: no `$connect`,
 * no `$transaction`.
 */
function fake(answer: (call: Call) => unknown = () => [], base = true): Fake {
  const f: Fake = { calls: [], connects: 0, disconnects: 0, client: undefined }
  const methods = {
    $queryRawUnsafe: async (text: string, ...values: unknown[]) => {
      const call: Call = ['query', text, values]
      f.calls.push(call)
      return answer(call)
    },
    $executeRawUnsafe: async (text: string, ...values: unknown[]) => {
      const call: Call = ['execute', text, values]
      f.calls.push(call)
      answer(call)
      return 0
    }
  }
  f.client = base
    ? {
        ...methods,
        $transaction: async (fn: (tx: any) => Promise<unknown>) => fn(methods),
        $connect: async () => { f.connects++ },
        $disconnect: async () => { f.disconnects++ }
      }
    : methods
  return f
}

/** An error as Prisma 7 rejects a raw statement with: the database's code and message are in `meta.driverAdapterError.cause`. */
const prismaError = (originalCode: string, originalMessage: string) => Object.assign(new Error('Raw query failed. Code: `' + originalCode + '`'), {
  name: 'PrismaClientKnownRequestError',
  code: 'P2010',
  meta: { driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode, originalMessage, kind: 'postgres' } } }
})

describe('prismaStore: options', () => {
  it('throws ConfigError for something that is not a Prisma client', () => {
    expect(() => prismaStore({ client: null, dialect: 'postgres' })).toThrow(ConfigError)
    expect(() => prismaStore({ client: {}, dialect: 'postgres' })).toThrow(ConfigError)
    expect(() => prismaStore({ client: {}, dialect: 'postgres' })).toThrow(/PrismaClient/)
    expect(() => prismaStore(undefined as any)).toThrow(ConfigError)
  })

  it('throws ConfigError when the dialect is missing or unknown', () => {
    expect(() => prismaStore({ client: fake().client } as any)).toThrow(ConfigError)
    expect(() => prismaStore({ client: fake().client } as any)).toThrow(/dialect.*postgres.*mysql.*sqlite/s)
    expect(() => prismaStore({ client: fake().client, dialect: 'oracle' as any })).toThrow(ConfigError)
    expect(() => prismaStore({ client: fake().client, dialect: 'oracle' as any })).toThrow(/postgres.*mysql.*sqlite/s)
  })

  it('throws ConfigError when the client is for another database than the dialect given', () => {
    const client = { ...fake().client, _activeProvider: 'sqlite' }
    expect(() => prismaStore({ client, dialect: 'postgres' })).toThrow(ConfigError)
    expect(() => prismaStore({ client, dialect: 'postgres' })).toThrow(/postgres.*sqlite/s)
    // A provider the store does not know is not checked.
    const store = prismaStore({ client: { ...fake().client, _activeProvider: 'cockroachdb' }, dialect: 'postgres', skipTableCreation: true })
    store.shutdown?.()
  })

  it('throws ConfigError for a tablePrefix that is not an identifier, and sends nothing', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const f = fake()
      expect(() => prismaStore({ client: f.client, dialect, tablePrefix: 'a; DROP TABLE x' })).toThrow(ConfigError)
      expect(f.calls).toEqual([])
    }
  })

  it('throws ConfigError for a MySQL transaction client without skipTableCreation', () => {
    const f = fake(() => [], false)
    expect(() => prismaStore({ client: f.client, dialect: 'mysql' })).toThrow(ConfigError)
    expect(() => prismaStore({ client: f.client, dialect: 'mysql' })).toThrow(/skipTableCreation/)
    expect(f.calls).toEqual([])
  })
})

describe('prismaStore: statements and the client', () => {
  it('sends a statement that returns rows with $queryRawUnsafe and any other with $executeRawUnsafe, values spread', async () => {
    const f = fake(([, text]) => /RETURNING/.test(text) ? [{ count: 1n, reset_at: 5n }] : [])
    const store = prismaStore({ client: f.client, dialect: 'postgres', tablePrefix: 'hl', skipTableCreation: true })
    expect(await store.hit('k', 60_000, 10)).toEqual({ count: 1, resetAt: 5 })
    expect(f.calls.length).toBe(1)
    expect(f.calls[0][0]).toBe('query')
    expect(f.calls[0][1]).toBe(postgresStatements('hl').hit)
    expect(f.calls[0][2].length).toBe(3)
    expect(f.calls[0][2][0]).toBe('k')
    f.calls.length = 0
    await store.ban!('k', 1000)
    expect(f.calls.length).toBe(1)
    expect(f.calls[0][0]).toBe('execute')
    expect(f.calls[0][1]).toBe(postgresStatements('hl').ban)
    expect(f.calls[0][2][0]).toBe('k')
    store.shutdown?.()
  })

  it('never connects or disconnects the client', async () => {
    const f = fake(([, text]) => /RETURNING/.test(text) ? [{ count: 1n, reset_at: 5n }] : [])
    const store = prismaStore({ client: f.client, dialect: 'postgres', tablePrefix: 'hl' })
    await store.hit('k', 60_000, 10)
    await store.shutdown?.()
    expect([f.connects, f.disconnects]).toEqual([0, 0])
  })

  it('retries a lock conflict Prisma wrapped, and returns numbers for the bigints Prisma returns', async () => {
    let failures = 1
    const f = fake(() => {
      if (failures-- > 0) throw prismaError('40P01', 'deadlock detected')
      return [{ count: 1n, reset_at: 5n }]
    })
    const store = prismaStore({ client: f.client, dialect: 'postgres', tablePrefix: 'hl', skipTableCreation: true })
    expect(await store.hit('k', 60_000, 10)).toEqual({ count: 1, resetAt: 5 })
    expect(f.calls.length).toBe(2)
    store.shutdown?.()
  })

  it('retries a lock conflict thrown as a bare driver adapter error', async () => {
    let failures = 1
    const f = fake(() => {
      if (failures-- > 0) throw Object.assign(new Error('SocketTimeout'), { name: 'DriverAdapterError', cause: { originalCode: 'SQLITE_BUSY', originalMessage: 'database is locked' } })
      return [{ count: 3n, reset_at: 9n }]
    })
    const store = prismaStore({ client: f.client, dialect: 'sqlite', tablePrefix: 'hl', skipTableCreation: true })
    expect(await store.peek!('k')).toEqual({ count: 3, resetAt: 9 })
    expect(f.calls.length).toBe(2)
    store.shutdown?.()
  })

  it('reports any other database error as a StoreError with the database\'s message, the Prisma error kept as the cause', async () => {
    const thrown = prismaError('22021', 'invalid byte sequence for encoding "UTF8": 0x00')
    const f = fake(() => { throw thrown })
    const store = prismaStore({ client: f.client, dialect: 'postgres', tablePrefix: 'hl', skipTableCreation: true })
    const err: any = await store.hit('k', 60_000, 10).catch(e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.message).toContain('0x00')
    expect(err.cause.code).toBe('22021')
    expect(err.cause.cause).toBe(thrown)
    expect(f.calls.length).toBe(1)
    store.shutdown?.()
  })

  it('an error that is not Prisma\'s passes through as the StoreError\'s cause', async () => {
    const thrown = new Error('boom')
    const f = fake(() => { throw thrown })
    const store = prismaStore({ client: f.client, dialect: 'postgres', tablePrefix: 'hl', skipTableCreation: true })
    const err: any = await store.hit('k', 60_000, 10).catch(e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.cause).toBe(thrown)
    store.shutdown?.()
  })

  it('a transaction client that cannot nest: statements run on it directly, no timer, a lock conflict is not retried', async () => {
    const f = fake(([, text]) => /^\s*SELECT/.test(text) ? [{ count: 1n, reset_at: 5n }] : [], false)
    const store = prismaStore({ client: f.client, dialect: 'sqlite', tablePrefix: 'hl', skipTableCreation: true })
    expect((store as any).cleanupTimer).toBeNull()
    expect(await store.hit('k', 60_000, 10)).toEqual({ count: 1, resetAt: 5 })
    const s = sqliteStatements('hl')
    expect(f.calls.map(([method, text]) => [method, text])).toEqual([['execute', s.hit], ['query', s.hitRead]])

    let calls = 0
    const busy = fake(() => { calls++; throw prismaError('SQLITE_BUSY', 'database is locked') }, false)
    const locked = prismaStore({ client: busy.client, dialect: 'sqlite', tablePrefix: 'hl', skipTableCreation: true })
    const err: any = await locked.peek!('k').catch(e => e)
    expect(err).toBeInstanceOf(StoreError)
    expect(err.message).toMatch(/lock conflict inside the caller's transaction/)
    expect(calls).toBe(1)
  })

  it('SQLite: a transaction takes the write lock first, and no other call of the store runs on the client until it ends', async () => {
    const log: string[] = []
    const turn = () => new Promise(resolve => setTimeout(resolve, 0))
    const tx = {
      $queryRawUnsafe: async (text: string) => { await turn(); log.push(`tx:query:${text}`); return [{ count: 1n, reset_at: 5n }] },
      $executeRawUnsafe: async (text: string) => { await turn(); log.push(`tx:execute:${text}`); return 0 }
    }
    const client = {
      $queryRawUnsafe: async () => { await turn(); log.push('client'); return [] },
      $executeRawUnsafe: async () => { await turn(); log.push('client'); return 0 },
      $transaction: async (fn: (tx: any) => Promise<unknown>) => {
        log.push('tx-start')
        try { return await fn(tx) } finally { log.push('tx-end') }
      },
      $connect: async () => {},
      $disconnect: async () => {}
    }
    const one = prismaStore({ client, dialect: 'sqlite', tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
    const two = prismaStore({ client, dialect: 'sqlite', tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
    await Promise.all([one.hit('a', 1000, 5), two.ban!('b', 1000), one.peek!('a'), two.hit('a', 1000, 5), one.isBanned!('a')])
    expect(log.filter(entry => entry === 'tx-start').length).toBe(2)
    expect(log.filter(entry => entry === 'client').length).toBe(3)
    let open = false
    for (let i = 0; i < log.length; i++) {
      if (log[i] === 'tx-start') {
        expect(open).toBe(false)
        open = true
        expect(log[i + 1]).toBe('tx:execute:DELETE FROM hl WHERE 0')
      } else if (log[i] === 'tx-end') {
        open = false
      } else if (log[i] === 'client') {
        expect(open).toBe(false)
      }
    }
    one.shutdown?.()
    two.shutdown?.()
  })
})

// ---------------------------------------------------------------------------------------
// Part B: against the databases, through generated Prisma clients and driver adapters.
// ---------------------------------------------------------------------------------------

interface Dialect {
  dialect: SqlDialect
  /** The Prisma driver adapter. */
  adapter: string
  /** A network database: the driver store's cases use a short cleanup interval and active bucket expiry. */
  server: boolean
  /** Connects the main client and the peer; throws when the database is not there. */
  setup: () => Promise<void>
  close: () => Promise<void>
  /** The PrismaClient every test shares. */
  client: () => any
  /** A second PrismaClient on the same database, with its own connections. */
  peer: () => any
  /** A statement past the store (and, on the servers, past Prisma: on the plain driver). */
  run: (text: string, values?: unknown[]) => Promise<Rows>
  tables: (prefix: string) => string[]
  bucketExpiresSql: (prefix: string) => string
  violationSql: (prefix: string) => string
  key: string
}

/**
 * The pools are small (the other store tests run against the same servers at the same
 * time), so a burst of 200 transactions waits for a connection longer than Prisma's default
 * maxWait of 2 seconds allows on a slow machine: the test clients wait up to 10.
 */
const CLIENT_OPTIONS = { transactionOptions: { maxWait: 10_000, timeout: 10_000 } }

async function databases(clients: PrismaClients, adapters: { PrismaPg: any; PrismaMariaDb: any; PrismaLibSql: any }): Promise<Dialect[]> {
  let pgPool: any
  let pgClients: any[] | undefined
  let mysqlPool: any
  let mysqlClients: any[] | undefined
  let sqliteClients: any[] | undefined
  const sqlitePath = join(tmpdir(), `${unique()}.db`)

  /** Two clients that answer, or the error of the first that does not (both disconnected). */
  const connect = async (make: (peer: boolean) => any): Promise<any[]> => {
    const made = [make(false), make(true)]
    try {
      for (const client of made) await client.$queryRawUnsafe('SELECT 1')
    } catch (err) {
      for (const client of made) await client.$disconnect().catch(() => {})
      throw err
    }
    return made
  }

  return [
    {
      dialect: 'postgres',
      adapter: 'pg',
      server: true,
      setup: async () => {
        if (pgClients) return
        const pg = await import('pg')
        // Few connections, opened here and kept (idleTimeoutMillis: 0): the other store tests
        // fill most of the server's 100 at the same time, and a connection opened in the
        // middle of a test could be refused. Two are needed at once on the main client (two
        // callers' transactions; a caller's transaction and a read outside it).
        const pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 1, idleTimeoutMillis: 0 })
        try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
        const made = await connect(peer => new clients.postgres({ adapter: new adapters.PrismaPg({ connectionString: POSTGRES_URL, max: peer ? 1 : 2, idleTimeoutMillis: 0 }), ...CLIENT_OPTIONS }))
        try {
          await Promise.all([0, 1].map(() => made[0].$queryRawUnsafe('SELECT 1 AS x FROM pg_sleep(0.05)')))
        } catch (err) {
          for (const client of made) await client.$disconnect().catch(() => {})
          await pool.end().catch(() => {})
          throw err
        }
        pgPool = pool
        pgClients = made
      },
      close: async () => {
        for (const client of pgClients ?? []) await client.$disconnect().catch(() => {})
        await pgPool?.end()
      },
      client: () => pgClients![0],
      peer: () => pgClients![1],
      run: async (text, values = []) => (await pgPool.query(text, values)).rows,
      tables: p => ['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `${p}_${n}`),
      bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE key = $1`,
      violationSql: p => `SELECT count, reset_at FROM ${p}_violations WHERE key = $1`,
      key: 'key'
    },
    {
      dialect: 'mysql',
      adapter: 'mariadb',
      server: true,
      setup: async () => {
        if (mysqlClients) return
        const mysql = await import('mysql2/promise')
        const pool = mysql.default.createPool(mysql2Options())
        try { await pool.query('SELECT 1') } catch (err) { await pool.end().catch(() => {}); throw err }
        mysqlPool = pool
        mysqlClients = await connect(() => new clients.mysql({ adapter: new adapters.PrismaMariaDb(mariadbOptions()), ...CLIENT_OPTIONS }))
      },
      close: async () => {
        for (const client of mysqlClients ?? []) await client.$disconnect().catch(() => {})
        await mysqlPool?.end()
      },
      client: () => mysqlClients![0],
      peer: () => mysqlClients![1],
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
      adapter: 'libsql',
      server: false,
      // Two clients, two connections to one file.
      setup: async () => {
        sqliteClients ??= await connect(() => new clients.sqlite({ adapter: new adapters.PrismaLibSql({ url: `file:${sqlitePath}` }), ...CLIENT_OPTIONS }))
      },
      close: async () => {
        for (const client of sqliteClients ?? []) await client.$disconnect().catch(() => {})
        for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(sqlitePath + suffix, { force: true })
      },
      client: () => sqliteClients![0],
      peer: () => sqliteClients![1],
      // No second driver for the file in both runtimes: the main client, outside the store.
      run: async (text, values = []) => {
        const client = sqliteClients![0]
        if (returnsRows(text)) return client.$queryRawUnsafe(text, ...values)
        await client.$executeRawUnsafe(text, ...values)
        return []
      },
      tables: p => [p, `${p}_bans`, `${p}_violations`, `${p}_buckets`, `${p}_sliding`],
      bucketExpiresSql: p => `SELECT expires_at FROM ${p}_buckets WHERE key = ?`,
      violationSql: p => `SELECT count, reset_at FROM ${p}_violations WHERE key = ?`,
      key: 'key'
    }
  ]
}

/** `client`, with every raw statement sent through it (in a transaction too) recorded in `log`. */
function recording(client: any, log: Call[]): any {
  return {
    $queryRawUnsafe: (text: string, ...values: unknown[]) => { log.push(['query', text, values]); return client.$queryRawUnsafe(text, ...values) },
    $executeRawUnsafe: (text: string, ...values: unknown[]) => { log.push(['execute', text, values]); return client.$executeRawUnsafe(text, ...values) },
    $transaction: (fn: (tx: any) => Promise<unknown>) => client.$transaction((tx: any) => fn(recording(tx, log))),
    $connect: () => client.$connect(),
    $disconnect: () => client.$disconnect()
  }
}

/** The driver adapters, or why they cannot be loaded. */
async function loadAdapters(): Promise<{ PrismaPg: any; PrismaMariaDb: any; PrismaLibSql: any } | { reason: string }> {
  try {
    const [pg, mariadb, libsql] = await Promise.all([import('@prisma/adapter-pg'), import('@prisma/adapter-mariadb'), import('@prisma/adapter-libsql')])
    return { PrismaPg: pg.PrismaPg, PrismaMariaDb: mariadb.PrismaMariaDb, PrismaLibSql: libsql.PrismaLibSql }
  } catch (err) {
    return { reason: `the Prisma driver adapters could not be loaded: ${(err as Error).message}` }
  }
}

const loaded = await loadPrismaClients()
const adapters = 'reason' in loaded ? loaded : await loadAdapters()

if ('reason' in loaded || 'reason' in adapters) {
  const reason = 'reason' in loaded ? loaded.reason : (adapters as { reason: string }).reason
  console.warn(`prismaStore: the tests against the databases are skipped: ${reason}`)
  describe.skip('prismaStore against the databases', () => {
    it('skipped', () => {})
  })
} else {
  const dialects = await databases(loaded.clients, adapters)
  const prefixes = new Map<HitLimitStore, string>()
  const created: [Dialect, string][] = []

  afterAll(async () => {
    for (const [d, prefix] of created) {
      for (const table of d.tables(prefix)) await d.run(`DROP TABLE IF EXISTS ${table}`).catch(() => {})
    }
    for (const d of dialects) await d.close().catch(() => {})
  })

  for (const d of dialects) {
    const name = `prismaStore(${d.adapter})`
    const create = (options: Partial<PrismaStoreOptions> = {}): HitLimitStore => {
      const prefix = unique()
      const store = prismaStore({ client: d.client(), dialect: d.dialect, tablePrefix: prefix, ...options })
      prefixes.set(store, prefix)
      created.push([d, prefix])
      return store
    }
    const destroy = async (store: HitLimitStore) => {
      for (const table of d.tables(prefixes.get(store)!)) await d.run(`DROP TABLE IF EXISTS ${table}`)
    }

    // The suites the generic SQL store and drizzleStore run, with the same case options.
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

    // The definition of done, with a peer on a second PrismaClient (its own pool; SQLite: a
    // second connection to the same file) and the same tablePrefix.
    describe(`${name} and a peer on its own client`, () => {
      let up = false
      let prefix = ''
      beforeAll(async () => {
        try { await d.setup(); up = true } catch { up = false }
      }, 10_000)
      describeDone(t, {
        name,
        // MySQL has no hitSliding, as its driver store.
        algorithms: d.dialect === 'mysql' ? ['hit', 'hitBucket'] : ['hit', 'hitSliding', 'hitBucket'],
        available: () => up,
        create: async () => {
          prefix = unique()
          created.push([d, prefix])
          const store = prismaStore({ client: d.client(), dialect: d.dialect, tablePrefix: prefix })
          await store.isBanned!('ready')  // the tables are there before a peer starts on them
          return store
        },
        createPeer: () => prismaStore({ client: d.peer(), dialect: d.dialect, tablePrefix: prefix }),
        clientAlive: async () => Number((await d.client().$queryRawUnsafe('SELECT 1 AS x'))[0].x) === 1
      })
    })

    describe(`${name} against the database`, () => {
      let available = false
      let setupError: Error | undefined
      beforeAll(async () => {
        try { await d.setup(); available = true } catch (err) { available = false; setupError = err as Error }
      }, 10_000)

      const fresh = (options: Partial<PrismaStoreOptions> = {}) => {
        const prefix = unique()
        created.push([d, prefix])
        return { prefix, store: prismaStore({ client: d.client(), dialect: d.dialect, tablePrefix: prefix, cleanupInterval: 1e9, ...options }) }
      }

      if (d.server) {
        // Every other test returns early when the database is not there. In CI it is there
        // (a service container of each job that runs this file), so there it must answer.
        it('the database is reachable in CI', () => {
          if (!process.env.CI) return
          expect(setupError?.message ?? null).toBe(null)
          expect(available).toBe(true)
        })
      }

      it('every result field is a number, also where Prisma returns BIGINT and COUNT as bigint', async () => {
        if (!available) return
        const { prefix, store } = fresh()
        const r = await store.hit('k', 60_000, 10)
        expect([typeof r.count, typeof r.resetAt, r.count]).toEqual(['number', 'number', 1])
        const cost = await store.hit('k', 60_000, 10, 3)
        expect([typeof cost.count, typeof cost.resetAt, cost.count]).toEqual(['number', 'number', 4])
        const refund = await store.hit('k', 60_000, 10, -1)
        expect([typeof refund.count, typeof refund.resetAt, refund.count]).toEqual(['number', 'number', 3])
        // The same rows as Prisma hands them over: bigint from the pg and mariadb adapters.
        // (The libsql adapter returned these as numbers when this was written, so nothing is
        // pinned for it: the store's results are numbers either way.)
        const raw = (await d.client().$queryRawUnsafe(`SELECT COUNT(*) AS n, MAX(reset_at) AS reset_at FROM ${d.tables(prefix)[0]}`))[0]
        if (d.server) expect([typeof raw.n, typeof raw.reset_at, raw.n]).toEqual(['bigint', 'bigint', 1n])
        else expect(Number(raw.n)).toBe(1)

        const w = await store.hitWithBan!('w', 60_000, 10, 3, 1000)
        expect([typeof w.count, typeof w.resetAt, typeof w.banned, typeof w.violations, typeof w.banExpiresAt]).toEqual(['number', 'number', 'boolean', 'number', 'number'])
        expect(w).toMatchObject({ count: 1, banned: false, violations: 0, banExpiresAt: 0 })
        const banned = await store.hitWithBan!('w2', 60_000, 0, 1, 60_000)
        expect([typeof banned.count, typeof banned.resetAt, typeof banned.banned, typeof banned.violations, typeof banned.banExpiresAt]).toEqual(['number', 'number', 'boolean', 'number', 'number'])
        expect(banned).toMatchObject({ count: 1, banned: true, violations: 1 })

        const bucket = await store.hitBucket!('b', 10, 0.001, 3)
        expect([typeof bucket.tokens, typeof bucket.retryAfterMs, bucket.allowed]).toEqual(['number', 'number', true])
        expect(Math.floor(bucket.tokens)).toBe(7)
        const denied = await store.hitBucket!('b', 10, 0.001, 9)
        expect([typeof denied.tokens, typeof denied.retryAfterMs, denied.allowed]).toEqual(['number', 'number', false])
        if (d.dialect !== 'mysql') {
          for (const cost of [1, 0]) {
            const sliding = await store.hitSliding!('s', 60_000, 10, cost)
            expect(Object.values(sliding).length).toBeGreaterThan(0)
            expect(Object.entries(sliding).filter(([, v]) => typeof v !== 'number' && typeof v !== 'boolean')).toEqual([])
          }
        }
        expect(await store.recordViolation!('v', 60_000)).toBe(1)
        expect(typeof await store.recordViolation!('v', 60_000)).toBe('number')
        await store.ban!('x', 60_000)
        expect(typeof await store.banExpiresAt!('x')).toBe('number')
        expect(await store.isBanned!('x')).toBe(true)
        const peeked = (await store.peek!('k'))!
        expect([typeof peeked.count, typeof peeked.resetAt, peeked.count]).toEqual(['number', 'number', 3])
        store.shutdown?.()
      })

      it('sends each statement\'s text as written, with its values in order', async () => {
        if (!available) return
        const log: Call[] = []
        const prefix = unique()
        created.push([d, prefix])
        const store = prismaStore({ client: recording(d.client(), log), dialect: d.dialect, tablePrefix: prefix, cleanupInterval: 1e9 })
        await store.isBanned!('ready')
        // Postgres: `hit` uses $2 and $3 twice each, `refund` meets its values in the order $2, $1, $3.
        const statements = d.dialect === 'postgres'
          ? { hit: [postgresStatements(prefix).hit, 3], refund: [postgresStatements(prefix).refund, 3] }
          : d.dialect === 'mysql'
            ? { hit: [mysqlStatements(prefix).hit, 5], refund: [mysqlStatements(prefix).refund, 3] }
            : { hit: [sqliteStatements(prefix).hit, 4], refund: [sqliteStatements(prefix).refund, 3] }
        for (const [op, [text, n]] of Object.entries(statements) as [string, [string, number]][]) {
          log.length = 0
          if (op === 'hit') {
            expect((await store.hit('k', 60_000, 10)).count).toBe(1)
            expect((await store.hit('k', 60_000, 10)).count).toBe(2)
          } else {
            expect((await store.hit('k', 60_000, 10, -1)).count).toBe(1)
          }
          const matching = log.filter(([, sent]) => sent === text)
          expect(matching.length).toBe(op === 'hit' ? 2 : 1)
          for (const [method, , values] of matching) {
            expect(method).toBe(returnsRows(text) ? 'query' : 'execute')
            expect(values.length).toBe(n)
            expect(values).toContain('k')
          }
        }
        expect((await store.peek!('k'))!.count).toBe(1)
        store.shutdown?.()
      })

      it('does not disconnect the client it was given', async () => {
        if (!available) return
        const client = d.client()
        const { store } = fresh()
        await store.hit('k', 60_000, 10)
        await store.shutdown?.()
        expect(Number((await client.$queryRawUnsafe('SELECT 1 AS one'))[0].one)).toBe(1)
        expect(await client.$transaction(async (tx: any) => Number((await tx.$queryRawUnsafe('SELECT 2 AS two'))[0].two))).toBe(2)
      })

      it('skipTableCreation with no tables: a StoreError that names the table and the option', async () => {
        if (!available) return
        const prefix = unique()
        const store = prismaStore({ client: d.client(), dialect: d.dialect, tablePrefix: prefix, skipTableCreation: true, cleanupInterval: 1e9 })
        const err: any = await store.hit('k', 60_000, 10).catch(e => e)
        expect(err).toBeInstanceOf(StoreError)
        expect(err.message).toContain(d.tables(prefix)[0])
        expect(err.message).toContain('skipTableCreation')
        store.shutdown?.()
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
        it('two stores on one client: every transaction runs alone, no count is lost', async () => {
          if (!available) return
          const client = d.client()
          const prefix = unique()
          const other = unique()
          created.push([d, prefix], [d, other])
          const one = prismaStore({ client, dialect: 'sqlite', tablePrefix: prefix, cleanupInterval: 1e9 })
          const two = prismaStore({ client, dialect: 'sqlite', tablePrefix: prefix, cleanupInterval: 1e9 })
          await one.isBanned!('ready')
          const N = 200
          const hits = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2 ? one : two).hit('k', 60_000, N)))
          expect(hits.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: N }, (_, i) => i + 1))
          const buckets = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2 ? one : two).hitBucket!('b', 50, 1e-9, 1)))
          expect(buckets.filter(r => r.allowed).length).toBe(50)
          // Meanwhile a plain query on another prefix's store is queued behind them, never inside.
          const third = prismaStore({ client, dialect: 'sqlite', tablePrefix: other, cleanupInterval: 1e9 })
          const mixed = await Promise.all(Array.from({ length: N }, (_, i) => i % 3 ? one.hit('m', 60_000, N) : third.peek!('m')))
          expect(mixed.filter(r => r !== null).map(r => r!.count).sort((x, y) => x - y)).toEqual(Array.from({ length: mixed.filter(r => r !== null).length }, (_, i) => i + 1))
          for (const s of [one, two, third]) s.shutdown?.()
        }, 30_000)
      }

      // The caller's transaction (`client: tx`): the store's work is part of it.
      const peekOutside = async (prefix: string, key: string) => {
        const store = prismaStore({ client: d.client(), dialect: d.dialect, tablePrefix: prefix, skipTableCreation: true, cleanupInterval: 1e9 })
        try { return await store.peek!(key) } finally { store.shutdown?.() }
      }
      const ready = async () => {
        const { prefix, store } = fresh()
        await store.isBanned!('ready')
        store.shutdown?.()
        return prefix
      }
      const inTx = (prefix: string, tx: any) => prismaStore({ client: tx, dialect: d.dialect, tablePrefix: prefix, skipTableCreation: d.dialect === 'mysql' })

      if (d.dialect === 'postgres') {
        it('works when called inside the caller\'s own transaction without committing it', async () => {
          if (!available) return
          const client = d.client()
          const prefix = unique()
          created.push([d, prefix])
          await expect(client.$transaction(async (tx: any) => {
            await prismaStore({ client: tx, dialect: 'postgres', tablePrefix: prefix }).hit('k', 60_000, 10)
            throw new Error('rollback')
          })).rejects.toThrow('rollback')
          expect(await prismaStore({ client, dialect: 'postgres', tablePrefix: prefix }).peek!('k')).toBeNull()
        })
      }

      it('inside the caller\'s transaction: nothing is visible before the caller commits, all of it after', async () => {
        if (!available) return
        const prefix = await ready()
        await d.client().$transaction(async (tx: any) => {
          const store = inTx(prefix, tx)
          expect((await store.hit('k', 60_000, 10)).count).toBe(1)
          expect((await store.hit('k', 60_000, 10)).count).toBe(2)
          expect(Math.floor((await store.hitBucket!('b', 10, 0.001, 3)).tokens)).toBe(7)
          await store.ban!('x', 60_000)
          expect(await store.isBanned!('x')).toBe(true)
          // Another connection sees none of it yet. (SQLite: the client is one connection, the caller's.)
          if (d.server) expect(await peekOutside(prefix, 'k')).toBeNull()
          expect(await store.peek!('k')).toMatchObject({ count: 2 })
        })
        expect(await peekOutside(prefix, 'k')).toMatchObject({ count: 2 })
      })

      it('inside the caller\'s transaction: the caller\'s rollback undoes the store\'s writes, and the store has no timer', async () => {
        if (!available) return
        const prefix = await ready()
        let store: HitLimitStore | undefined
        await expect(d.client().$transaction(async (tx: any) => {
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
        await d.client().$transaction(async (tx: any) => {
          const store = inTx(prefix, tx)
          const hits = await Promise.all(Array.from({ length: 20 }, () => store.hit('k', 60_000, 100)))
          expect(hits.map(r => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
        })
        expect(await peekOutside(prefix, 'k')).toMatchObject({ count: 20 })
      })

      if (d.server) {
        it('inside the caller\'s transaction: a statement that fails leaves the caller\'s transaction usable', async () => {
          if (!available) return
          const prefix = await ready()
          // Postgres refuses a NUL byte in a key; MySQL a key longer than its column (refused before anything is sent).
          const bad = d.dialect === 'postgres' ? 'a\u0000b' : 'a'.repeat(1021)
          await d.client().$transaction(async (tx: any) => {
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
          const caller = (first: string, then: string) => d.client().$transaction(async (tx: any) => {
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
      }

      if (d.dialect === 'mysql') {
        it('a MySQL transaction client needs skipTableCreation: CREATE TABLE would commit the transaction', async () => {
          if (!available) return
          await d.client().$transaction(async (tx: any) => {
            expect(() => prismaStore({ client: tx, dialect: 'mysql', tablePrefix: unique() })).toThrow(/skipTableCreation/)
            expect(() => prismaStore({ client: tx, dialect: 'mysql', tablePrefix: unique() })).toThrow(ConfigError)
          })
        })

        it('hitWithBan inside the caller\'s transaction does not see a ban deleted after the caller\'s snapshot', async () => {
          if (!available) return
          const prefix = await ready()
          const outside = prismaStore({ client: d.client(), dialect: 'mysql', tablePrefix: prefix, skipTableCreation: true, cleanupInterval: 1e9 })
          await outside.ban!('k', 60_000)
          await d.client().$transaction(async (tx: any) => {
            // The caller reads the bans table: its snapshot holds the ban.
            await tx.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM ${prefix}_bans`)
            await outside.reset('k')
            const r = await inTx(prefix, tx).hitWithBan!('k', 60_000, 10, 3, 60_000)
            expect(r).toMatchObject({ count: 1, banned: false })
          })
          expect(await outside.isBanned!('k')).toBe(false)
          outside.shutdown?.()
        })
      }
    })
  }
}
