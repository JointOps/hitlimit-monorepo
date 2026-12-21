// Shared test for stores that create their tables at the same time: several stores, each
// on its own connection, are made with one fresh table prefix and hit at once, as several
// processes starting together against a new database do. Every first call must succeed.
// The test framework is passed in so the Node (vitest) and Bun (bun:test) packages run
// this exact file.
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import type { TestApi } from './cost-peek.suite.js'
import { isConcurrentCreateError, creatingTables, CREATE_TABLES_ATTEMPTS } from '../../src/stores/sql/postgres.js'

export interface DdlRaceCase<C = any> {
  name: string
  /** Stores (and connections) per round. Default: 8 */
  stores?: number
  /** Rounds, each with a fresh prefix. Default: 12 */
  rounds?: number
  /** One connection of its own, already connected. Throw when the database is not there: the test then returns early. */
  connect: () => Promise<C>
  /** A store on that connection. It must start creating its tables without waiting for anything. */
  store: (connection: C, prefix: string) => HitLimitStore
  /** Drop the tables of these prefixes, on this connection. */
  drop: (connection: C, prefixes: string[]) => Promise<void>
  close: (connection: C) => Promise<void> | void
}

let counter = 0
const unique = (): string => `hl_race_${Date.now().toString(36)}_${process.pid}_${counter++}_${Math.random().toString(36).slice(2, 8)}`

/** The error and its causes, with their codes: what a failed first call reported. */
function describeError(err: any): string {
  const parts: string[] = []
  for (let e = err, i = 0; e != null && i < 5; e = e.cause, i++) {
    parts.push(`${e.name ?? 'Error'}${e.code !== undefined ? ` [${e.code}]` : ''}: ${e.message ?? String(e)}`)
  }
  return parts.join(' <- ')
}

export interface DdlRaceRound {
  prefix: string
  /** One entry per store whose first call failed. */
  failures: string[]
  /** Of those stores, how many succeeded when called once more. */
  recovered: number
  counts: number[]
}

/** One round: `connections.length` stores with one fresh prefix, all hit at once. */
export async function ddlRaceRound<C>(c: DdlRaceCase<C>, connections: C[]): Promise<DdlRaceRound> {
  const prefix = unique()
  const stores = connections.map(connection => c.store(connection, prefix))
  try {
    const settled = await Promise.allSettled(stores.map(store => store.hit('k', 60_000, 1000)))
    const failures: string[] = []
    const counts: number[] = []
    let recovered = 0
    for (const [i, result] of settled.entries()) {
      if (result.status === 'fulfilled') {
        counts.push(result.value.count)
        continue
      }
      failures.push(describeError(result.reason))
      // Is a failed setup kept, or tried again by the next call?
      try {
        counts.push((await stores[i].hit('k', 60_000, 1000)).count)
        recovered++
      } catch { /* still failing */ }
    }
    return { prefix, failures, recovered, counts: counts.sort((a, b) => a - b) }
  } finally {
    for (const store of stores) await store.shutdown?.()
  }
}

export function describeDdlRace<C>(t: TestApi, c: DdlRaceCase<C>): void {
  const { describe, it, expect, beforeAll, afterAll } = t
  const n = c.stores ?? 8
  const rounds = c.rounds ?? 12

  describe(`${c.name}: tables created by several stores at once`, () => {
    let connections: C[] = []
    let setupError: Error | undefined
    const prefixes: string[] = []

    beforeAll(async () => {
      try {
        for (let i = 0; i < n; i++) connections.push(await c.connect())
      } catch (err) {
        setupError = err as Error
        for (const connection of connections) await Promise.resolve(c.close(connection)).catch(() => {})
        connections = []
      }
    }, 30_000)

    afterAll(async () => {
      if (connections.length > 0) await c.drop(connections[0], prefixes).catch(() => {})
      for (const connection of connections) await Promise.resolve(c.close(connection)).catch(() => {})
    }, 60_000)

    // The test below returns early when the database is not there. In CI it is there (a
    // service container of each job that runs this file), so there it must answer.
    it('the database is reachable in CI', () => {
      if (!process.env.CI) return
      expect(setupError?.message ?? null).toBe(null)
      expect(connections.length).toBe(n)
    })

    it(`the first call of each of ${n} stores succeeds, with a fresh prefix, ${rounds} times`, async () => {
      if (connections.length === 0) return
      const failed: string[] = []
      for (let round = 0; round < rounds; round++) {
        const result = await ddlRaceRound(c, connections)
        prefixes.push(result.prefix)
        if (result.failures.length > 0) {
          failed.push(`round ${round}: ${result.failures.length} of ${n} first calls failed (${result.recovered} of them succeeded when called again): ${[...new Set(result.failures)].join(' | ')}`)
        }
        // every hit was counted, in the one table
        if (result.failures.length === 0) expect(result.counts).toEqual(Array.from({ length: n }, (_, i) => i + 1))
      }
      expect(failed).toEqual([])
    }, 180_000)
  })
}

/** The schema setup's own decisions, without a database. */
export function describeCreatingTables(t: TestApi): void {
  const { describe, it, expect } = t
  const duplicateType = (extra: object = {}) => Object.assign(new Error('duplicate key value violates unique constraint "pg_type_typname_nsp_index"'), extra)

  describe('Postgres table creation that lost a race', () => {
    it('is recognised as each driver reports it', () => {
      // node-postgres: SQLSTATE in `code`, the index in `constraint`
      expect(isConcurrentCreateError(duplicateType({ code: '23505', constraint: 'pg_type_typname_nsp_index' }))).toBe(true)
      expect(isConcurrentCreateError(Object.assign(new Error('duplicate key value violates unique constraint "pg_class_relname_nsp_index"'), { code: '23505' }))).toBe(true)
      expect(isConcurrentCreateError(Object.assign(new Error('relation "hl_hits" already exists'), { code: '42P07' }))).toBe(true)
      expect(isConcurrentCreateError(Object.assign(new Error('type "hl_hits" already exists'), { code: '42710' }))).toBe(true)
      // Bun's client: SQLSTATE in `errno`
      expect(isConcurrentCreateError(duplicateType({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '23505' }))).toBe(true)
      // an ORM's error around the driver's
      expect(isConcurrentCreateError(new Error('Failed query', { cause: duplicateType({ code: '23505' }) }))).toBe(true)
      expect(isConcurrentCreateError(Object.assign(new Error('Raw query failed'), { code: 'P2010', meta: { code: '23505', message: 'duplicate key value violates unique constraint "pg_type_typname_nsp_index"' }, cause: duplicateType({ code: '23505' }) }))).toBe(true)
    })

    it('is not confused with any other error', () => {
      // a unique violation in a table of the application
      expect(isConcurrentCreateError(Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), { code: '23505', constraint: 'users_email_key' }))).toBe(false)
      expect(isConcurrentCreateError(Object.assign(new Error('role "app" already exists'), { code: '42710' }))).toBe(false)
      expect(isConcurrentCreateError(Object.assign(new Error('permission denied for schema public'), { code: '42501' }))).toBe(false)
      expect(isConcurrentCreateError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }))).toBe(false)
      expect(isConcurrentCreateError(Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: '25P02' }))).toBe(false)
      expect(isConcurrentCreateError(new Error('pg_type_typname_nsp_index'))).toBe(false)
      for (const notAnError of [undefined, null, 'x', 23505]) expect(isConcurrentCreateError(notAnError)).toBe(false)
    })

    it('is run again until the tables are there', async () => {
      let runs = 0
      await creatingTables(async () => { if (++runs < 4) throw duplicateType({ code: '23505' }) })
      expect(runs).toBe(4)
    })

    it('any other error is thrown at once, as it is', async () => {
      let runs = 0
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
      const thrown = await creatingTables(async () => { runs++; throw refused }).catch((err: unknown) => err)
      expect(thrown).toBe(refused)
      expect(runs).toBe(1)
    })

    it(`gives up after ${CREATE_TABLES_ATTEMPTS} runs, with the database's error`, async () => {
      let runs = 0
      const lost = duplicateType({ code: '23505' })
      const thrown = await creatingTables(async () => { runs++; throw lost }).catch((err: unknown) => err)
      expect(thrown).toBe(lost)
      expect(runs).toBe(CREATE_TABLES_ATTEMPTS)
    })
  })
}
