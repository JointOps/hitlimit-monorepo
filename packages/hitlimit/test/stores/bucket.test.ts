import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { connect } from 'node:net'
import { describeTokenBucket } from './bucket.suite.js'
import { memoryStore } from '../../src/stores/memory.js'
import { sqliteStore } from '../../src/stores/sqlite.js'
import { redisStore, redisKeyBase } from '../../src/stores/redis.js'
import { valkeyStore } from '../../src/stores/valkey.js'
import { dragonflyStore } from '../../src/stores/dragonfly.js'
import { kividbStore } from '../../src/stores/kividb.js'
import { postgresStore } from '../../src/stores/postgres.js'
import { mysqlStore } from '../../src/stores/mysql.js'
import { mongoStore } from '../../src/stores/mongodb.js'

const t = { describe, it, expect, beforeAll, afterAll }
// Resolves when something listens on the URL's port, so a stopped service is skipped
// without a client retrying (and logging) in the background.
const listening = (url: string) => new Promise<void>((resolve, reject) => {
  const { hostname, port } = new URL(url)
  const socket = connect(Number(port), hostname, () => { socket.end(); resolve() })
  socket.on('error', reject)
})
const unique = () => `tb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

describeTokenBucket(t, {
  name: 'MemoryStore',
  create: () => memoryStore(),
  bucketExpiresAt: (store, key) => (store as any).buckets.get(key)?.fullAt ?? null
})

describeTokenBucket(t, {
  name: 'SqliteStore',
  create: () => sqliteStore(),
  bucketExpiresAt: (store, key) => {
    const row = (store as any).db.prepare('SELECT expires_at FROM hitlimit_buckets WHERE key = ?').get(key)
    return row ? Number(row.expires_at) : null
  }
})

const redisFamily = [
  ['RedisStore', redisStore, process.env.REDIS_URL || 'redis://localhost:6379'],
  ['ValkeyStore', valkeyStore, process.env.VALKEY_URL || 'redis://localhost:6381'],
  ['DragonflyStore', dragonflyStore, process.env.DRAGONFLY_URL || 'redis://localhost:6382'],
  ['KiviDBStore', kividbStore, process.env.KIVIDB_URL || 'redis://localhost:6383']
] as const

for (const [name, factory, url] of redisFamily) {
  let prefix = ''
  describeTokenBucket(t, {
    name,
    setup: () => listening(url),
    create: () => factory({ url, keyPrefix: (prefix = `hitlimit:${unique()}:`), timeout: 1500 }),
    bucketExpiresAt: async (store, key) => {
      const ttl = await (store as any).redis.pttl(redisKeyBase(prefix, key) + ':bucket')
      return ttl < 0 ? null : Date.now() + ttl
    },
    expiresActively: true
  })
}

const TABLES = ['hits', 'bans', 'violations', 'buckets']

{
  let pool: any
  let prefix = ''
  describeTokenBucket(t, {
    name: 'PostgresStore',
    setup: async () => {
      const pg = await import('pg')
      pool = new pg.default.Pool({
        connectionString: process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test',
        max: 20
      })
      await pool.query('SELECT 1')
    },
    teardown: async () => { await pool?.end() },
    create: () => postgresStore({ pool, tablePrefix: (prefix = unique()), cleanupInterval: 100 }),
    destroy: async () => {
      for (const table of TABLES) await pool.query(`DROP TABLE IF EXISTS ${prefix}_${table}`)
    },
    bucketExpiresAt: async (_store, key) => {
      const { rows } = await pool.query(`SELECT expires_at FROM ${prefix}_buckets WHERE key = $1`, [key])
      return rows[0] ? Number(rows[0].expires_at) : null
    },
    expiresActively: true
  })
}

{
  let pool: any
  let prefix = ''
  describeTokenBucket(t, {
    name: 'MySQLStore',
    setup: async () => {
      const mysql = await import('mysql2/promise')
      pool = mysql.default.createPool({
        host: process.env.MYSQL_HOST || 'localhost',
        port: parseInt(process.env.MYSQL_PORT || '3306'),
        user: process.env.MYSQL_USER || 'hitlimit',
        password: process.env.MYSQL_PASSWORD || 'hitlimit',
        database: process.env.MYSQL_DATABASE || 'hitlimit_test',
        waitForConnections: true,
        connectionLimit: 20
      })
      await pool.execute('SELECT 1')
    },
    teardown: async () => { await pool?.end() },
    create: () => mysqlStore({ pool, tablePrefix: (prefix = unique()), cleanupInterval: 100 }),
    destroy: async () => {
      for (const table of TABLES) await pool.execute(`DROP TABLE IF EXISTS ${prefix}_${table}`)
    },
    bucketExpiresAt: async (_store, key) => {
      const [rows] = await pool.execute(`SELECT expires_at FROM ${prefix}_buckets WHERE \`key\` = ?`, [key])
      return (rows as any)[0] ? Number((rows as any)[0].expires_at) : null
    },
    expiresActively: true
  })
}

{
  let client: any
  let db: any
  let prefix = ''
  describeTokenBucket(t, {
    name: 'MongoStore',
    setup: async () => {
      const mongodb = await import('mongodb')
      client = new mongodb.MongoClient(process.env.MONGODB_URL || 'mongodb://localhost:27017', { serverSelectionTimeoutMS: 2000 })
      await client.connect()
      db = client.db('hitlimit_test')
    },
    teardown: async () => { await client?.close() },
    create: () => mongoStore({ db, collectionPrefix: (prefix = unique()) }),
    destroy: async () => {
      for (const name of TABLES) await db.collection(`${prefix}_${name}`).drop().catch(() => {})
    },
    bucketExpiresAt: async (_store, key) => {
      const doc = await db.collection(`${prefix}_buckets`).findOne({ key })
      return doc ? doc.expireAt.getTime() : null
    }
  })
}

// Upgrading from 1.x: the hits, bans and violations tables already exist; the store's
// usual table setup adds the buckets table, with nothing for the user to migrate.
describe('token bucket on a database set up by 1.x', () => {
  it('Postgres: creates the buckets table next to the existing ones', async () => {
    let pool: any
    try {
      const pg = await import('pg')
      pool = new pg.default.Pool({ connectionString: process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test' })
      await pool.query('SELECT 1')
    } catch { await pool?.end().catch(() => {}); return }
    const prefix = unique()
    try {
      await pool.query(`CREATE TABLE ${prefix}_hits (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL)`)
      await pool.query(`CREATE TABLE ${prefix}_bans (key TEXT PRIMARY KEY, expires_at BIGINT NOT NULL)`)
      await pool.query(`CREATE TABLE ${prefix}_violations (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL)`)
      await pool.query(`INSERT INTO ${prefix}_hits VALUES ('old', 3, $1)`, [Date.now() + 60_000])
      const store = postgresStore({ pool, tablePrefix: prefix })
      expect((await store.hitBucket!('k', 5, 0.001, 2)).allowed).toBe(true)
      expect((await store.hit('old', 60_000, 10)).count).toBe(4)
      store.shutdown?.()
    } finally {
      for (const table of TABLES) await pool.query(`DROP TABLE IF EXISTS ${prefix}_${table}`)
      await pool.end()
    }
  })

  it('MySQL: creates the buckets table next to the existing ones', async () => {
    let pool: any
    try {
      const mysql = await import('mysql2/promise')
      pool = mysql.default.createPool({
        host: process.env.MYSQL_HOST || 'localhost',
        port: parseInt(process.env.MYSQL_PORT || '3306'),
        user: process.env.MYSQL_USER || 'hitlimit',
        password: process.env.MYSQL_PASSWORD || 'hitlimit',
        database: process.env.MYSQL_DATABASE || 'hitlimit_test'
      })
      await pool.execute('SELECT 1')
    } catch { await pool?.end().catch(() => {}); return }
    const prefix = unique()
    try {
      await pool.execute(`CREATE TABLE ${prefix}_hits (\`key\` VARCHAR(255) NOT NULL PRIMARY KEY, count INT NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL) ENGINE=InnoDB`)
      await pool.execute(`CREATE TABLE ${prefix}_bans (\`key\` VARCHAR(255) NOT NULL PRIMARY KEY, expires_at BIGINT NOT NULL) ENGINE=InnoDB`)
      await pool.execute(`CREATE TABLE ${prefix}_violations (\`key\` VARCHAR(255) NOT NULL PRIMARY KEY, count INT NOT NULL DEFAULT 1, reset_at BIGINT NOT NULL) ENGINE=InnoDB`)
      await pool.execute(`INSERT INTO ${prefix}_hits VALUES ('old', 3, ?)`, [Date.now() + 60_000])
      const store = mysqlStore({ pool, tablePrefix: prefix })
      expect((await store.hitBucket!('k', 5, 0.001, 2)).allowed).toBe(true)
      expect((await store.hit('old', 60_000, 10)).count).toBe(4)
      store.shutdown?.()
    } finally {
      for (const table of TABLES) await pool.execute(`DROP TABLE IF EXISTS ${prefix}_${table}`)
      await pool.end()
    }
  })
})
