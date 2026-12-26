import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { postgresStore } from '../../src/stores/postgres.js'
import { ConfigError, type HitLimitStore } from '@joint-ops/hitlimit-types'

const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'

// Unique prefix per test run to avoid cross-test pollution
const testPrefix = `hitlimit_test_${Date.now()}`

describe('PostgresStore', () => {
  let store: HitLimitStore
  let pool: any
  let isPostgresAvailable = false

  beforeAll(async () => {
    try {
      const pg = await import('pg')
      pool = new pg.default.Pool({ connectionString: POSTGRES_URL })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.query('SELECT 1'), timeout])
      isPostgresAvailable = true
    } catch {
      isPostgresAvailable = false
    }
  }, 5000)

  beforeEach(async () => {
    if (!isPostgresAvailable) return
    // Clean tables from previous runs
    const prefix = `${testPrefix}_${Math.random().toString(36).slice(2, 8)}`
    store = postgresStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isPostgresAvailable) return
    store.shutdown?.()
  })

  it('increments count on hit', async () => {
    if (!isPostgresAvailable) return

    const result1 = await store.hit('key1', 60000, 100)
    expect(result1.count).toBe(1)

    const result2 = await store.hit('key1', 60000, 100)
    expect(result2.count).toBe(2)
  })

  it('handles multiple keys independently', async () => {
    if (!isPostgresAvailable) return

    await store.hit('key1', 60000, 100)
    await store.hit('key1', 60000, 100)
    await store.hit('key2', 60000, 100)

    const result1 = await store.hit('key1', 60000, 100)
    const result2 = await store.hit('key2', 60000, 100)

    expect(result1.count).toBe(3)
    expect(result2.count).toBe(2)
  })

  it('resets specific key', async () => {
    if (!isPostgresAvailable) return

    await store.hit('key1', 60000, 100)
    await store.hit('key1', 60000, 100)
    await store.reset('key1')

    const result = await store.hit('key1', 60000, 100)
    expect(result.count).toBe(1)
  })

  it('returns resetAt in the future', async () => {
    if (!isPostgresAvailable) return

    const before = Date.now()
    const result = await store.hit('key1', 60000, 100)
    const after = Date.now()

    expect(result.resetAt).toBeGreaterThanOrEqual(before)
    expect(result.resetAt).toBeLessThanOrEqual(after + 60000)
  })

  it('resets window when expired', async () => {
    if (!isPostgresAvailable) return

    // Use a very short window
    const result1 = await store.hit('key1', 50, 100)
    expect(result1.count).toBe(1)

    // Wait for window to expire
    await new Promise(r => setTimeout(r, 100))

    const result2 = await store.hit('key1', 50, 100)
    expect(result2.count).toBe(1) // Reset to 1 after window expired
  })

  it('uses custom tablePrefix', async () => {
    if (!isPostgresAvailable) return

    const customStore = postgresStore({ pool, tablePrefix: `${testPrefix}_custom` })
    const result = await customStore.hit('key1', 60000, 100)
    expect(result.count).toBe(1)
    customStore.shutdown?.()
  })
})

describe('PostgresStore Ban & Violations', () => {
  let store: HitLimitStore
  let pool: any
  let isPostgresAvailable = false

  beforeAll(async () => {
    try {
      const pg = await import('pg')
      pool = new pg.default.Pool({ connectionString: POSTGRES_URL })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.query('SELECT 1'), timeout])
      isPostgresAvailable = true
    } catch {
      isPostgresAvailable = false
    }
  }, 5000)

  beforeEach(async () => {
    if (!isPostgresAvailable) return
    const prefix = `${testPrefix}_${Math.random().toString(36).slice(2, 8)}`
    store = postgresStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isPostgresAvailable) return
    store.shutdown?.()
  })

  it('isBanned returns false for non-banned keys', async () => {
    if (!isPostgresAvailable) return

    const result = await store.isBanned!('k1')
    expect(result).toBe(false)
  })

  it('ban + isBanned round-trip', async () => {
    if (!isPostgresAvailable) return

    await store.ban!('k1', 60000)
    const result = await store.isBanned!('k1')
    expect(result).toBe(true)
  })

  it('recordViolation increments', async () => {
    if (!isPostgresAvailable) return

    const v1 = await store.recordViolation!('k1', 60000)
    expect(v1).toBe(1)

    const v2 = await store.recordViolation!('k1', 60000)
    expect(v2).toBe(2)
  })

  it('reset clears hit, ban, and violation keys', async () => {
    if (!isPostgresAvailable) return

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

describe('PostgresStore hitWithBan', () => {
  let store: HitLimitStore
  let pool: any
  let isPostgresAvailable = false

  beforeAll(async () => {
    try {
      const pg = await import('pg')
      pool = new pg.default.Pool({ connectionString: POSTGRES_URL })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.query('SELECT 1'), timeout])
      isPostgresAvailable = true
    } catch {
      isPostgresAvailable = false
    }
  }, 5000)

  beforeEach(async () => {
    if (!isPostgresAvailable) return
    const prefix = `${testPrefix}_${Math.random().toString(36).slice(2, 8)}`
    store = postgresStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isPostgresAvailable) return
    store.shutdown?.()
  })

  it('counts hits atomically', async () => {
    if (!isPostgresAvailable) return

    const r1 = await store.hitWithBan!('k1', 60000, 10, 3, 60000)
    expect(r1.count).toBe(1)
    expect(r1.banned).toBe(false)
    expect(r1.violations).toBe(0)

    const r2 = await store.hitWithBan!('k1', 60000, 10, 3, 60000)
    expect(r2.count).toBe(2)
    expect(r2.banned).toBe(false)
  })

  it('tracks violations when over limit', async () => {
    if (!isPostgresAvailable) return

    for (let i = 0; i < 5; i++) {
      await store.hitWithBan!('k1', 60000, 5, 3, 60000)
    }

    const r = await store.hitWithBan!('k1', 60000, 5, 3, 60000)
    expect(r.count).toBe(6)
    expect(r.violations).toBe(1)
    expect(r.banned).toBe(false)
  })

  it('bans after reaching threshold', async () => {
    if (!isPostgresAvailable) return

    // limit=2, threshold=3
    await store.hitWithBan!('k1', 60000, 2, 3, 60000)
    await store.hitWithBan!('k1', 60000, 2, 3, 60000)

    // 3 violations
    await store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 1
    await store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 2
    const r = await store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 3

    expect(r.violations).toBe(3)
    expect(r.banned).toBe(true)
    expect(r.banExpiresAt).toBeGreaterThan(Date.now())
  })

  it('returns banned status for already-banned keys', async () => {
    if (!isPostgresAvailable) return

    // limit=1, threshold=1 → first over-limit hit bans
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    await store.hitWithBan!('k1', 60000, 1, 1, 60000) // over limit + 1 violation → banned

    const r = await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    expect(r.count).toBe(0) // signals already banned
    expect(r.banned).toBe(true)
    expect(r.banExpiresAt).toBeGreaterThan(Date.now())
  })

  it('hitWithBan on an already-banned key returns the ban expiry as resetAt', async () => {
    if (!isPostgresAvailable) return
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
    if (!isPostgresAvailable) return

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
    if (!isPostgresAvailable) return

    // Ban key1
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)
    await store.hitWithBan!('k1', 60000, 1, 1, 60000)

    // key2 should be unaffected
    const r = await store.hitWithBan!('k2', 60000, 1, 1, 60000)
    expect(r.count).toBe(1)
    expect(r.banned).toBe(false)
  })

  it('returns correct resetAt', async () => {
    if (!isPostgresAvailable) return

    const before = Date.now()
    const r = await store.hitWithBan!('k1', 10000, 10, 3, 60000)
    const after = Date.now()

    expect(r.resetAt).toBeGreaterThanOrEqual(before)
    expect(r.resetAt).toBeLessThanOrEqual(after + 10000)
  })
})

describe('PostgresStore concurrent', () => {
  let store: HitLimitStore
  let pool: any
  let isPostgresAvailable = false

  beforeAll(async () => {
    try {
      const pg = await import('pg')
      pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 20 })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 3000)
      )
      await Promise.race([pool.query('SELECT 1'), timeout])
      isPostgresAvailable = true
    } catch {
      isPostgresAvailable = false
    }
  }, 5000)

  beforeEach(async () => {
    if (!isPostgresAvailable) return
    const prefix = `${testPrefix}_${Math.random().toString(36).slice(2, 8)}`
    store = postgresStore({ pool, tablePrefix: prefix })
  })

  afterEach(async () => {
    if (!isPostgresAvailable) return
    store.shutdown?.()
  })

  it('concurrent hits produce sequential counts', async () => {
    if (!isPostgresAvailable) return

    const promises = Array.from({ length: 20 }, () =>
      store.hit('concurrent', 60000, 100)
    )
    const results = await Promise.all(promises)
    const counts = results.map(r => r.count).sort((a, b) => a - b)

    expect(counts).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
  })

  it('concurrent hitWithBan produces correct violation count', async () => {
    if (!isPostgresAvailable) return

    // limit=1, so after first hit, all others are violations
    const promises = Array.from({ length: 10 }, () =>
      store.hitWithBan!('conc-ban', 60000, 1, 100, 60000)
    )
    const results = await Promise.all(promises)
    const counts = results.map(r => r.count).sort((a, b) => a - b)

    // Counts should be 1..10
    expect(counts).toEqual(Array.from({ length: 10 }, (_, i) => i + 1))

    // Exactly 9 should be over limit (counts 2-10)
    const overLimit = results.filter(r => r.count > 1)
    expect(overLimit.length).toBe(9)
  })

  const TABLES = ['hits', 'bans', 'violations', 'buckets', 'sliding']

  it('200 concurrent hitWithBan on one key: a ban set mid-burst stops the counting', async () => {
    if (!isPostgresAvailable) return
    const prefix = `${testPrefix}_burst_${Math.random().toString(36).slice(2, 8)}`
    const own = postgresStore({ pool, tablePrefix: prefix })
    try {
      const burst = await Promise.all(Array.from({ length: 200 }, () => own.hitWithBan!('burst', 60_000, 100, 50, 60_000)))
      expect([burst.filter(r => r.count > 0).length, burst.filter(r => r.banned).length, Math.max(...burst.map(r => r.violations))]).toEqual([150, 51, 50])
      expect((await own.peek!('burst'))!.count).toBe(150)
      expect(await own.isBanned!('burst')).toBe(true)
      // A ban is still exactly a ban.
      const until = (await own.banExpiresAt!('burst'))!
      expect(await own.hitWithBan!('burst', 60_000, 100, 50, 60_000)).toEqual({ count: 0, resetAt: until, banned: true, violations: 0, banExpiresAt: until })
      // A key that is not banned stays not banned, whatever the store keeps for it in the bans table.
      const quiet = []
      for (let i = 0; i < 3; i++) quiet.push(await own.hitWithBan!('quiet', 60_000, 100, 50, 60_000))
      expect(quiet.map(r => r.count)).toEqual([1, 2, 3])
      expect(quiet.some(r => r.banned)).toBe(false)
      expect(await own.isBanned!('quiet')).toBe(false)
      expect(await own.banExpiresAt!('quiet')).toBeNull()
    } finally {
      own.shutdown?.()
      for (const n of TABLES) await pool.query(`DROP TABLE IF EXISTS ${prefix}_${n}`)
    }
  }, 30_000)

  it('hitWithBan locks hits, then violations, then bans', async () => {
    if (!isPostgresAvailable) return
    const prefix = `${testPrefix}_order_${Math.random().toString(36).slice(2, 8)}`
    const own = postgresStore({ pool, tablePrefix: prefix })
    const holder = await pool.connect()
    let held = false
    try {
      // Over the limit twice: the key has a row in each of the three tables.
      expect((await own.hitWithBan!('k', 60_000, 0, 1000, 60_000)).count).toBe(1)
      expect((await own.hitWithBan!('k', 60_000, 0, 1000, 60_000)).count).toBe(2)
      for (const n of ['hits', 'violations', 'bans']) {
        expect(Number((await pool.query(`SELECT count(*) AS n FROM ${prefix}_${n} WHERE key = $1`, ['k'])).rows[0].n)).toBe(1)
      }
      await holder.query('BEGIN')
      held = true
      await holder.query(`SELECT 1 FROM ${prefix}_violations WHERE key = $1 FOR UPDATE`, ['k'])
      const pending = own.hitWithBan!('k', 60_000, 0, 1000, 60_000)
      pending.catch(() => {})
      // The call takes the hits row and then waits for the violations row.
      let hitsLocked = false
      for (const deadline = Date.now() + 2000; !hitsLocked && Date.now() < deadline;) {
        try {
          await pool.query(`SELECT 1 FROM ${prefix}_hits WHERE key = $1 FOR UPDATE NOWAIT`, ['k'])
          await new Promise(resolve => setTimeout(resolve, 10))
        } catch (err: any) {
          if (err.code !== '55P03') throw err
          hitsLocked = true
        }
      }
      expect(hitsLocked).toBe(true)
      // It does not hold the bans row while it waits.
      expect((await pool.query(`SELECT 1 FROM ${prefix}_bans WHERE key = $1 FOR UPDATE NOWAIT`, ['k'])).rows.length).toBe(1)
      await holder.query('COMMIT')
      held = false
      expect((await pending).count).toBe(3)
    } finally {
      if (held) await holder.query('ROLLBACK').catch(() => {})
      holder.release()
      own.shutdown?.()
      for (const n of TABLES) await pool.query(`DROP TABLE IF EXISTS ${prefix}_${n}`)
    }
  }, 30_000)
})

describe('PostgresStore hitSliding at a window boundary', () => {
  let pool: any
  let available = false
  const prefix = `hl_swlock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

  beforeAll(async () => {
    try {
      const pg = await import('pg')
      pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 4 })
      await pool.query('SELECT 1')
      available = true
    } catch {
      available = false
    }
  }, 5000)

  afterAll(async () => {
    if (available) {
      for (const table of ['hits', 'bans', 'violations', 'buckets', 'sliding']) await pool.query(`DROP TABLE IF EXISTS ${prefix}_${table}`)
    }
    await pool?.end()
  })

  // A request reads the clock, then waits for the row lock; meanwhile a request whose
  // clock was already in the next window rolls the row over. The late request must be
  // counted in the row's (newer) window, not move it back and wipe its counts.
  it('a request that waited for the row lock does not move the window back', async () => {
    if (!available) return
    const store = postgresStore({ pool, tablePrefix: prefix, cleanupInterval: 3_600_000 })
    try {
      const W = 600_000
      const key = 'sliding-lock'
      const seed = await store.hitSliding!(key, W, 1000, 50)
      const c = await pool.connect()
      let late: Promise<any>
      try {
        await c.query('BEGIN')
        await c.query(`SELECT 1 FROM ${prefix}_sliding WHERE key = $1 FOR UPDATE`, [key])
        late = store.hitSliding!(key, W, 1000, 1)
        await new Promise(resolve => setTimeout(resolve, 300))
        await c.query(`UPDATE ${prefix}_sliding SET win = win + 1, prev = curr, curr = 60, ts = (win + 1) * ms + 5 WHERE key = $1`, [key])
        await c.query('COMMIT')
      } finally {
        c.release()
      }
      expect(await late).toMatchObject({ allowed: true, current: 61, previous: 50, window: seed.window + 1 })
      const row = (await pool.query(`SELECT win, curr, prev FROM ${prefix}_sliding WHERE key = $1`, [key])).rows[0]
      expect([Number(row.win), Number(row.curr), Number(row.prev)]).toEqual([seed.window + 1, 61, 50])
    } finally {
      store.shutdown?.()
    }
  })
})

// Needs no database: the prefix goes into every statement as an identifier, so anything
// that is not a plain identifier is refused when the store is built.
describe('postgresStore tablePrefix validation', () => {
  const calls: unknown[] = []
  const record = async (...args: unknown[]) => { calls.push(args); return { rows: [], rowCount: 0 } }
  const fakePool = { query: record, execute: record }

  for (const bad of ['bad-prefix', 'bad;prefix', 'bad prefix', 'bad.prefix', '1bad', '', 'x; DROP TABLE users; --', 'a`b', 'a"b']) {
    it(`rejects ${JSON.stringify(bad)} with a ConfigError before any SQL runs`, () => {
      calls.length = 0
      let thrown: unknown
      try { postgresStore({ pool: fakePool, tablePrefix: bad }) } catch (error) { thrown = error }
      expect(thrown).toBeInstanceOf(ConfigError)
      expect((thrown as ConfigError).code).toBe('CONFIG_ERROR')
      expect((thrown as ConfigError).message).toBe(`Invalid tablePrefix: ${bad}`)
      expect(calls).toEqual([])
    })
  }

  it('rejects a tablePrefix that is not a string', () => {
    expect(() => postgresStore({ pool: fakePool, tablePrefix: 5 as any })).toThrow(ConfigError)
  })

  it('accepts letters, digits and underscores, and the default', () => {
    for (const tablePrefix of ['my_app_v2', '_private', 'A1', undefined]) {
      const store = postgresStore({ pool: fakePool, tablePrefix, skipTableCreation: true })
      store.shutdown?.()
    }
  })
})
