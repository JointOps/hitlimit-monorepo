import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createConnection } from 'node:net'
import { describeOptionsOnStore } from './options-stores.suite.js'
import { redisStore } from '../../src/stores/redis.js'
import { postgresStore } from '../../src/stores/postgres.js'
import { mysqlStore } from '../../src/stores/mysql.js'
import { mongoStore } from '../../src/stores/mongodb.js'
import { sqliteStore } from '../../src/stores/sqlite.js'

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379'
const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'
const MONGODB_URL = process.env.MONGODB_URL || 'mongodb://localhost:27017'
const mysql = {
  host: process.env.MYSQL_HOST || 'localhost', port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_USER || 'hitlimit', password: process.env.MYSQL_PASSWORD || 'hitlimit', database: process.env.MYSQL_DATABASE || 'hitlimit_test'
}

const open = (host: string, port: number) => () => new Promise<boolean>((resolve) => {
  const socket = createConnection({ host, port })
  const done = (up: boolean) => { socket.destroy(); resolve(up) }
  socket.once('connect', () => done(true))
  socket.once('error', () => done(false))
  setTimeout(() => done(false), 2000).unref()
})
const at = (url: string, port: number) => { const u = new URL(url); return open(u.hostname, Number(u.port) || port) }
const t = { describe, it, expect, beforeAll, afterAll }

describeOptionsOnStore(t, 'SQLite', async () => ({ store: sqliteStore({ path: ':memory:' }) }), async () => true)
describeOptionsOnStore(t, 'Redis', async () => ({ store: redisStore({ url: REDIS_URL }) }), at(REDIS_URL, 6379))
describeOptionsOnStore(t, 'Postgres', async () => {
  const { default: pg } = await import('pg')
  const pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 10 })
  return { store: postgresStore({ pool } as any), close: () => pool.end() }
}, at(POSTGRES_URL, 5432))
describeOptionsOnStore(t, 'MySQL', async () => {
  const { default: driver } = await import('mysql2/promise')
  const pool = driver.createPool({ ...mysql, connectionLimit: 10 })
  return { store: mysqlStore({ pool }), close: () => pool.end() }
}, open(mysql.host, mysql.port))
describeOptionsOnStore(t, 'MongoDB', async () => {
  const { MongoClient } = await import('mongodb')
  const client = await new MongoClient(MONGODB_URL).connect()
  return { store: mongoStore({ db: client.db('hitlimit_test') }), close: () => client.close() }
}, at(MONGODB_URL, 27017))
