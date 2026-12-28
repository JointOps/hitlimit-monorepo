// Shared tests for the MySQL key column. Keys compare byte for byte (the column is
// VARBINARY), and a table created by 2.0.0 (VARCHAR, in the database's collation) is
// converted when a store creates its tables, and a key longer than the column is refused
// before anything is sent. The test framework is passed in so the Node
// (vitest) and Bun (bun:test) packages run this exact file, for the MySQL driver store and
// for sqlStore('mysql').
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { mysqlStatements, convertMySQLKeyColumns, checkMySQLKey, MYSQL_KEY_BYTES, SERVER_NOW_MS } from '../../src/stores/sql/mysql.js'

interface KeyTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void, timeout?: number) => void
  expect: any
  beforeAll: (fn: () => Promise<void> | void, timeout?: number) => void
  afterAll: (fn: () => Promise<void> | void, timeout?: number) => void
}

/** A console.warn spy of the test framework (vi.spyOn or bun:test's spyOn), silenced. */
export interface WarnSpy {
  messages(): string[]
  restore(): void
}

/** Sees every statement the store sends outside its per-request connections and transactions, and may refuse it. */
export interface Tap {
  texts: string[]
  refuse?: (text: string) => Error | undefined
}

export interface KeyColumnsCase {
  name: string
  /** A store on the mysql2 pool. With `tap`, the store's single statements (table setup included) go through it. */
  create(pool: any, options: { tablePrefix: string; skipTableCreation?: boolean }, tap?: Tap): HitLimitStore
  warnSpy(): WarnSpy
}

const NAMES = ['hits', 'bans', 'violations', 'buckets'] as const
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * The four tables as 2.0.0 created them (its statements on one line each). `suffix` goes
 * after ENGINE=InnoDB; `hitsKey` replaces the type of the hits key column.
 */
export function ddl200(p: string, suffix = '', hitsKey = 'VARCHAR(255)'): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${p}_hits (\`key\` ${hitsKey} NOT NULL PRIMARY KEY, count INT NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL) ENGINE=InnoDB${suffix}`,
    `CREATE TABLE IF NOT EXISTS ${p}_bans (\`key\` VARCHAR(255) NOT NULL PRIMARY KEY, expires_at BIGINT NOT NULL) ENGINE=InnoDB${suffix}`,
    `CREATE TABLE IF NOT EXISTS ${p}_violations (\`key\` VARCHAR(255) NOT NULL PRIMARY KEY, count INT NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL) ENGINE=InnoDB${suffix}`,
    `CREATE TABLE IF NOT EXISTS ${p}_buckets (\`key\` VARCHAR(255) NOT NULL PRIMARY KEY, tokens DOUBLE NOT NULL, updated_at DOUBLE NOT NULL, expires_at BIGINT NOT NULL, allowed BOOLEAN NOT NULL DEFAULT TRUE) ENGINE=InnoDB${suffix}`
  ]
}

/** The warning a process prints after it converted tables from another character set. */
export const transcodedWarning = (tables: string[]): string =>
  `hitlimit: the MySQL key column on ${tables.join(', ')} was in a character set other than utf8mb4 and has been converted. Restart every other process that was connected to this database before the conversion (one running hitlimit 2.0.0, or one with skipTableCreation: true): until it is restarted it counts keys with non-ASCII characters on a separate row and does not see their bans. Keys of ASCII characters only are not affected.`

export const mysqlTestOptions = () => ({
  host: process.env.MYSQL_HOST || 'localhost',
  port: parseInt(process.env.MYSQL_PORT || '3306'),
  user: process.env.MYSQL_USER || 'hitlimit',
  password: process.env.MYSQL_PASSWORD || 'hitlimit',
  database: process.env.MYSQL_DATABASE || 'hitlimit_test',
  waitForConnections: true,
  connectionLimit: 20
})

/** A mysql2 pool whose every connection runs with `sql_mode = ''` (not strict). `pool` must be used for nothing else. */
export function nonStrictPool(pool: any) {
  const getConnection = async () => {
    const conn = await pool.getConnection()
    await conn.query("SET SESSION sql_mode = ''")
    return conn
  }
  const on = async (f: (conn: any) => Promise<any>) => {
    const conn = await getConnection()
    try { return await f(conn) } finally { conn.release() }
  }
  return {
    getConnection,
    query: (sql: any, values?: any) => on(conn => conn.query(sql, values)),
    execute: (sql: any, values?: any) => on(conn => conn.execute(sql, values))
  }
}

/** The error for a key of `bytes` bytes of UTF-8, more than the key column holds. */
export const keyTooLong = (bytes: number): string =>
  `Key is ${bytes} bytes long in UTF-8; the MySQL key column holds at most 1020 bytes (VARBINARY(1020))`

/** Every store call that takes a key. */
const keyCalls = (store: HitLimitStore, key: string): Array<[string, () => Promise<unknown>]> => [
  ['hit', () => store.hit(key, 60_000, 10)],
  ['hit cost 2', () => store.hit(key, 60_000, 10, 2)],
  ['hit cost 0', () => store.hit(key, 60_000, 10, 0)],
  ['hit cost -1', () => store.hit(key, 60_000, 10, -1)],
  ['hitBucket', () => store.hitBucket!(key, 10, 0.01, 1)],
  ['hitBucket cost 0', () => store.hitBucket!(key, 10, 0.01, 0)],
  ['hitWithBan', () => store.hitWithBan!(key, 60_000, 10, 3, 60_000)],
  ['recordViolation', () => store.recordViolation!(key, 60_000)],
  ['ban', () => store.ban!(key, 60_000)],
  ['isBanned', () => store.isBanned!(key)],
  ['banExpiresAt', () => store.banExpiresAt!(key)],
  ['peek', () => store.peek!(key)],
  ['reset', () => store.reset(key) as Promise<unknown>]
]

/** What each call of `keyCalls` did: 'resolved', or the error's name and message. */
const outcomes = async (store: HitLimitStore, key: string): Promise<Record<string, string>> => {
  const got: Record<string, string> = {}
  for (const [name, call] of keyCalls(store, key)) {
    got[name] = await Promise.resolve().then(call).then(() => 'resolved', (e: any) => `${e?.name}: ${e?.message}`)
  }
  return got
}

const allRefused = (store: HitLimitStore, bytes: number): Record<string, string> =>
  Object.fromEntries(keyCalls(store, '').map(([name]) => [name, `StoreError: ${keyTooLong(bytes)}`]))

const denied = (text: string): Error | undefined => /^\s*ALTER TABLE/.test(text)
  ? Object.assign(new Error("ALTER command denied to user 'x'@'%' for table 't'"), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 })
  : undefined

/** The check and the ALTERs among the recorded texts, in the order sent. */
const conversion = (texts: string[]): string[] => texts.filter(s => /information_schema|^\s*ALTER TABLE/.test(s))

export function describeKeyColumns(t: KeyTestApi, c: KeyColumnsCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(`${c.name}: MySQL keys compare byte for byte`, () => {
    let pool: any
    // A second pool for the store that stands in for a process that was already running.
    let oldPool: any
    // A third pool, for sessions that are not strict (see nonStrictPool).
    let loosePool: any
    let available = false

    beforeAll(async () => {
      try {
        const mysql = await import('mysql2/promise')
        pool = mysql.default.createPool(mysqlTestOptions())
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
        await Promise.race([pool.query('SELECT 1'), timeout])
        oldPool = mysql.default.createPool({ ...mysqlTestOptions(), connectionLimit: 4 })
        loosePool = mysql.default.createPool({ ...mysqlTestOptions(), connectionLimit: 4 })
        available = true
      } catch {
        available = false
      }
    }, 10_000)

    afterAll(async () => {
      await loosePool?.end().catch(() => {})
      await oldPool?.end().catch(() => {})
      await pool?.end().catch(() => {})
    })

    interface Ctx {
      p: string
      k: ReturnType<typeof mysqlStatements>['keyColumns']
      /** Warnings that name this test's tables. */
      warned(): string[]
      store(options?: { skipTableCreation?: boolean; pool?: any }, tap?: Tap): HitLimitStore
      run(text: string, values?: unknown[]): Promise<any[]>
      /** table -> "type(length) charset" of its key column */
      columns(): Promise<Record<string, string>>
      create200(suffix?: string, hitsKey?: string): Promise<void>
      far: number
    }

    /** One test with its own table prefix; the stores are shut down, the tables dropped and the spy restored afterwards. */
    const scenario = (name: string, body: (ctx: Ctx) => Promise<void>, timeout = 30_000) => {
      it(name, async () => {
        if (!available) return
        const p = `f2_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        const stores: HitLimitStore[] = []
        const spy = c.warnSpy()
        const run = async (text: string, values: unknown[] = []) => (await pool.query(text, values))[0]
        try {
          await body({
            p,
            k: mysqlStatements(p).keyColumns,
            warned: () => spy.messages().filter(m => m.includes(p)),
            store: (options = {}, tap) => {
              const s = c.create(options.pool ?? pool, { tablePrefix: p, skipTableCreation: options.skipTableCreation }, tap)
              stores.push(s)
              return s
            },
            run,
            columns: async () => {
              const rows = await run(
                `SELECT TABLE_NAME AS t, DATA_TYPE AS dt, CHARACTER_MAXIMUM_LENGTH AS len, CHARACTER_SET_NAME AS cs FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${NAMES.map(n => `'${p}_${n}'`).join(', ')}) AND COLUMN_NAME = 'key'`)
              return Object.fromEntries(NAMES.map(n => {
                const row = rows.find((r: any) => String(r.t).toLowerCase() === `${p}_${n}`)
                return [n, row === undefined ? 'missing' : `${row.dt}(${row.len})${row.cs ? ` ${row.cs}` : ''}`]
              }))
            },
            create200: async (suffix = '', hitsKey = 'VARCHAR(255)') => { for (const text of ddl200(p, suffix, hitsKey)) await run(text) },
            far: Date.now() + 600_000
          })
        } finally {
          spy.restore()
          for (const s of stores) s.shutdown?.()
          for (const n of NAMES) await pool.query(`DROP TABLE IF EXISTS ${p}_${n}`).catch(() => {})
        }
      }, timeout)
    }

    const BINARY = { hits: 'varbinary(1020)', bans: 'varbinary(1020)', violations: 'varbinary(1020)', buckets: 'varbinary(1020)' }
    const OLD = { hits: 'varchar(255) utf8mb4', bans: 'varchar(255) utf8mb4', violations: 'varchar(255) utf8mb4', buckets: 'varchar(255) utf8mb4' }
    const LATIN1 = { hits: 'varchar(255) latin1', bans: 'varchar(255) latin1', violations: 'varchar(255) latin1', buckets: 'varchar(255) latin1' }

    scenario('new tables: keys that differ only by case, accent or a trailing space keep separate state', async ctx => {
      const store = ctx.store()
      expect((await store.hit('a', 60_000, 100)).count).toBe(1)
      expect((await store.hit('a', 60_000, 100)).count).toBe(2)
      expect((await store.hit('a', 60_000, 100)).count).toBe(3)
      expect((await store.hit('A', 60_000, 100)).count).toBe(1)
      expect((await store.hit('e', 60_000, 100)).count).toBe(1)
      expect((await store.hit('e', 60_000, 100)).count).toBe(2)
      expect((await store.hit('é', 60_000, 100)).count).toBe(1)
      expect((await store.hit('a ', 60_000, 100)).count).toBe(1)
      expect((await store.peek!('a'))!.count).toBe(3)
      expect((await store.peek!('A'))!.count).toBe(1)
      expect((await store.peek!('e'))!.count).toBe(2)
      expect((await store.peek!('é'))!.count).toBe(1)
      expect((await store.peek!('a '))!.count).toBe(1)

      await store.ban!('a', 60_000)
      expect(await store.isBanned!('A')).toBe(false)
      expect(await store.isBanned!('a ')).toBe(false)
      expect(await store.isBanned!('a')).toBe(true)

      expect(await store.recordViolation!('é', 60_000)).toBe(1)
      expect(await store.recordViolation!('é', 60_000)).toBe(2)
      expect(await store.recordViolation!('e', 60_000)).toBe(1)

      await store.hitBucket!('A', 10, 0.001, 4)
      const bucket = await store.hitBucket!('a', 10, 0.001, 1)
      expect(bucket.allowed).toBe(true)
      expect(bucket.tokens).toBe(9)

      await store.reset('a')
      expect(await store.peek!('a')).toBeNull()
      expect((await store.peek!('A'))!.count).toBe(1)

      // 'A' goes over its limit of 1 and is banned; 'a' is another key.
      expect((await store.hitWithBan!('A', 60_000, 1, 1, 60_000)).banned).toBe(true)
      expect((await store.hitWithBan!('A', 60_000, 1, 1, 60_000)).banned).toBe(true)
      const other = await store.hitWithBan!('a', 60_000, 1, 1, 60_000)
      expect([other.banned, other.count]).toEqual([false, 1])
      expect(ctx.warned()).toEqual([])
    })

    scenario('new tables have a VARBINARY(1020) key column', async ctx => {
      await ctx.store().hit('k', 60_000, 100)
      expect(await ctx.columns()).toEqual(BINARY)
    })

    scenario('tables created by 2.0.0 are converted at start-up and keep their rows', async ctx => {
      const { p, far } = ctx
      await ctx.create200()
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ('a', 5, ?), ('ключ', 2, ?), ('é', 4, ?)`, [far, far, far])
      await ctx.run(`INSERT INTO ${p}_bans (\`key\`, expires_at) VALUES ('a', ?)`, [far])
      await ctx.run(`INSERT INTO ${p}_violations (\`key\`, count, reset_at) VALUES ('a', 2, ?)`, [far])
      await ctx.run(`INSERT INTO ${p}_buckets (\`key\`, tokens, updated_at, expires_at, allowed) VALUES ('a', 3, ${SERVER_NOW_MS}, ?, 1)`, [far])
      // The defect: on a 2.0.0 table 'A' is the row of 'a'.
      const dup = await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ('A', 1, ?)`, [far]).catch((e: any) => e)
      expect(dup?.code).toBe('ER_DUP_ENTRY')
      expect(await ctx.columns()).toEqual(OLD)

      const store = ctx.store()
      expect((await store.peek!('a'))!.count).toBe(5)
      expect((await store.peek!('ключ'))!.count).toBe(2)
      expect((await store.peek!('é'))!.count).toBe(4)
      expect(await store.isBanned!('a')).toBe(true)
      expect(await store.recordViolation!('a', 60_000)).toBe(3)
      const bucket = await store.hitBucket!('a', 10, 0.000001, 1)
      expect(bucket.tokens).toBeGreaterThanOrEqual(2)
      expect(bucket.tokens).toBeLessThan(2.1)
      expect(await store.peek!('A')).toBeNull()
      expect(await store.peek!('e')).toBeNull()
      expect((await store.hit('A', 60_000, 100)).count).toBe(1)
      expect((await store.hit('a', 60_000, 100)).count).toBe(6)
      expect(await store.isBanned!('A')).toBe(false)
      expect(await ctx.columns()).toEqual(BINARY)
      expect(await ctx.run(`SELECT COUNT(*) AS n FROM ${p}_hits`)).toEqual([{ n: 4 }])
      // utf8mb4 tables: nothing was transcoded, so nothing to announce
      expect(ctx.warned()).toEqual([])
    })

    scenario('three stores starting at once on 2.0.0 tables, with a process that was already running: nothing fails, nothing is lost', async ctx => {
      const { p, far } = ctx
      await ctx.create200()
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ?`, [Array.from({ length: 200 }, (_, i) => [`row${i}`, 1, far])])
      // Stands in for a process that was running before the upgrade: it never looks at the schema.
      const old = ctx.store({ skipTableCreation: true, pool: oldPool })
      let sent = 1
      let last = (await old.hit('standin', 600_000, 1e9)).count
      let running = true
      const loop = (async () => {
        while (running) {
          last = (await old.hit('standin', 600_000, 1e9)).count
          sent++
        }
      })()
      try {
        const stores = [ctx.store(), ctx.store(), ctx.store()]
        const counts = await Promise.all(stores.map((s, i) => s.hit(`new${i}`, 60_000, 100)))
        expect(counts.map(r => r.count)).toEqual([1, 1, 1])
      } finally {
        running = false
      }
      await loop
      expect(last).toBe(sent)
      expect(await ctx.columns()).toEqual(BINARY)
      expect(await ctx.run(`SELECT COUNT(*) AS n FROM ${p}_hits`)).toEqual([{ n: 204 }])
      // A later start checks, and has nothing to convert.
      const tap: Tap = { texts: [] }
      expect((await ctx.store({}, tap).hit('new0', 60_000, 100)).count).toBe(2)
      expect(conversion(tap.texts)).toEqual([ctx.k.check])
      expect(ctx.warned()).toEqual([])
    }, 60_000)

    scenario('a refused ALTER leaves the store working on the old column, with one warning that gives the statements', async ctx => {
      const { k } = ctx
      await ctx.create200()
      const reasons: unknown[] = []
      const onUnhandled = (reason: unknown) => { reasons.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      try {
        const store = ctx.store({}, { texts: [], refuse: denied })
        expect((await store.hit('a', 60_000, 100)).count).toBe(1)
        expect((await store.hit('a', 60_000, 100)).count).toBe(2)
        // still the 2.0.0 column: the store works as it did
        expect((await store.hit('A', 60_000, 100)).count).toBe(3)
        await sleep(20)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
      expect(reasons).toEqual([])
      const warned = ctx.warned()
      expect(warned.length).toBe(1)
      expect(warned[0]).toBe(
        `hitlimit: could not make the MySQL key column binary on ${k.tables.join(', ')} (ALTER command denied to user 'x'@'%' for table 't'). ` +
        `To fix, run in this order: ${k.alter.join('; ')}. ` +
        'The store works, but on these tables keys that differ only by case or accent may still share one count.')
      expect(warned[0]).not.toContain('CONVERT TO')
      expect(warned[0]).not.toContain('convert it by hand')
      expect(await ctx.columns()).toEqual(OLD)
    })

    scenario('a failing check leaves the store working, with one warning', async ctx => {
      const { k } = ctx
      await ctx.create200()
      const tap: Tap = { texts: [], refuse: text => text.includes('information_schema') ? new Error('SELECT command denied') : undefined }
      const store = ctx.store({}, tap)
      expect((await store.hit('a', 60_000, 100)).count).toBe(1)
      expect((await store.hit('A', 60_000, 100)).count).toBe(2)
      expect(conversion(tap.texts)).toEqual([k.check, k.check])
      const warned = ctx.warned()
      expect(warned.length).toBe(1)
      expect(warned[0]).toContain(`could not make the MySQL key column binary on ${k.tables.join(', ')} (SELECT command denied).`)
      for (const i of [0, 1, 2, 3]) expect(warned[0]).toContain(`${k.transcode[i]}; ${k.alter[i]}`)
      expect(warned[0]).toContain('Run them only on a table whose key column is VARCHAR(255) or shorter.')
      expect(await ctx.columns()).toEqual(OLD)
    })

    scenario('skipTableCreation: a 2.0.0 table is left as it is, and works', async ctx => {
      await ctx.create200()
      const tap: Tap = { texts: [] }
      const store = ctx.store({ skipTableCreation: true }, tap)
      expect((await store.hit('a', 60_000, 100)).count).toBe(1)
      // one row, as the owner's schema defines
      expect((await store.hit('A', 60_000, 100)).count).toBe(2)
      expect(await store.isBanned!('a')).toBe(false)
      expect(tap.texts.filter(s => /information_schema|ALTER|CREATE TABLE/.test(s))).toEqual([])
      expect(await ctx.columns()).toEqual(OLD)
      expect(ctx.warned()).toEqual([])
    })

    scenario('2.0.0 tables in another character set (latin1) are transcoded first and keep their rows', async ctx => {
      const { p, k, far } = ctx
      await ctx.create200(' DEFAULT CHARSET=latin1')
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ('é', 4, ?), ('a', 5, ?)`, [far, far])
      await ctx.run(`INSERT INTO ${p}_bans (\`key\`, expires_at) VALUES ('é', ?)`, [far])
      await ctx.run(`INSERT INTO ${p}_violations (\`key\`, count, reset_at) VALUES ('é', 2, ?)`, [far])
      await ctx.run(`INSERT INTO ${p}_buckets (\`key\`, tokens, updated_at, expires_at, allowed) VALUES ('é', 3, ${SERVER_NOW_MS}, ?, 1)`, [far])
      expect(await ctx.run(`SELECT HEX(\`key\`) AS h FROM ${p}_hits WHERE count = 4`)).toEqual([{ h: 'E9' }])
      expect(await ctx.columns()).toEqual(LATIN1)

      const tap: Tap = { texts: [] }
      const store = ctx.store({}, tap)
      expect((await store.peek!('é'))!.count).toBe(4)
      expect(await store.isBanned!('é')).toBe(true)
      expect(await store.recordViolation!('é', 60_000)).toBe(3)
      // the old bucket row was found: a new bucket would be left with 9 tokens
      const bucket = await store.hitBucket!('é', 10, 0.000001, 1)
      expect(bucket.allowed).toBe(true)
      expect(bucket.tokens).toBeGreaterThanOrEqual(2)
      expect(bucket.tokens).toBeLessThan(2.1)
      expect(await store.peek!('e')).toBeNull()
      expect(await store.isBanned!('e')).toBe(false)
      expect((await store.hit('e', 60_000, 100)).count).toBe(1)
      expect((await store.hit('é', 60_000, 100)).count).toBe(5)
      expect((await store.peek!('a'))!.count).toBe(5)
      expect(await store.peek!('A')).toBeNull()

      expect(await ctx.columns()).toEqual(BINARY)
      expect(await ctx.run(`SELECT HEX(\`key\`) AS h FROM ${p}_hits WHERE count = 5 AND \`key\` <> 'a'`)).toEqual([{ h: 'C3A9' }])
      expect(await ctx.run(`SELECT COUNT(*) AS n FROM ${p}_hits`)).toEqual([{ n: 3 }])
      // per table: transcode, read the column again, make it binary
      expect(conversion(tap.texts)).toEqual([k.check, ...[0, 1, 2, 3].flatMap(i => [k.transcode[i], k.check, k.alter[i]])])
      expect(ctx.warned()).toEqual([transcodedWarning(k.tables)])
    })

    scenario('three stores starting at once on latin1 tables; transcoding a converted table again changes nothing', async ctx => {
      const { p, k, far } = ctx
      await ctx.create200(' DEFAULT CHARSET=latin1')
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ?`, [Array.from({ length: 200 }, (_, i) => [`row${i}`, 1, far])])
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ('é', 4, ?)`, [far])
      await ctx.run(`INSERT INTO ${p}_bans (\`key\`, expires_at) VALUES ('é', ?)`, [far])
      // Stands in for a process that was running before the upgrade. Its key is ASCII on
      // purpose: a connection that prepared its statements while the column was latin1 keeps
      // sending latin1 bytes after the conversion, so such a process is only right for keys
      // with non-ASCII characters once it is restarted. Nothing is asserted about those here.
      const old = ctx.store({ skipTableCreation: true, pool: oldPool })
      let sent = 1
      let last = (await old.hit('standin', 600_000, 1e9)).count
      let running = true
      const loop = (async () => {
        while (running) {
          last = (await old.hit('standin', 600_000, 1e9)).count
          sent++
        }
      })()
      let stores: HitLimitStore[] = []
      try {
        stores = [ctx.store(), ctx.store(), ctx.store()]
        const counts = await Promise.all(stores.map((s, i) => s.hit(`new${i}`, 60_000, 100)))
        expect(counts.map(r => r.count)).toEqual([1, 1, 1])
      } finally {
        running = false
      }
      await loop
      expect(last).toBe(sent)
      // Each store announces the tables it transcoded; which store got to which table first varies.
      const warned = ctx.warned()
      expect(warned.length).toBeGreaterThanOrEqual(1)
      for (const m of warned) expect(m).toMatch(/^hitlimit: the MySQL key column on \S+(, \S+)* was in a character set other than utf8mb4 and has been converted\. Restart every other process /)
      expect(await ctx.columns()).toEqual(BINARY)
      expect((await stores[0].peek!('é'))!.count).toBe(4)
      expect(await stores[0].isBanned!('é')).toBe(true)
      expect(await ctx.run(`SELECT COUNT(*) AS n FROM ${p}_hits`)).toEqual([{ n: 205 }])

      // A first step that arrives late (another process finished both steps meanwhile) is harmless.
      const long = 'x'.repeat(300)
      expect((await stores[0].hit('a ', 60_000, 100)).count).toBe(1)
      expect((await stores[0].hit(long, 60_000, 100)).count).toBe(1)
      for (const text of k.transcode) await ctx.run(text)
      expect(await ctx.columns()).toEqual(BINARY)
      expect((await stores[0].peek!('a '))!.count).toBe(1)
      expect((await stores[0].peek!(long))!.count).toBe(1)
      expect((await stores[0].peek!('é'))!.count).toBe(4)
      expect(await ctx.run(`SELECT COUNT(*) AS n FROM ${p}_hits`)).toEqual([{ n: 207 }])
    }, 60_000)

    scenario('latin1 tables and a refused ALTER: the store works on the table as it is, and the warning gives both steps', async ctx => {
      const { p, k, far } = ctx
      await ctx.create200(' DEFAULT CHARSET=latin1')
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES ('é', 4, ?)`, [far])
      const store = ctx.store({}, { texts: [], refuse: denied })
      expect((await store.peek!('é'))!.count).toBe(4)
      expect((await store.hit('é', 60_000, 100)).count).toBe(5)
      const warned = ctx.warned()
      expect(warned.length).toBe(1)
      expect(warned[0]).toContain('To fix, run in this order:')
      for (const i of [0, 1, 2, 3]) expect(warned[0]).toContain(`${k.transcode[i]}; ${k.alter[i]}`)
      expect(await ctx.columns()).toEqual(LATIN1)
      expect(await ctx.run(`SELECT HEX(\`key\`) AS h FROM ${p}_hits`)).toEqual([{ h: 'E9' }])
    })

    scenario('a key column that was widened by hand is not converted: no ALTER reaches its table', async ctx => {
      const { p, k, far } = ctx
      await ctx.create200('', 'VARCHAR(400) CHARACTER SET utf8mb4')
      const long = 'あ'.repeat(400)
      await ctx.run(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES (?, 7, ?), ('a', 5, ?)`, [long, far, far])
      const tap: Tap = { texts: [] }
      const store = ctx.store({}, tap)
      expect((await store.peek!('a'))!.count).toBe(5)
      // that table still compares as it did
      expect((await store.hit('A', 60_000, 100)).count).toBe(6)
      expect(conversion(tap.texts)).toEqual([k.check, k.alter[1], k.alter[2], k.alter[3]])
      expect(await ctx.columns()).toEqual({ ...BINARY, hits: 'varchar(400) utf8mb4' })
      expect(await ctx.run(`SELECT LENGTH(\`key\`) AS n, count FROM ${p}_hits WHERE count = 7`)).toEqual([{ n: 1200, count: 7 }])
      // The store takes at most 1020 bytes, whatever the column was widened to: the row stays as it is.
      const err = await store.peek!(long).catch((e: any) => e)
      expect([err?.name, err?.message]).toEqual(['StoreError', keyTooLong(1200)])
      const warned = ctx.warned()
      expect(warned.length).toBe(1)
      expect(warned[0]).toContain(`${p}_hits: key column is varchar(400)`)
      expect(warned[0]).toContain('convert it by hand to a VARBINARY wide enough for its keys')
      expect(warned[0]).not.toContain('could not make')
      for (const i of [1, 2, 3]) expect(warned[0]).not.toContain(k.tables[i])
    })

    scenario('a key longer than the key column never reaches the tables on a server that is not strict', async ctx => {
      const { p, far } = ctx
      const loose = nonStrictPool(loosePool)
      const store = ctx.store({ pool: loose })
      const fits: string[] = []
      for (const [fit, over, bytes] of [
        ['a'.repeat(1020), 'a'.repeat(1021), 1021],
        ['\u{1F600}'.repeat(255), '\u{1F600}'.repeat(256), 1024]
      ] as const) {
        fits.push(fit)
        expect((await store.hit(fit, 60_000, 10)).count).toBe(1)
        // The hole, without the store: this server cuts the longer key to 1020 bytes, onto the row of `fit`.
        await loose.query(`INSERT INTO ${p}_hits (\`key\`, count, reset_at) VALUES (?, 1, ?) ON DUPLICATE KEY UPDATE count = count + 1`, [over, far])
        expect((await store.peek!(fit))!.count).toBe(2)

        expect(await outcomes(store, over)).toEqual(allRefused(store, bytes))

        expect((await store.peek!(fit))!.count).toBe(2)
        expect(await store.isBanned!(fit)).toBe(false)
        for (const n of ['bans', 'violations', 'buckets']) expect(await ctx.run(`SELECT COUNT(*) AS n FROM ${p}_${n}`)).toEqual([{ n: 0 }])
        const rows = await ctx.run(`SELECT HEX(\`key\`) AS h, count FROM ${p}_hits`)
        expect(rows.map((r: any) => `${r.h}:${r.count}`).sort()).toEqual(fits.map(k => `${hex(k)}:2`).sort())
      }
      expect(ctx.warned()).toEqual([])
    })

    scenario('a key of exactly 1020 bytes works like any other, on a strict server too', async ctx => {
      const { p } = ctx
      const store = ctx.store()
      const keys = ['a'.repeat(1020), '\u{1F600}'.repeat(255), '\ud800'.repeat(340), 'é'.repeat(510)]
      for (const key of keys) {
        expect((await store.hit(key, 60_000, 10)).count).toBe(1)
        expect((await store.hit(key, 60_000, 10)).count).toBe(2)
        expect((await store.peek!(key))!.count).toBe(2)
        await store.ban!(key, 60_000)
        expect(await store.isBanned!(key)).toBe(true)
      }
      expect(await ctx.run(`SELECT MIN(LENGTH(\`key\`)) AS lo, MAX(LENGTH(\`key\`)) AS hi, COUNT(*) AS n FROM ${p}_hits`)).toEqual([{ lo: 1020, hi: 1020, n: 4 }])
      for (const key of keys) {
        await store.reset(key)
        expect(await store.peek!(key)).toBeNull()
        expect(await store.isBanned!(key)).toBe(false)
      }
      // Two keys that differ in their last byte only.
      const other = 'a'.repeat(1019) + 'b'
      expect((await store.hit(other, 60_000, 10)).count).toBe(1)
      for (const n of [1, 2, 3]) expect((await store.hit(keys[0], 60_000, 10)).count).toBe(n)
      expect((await store.peek!(other))!.count).toBe(1)
      expect((await store.peek!(keys[0]))!.count).toBe(3)
      expect(ctx.warned()).toEqual([])
    })

    it('a key longer than the key column is refused before anything is sent, by every method', async () => {
      const calls: string[] = []
      const answer = (name: string) => async () => { calls.push(name); return [[]] }
      const pool = {
        execute: answer('execute'),
        query: answer('query'),
        getConnection: async () => {
          calls.push('getConnection')
          return { execute: answer('execute'), query: answer('query'), beginTransaction: answer('begin'), commit: answer('commit'), rollback: answer('rollback'), release: () => {} }
        }
      }
      const store = c.create(pool, { tablePrefix: 'f3', skipTableCreation: true })
      try {
        for (const [key, bytes] of [
          ['a'.repeat(1021), 1021],
          ['é'.repeat(511), 1022],
          ['あ'.repeat(341), 1023],
          ['\u{1F600}'.repeat(256), 1024],
          ['\ud800'.repeat(341), 1023],
          ['a'.repeat(1017) + '\u{1F600}', 1021],
          ['x'.repeat(100_000), 100_000]
        ] as const) {
          expect(await outcomes(store, key)).toEqual(allRefused(store, bytes))
        }
        expect(calls).toEqual([])
        // The longest key that fits is sent.
        expect(await store.peek!('\u{1F600}'.repeat(255))).toBeNull()
        expect(calls.length).toBe(1)
      } finally {
        store.shutdown?.()
      }
    })
  })
}

const hex = (s: string): string => Array.from(new TextEncoder().encode(s), b => b.toString(16).padStart(2, '0')).join('').toUpperCase()

/** Answers the check with `answers` in turn (the last one again after that); records every text. */
function fake(answers: Array<unknown | Error>, refuse: (text: string) => Error | undefined = () => undefined) {
  const texts: string[] = []
  let n = 0
  const query = async (text: string): Promise<unknown> => {
    texts.push(text)
    if (text.includes('information_schema')) {
      const answer = answers[Math.min(n++, answers.length - 1)]
      if (answer instanceof Error) throw answer
      return answer
    }
    const err = refuse(text)
    if (err !== undefined) throw err
    return []
  }
  return { texts, query }
}

/**
 * Which key columns are converted, decided from the check's rows alone: no database. Every
 * case has its own table prefix, because a set-up warning is printed once per process per
 * message text.
 */
export function describeKeyColumnDecisions(t: Pick<KeyTestApi, 'describe' | 'it' | 'expect'>, warnSpy: () => WarnSpy): void {
  const { describe, it, expect } = t
  const TAIL = 'The store works, but on these tables keys that differ only by case or accent may still share one count.'

  /** Runs the conversion for `prefix` on a fake connection; gives the texts sent and the warnings printed. */
  const convert = async (prefix: string, answers: Array<unknown | Error>, refuse?: (text: string) => Error | undefined) => {
    const s = mysqlStatements(prefix)
    const f = fake(answers, refuse)
    const spy = warnSpy()
    try {
      await convertMySQLKeyColumns(s, f.query)
      return { k: s.keyColumns, texts: f.texts, warned: spy.messages() }
    } finally {
      spy.restore()
    }
  }

  describe('checkMySQLKey: the longest key', () => {
    const thrown = (key: string): any => { try { checkMySQLKey(key) } catch (e) { return e } return undefined }
    const utf8 = (s: string): number => new TextEncoder().encode(s).length

    it('a key of at most 1020 bytes of UTF-8 passes', () => {
      expect(MYSQL_KEY_BYTES).toBe(1020)
      for (const key of [
        '', 'a', 'a'.repeat(340), 'あ'.repeat(340), 'a'.repeat(1020), 'é'.repeat(510), '\u{1F600}'.repeat(255),
        '\ud800'.repeat(340), '\udc00'.repeat(340), 'a'.repeat(1016) + '\u{1F600}',
        // 342 code units: a lone low surrogate, 170 pairs, a lone high surrogate = 686 bytes
        '\udc00\ud800'.repeat(171)
      ]) {
        expect(utf8(key)).toBeLessThanOrEqual(1020)
        expect(thrown(key)).toBeUndefined()
      }
      expect(utf8('\udc00\ud800'.repeat(171))).toBe(686)
    })

    it('a longer key is a StoreError that gives its length in bytes', () => {
      for (const [key, bytes] of [
        ['a'.repeat(1021), 1021],
        ['é'.repeat(511), 1022],
        ['あ'.repeat(341), 1023],
        ['\u{1F600}'.repeat(256), 1024],
        ['\ud800'.repeat(341), 1023],
        ['\udc00'.repeat(341), 1023],
        ['a'.repeat(1017) + '\u{1F600}', 1021]
      ] as const) {
        expect(utf8(key)).toBe(bytes)
        const err = thrown(key)
        expect([err?.name, err?.message]).toEqual(['StoreError', keyTooLong(bytes)])
        expect(err.cause).toBeUndefined()
      }
    })

    it('counts as an encoder does, for mixed keys with lone surrogates', () => {
      const pieces = ['a', 'é', 'あ', '\u{1F600}', '\ud800', '\udc00']
      let over = 0
      for (let n = 0; n < 300; n++) {
        let key = ''
        const length = 300 + (n * 7) % 201
        for (let i = 0; key.length < length; i++) key += pieces[(i * (n % 5 + 1) + (i >> 2) * n + n) % pieces.length]
        const bytes = utf8(key)
        const err = thrown(key)
        if (bytes > 1020) {
          over++
          expect(err?.message).toBe(keyTooLong(bytes))
        } else {
          expect(err).toBeUndefined()
        }
      }
      // both sides of the limit are covered
      expect(over).toBeGreaterThan(20)
      expect(over).toBeLessThan(280)
    })
  })

  describe('convertMySQLKeyColumns: which key columns are converted', () => {
    it('nothing to convert: the check only, no warning', async () => {
      const r = await convert('kc_none', [[]])
      expect(r.texts).toEqual([r.k.check])
      expect(r.warned).toEqual([])
    })

    it('a utf8mb4 VARCHAR(255) column gets the one ALTER; rows of other tables are ignored; table names match in any case', async () => {
      const r = await convert('kc_one', [[{ t: 'KC_ONE_HITS', cs: 'utf8mb4', dt: 'varchar', len: 255 }, { t: 'other_hits', cs: 'utf8mb4', dt: 'varchar', len: 255 }]])
      expect(r.texts).toEqual([r.k.check, r.k.alter[0]])
      expect(r.warned).toEqual([])
    })

    it('a first step refused, and another process finished meanwhile: no warning', async () => {
      const r = await convert('kc_raced', [[{ t: 'kc_raced_hits', cs: 'latin1', dt: 'varchar', len: 255 }], []],
        text => text.includes('CONVERT TO') ? new Error('ALTER command denied') : undefined)
      expect(r.texts).toEqual([r.k.check, r.k.transcode[0], r.k.check])
      expect(r.warned).toEqual([])
    })

    it('the check fails twice: one warning naming all four tables, with both steps for each and the caution', async () => {
      const r = await convert('kc_blind', [new Error('SELECT command denied')])
      expect(r.texts).toEqual([r.k.check, r.k.check])
      expect(r.warned).toEqual([
        `hitlimit: could not make the MySQL key column binary on ${r.k.tables.join(', ')} (SELECT command denied). ` +
        `To fix, run in this order: ${[0, 1, 2, 3].map(i => `${r.k.transcode[i]}; ${r.k.alter[i]}`).join('; ')}. ` +
        `Run them only on a table whose key column is VARCHAR(255) or shorter. ${TAIL}`
      ])
    })

    it('a column wider than 255 characters is never altered', async () => {
      const r = await convert('kc_wide', [[{ t: 'kc_wide_hits', cs: 'utf8mb4', dt: 'varchar', len: 400 }]])
      expect(r.texts).toEqual([r.k.check])
      expect(r.warned).toEqual([
        'hitlimit: left the MySQL key column unchanged on kc_wide_hits: key column is varchar(400) ' +
        '(only a VARCHAR or CHAR column of at most 255 characters with a known character set is converted automatically); ' +
        `convert it by hand to a VARBINARY wide enough for its keys. ${TAIL}`
      ])
    })

    it('binary, text and 256-character columns are skipped; the VARCHAR(255) one beside them is converted', async () => {
      const r = await convert('kc_mix', [[
        { t: 'kc_mix_hits', cs: null, dt: 'binary', len: 16 },
        { t: 'kc_mix_bans', cs: 'utf8mb4', dt: 'text', len: 65535 },
        { t: 'kc_mix_violations', cs: 'utf8mb4', dt: 'varchar', len: 256 },
        { t: 'kc_mix_buckets', cs: 'utf8mb4', dt: 'varchar', len: 255 }
      ]])
      expect(r.texts).toEqual([r.k.check, r.k.alter[3]])
      expect(r.warned.length).toBe(1)
      expect(r.warned[0]).toContain('left the MySQL key column unchanged on kc_mix_hits: key column is binary(16), kc_mix_bans: key column is text(65535), kc_mix_violations: key column is varchar(256) (')
      expect(r.warned[0]).not.toContain('kc_mix_buckets')
      expect(r.warned[0]).not.toContain('could not make')
    })

    it('driver shapes: an upper-case type and a length as a string', async () => {
      const r = await convert('kc_text', [[{ t: 'kc_text_hits', cs: 'UTF8MB4', dt: 'VARCHAR', len: '255' }]])
      expect(r.texts).toEqual([r.k.check, r.k.alter[0]])
      expect(r.warned).toEqual([])
    })

    it('driver shapes: a length as a bigint, on a latin1 CHAR column: both steps, the column read again between them', async () => {
      const r = await convert('kc_big', [[{ t: 'kc_big_hits', cs: 'latin1', dt: 'char', len: 255n }], [{ t: 'kc_big_hits', cs: 'utf8mb4', dt: 'char', len: 255n }]])
      expect(r.texts).toEqual([r.k.check, r.k.transcode[0], r.k.check, r.k.alter[0]])
      expect(r.warned).toEqual([transcodedWarning(['kc_big_hits'])])
    })

    it('the shortest column', async () => {
      const r = await convert('kc_short', [[{ t: 'kc_short_hits', cs: 'utf8mb4', dt: 'varchar', len: 1 }]])
      expect(r.texts).toEqual([r.k.check, r.k.alter[0]])
      expect(r.warned).toEqual([])
    })

    for (const [prefix, row, type] of [
      ['kc_notype', { cs: 'utf8mb4' }, 'key column is of an unknown type'],
      ['kc_nolen', { cs: 'utf8mb4', dt: 'varchar', len: null }, 'key column is varchar'],
      ['kc_nolen2', { cs: 'utf8mb4', dt: 'varchar', len: '' }, 'key column is varchar'],
      ['kc_nocs', { cs: null, dt: 'varchar', len: 255 }, 'key column is varchar(255)']
    ] as const) {
      it(`a row that does not prove the column safe sends no ALTER (${type}, ${prefix})`, async () => {
        const r = await convert(prefix, [[{ t: `${prefix}_hits`, ...row }]])
        expect(r.texts).toEqual([r.k.check])
        expect(r.warned.length).toBe(1)
        expect(r.warned[0]).toContain(`left the MySQL key column unchanged on ${prefix}_hits: ${type} (`)
      })
    }

    it('a refused ALTER beside a skipped column is still one warning', async () => {
      const rows = [{ t: 'kc_both_hits', cs: 'utf8mb4', dt: 'varchar', len: 400 }, { t: 'kc_both_bans', cs: 'utf8mb4', dt: 'varchar', len: 255 }]
      const r = await convert('kc_both', [rows], text => text.startsWith('ALTER') ? new Error('ALTER command denied') : undefined)
      expect(r.texts).toEqual([r.k.check, r.k.alter[1], r.k.check])
      expect(r.warned).toEqual([
        `hitlimit: could not make the MySQL key column binary on kc_both_bans (ALTER command denied). To fix, run in this order: ${r.k.alter[1]}. ` +
        'left the MySQL key column unchanged on kc_both_hits: key column is varchar(400) ' +
        '(only a VARCHAR or CHAR column of at most 255 characters with a known character set is converted automatically); ' +
        `convert it by hand to a VARBINARY wide enough for its keys. ${TAIL}`
      ])
      expect(r.warned[0]).not.toContain(r.k.alter[0])
      expect(r.warned[0]).not.toContain(r.k.transcode[0])
    })

    it('after the first step the column is read again: already binary (another process finished) means no second step', async () => {
      const r = await convert('kc_done', [[{ t: 'kc_done_hits', cs: 'latin1', dt: 'varchar', len: 255 }], []])
      expect(r.texts).toEqual([r.k.check, r.k.transcode[0], r.k.check])
      expect(r.warned).toEqual([transcodedWarning(['kc_done_hits'])])
    })

    it('after the first step the column is read again: still not utf8mb4 means it is not made binary', async () => {
      const r = await convert('kc_still', [[{ t: 'kc_still_hits', cs: 'latin1', dt: 'varchar', len: 255 }]])
      expect(r.texts).toEqual([r.k.check, r.k.transcode[0], r.k.check, r.k.check])
      expect(r.warned.length).toBe(1)
      expect(r.warned[0]).toContain('could not make the MySQL key column binary on kc_still_hits (the key column of kc_still_hits is still latin1 after the conversion to utf8mb4).')
      expect(r.warned[0]).toContain(`${r.k.transcode[0]}; ${r.k.alter[0]}`)
    })

    it('after the first step the column is read again: no longer a column that is safe to convert means it is left alone', async () => {
      const r = await convert('kc_grew', [[{ t: 'kc_grew_hits', cs: 'latin1', dt: 'varchar', len: 255 }], [{ t: 'kc_grew_hits', cs: 'utf8mb4', dt: 'varchar', len: 400 }]])
      expect(r.texts).toEqual([r.k.check, r.k.transcode[0], r.k.check])
      expect(r.warned.length).toBe(2)
      expect(r.warned[0]).toBe(transcodedWarning(['kc_grew_hits']))
      expect(r.warned[1]).toContain('left the MySQL key column unchanged on kc_grew_hits: key column is varchar(400) (')
    })

    it('a result that is not a list of rows converts nothing and warns of nothing', async () => {
      const r = await convert('kc_odd', [undefined])
      expect(r.texts).toEqual([r.k.check])
      expect(r.warned).toEqual([])
    })

    it('never rejects, whatever the connection throws', async () => {
      const s = mysqlStatements('kc_throw')
      const spy = warnSpy()
      try {
        await convertMySQLKeyColumns(s, async () => { throw 'gone' })
        expect(spy.messages().length).toBe(1)
        expect(spy.messages()[0]).toContain('(gone)')
      } finally {
        spy.restore()
      }
    })
  })
}
