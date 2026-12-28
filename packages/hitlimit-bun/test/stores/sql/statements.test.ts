import { describe, it, expect } from 'bun:test'
import { ConfigError } from '@joint-ops/hitlimit-types'
import fixture from './statements.fixture.json'
import { postgresStatements } from '../../../src/stores/sql/postgres.js'
import { postgresStore } from '../../../src/stores/postgres.js'
import { Database } from 'bun:sqlite'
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

const row = { count: 1, reset_at: 1, tokens: 1, allowed: true, win: 1, ms: 1000, curr: 0, prev: 0, ts: 1, now: 1, expires_at: 1, ban_expires_at: null, newly_banned: null, violations: null }

async function drive(s: any) {
  await s.createTables('hl')
  await s.hit('k', 1000, 5); await s.hit('k', 1000, 5, 3); await s.hit('k', 1000, 5, -1); await s.hit('k', 1000, 5, 0)
  await s.peek('k'); await s.hitBucket('k', 10, 0.01, 1); await s.hitBucket('k', 10, 0.01, 0)
  await s.hitSliding('k', 1000, 5, 1); await s.hitSliding('k', 1000, 5, 0); await s.hitSliding('k', 1000, 5, -1)
  await s.banExpiresAt('k'); await s.hitWithBan('k', 1000, 5, 2, 1000); await s.isBanned('k'); await s.ban('k', 1000)
  await s.recordViolation('k', 1000); await s.reset('k'); await s.cleanup()
  await s.shutdown()
}

describe('postgres statements', () => {
  it('postgres statement text is what 2.0.0 sent (shared module carries the Node text)', () => {
    const all = allStatements('hl')
    for (const text of fixture.postgres) expect(all).toContain(text)
  })

  it('the Bun store sends exactly the text it sent before, in both driver modes', async () => {
    const viaClient = new Set<string>()
    const viaPool = new Set<string>()
    const client = { unsafe: async (t: string) => { viaClient.add(t); return [row] } }
    const pool = { query: async (a: any) => { viaPool.add(typeof a === 'string' ? a : a.text); return { rows: [row], rowCount: 1 } } }
    await drive(postgresStore({ client: client as any, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 }))
    await drive(postgresStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 }))
    expect([...viaClient].sort()).toEqual([...fixture.postgresBun].sort())
    expect([...viaPool].sort()).toEqual([...fixture.postgresBun].sort())
  })

  it('only the four table DDLs differ between the Node and Bun text', () => {
    const differ = fixture.postgres.filter(t => !fixture.postgresBun.includes(t))
    expect(differ.length).toBe(4)
    for (const t of differ) expect(t).toContain('CREATE TABLE IF NOT EXISTS')
  })

  // Added after 2.0.0, and sent only by the generic SQL store (Drizzle, Prisma) before it
  // creates its tables: the driver store's statements, pinned above, do not include it.
  it('the lock taken before the tables are created is the captured text', () => {
    expect([postgresStatements('hl').ddlLock]).toEqual(fixture.postgresSetup)
    expect(allStatements('hl')).not.toContain(postgresStatements('hl').ddlLock)
  })

  it('rejects a prefix that is not a plain identifier', () => {
    for (const bad of ['', 'a b', 'a;drop', '1a', 'a-b', 'a"b']) expect(() => postgresStatements(bad)).toThrow(ConfigError)
  })
  it('each prepared-statement name still goes with the text it named before (name|text)', async () => {
    const seen = new Set<string>()
    const pool = { query: async (a: any) => { seen.add(typeof a === 'string' ? `|${a}` : `${a.name ?? ''}|${a.text}`); return { rows: [row], rowCount: 1 } } }
    await drive(postgresStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 }))
    expect([...seen].sort()).toEqual([...fixture.postgresBunNamed].sort())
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
  // The key columns as information_schema would report them: tables 2.0.0 created in a latin1
  // database, so that createTables() sends both conversion steps for each.
  const columns = new Map(['hl_hits', 'hl_bans', 'hl_violations', 'hl_buckets'].map(t => [t, 'latin1']))
  const execute = async (sql: any) => {
    const text: string = typeof sql === 'string' ? sql : sql.sql
    seen.add(text)
    if (text.includes('information_schema')) return [[...columns].map(([t, cs]) => ({ t, cs, dt: 'varchar', len: 255 })), []]
    const alter = /^ALTER TABLE (\w+) (CONVERT|MODIFY)/.exec(text)
    if (alter !== null) {
      if (alter[2] === 'CONVERT') columns.set(alter[1], 'utf8mb4')
      else columns.delete(alter[1])
    }
    const rows: any = [{ count: state.count, reset_at: 1, tokens: 1, allowed: 1, expires_at: 1, ban_expires_at: state.ban }]
    rows.affectedRows = state.affected
    return [rows, []]
  }
  const conn = { execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }
  return { seen, state, pool: { execute, getConnection: async () => conn } }
}

describe('mysql statements', () => {
  it('mysql statement text is what 2.0.0 sent, but for the key column type and the statements that convert it', () => {
    const all = texts(mysqlStatements('hl'))
    for (const text of fixture.mysql) expect(all).toContain(text)
  })

  it('the store still sends exactly the captured text', async () => {
    const { seen, state, pool } = mysqlRecorder()
    const s: any = mysqlStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 })
    // createTables() converts the recorder's latin1 tables, which is announced with console.warn
    const warn = console.warn
    console.warn = () => {}
    try { await s.createTables() } finally { console.warn = warn }
    await s.hit('k', 1000, 5); await s.hit('k', 1000, 5, 3); await s.hit('k', 1000, 5, 0)
    await s.hit('k', 1000, 5, -1); state.affected = 0; await s.hit('k', 1000, 5, -1); state.affected = 1
    await s.peek('k'); await s.hitBucket('k', 10, 0.01, 1); await s.hitBucket('k', 10, 0.01, 0)
    await s.banExpiresAt('k'); await s.isBanned('k'); await s.ban('k', 1000); await s.recordViolation('k', 1000)
    state.ban = 5; await s.hitWithBan('k', 1000, 5, 2, 1000); state.ban = null
    state.affected = 0; await s.hitWithBan('k', 1000, 5, 2, 1000); state.affected = 1
    state.count = 10; await s.hitWithBan('k', 1000, 5, 2, 1000); state.count = 1
    await s.reset('k'); await s.cleanup()
    await s.shutdown()
    expect([...seen].sort()).toEqual([...fixture.mysql].sort())
  })

  it('the key column is the only thing that changed in the table DDL since 2.0.0', () => {
    const was = [
      `
      CREATE TABLE IF NOT EXISTS hl_hits (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS hl_bans (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        expires_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS hl_violations (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS hl_buckets (
        \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
        tokens DOUBLE NOT NULL,
        updated_at DOUBLE NOT NULL,
        expires_at BIGINT NOT NULL,
        allowed BOOLEAN NOT NULL DEFAULT TRUE
      ) ENGINE=InnoDB
    `
    ]
    const ddl = mysqlStatements('hl').ddl
    expect(ddl.length).toBe(4)
    for (const [i, text] of ddl.entries()) {
      expect(text.split('VARBINARY(1020)').length - 1).toBe(1)
      expect(text.replace('VARBINARY(1020)', 'VARCHAR(255)')).toBe(was[i])
    }
  })

  it('the statements that convert the key column of a 2.0.0 table', () => {
    const k = mysqlStatements('hl').keyColumns
    expect(k.tables).toEqual(['hl_hits', 'hl_bans', 'hl_violations', 'hl_buckets'])
    expect(k.check).toBe("SELECT TABLE_NAME AS t, CHARACTER_SET_NAME AS cs, DATA_TYPE AS dt, CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('hl_hits', 'hl_bans', 'hl_violations', 'hl_buckets') AND COLUMN_NAME = 'key' AND DATA_TYPE <> 'varbinary'")
    expect(k.transcode).toEqual([
      'ALTER TABLE hl_hits CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
      'ALTER TABLE hl_bans CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
      'ALTER TABLE hl_violations CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
      'ALTER TABLE hl_buckets CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin'
    ])
    expect(k.alter).toEqual([
      'ALTER TABLE hl_hits MODIFY `key` VARBINARY(1020) NOT NULL',
      'ALTER TABLE hl_bans MODIFY `key` VARBINARY(1020) NOT NULL',
      'ALTER TABLE hl_violations MODIFY `key` VARBINARY(1020) NOT NULL',
      'ALTER TABLE hl_buckets MODIFY `key` VARBINARY(1020) NOT NULL'
    ])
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
  it('sqlite statement text is what 2.0.0 sent (shared module carries the better-sqlite3 text)', () => {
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

  it('the Bun store still sends exactly the captured text', () => {
    const seen = new Set<string>()
    const proto: any = Database.prototype
    const originals = { prepare: proto.prepare, exec: proto.exec, query: proto.query, run: proto.run }
    for (const name of Object.keys(originals) as (keyof typeof originals)[]) {
      proto[name] = function (this: any, sql: string, ...rest: any[]) { seen.add(sql); return originals[name].call(this, sql, ...rest) }
    }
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
    expect([...seen].sort()).toEqual([...fixture.sqliteBun].sort())
  })

  it('only the statements with numbered placeholders differ between the better-sqlite3 and bun:sqlite text', () => {
    const differ = fixture.sqliteBun.filter(t => !fixture.sqlite.includes(t))
    expect(differ.length).toBe(11)
    for (const t of differ) expect(t).toContain('?1')
    expect(fixture.sqlite.filter(t => !fixture.sqliteBun.includes(t)).length).toBe(11)
  })

  it('rejects a prefix that is not a plain identifier', () => {
    for (const bad of ['', 'a b', 'a;drop', '1a', 'a-b', 'a"b']) expect(() => sqliteStatements(bad)).toThrow(ConfigError)
  })
})
