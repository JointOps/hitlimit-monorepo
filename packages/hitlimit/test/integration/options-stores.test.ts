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
const DYNAMODB_URL = process.env.DYNAMODB_URL || 'http://127.0.0.1:8000'
const ETCD_URL = process.env.ETCD_URL || 'http://127.0.0.1:2379'
const MEMCACHED_URL = process.env.MEMCACHED_URL || '127.0.0.1:11211'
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
describeOptionsOnStore(t, 'DynamoDB', async () => {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb')
  const { dynamoStore } = await import('../../src/stores/dynamo.js')
  const client = new DynamoDBClient({ endpoint: DYNAMODB_URL, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
  return { store: dynamoStore({ client, tableName: 'hitlimit_options', createTable: true, timeout: 10_000 }), close: () => client.destroy() }
}, at(DYNAMODB_URL, 8000))
describeOptionsOnStore(t, 'etcd', async () => {
  const { Etcd3 } = await import('etcd3')
  const { etcdStore } = await import('../../src/stores/etcd.js')
  const client = new Etcd3({ hosts: ETCD_URL })
  return { store: etcdStore({ client }), close: () => client.close() }
}, at(ETCD_URL, 2379))
describeOptionsOnStore(t, 'Memcached', async () => {
  const { MemcacheClient } = await import('memcache-client')
  const { memcachedStore } = await import('../../src/stores/memcached.js')
  const client = new MemcacheClient({ server: MEMCACHED_URL })
  return { store: memcachedStore({ client }), close: () => client.shutdown() }
}, at(`tcp://${MEMCACHED_URL}`, 11211))
