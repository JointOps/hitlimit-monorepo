import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest'
import { mysqlStore } from '../../src/stores/mysql.js'
import { describeKeyColumns, describeKeyColumnDecisions, type Tap, type WarnSpy } from './mysql-keys.suite.js'
import { ConfigError, type HitLimitStore } from '@joint-ops/hitlimit-types'

const warnSpy = (): WarnSpy => {
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  return { messages: () => spy.mock.calls.map(call => String(call[0])), restore: () => spy.mockRestore() }
}

const MYSQL_HOST = process.env.MYSQL_HOST || 'localhost'
const MYSQL_PORT = parseInt(process.env.MYSQL_PORT || '3306')
const MYSQL_USER = process.env.MYSQL_USER || 'hitlimit'
const MYSQL_PASSWORD = process.env.MYSQL_PASSWORD || 'hitlimit'
const MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'hitlimit_test'

describe('MySQLStore', () => {
  let store: HitLimitStore
  let pool: any
  let prefix: string
  let isAvailable = false

  beforeAll(async () => {
    try {
      const mysql = await import('mysql2/promise')
      pool = await mysql.default.createPool({
        host: MYSQL_HOST,
        port: MYSQL_PORT,
        user: MYSQL_USER,
        password: MYSQL_PASSWORD,
        database: MYSQL_DATABASE,
        waitForConnections: true,
        connectionLimit: 20
      })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.execute('SELECT 1'), timeout])
      isAvailable = true
    } catch {
      isAvailable = false
    }
  }, 5000)

  afterAll(async () => {
    if (!isAvailable) return
    await pool?.end()
  })

  beforeEach(async () => {
    if (!isAvailable) return
    prefix = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    store = mysqlStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isAvailable) return
    store.shutdown?.()
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_hits`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_bans`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_violations`).catch(() => {})
  })

  it('increments count on hit', async () => {
    if (!isAvailable) return
    const r1 = await store.hit('key1', 60000, 100)
    expect(r1.count).toBe(1)
    const r2 = await store.hit('key1', 60000, 100)
    expect(r2.count).toBe(2)
  })

  it('handles multiple keys independently', async () => {
    if (!isAvailable) return
    await store.hit('key1', 60000, 100)
    await store.hit('key1', 60000, 100)
    await store.hit('key2', 60000, 100)
    const r1 = await store.hit('key1', 60000, 100)
    const r2 = await store.hit('key2', 60000, 100)
    expect(r1.count).toBe(3)
    expect(r2.count).toBe(2)
  })

  it('resets specific key', async () => {
    if (!isAvailable) return
    await store.hit('key1', 60000, 100)
    await store.hit('key1', 60000, 100)
    await store.reset('key1')
    const r = await store.hit('key1', 60000, 100)
    expect(r.count).toBe(1)
  })

  it('returns resetAt in the future', async () => {
    if (!isAvailable) return
    const before = Date.now()
    const r = await store.hit('key1', 60000, 100)
    const after = Date.now()
    expect(r.resetAt).toBeGreaterThanOrEqual(before)
    expect(r.resetAt).toBeLessThanOrEqual(after + 60000)
  })

  it('resets window when expired', async () => {
    if (!isAvailable) return
    const r1 = await store.hit('key1', 50, 100)
    expect(r1.count).toBe(1)
    await new Promise(r => setTimeout(r, 100))
    const r2 = await store.hit('key1', 50, 100)
    expect(r2.count).toBe(1)
  })

  it('uses custom tablePrefix', async () => {
    if (!isAvailable) return
    const prefix = `custom_${Date.now()}`
    const customStore = mysqlStore({ pool, tablePrefix: prefix })
    const r = await customStore.hit('key1', 60000, 100)
    expect(r.count).toBe(1)
    customStore.shutdown?.()
  })
})

describe('MySQLStore Ban & Violations', () => {
  let store: HitLimitStore
  let pool: any
  let prefix: string
  let isAvailable = false

  beforeAll(async () => {
    try {
      const mysql = await import('mysql2/promise')
      pool = await mysql.default.createPool({
        host: MYSQL_HOST,
        port: MYSQL_PORT,
        user: MYSQL_USER,
        password: MYSQL_PASSWORD,
        database: MYSQL_DATABASE,
        waitForConnections: true,
        connectionLimit: 20
      })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.execute('SELECT 1'), timeout])
      isAvailable = true
    } catch {
      isAvailable = false
    }
  }, 5000)

  afterAll(async () => {
    if (!isAvailable) return
    await pool?.end()
  })

  beforeEach(async () => {
    if (!isAvailable) return
    prefix = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    store = mysqlStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isAvailable) return
    store.shutdown?.()
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_hits`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_bans`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_violations`).catch(() => {})
  })

  it('isBanned returns false for non-banned keys', async () => {
    if (!isAvailable) return
    const result = await store.isBanned!('k1')
    expect(result).toBe(false)
  })

  it('ban + isBanned round-trip', async () => {
    if (!isAvailable) return
    await store.ban!('k1', 60000)
    const result = await store.isBanned!('k1')
    expect(result).toBe(true)
  })

  it('recordViolation increments', async () => {
    if (!isAvailable) return
    const v1 = await store.recordViolation!('k1', 60000)
    expect(v1).toBe(1)
    const v2 = await store.recordViolation!('k1', 60000)
    expect(v2).toBe(2)
  })

  it('reset clears hit, ban, and violation keys', async () => {
    if (!isAvailable) return
    await store.hit('k1', 60000, 10)
    await store.ban!('k1', 60000)
    await store.recordViolation!('k1', 60000)
    await store.reset('k1')
    const hit = await store.hit('k1', 60000, 10)
    expect(hit.count).toBe(1)
    const banned = await store.isBanned!('k1')
    expect(banned).toBe(false)
  })
})

describe('MySQLStore hitWithBan', () => {
  let store: HitLimitStore
  let pool: any
  let prefix: string
  let isAvailable = false

  beforeAll(async () => {
    try {
      const mysql = await import('mysql2/promise')
      pool = await mysql.default.createPool({
        host: MYSQL_HOST,
        port: MYSQL_PORT,
        user: MYSQL_USER,
        password: MYSQL_PASSWORD,
        database: MYSQL_DATABASE,
        waitForConnections: true,
        connectionLimit: 20
      })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.execute('SELECT 1'), timeout])
      isAvailable = true
    } catch {
      isAvailable = false
    }
  }, 5000)

  afterAll(async () => {
    if (!isAvailable) return
    await pool?.end()
  })

  beforeEach(async () => {
    if (!isAvailable) return
    prefix = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    store = mysqlStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isAvailable) return
    store.shutdown?.()
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_hits`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_bans`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_violations`).catch(() => {})
  })

  it('counts hits atomically', async () => {
    if (!isAvailable) return
    const r1 = await store.hitWithBan!('k1', 60000, 10, 3, 60000)
    expect(r1.count).toBe(1)
    expect(r1.banned).toBe(false)
    expect(r1.violations).toBe(0)
    const r2 = await store.hitWithBan!('k1', 60000, 10, 3, 60000)
    expect(r2.count).toBe(2)
    expect(r2.banned).toBe(false)
  })

  it('tracks violations when over limit', async () => {
    if (!isAvailable) return
    for (let i = 0; i < 5; i++) {
      await store.hitWithBan!('k1', 60000, 5, 3, 60000)
    }
    const r = await store.hitWithBan!('k1', 60000, 5, 3, 60000)
    expect(r.count).toBe(6)
    expect(r.violations).toBe(1)
    expect(r.banned).toBe(false)
  })

  it('bans after reaching threshold', async () => {
    if (!isAvailable) return
    await store.hitWithBan!('k1', 60000, 2, 3, 60000)
    await store.hitWithBan!('k1', 60000, 2, 3, 60000)
    await store.hitWithBan!('k1', 60000, 2, 3, 60000)
    await store.hitWithBan!('k1', 60000, 2, 3, 60000)
    const r = await store.hitWithBan!('k1', 60000, 2, 3, 60000)
    expect(r.violations).toBe(3)
    expect(r.banned).toBe(true)
    expect(r.banExpiresAt).toBeGreaterThan(Date.now())
  })

  it('returns banned status for already-banned keys', async () => {
    if (!isAvailable) return
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    const r = await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    expect(r.count).toBe(0)
    expect(r.banned).toBe(true)
    expect(r.banExpiresAt).toBeGreaterThan(Date.now())
  })

  it('hitWithBan on an already-banned key returns the ban expiry as resetAt', async () => {
    if (!isAvailable) return
    // window 10s, ban 60s: the reset must be the ban's expiry, not now + window.
    await store.hitWithBan!('kb', 10000, 1, 1, 60000)
    const banned = await store.hitWithBan!('kb', 10000, 1, 1, 60000)
    expect(banned.banned).toBe(true)
    const r = await store.hitWithBan!('kb', 10000, 1, 1, 60000)
    expect(r.banned).toBe(true)
    expect(r.count).toBe(0)
    expect(r.resetAt).toBe(r.banExpiresAt)
    expect(r.resetAt).toBeGreaterThan(Date.now() + 30000)
  })

  it('does not count hits while banned', async () => {
    if (!isAvailable) return

    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    await store.hitWithBan!('k1', 60000, 1, 1, 60000) // banned here, count is 2
    for (let i = 0; i < 3; i++) {
      const r = await store.hitWithBan!('k1', 60000, 1, 1, 60000)
      expect(r.banned).toBe(true)
      expect(r.count).toBe(0)
    }

    const after = await store.hit('k1', 60000, 1)
    expect(after.count).toBe(3)
  })

  it('independent keys do not share ban state', async () => {
    if (!isAvailable) return
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    const r = await store.hitWithBan!('k2', 60000, 1, 1, 60000)
    expect(r.count).toBe(1)
    expect(r.banned).toBe(false)
  })

  it('returns correct resetAt', async () => {
    if (!isAvailable) return
    const before = Date.now()
    const r = await store.hitWithBan!('k1', 10000, 10, 3, 60000)
    const after = Date.now()
    expect(r.resetAt).toBeGreaterThanOrEqual(before)
    expect(r.resetAt).toBeLessThanOrEqual(after + 10000)
  })
})

describe('MySQLStore concurrent', () => {
  let store: HitLimitStore
  let pool: any
  let prefix: string
  let isAvailable = false

  beforeAll(async () => {
    try {
      const mysql = await import('mysql2/promise')
      pool = await mysql.default.createPool({
        host: MYSQL_HOST,
        port: MYSQL_PORT,
        user: MYSQL_USER,
        password: MYSQL_PASSWORD,
        database: MYSQL_DATABASE,
        waitForConnections: true,
        connectionLimit: 20
      })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.execute('SELECT 1'), timeout])
      isAvailable = true
    } catch {
      isAvailable = false
    }
  }, 5000)

  afterAll(async () => {
    if (!isAvailable) return
    await pool?.end()
  })

  beforeEach(async () => {
    if (!isAvailable) return
    prefix = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    store = mysqlStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isAvailable) return
    store.shutdown?.()
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_hits`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_bans`).catch(() => {})
    await pool.execute(`DROP TABLE IF EXISTS ${prefix}_violations`).catch(() => {})
  })

  it('concurrent hits produce sequential counts', async () => {
    if (!isAvailable) return
    const promises = Array.from({ length: 20 }, () =>
      store.hit('concurrent', 60000, 100)
    )
    const results = await Promise.all(promises)
    const counts = results.map(r => r.count).sort((a, b) => a - b)
    expect(counts).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
  })

  it('concurrent hitWithBan produces correct violation count', async () => {
    if (!isAvailable) return
    const promises = Array.from({ length: 10 }, () =>
      store.hitWithBan!('conc-ban', 60000, 1, 100, 60000)
    )
    const results = await Promise.all(promises)
    const counts = results.map(r => r.count).sort((a, b) => a - b)
    expect(counts).toEqual(Array.from({ length: 10 }, (_, i) => i + 1))
    const overLimit = results.filter(r => r.count > 1)
    expect(overLimit.length).toBe(9)
  })
})

// The server clock must be the epoch whatever the session time zone: UNIX_TIMESTAMP(NOW())
// maps the repeated local hour of a DST fall-back to one epoch (so an hour of refill went
// missing), and UNIX_TIMESTAMP(UTC_TIMESTAMP()) is off by the zone's offset.
describe('MySQLStore server clock in a session time zone with DST', () => {
  let pool: any
  let available = false
  const prefix = `hl_tz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  // 2026-11-01 05:30 UTC is 01:30 EDT in New York; an hour later it is 01:30 EST again.
  const FIRST = Date.UTC(2026, 10, 1, 5, 30) / 1000
  const SECOND = FIRST + 3600

  beforeAll(async () => {
    try {
      const mysql = await import('mysql2/promise')
      // one connection, so the session settings below apply to every store query
      pool = mysql.default.createPool({
        host: MYSQL_HOST, port: MYSQL_PORT, user: MYSQL_USER, password: MYSQL_PASSWORD, database: MYSQL_DATABASE,
        connectionLimit: 1
      })
      await pool.query("SET time_zone = 'America/New_York'")
      available = true
    } catch {
      available = false // no server, or no time zone tables
    }
  }, 5000)

  afterAll(async () => {
    if (available) {
      await pool.query('SET timestamp = DEFAULT')
      for (const table of ['hits', 'bans', 'violations', 'buckets']) await pool.query(`DROP TABLE IF EXISTS ${prefix}_${table}`)
    }
    await pool?.end()
  })

  it('a token bucket refills across the repeated hour of a DST fall-back', async () => {
    if (!available) return
    const store = mysqlStore({ pool, tablePrefix: prefix, cleanupInterval: 3_600_000 })
    try {
      const perTenMinutes = 1 / 600_000
      await pool.query(`SET timestamp = ${FIRST}`)
      expect(await store.hitBucket!('k', 10, perTenMinutes, 10)).toMatchObject({ allowed: true, tokens: 0 })
      // stored on the epoch, not on the zone's wall clock
      const [rows] = await pool.query(`SELECT updated_at FROM ${prefix}_buckets WHERE \`key\` = 'k'`)
      expect(Number(rows[0].updated_at)).toBe(FIRST * 1000)
      await pool.query(`SET timestamp = ${SECOND}`)
      // an hour later: 6 tokens back
      const later = await store.hitBucket!('k', 10, perTenMinutes, 0)
      expect(later.tokens).toBeCloseTo(6, 6)
    } finally {
      await pool.query('SET timestamp = DEFAULT')
      store.shutdown?.()
    }
  })
})

// Needs no database: the prefix goes into every statement as an identifier, so anything
// that is not a plain identifier is refused when the store is built.
describe('mysqlStore tablePrefix validation', () => {
  const calls: unknown[] = []
  const record = async (...args: unknown[]) => { calls.push(args); return { rows: [], rowCount: 0 } }
  const fakePool = { query: record, execute: record }

  for (const bad of ['bad-prefix', 'bad;prefix', 'bad prefix', 'bad.prefix', '1bad', '', 'x; DROP TABLE users; --', 'a`b', 'a"b']) {
    it(`rejects ${JSON.stringify(bad)} with a ConfigError before any SQL runs`, () => {
      calls.length = 0
      let thrown: unknown
      try { mysqlStore({ pool: fakePool, tablePrefix: bad }) } catch (error) { thrown = error }
      expect(thrown).toBeInstanceOf(ConfigError)
      expect((thrown as ConfigError).code).toBe('CONFIG_ERROR')
      expect((thrown as ConfigError).message).toBe(`Invalid tablePrefix: ${bad}`)
      expect(calls).toEqual([])
    })
  }

  it('rejects a tablePrefix that is not a string', () => {
    expect(() => mysqlStore({ pool: fakePool, tablePrefix: 5 as any })).toThrow(ConfigError)
  })

  it('accepts letters, digits and underscores, and the default', () => {
    for (const tablePrefix of ['my_app_v2', '_private', 'A1', undefined]) {
      const store = mysqlStore({ pool: fakePool, tablePrefix, skipTableCreation: true })
      store.shutdown?.()
    }
  })
})

/** The pool with its `execute` going through the tap; connections are handed out as they are. */
function tapped(pool: any, tap: Tap) {
  return {
    execute: async (sql: any, values?: any) => {
      const text: string = typeof sql === 'string' ? sql : sql.sql
      tap.texts.push(text)
      const err = tap.refuse?.(text)
      if (err !== undefined) throw err
      return pool.execute(sql, values)
    },
    getConnection: () => pool.getConnection()
  }
}

describeKeyColumns({ describe, it, expect, beforeAll, afterAll }, {
  name: 'mysqlStore',
  create: (pool, options, tap) => mysqlStore({ pool: tap ? tapped(pool, tap) : pool, ...options }),
  refusesLongKeys: false,
  warnSpy
})

describeKeyColumnDecisions({ describe, it, expect }, warnSpy)
