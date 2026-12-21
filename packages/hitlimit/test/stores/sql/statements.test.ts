import { describe, it, expect } from 'vitest'
import { ConfigError } from '@joint-ops/hitlimit-types'
import fixture from './statements.fixture.json'
import { postgresStatements } from '../../../src/stores/sql/postgres.js'
import { postgresStore } from '../../../src/stores/postgres.js'
import Database from 'better-sqlite3'
import { mysqlStatements } from '../../../src/stores/sql/mysql.js'
import { sqliteStatements } from '../../../src/stores/sql/sqlite.js'
import { mysqlStore } from '../../../src/stores/mysql.js'
import { sqliteStore } from '../../../src/stores/sqlite.js'

function allStatements(prefix: string): string[] {
  const s = postgresStatements(prefix)
  return [
    ...s.ddl, s.hit, s.hitCost, s.refund, s.peek, s.bucket.write, s.bucket.read,
    s.sliding.write, s.sliding.read, s.sliding.refund, s.hitWithBan, s.isBanned,
    s.banExpiresAt, s.ban, s.violation, ...s.reset, ...s.cleanup
  ]
}

describe('postgres statements', () => {
  it('postgres statement text is what 2.0.0 sent', () => {
    const all = allStatements('hl')
    for (const text of fixture.postgres) expect(all).toContain(text)
  })

  it('the store still sends exactly the captured text', async () => {
    const seen = new Set<string>()
    const row = { count: 1, reset_at: 1, tokens: 1, allowed: true, win: 1, ms: 1000, curr: 0, prev: 0, ts: 1, now: 1, expires_at: 1, ban_expires_at: null, newly_banned: null, violations: null }
    const pool = { query: async (a: any) => { seen.add(typeof a === 'string' ? a : a.text); return { rows: [row], rowCount: 1 } } }
    const s: any = postgresStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
    await s.createTables('hl')
    await s.hit('k', 1000, 5); await s.hit('k', 1000, 5, 3); await s.hit('k', 1000, 5, -1); await s.hit('k', 1000, 5, 0)
    await s.peek('k'); await s.hitBucket('k', 10, 0.01, 1); await s.hitBucket('k', 10, 0.01, 0)
    await s.hitSliding('k', 1000, 5, 1); await s.hitSliding('k', 1000, 5, 0); await s.hitSliding('k', 1000, 5, -1)
    await s.banExpiresAt('k'); await s.hitWithBan('k', 1000, 5, 2, 1000); await s.isBanned('k'); await s.ban('k', 1000)
    await s.recordViolation('k', 1000); await s.reset('k'); await s.cleanup()
    s.shutdown()
    expect([...seen].sort()).toEqual([...fixture.postgres].sort())
  })

  it('rejects a prefix that is not a plain identifier', () => {
    for (const bad of ['', 'a b', 'a;drop', '1a', 'a-b', 'a"b']) expect(() => postgresStatements(bad)).toThrow(ConfigError)
  })

  it('each prepared-statement name still goes with the text it named before (name|text)', async () => {
    const seen = new Set<string>()
    const row = { count: 1, reset_at: 1, tokens: 1, allowed: true, win: 1, ms: 1000, curr: 0, prev: 0, ts: 1, now: 1, expires_at: 1, ban_expires_at: null, newly_banned: null, violations: null }
    const pool = { query: async (a: any) => { seen.add(typeof a === 'string' ? `|${a}` : `${a.name ?? ''}|${a.text}`); return { rows: [row], rowCount: 1 } } }
    const s: any = postgresStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
    await s.createTables('hl')
    await s.hit('k', 1000, 5); await s.hit('k', 1000, 5, 3); await s.hit('k', 1000, 5, -1); await s.hit('k', 1000, 5, 0)
    await s.peek('k'); await s.hitBucket('k', 10, 0.01, 1); await s.hitBucket('k', 10, 0.01, 0)
    await s.hitSliding('k', 1000, 5, 1); await s.hitSliding('k', 1000, 5, 0); await s.hitSliding('k', 1000, 5, -1)
    await s.banExpiresAt('k'); await s.hitWithBan('k', 1000, 5, 2, 1000); await s.isBanned('k'); await s.ban('k', 1000)
    await s.recordViolation('k', 1000); await s.reset('k'); await s.cleanup()
    s.shutdown()
    expect([...seen].sort()).toEqual([...fixture.postgresNamed].sort())
  })
})

/** Every string in a statements object, nested objects and arrays included. */
function texts(o: unknown): string[] {
  if (typeof o === 'string') return [o]
  if (Array.isArray(o)) return o.flatMap(texts)
  if (o !== null && typeof o === 'object') return Object.values(o).flatMap(texts)
  return []
}

/** A mysql2 pool that records the text of every statement; `state` picks the branches. */
function mysqlRecorder() {
  const seen = new Set<string>()
  const state = { affected: 1, ban: null as number | null, count: 1 }
  const execute = async (sql: any) => {
    seen.add(typeof sql === 'string' ? sql : sql.sql)
    const rows: any = [{ count: state.count, reset_at: 1, tokens: 1, allowed: 1, expires_at: 1, ban_expires_at: state.ban }]
    rows.affectedRows = state.affected
    return [rows, []]
  }
  const conn = { execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }
  return { seen, state, pool: { execute, getConnection: async () => conn } }
}

describe('mysql statements', () => {
  it('mysql statement text is what 2.0.0 sent', () => {
    const all = texts(mysqlStatements('hl'))
    for (const text of fixture.mysql) expect(all).toContain(text)
  })

  it('the store still sends exactly the captured text', async () => {
    const { seen, state, pool } = mysqlRecorder()
    const s: any = mysqlStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
    await s.createTables()
    await s.hit('k', 1000, 5); await s.hit('k', 1000, 5, 3); await s.hit('k', 1000, 5, 0)
    await s.hit('k', 1000, 5, -1); state.affected = 0; await s.hit('k', 1000, 5, -1); state.affected = 1
    await s.peek('k'); await s.hitBucket('k', 10, 0.01, 1); await s.hitBucket('k', 10, 0.01, 0)
    await s.banExpiresAt('k'); await s.isBanned('k'); await s.ban('k', 1000); await s.recordViolation('k', 1000)
    state.ban = 5; await s.hitWithBan('k', 1000, 5, 2, 1000); state.ban = null
    state.affected = 0; await s.hitWithBan('k', 1000, 5, 2, 1000); state.affected = 1
    state.count = 10; await s.hitWithBan('k', 1000, 5, 2, 1000); state.count = 1
    await s.reset('k'); await s.cleanup()
    s.shutdown()
    expect([...seen].sort()).toEqual([...fixture.mysql].sort())
  })

  it('the bucket statements also come with positional placeholders, the same text otherwise', () => {
    const s = mysqlStatements('hl')
    for (const [positional, named, order] of [
      [s.bucket.write, s.bucket.named.write, s.bucket.writeOrder],
      [s.bucket.read, s.bucket.named.read, s.bucket.readOrder]
    ] as const) {
      expect(positional).not.toMatch(/:(key|cap|rate|cost)\b/)
      expect(positional.split('?').length - 1).toBe(order.length)
      let i = 0
      expect(named.replace(/:(key|cap|rate|cost)\b/g, (_m: string, name: string) => { expect(name).toBe(order[i++]); return '?' })).toBe(positional)
    }
  })

  it('rejects a prefix that is not a plain identifier', () => {
    for (const bad of ['', 'a b', 'a;drop', '1a', 'a-b', 'a"b', 'a`b']) expect(() => mysqlStatements(bad)).toThrow(ConfigError)
  })
})

describe('sqlite statements', () => {
  it('sqlite statement text is what 2.0.0 sent', () => {
    const all = texts(sqliteStatements('hitlimit'))
    // the journal mode is the driver store's own setting, not a statement of the shared module
    for (const text of fixture.sqlite) if (!text.startsWith('PRAGMA')) expect(all).toContain(text)
  })

  it('the default prefix names the tables as before', () => {
    const ddl = sqliteStatements('hitlimit').ddl.join('\n')
    for (const table of ['hitlimit', 'hitlimit_bans', 'hitlimit_violations', 'hitlimit_sliding', 'hitlimit_buckets']) {
      expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`)
    }
  })

  it('the store still sends exactly the captured text', () => {
    const seen = new Set<string>()
    const proto: any = Database.prototype
    const originals = { prepare: proto.prepare, exec: proto.exec, pragma: proto.pragma }
    proto.prepare = function (this: any, sql: string, ...rest: any[]) { seen.add(sql); return originals.prepare.call(this, sql, ...rest) }
    proto.exec = function (this: any, sql: string, ...rest: any[]) { seen.add(sql); return originals.exec.call(this, sql, ...rest) }
    proto.pragma = function (this: any, source: string, ...rest: any[]) { seen.add(`PRAGMA ${source}`); return originals.pragma.call(this, source, ...rest) }
    try {
      const s: any = sqliteStore()
      s.hit('k', 1000, 5); s.hit('k', 1000, 5, 3); s.hit('k', 1000, 5, -1); s.hit('k', 1000, 5, 0)
      s.peek('k'); s.hitBucket('k', 10, 0.01, 1); s.hitBucket('k', 10, 0.01, 0); s.hitBucket('k', 10, 0.01, -50)
      s.hitSliding('k', 1000, 5, 1); s.hitSliding('k', 1000, 5, 0); s.hitSliding('k', 1000, 5, -1)
      s.banExpiresAt('k'); s.hitWithBan('k', 1000, 1, 1, 1000); s.hitWithBan('k', 1000, 1, 1, 1000); s.isBanned('k'); s.ban('k', 1000)
      s.recordViolation('k', 1000); s.reset('k')
      s.shutdown()
    } finally {
      Object.assign(proto, originals)
    }
    expect([...seen].sort()).toEqual([...fixture.sqlite].sort())
  })

  it('rejects a prefix that is not a plain identifier', () => {
    for (const bad of ['', 'a b', 'a;drop', '1a', 'a-b', 'a"b']) expect(() => sqliteStatements(bad)).toThrow(ConfigError)
  })
})
