// Shared tests for exact ban expiry (banExpiresAt) and the native sliding window
// (hitSliding), through the core on the memory store with a fake clock. The test framework
// is passed in so the Node (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitOptions, HitLimitResult, HitLimitStore } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit, checkLimitFast } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'
import { settleResult } from '../../src/core/refund.js'
import { resetKey, simpleCounter } from '../../src/core/strategy.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { FeaturesTestApi } from './features.suite.js'

type Req = { cost?: number }

const START = Date.UTC(2026, 0, 1, 0, 0, 0)

/** The memory store without hitSliding: the core falls back to its generic sliding window. */
function withoutHitSliding(store: HitLimitStore): HitLimitStore {
  const s = store as Required<HitLimitStore>
  return {
    isSync: true,
    supportsCost: true,
    hit: (key, windowMs, limit, cost) => s.hit(key, windowMs, limit, cost),
    peek: (key) => s.peek(key),
    reset: (key) => s.reset(key),
    isBanned: (key) => s.isBanned(key),
    ban: (key, d) => s.ban(key, d),
    recordViolation: (key, w) => s.recordViolation(key, w),
    shutdown: () => s.shutdown()
  }
}

/** A custom store with bans, without hitWithBan; `exact` adds banExpiresAt. */
function customBanStore(exact: boolean): HitLimitStore {
  const inner = memoryStore() as Required<HitLimitStore>
  const store: HitLimitStore = {
    isSync: true,
    supportsCost: true,
    hit: (key, windowMs, limit, cost) => inner.hit(key, windowMs, limit, cost),
    peek: (key) => inner.peek(key),
    reset: (key) => inner.reset(key),
    isBanned: (key) => inner.isBanned(key),
    ban: (key, d) => inner.ban(key, d),
    recordViolation: (key, w) => inner.recordViolation(key, w)
  }
  if (exact) store.banExpiresAt = (key) => inner.banExpiresAt(key)
  return store
}

// Deterministic pseudo-random numbers (mulberry32), so a failure can be replayed
function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let x = a
    x = Math.imul(x ^ (x >>> 15), x | 1)
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

export function describeNative(t: FeaturesTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t
  let now = START
  const at = (ms: number) => { now = START + ms; t.setNow(now) }
  const advance = (ms: number) => { now += ms; t.setNow(now) }

  beforeEach(() => at(0))
  afterEach(() => t.realTime())

  const make = (options: HitLimitOptions<Req>, store: HitLimitStore = memoryStore()) => {
    const config = resolveConfig<Req>({ key: () => 'k', ...options }, store, () => 'k')
    return { config, store, check: (req: Req = {}) => checkLimit(config, req) }
  }
  const view = (r: HitLimitResult) => ({ allowed: r.allowed, info: { ...r.info }, headers: { ...r.headers } })

  describe('exact ban expiry: Retry-After while banned is the time left', () => {
    const variants: Array<[string, HitLimitOptions<Req>]> = [
      ['cost: 2', { limit: 2, window: '1m', cost: 2 }],
      ['limits', { limits: [{ limit: 1, window: '1m' }, { limit: 5, window: '1h' }] }],
      ["algorithm: 'sliding-window'", { limit: 1, window: '1m', algorithm: 'sliding-window' }],
      ["algorithm: 'token-bucket'", { limit: 1, window: '1m', algorithm: 'token-bucket' }],
      ['the default fixed window', { limit: 1, window: '1m' }]
    ]
    for (const [name, options] of variants) {
      it(name, async () => {
        const { check, config } = make({ ...options, ban: { threshold: 1, duration: '60s' } })
        expect((await check()).allowed).toBe(true)
        const banning = await check()
        expect(banning.allowed).toBe(false)
        expect(banning.info.banned).toBe(true)
        expect(banning.info.banExpiresAt).toBe(START + 60_000)
        expect(banning.headers['Retry-After']).toBe('60')

        advance(20_000)
        const banned = await check()
        expect(banned.allowed).toBe(false)
        expect(banned.info.banned).toBe(true)
        expect(banned.info.banExpiresAt).toBe(START + 60_000)
        expect(banned.info.resetAt).toBe(START + 60_000)
        expect(banned.info.resetIn).toBe(40)
        expect(banned.headers['Retry-After']).toBe('40')

        const fast = await checkLimitFast(config, {})
        expect(fast.allowed).toBe(false)
        expect(fast.resetIn).toBe(40)

        const info = await limiterControls(config).get('k')
        expect(info!.banned).toBe(true)
        expect(info!.banExpiresAt).toBe(START + 60_000)
        expect(info!.resetIn).toBe(40)

        // The ban is over (past the sliding window's memory of the first minute too)
        advance(100_000)
        const after = await check()
        expect(after.allowed).toBe(true)
        expect(after.info.banned).toBeUndefined()
      })
    }

    it('a custom store with banExpiresAt (and no hitWithBan) gets the time left', async () => {
      for (const options of [{ limit: 1 }, { limit: 2, cost: 2 }] as HitLimitOptions<Req>[]) {
        at(0)
        const { check, config } = make({ window: '1m', ...options, ban: { threshold: 1, duration: '60s' } }, customBanStore(true))
        await check()
        await check()
        advance(20_000)
        const banned = await check()
        expect(banned.headers['Retry-After']).toBe('40')
        expect(banned.info.banExpiresAt).toBe(START + 60_000)
        expect((await checkLimitFast(config, {})).resetIn).toBe(40)
        expect((await limiterControls(config).get('k'))!.banExpiresAt).toBe(START + 60_000)
      }
    })

    it('a custom store with only isBanned keeps reporting the full ban duration (the latest it can end)', async () => {
      const { check, config } = make({ limit: 1, window: '1m', ban: { threshold: 1, duration: '60s' } }, customBanStore(false))
      await check()
      await check()
      advance(20_000)
      const banned = await check()
      expect(banned.headers['Retry-After']).toBe('60')
      expect(banned.info.banExpiresAt).toBe(START + 80_000)
      expect((await limiterControls(config).get('k'))!.banExpiresAt).toBe(START + 80_000)
    })

    it('banExpiresAt replaces isBanned: one store call, not two', async () => {
      const store = memoryStore() as Required<HitLimitStore>
      const calls: string[] = []
      for (const name of ['isBanned', 'banExpiresAt'] as const) {
        const original = store[name].bind(store) as (key: string) => unknown
        ;(store as any)[name] = (key: string) => { calls.push(name); return original(key) }
      }
      const { check } = make({ limit: 2, window: '1m', cost: 2, ban: { threshold: 1, duration: '60s' } }, store)
      await check()
      calls.length = 0
      await check()
      expect(calls).toEqual(['banExpiresAt'])
    })
  })

  describe('native sliding window matches the generic one', () => {
    type Mode = 'checkLimit' | 'simple' | 'limits' | 'refunds'
    const modes: Mode[] = ['checkLimit', 'simple', 'limits', 'refunds']

    for (const mode of modes) {
      it(`random schedules (${mode})`, async () => {
        for (let seed = 1; seed <= 60; seed++) {
          const rand = random(seed * 7919 + mode.length)
          const windowMs = [1000, 7000, 60_000][Math.floor(rand() * 3)]
          const limit = 1 + Math.floor(rand() * 12)
          const options: HitLimitOptions<Req> = mode === 'simple'
            ? { limit, window: windowMs, algorithm: 'sliding-window' }
            : mode === 'limits'
              ? { limits: [{ limit, window: windowMs }, { limit: limit * 3, window: windowMs * 4 }], algorithm: 'sliding-window', cost: (req) => req.cost! }
              : { limit, window: windowMs, algorithm: 'sliding-window', cost: (req) => req.cost!, ...(mode === 'refunds' ? { skipFailedRequests: true } : {}) }
          at(Math.floor(rand() * windowMs * 3))
          const native = make(options)
          const generic = make(options, withoutHitSliding(memoryStore()))
          expect(typeof native.store.hitSliding).toBe('function')
          expect(generic.store.hitSliding).toBeUndefined()
          const nativeSimple = simpleCounter(native.config)
          const genericSimple = simpleCounter(generic.config)
          for (let step = 0; step < 80; step++) {
            const r = rand()
            advance(r < 0.3 ? 0 : Math.floor(rand() * windowMs * (r < 0.9 ? 0.3 : 2.5)))
            const cost = rand() < 0.15 ? 0 : 1 + Math.floor(rand() * Math.min(4, limit + 1))
            const context = `seed ${seed} step ${step} (${mode}, limit ${limit}, window ${windowMs}, cost ${cost}, t+${now - START})`
            if (mode === 'simple') {
              const a = { ...await nativeSimple!.hit('k', windowMs, limit) }
              const b = { ...await genericSimple!.hit('k', windowMs, limit) }
              expect({ context, count: a.count, resetAt: a.resetAt }).toEqual({ context, count: b.count, resetAt: b.resetAt })
              continue
            }
            const a = await native.check({ cost })
            const b = await generic.check({ cost })
            expect({ context, ...view(a) }).toEqual({ context, ...view(b) })
            if (mode === 'refunds' && a.allowed && rand() < 0.4) {
              // Refund now or after time has moved on (possibly into the next window)
              if (rand() < 0.5) advance(Math.floor(rand() * windowMs * 1.5))
              await settleResult(native.config, a, 500)
              await settleResult(generic.config, b, 500)
            }
            if (rand() < 0.01) {
              await resetKey(native.config, 'k')
              await resetKey(generic.config, 'k')
            }
          }
          // The generic version keeps an emptied window's key (count 0), where the native one
          // has nothing stored: both mean a client with nothing counted
          const empty = (info: Awaited<ReturnType<ReturnType<typeof limiterControls>['get']>>) =>
            info !== null && info.remaining === info.limit && !info.banned ? null : info
          const infoA = await limiterControls(native.config).get('k')
          const infoB = await limiterControls(generic.config).get('k')
          expect({ seed, info: empty(infoA) }).toEqual({ seed, info: empty(infoB) })
        }
      })
    }
  })

  describe('native sliding window', () => {
    it('one store call per request, allowed or blocked', async () => {
      const store = memoryStore() as Required<HitLimitStore>
      const calls: string[] = []
      for (const name of ['hit', 'peek', 'hitSliding'] as const) {
        const original = (store[name] as (...args: unknown[]) => unknown).bind(store)
        ;(store as any)[name] = (...args: unknown[]) => { calls.push(name); return original(...args) }
      }
      const { check } = make({ limit: 2, window: '1m', algorithm: 'sliding-window' }, store)
      for (let i = 0; i < 4; i++) {
        calls.length = 0
        await check()
        expect(calls).toEqual(['hitSliding'])
      }
    })

    it('a refund after the window rolled over comes off the window that was counted', async () => {
      const { check, config } = make({ limit: 3, window: '1m', algorithm: 'sliding-window', skipFailedRequests: true })
      at(59_000)
      const results = [await check(), await check(), await check()]
      expect((await check()).allowed).toBe(false)
      at(61_000)
      // previous window: 3, weighted 59/60 -> 2.95; 2.95 + 1 fits (3), 2.95 + 2 does not
      expect((await check()).allowed).toBe(true)
      expect((await check()).allowed).toBe(false)
      await settleResult(config, results[0], 500)
      // previous window now 2 -> 1.97 + 2 = 3: fits
      expect((await check()).allowed).toBe(true)
      expect((await limiterControls(config).get('k'))!.remaining).toBe(0)
    })

    it('reset and get() see the native state', async () => {
      const { check, config } = make({ limit: 5, window: '1m', algorithm: 'sliding-window' })
      await check()
      await check()
      const controls = limiterControls(config)
      expect((await controls.get('k'))!.remaining).toBe(3)
      expect((await controls.get('k'))!.resetAt).toBe(START + 60_000)
      await controls.reset('k')
      expect(await controls.get('k')).toBeNull()
      expect((await check()).info.remaining).toBe(4)
    })
  })
}
