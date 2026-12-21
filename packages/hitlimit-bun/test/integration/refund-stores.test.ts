// Smoke test on real stores: refunds (skipFailedRequests), get/reset and consume for every
// strategy on Redis and Postgres (docker-compose services, `pnpm docker:up`).
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { SQL } from 'bun'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config'
import { checkLimit } from '../../src/core/limiter'
import { settleResult } from '../../src/core/refund'
import { limiterControls } from '../../src/core/controls'
import { redisStore } from '../../src/stores/redis'
import { postgresStore } from '../../src/stores/postgres'

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379'
const POSTGRES_URL = process.env.POSTGRES_URL || 'postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test'
const run = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

const strategies: Array<[string, HitLimitOptions<unknown>]> = [
  ['fixed window', { limit: 2, window: '1m' }],
  ['cost', { limit: 4, window: '1m', cost: 2 }],
  ['sliding window', { limit: 2, window: '1m', algorithm: 'sliding-window' }],
  ['token bucket', { limit: 2, window: '1h', algorithm: 'token-bucket' }],
  ['limits', { limits: [{ limit: 2, window: '1m' }, { limit: 10, window: '1h' }] }]
]

const timeout = () => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))

function suite(name: string, connect: () => Promise<{ store: HitLimitStore; close: () => Promise<void> }>) {
  describe(`refunds and get/reset on ${name}`, () => {
    let store: HitLimitStore | null = null
    let close: (() => Promise<void>) | undefined

    beforeAll(async () => {
      try {
        const connected = await connect()
        store = connected.store
        close = connected.close
      } catch {
        store = null
      }
    }, 10_000)
    afterAll(async () => { await close?.() })

    for (const [label, options] of strategies) {
      it(label, async () => {
        if (!store) { console.warn(`${name} not available, skipping`); return }
        const key = `refund-${label.replace(/ /g, '-')}-${run}`
        const config = resolveConfig<unknown>({ ...options, key: () => key, skipFailedRequests: true }, store, () => key)
        const controls = limiterControls(config)
        const allowed: boolean[] = []
        for (const status of [500, 500, 500, 200, 200, 200]) {
          const result = await checkLimit(config, {})
          allowed.push(result.allowed)
          await settleResult(config, result, status)
        }
        expect(allowed).toEqual([true, true, true, true, true, false])
        const info = await controls.get(key)
        expect(info).not.toBeNull()
        expect(info!.remaining).toBe(0)
        await controls.reset(key)
        expect(await controls.get(key)).toBeNull()
        expect((await checkLimit(config, {})).allowed).toBe(true)
        await controls.reset(key)
      })

      it(`consume: ${label}`, async () => {
        if (!store) { console.warn(`${name} not available, skipping`); return }
        const key = `consume-${label.replace(/ /g, '-')}-${run}`
        const config = resolveConfig<unknown>({ ...options, key: () => key }, store, () => key)
        const controls = limiterControls(config)
        const cost = typeof options.cost === 'number' ? options.cost : 1
        // A request and consume share one count: limit 2 (cost 2 on a limit of 4)
        expect((await checkLimit(config, {})).allowed).toBe(true)
        const second = await controls.consume(key)
        expect(second.allowed).toBe(true)
        expect(second.info!.remaining).toBe(0)
        expect((await controls.consume(key)).allowed).toBe(false)
        expect((await checkLimit(config, {})).allowed).toBe(false)
        expect((await controls.get(key))!.remaining).toBe(0)
        await controls.reset(key)
        expect((await controls.consume(key, { cost: cost * 2 })).info!.remaining).toBe(0)
        await controls.reset(key)
      })
    }
  })
}

suite('Redis', async () => {
  const store = redisStore({ url: REDIS_URL, keyPrefix: `hitlimit:refund-bun:${run}:` })
  await Promise.race([store.peek!('probe'), timeout()])
  return { store, close: async () => { await store.shutdown?.() } }
})

suite('Postgres', async () => {
  const sql = new SQL(POSTGRES_URL)
  await Promise.race([sql`SELECT 1`, timeout()])
  const prefix = `hitlimit_refund_bun_${run}`
  const store = postgresStore({ client: sql, tablePrefix: prefix })
  return {
    store,
    close: async () => {
      await store.shutdown?.()
      for (const table of ['hits', 'bans', 'violations', 'buckets']) {
        await sql.unsafe(`DROP TABLE IF EXISTS ${prefix}_${table}`).catch(() => undefined)
      }
      await sql.close()
    }
  }
})
