import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { connect } from 'node:net'
import { SQL } from 'bun'
import { describeTokenBucket } from './bucket.suite'
import { memoryStore } from '../../src/stores/memory'
import { sqliteStore } from '../../src/stores/sqlite'
import { redisStore, redisKeyBase } from '../../src/stores/redis'
import { valkeyStore } from '../../src/stores/valkey'
import { dragonflyStore } from '../../src/stores/dragonfly'
import { kividbStore } from '../../src/stores/kividb'
import { postgresStore } from '../../src/stores/postgres'
import { mysqlStore } from '../../src/stores/mysql'
import { mongoStore } from '../../src/stores/mongodb'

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
  name: 'BunSqliteStore',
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

const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'

// Bun.sql from a URL the store owns, a caller-owned Bun.sql client, and the legacy pg pool.
for (const mode of ['native-url', 'native-client', 'legacy-pool'] as const) {
  let client: SQL | null = null
  let pool: any = null
  let prefix = ''
  const run = async (sql: string, values: any[] = []): Promise<any[]> =>
    client ? await client.unsafe(sql, values) : (await pool.query(sql, values)).rows
  describeTokenBucket(t, {
    name: `PostgresStore (${mode})`,
    setup: async () => {
      if (mode === 'legacy-pool') {
        const pg = await import('pg')
        pool = new pg.default.Pool({ connectionString: POSTGRES_URL, max: 20 })
        await pool.query('SELECT 1')
      } else {
        client = new SQL(POSTGRES_URL)
        await client.unsafe('SELECT 1')
      }
    },
    teardown: async () => {
      await client?.close()
      await pool?.end()
    },
    create: () => {
      prefix = unique()
      if (mode === 'native-url') return postgresStore({ url: POSTGRES_URL, tablePrefix: prefix, cleanupInterval: 100 })
      if (mode === 'native-client') return postgresStore({ client: client!, tablePrefix: prefix, cleanupInterval: 100 })
      return postgresStore({ pool, tablePrefix: prefix, cleanupInterval: 100 })
    },
    destroy: async () => {
      for (const table of TABLES) await run(`DROP TABLE IF EXISTS ${prefix}_${table}`)
    },
    bucketExpiresAt: async (_store, key) => {
      const rows = await run(`SELECT expires_at FROM ${prefix}_buckets WHERE key = $1`, [key])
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
