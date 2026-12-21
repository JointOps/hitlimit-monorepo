import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { describeSetupRetry, type SetupState } from './setup-retry.suite'
import { postgresStore } from '../../src/stores/postgres'
import { mysqlStore } from '../../src/stores/mysql'
import { mongoStore } from '../../src/stores/mongodb'
import pg from 'pg'
import mysql from 'mysql2/promise'
import { MongoClient } from 'mongodb'

const t = { describe, it, expect, beforeAll, afterAll }
const CLOSED_PG = 'postgres://x:y@127.0.0.1:1/z'

/** Runs a schema statement against `state`: fails while the database is down. */
async function schema(state: SetupState): Promise<void> {
  if (state.down) {
    state.failed++
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
  }
  state.succeeded++
}

describeSetupRetry(t, {
  name: 'PostgresStore (native)',
  stub: state => postgresStore({
    client: {
      unsafe: async (sql: string) => {
        if (/^\s*CREATE /i.test(sql)) await schema(state)
        return []
      }
    } as any,
    cleanupInterval: 3_600_000
  }),
  unreachable: () => ({ store: postgresStore({ url: CLOSED_PG, cleanupInterval: 3_600_000 }), close: () => {} })
})

describeSetupRetry(t, {
  name: 'PostgresStore (legacy-pool)',
  stub: state => postgresStore({
    pool: {
      query: async (q: string | { text: string }) => {
        if (/^\s*CREATE /i.test(typeof q === 'string' ? q : q.text)) await schema(state)
        return { rows: [], rowCount: 0 }
      }
    } as any,
    cleanupInterval: 3_600_000
  }),
  unreachable: () => {
    const pool = new pg.Pool({ connectionString: CLOSED_PG })
    return { store: postgresStore({ pool, cleanupInterval: 3_600_000 }), close: () => pool.end() }
  }
})

describeSetupRetry(t, {
  name: 'MySQLStore',
  stub: state => mysqlStore({
    pool: {
      execute: async (sql: string) => {
        if (/^\s*CREATE /i.test(sql)) await schema(state)
        return [[], []]
      }
    },
    cleanupInterval: 3_600_000
  }),
  unreachable: () => {
    const pool = mysql.createPool({ host: '127.0.0.1', port: 1, user: 'x' })
    return { store: mysqlStore({ pool, cleanupInterval: 3_600_000 }), close: () => pool.end() }
  }
})

describeSetupRetry(t, {
  name: 'MongoStore',
  stub: state => mongoStore({
    db: {
      collection: () => ({
        createIndex: async () => { await schema(state); return 'index' },
        findOne: async () => null
      })
    }
  }),
  unreachable: () => {
    const client = new MongoClient('mongodb://127.0.0.1:1', { serverSelectionTimeoutMS: 300 })
    return { store: mongoStore({ db: client.db('hitlimit_unreachable') }), close: () => client.close() }
  }
})
