// Smoke test on real stores: refunds (skipFailedRequests), get/reset and consume for every
// strategy on Redis and Postgres (docker-compose services, `pnpm docker:up`).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { settleResult } from '../../src/core/refund.js'
import { limiterControls } from '../../src/core/controls.js'
import { redisStore } from '../../src/stores/redis.js'
import { postgresStore } from '../../src/stores/postgres.js'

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

function suite(name: string, connect: () => Promise<{ store: HitLimitStore; close: () => Promise<void> } | null>) {
  describe(`refunds and get/reset on ${name}`, () => {
    let store: HitLimitStore | null = null
    let close: (() => Promise<void>) | undefined

    beforeAll(async () => {
      const connected = await connect().catch(() => null)
      if (connected) { store = connected.store; close = connected.close }
    }, 10_000)
    afterAll(async () => { await close?.() })

    for (const [label, options] of strategies) {
      it(label, async (ctx) => {
        if (!store) { ctx.skip(); return }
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

      it(`consume: ${label}`, async (ctx) => {
        if (!store) { ctx.skip(); return }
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
  const store = redisStore({ url: REDIS_URL, keyPrefix: `hitlimit:refund:${run}:` })
  await Promise.race([store.peek!('probe'), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))])
  return { store, close: async () => { await store.shutdown?.() } }
})

suite('Postgres', async () => {
  const pg = await import('pg')
  const pool = new pg.default.Pool({ connectionString: POSTGRES_URL })
  await Promise.race([pool.query('SELECT 1'), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))])
  const store = postgresStore({ pool, tablePrefix: `hitlimit_refund_${run}` })
  return {
    store,
    close: async () => {
      await store.shutdown?.()
      for (const table of ['hits', 'bans', 'violations', 'buckets']) {
        await pool.query(`DROP TABLE IF EXISTS hitlimit_refund_${run}_${table}`).catch(() => undefined)
      }
      await pool.end()
    }
  }
})
