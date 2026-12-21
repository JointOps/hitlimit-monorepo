// Real-time smoke tests: sliding window, token bucket, limits and cost through the core
// on each store. The test framework is passed in so the Node (vitest) and Bun (bun:test)
// packages run this exact file.
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'

export interface AlgorithmsTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void, timeout?: number) => void
  expect: any
  beforeAll: (fn: () => Promise<void> | void, timeout?: number) => void
  afterAll: (fn: () => Promise<void> | void, timeout?: number) => void
}

export interface AlgorithmsCase {
  name: string
  /** Connect to the service. Throw (or time out) when it is not available: the tests then return early. */
  setup?: () => Promise<void> | void
  teardown?: () => Promise<void> | void
  create: () => HitLimitStore
  destroy?: (store: HitLimitStore) => Promise<void> | void
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
let seq = 0
const freshKey = () => `alg-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

// Wait until just after a multiple of `windowMs`, so a few quick requests land in one window
async function windowStart(windowMs: number): Promise<void> {
  await sleep(windowMs - (Date.now() % windowMs) + 5)
}

export function describeAlgorithms(t: AlgorithmsTestApi, c: AlgorithmsCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(`${c.name}: sliding window, token bucket, limits (real time)`, () => {
    let available = false
    let store: HitLimitStore

    beforeAll(async () => {
      try {
        await withTimeout(c.setup?.(), 3000)
        store = c.create()
        await withTimeout(store.hit(freshKey(), 1000, 1), 3000)
        available = true
      } catch {
        available = false
      }
    }, 10_000)

    afterAll(async () => {
      if (store) {
        try { await store.shutdown?.() } catch { /* unreachable service */ }
        if (available) await c.destroy?.(store)
      }
      await c.teardown?.()
    }, 10_000)

    const limiter = (options: HitLimitOptions<{ cost?: number }>) => {
      const key = freshKey()
      const config = resolveConfig<{ cost?: number }>({ ...options, key: () => key }, store, () => key)
      return (req: { cost?: number } = {}) => checkLimit(config, req)
    }

    it('sliding window: blocks at the limit and lets the next request in when Retry-After says', async () => {
      if (!available) return
      await windowStart(2000)
      const check = limiter({ limit: 3, window: 2000, algorithm: 'sliding-window' })
      for (let i = 0; i < 3; i++) expect((await check()).allowed).toBe(true)
      const blocked = await check()
      expect(blocked.allowed).toBe(false)
      expect(blocked.info.resetIn).toBeGreaterThanOrEqual(1)
      // blocked again: the block did not count, so the reset did not move (it is whole seconds from now)
      const again = await check()
      expect(again.allowed).toBe(false)
      expect(Math.abs(again.info.resetAt - blocked.info.resetAt)).toBeLessThan(1000)
      await sleep(blocked.info.resetAt - Date.now() + 50)
      expect((await check()).allowed).toBe(true)
    }, 15_000)

    it('sliding window with cost: a request that does not fit counts nothing', async () => {
      if (!available) return
      await windowStart(2000)
      const check = limiter({ limit: 3, window: 2000, algorithm: 'sliding-window', cost: (req) => req.cost ?? 1 })
      expect((await check({ cost: 2 })).allowed).toBe(true)
      expect((await check({ cost: 2 })).allowed).toBe(false)
      expect((await check({ cost: 1 })).allowed).toBe(true)
      expect((await check({ cost: 1 })).allowed).toBe(false)
    }, 10_000)

    it('token bucket: capacity at once, then refills continuously', async () => {
      if (!available) return
      // One token a second: slow round trips on a loaded machine must not refill one mid-test.
      const check = limiter({ limit: 3, window: 3000, algorithm: 'token-bucket' })
      for (let i = 0; i < 3; i++) expect((await check()).allowed).toBe(true)
      const blocked = await check()
      expect(blocked.allowed).toBe(false)
      expect(blocked.headers['Retry-After']).toBe('1')
      await sleep(1050)
      expect((await check()).allowed).toBe(true)
      expect((await check()).allowed).toBe(false)
    }, 10_000)

    it('limits: each rule blocks, and a blocked request counts against none', async () => {
      if (!available) return
      await windowStart(1000)
      const check = limiter({ limits: [{ limit: 2, window: 1000 }, { limit: 3, window: 60_000, name: 'minute' }] })
      expect((await check()).allowed).toBe(true)
      expect((await check()).allowed).toBe(true)
      const perSecond = await check()
      expect(perSecond.allowed).toBe(false)
      expect(perSecond.info.policy).toBe('1000ms')
      await sleep(1100)
      expect((await check()).allowed).toBe(true)
      const perMinute = await check()
      expect(perMinute.allowed).toBe(false)
      expect(perMinute.info.policy).toBe('minute')
    }, 10_000)
  })
}
