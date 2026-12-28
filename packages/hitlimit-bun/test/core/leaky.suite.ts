// Shared tests for `algorithm: 'leaky-bucket'`, run through the core (resolveConfig + checkLimit)
// on the memory store. The test framework is passed in so the Node (vitest) and Bun (bun:test)
// packages run this exact file.
import type { HitLimitOptions, HitLimitResult, HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'
import { signalHook, waiting, wasDropped } from '../../src/core/queue.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { QueueTestApi } from './queue.suite.js'

const START = Date.UTC(2026, 0, 1, 0, 0, 0)

type Req = { cost?: number; signal?: AbortSignal }

export function describeLeakyBucket(t: QueueTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t

  const make = (options: HitLimitOptions<Req>, store: HitLimitStore = memoryStore()) =>
    resolveConfig<Req>({ algorithm: 'leaky-bucket', key: () => 'k', ...options }, store, () => 'k')
  const configError = (fn: () => unknown, text: string) => {
    expect(fn).toThrow(ConfigError)
    expect(fn).toThrow(text)
  }

  describe('start-up', () => {
    it('is an algorithm, with burst, tiers and limits', () => {
      make({})
      make({ limit: 10, burst: 20 })
      make({ tiers: { free: { limit: 5 } }, tier: () => 'free' })
      make({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] })
    })

    it('an unknown algorithm is told about it', () => {
      configError(() => make({ algorithm: 'leaky' as any }), 'leaky-bucket')
    })

    it('errors name the algorithm that was chosen', () => {
      configError(() => make({ limit: 0 }), "algorithm: 'leaky-bucket' needs limit to be a whole number of at least 1")
      configError(() => make({ tiers: { free: { limit: 0 } } }), "tiers.free.limit must be a whole number of at least 1 with algorithm: 'leaky-bucket'")
      configError(() => make({}, { hit: () => ({ count: 1, resetAt: 0 }), reset() {} }), "algorithm: 'leaky-bucket' needs a store that supports token buckets")
      configError(() => make({ algorithm: 'token-bucket', limit: 0 }), "algorithm: 'token-bucket' needs limit")
    })

    it('with queue, giving requests back would break the spacing: a ConfigError', () => {
      configError(() => make({ queue: true, skipSuccessfulRequests: true }), "skipSuccessfulRequests cannot be used with algorithm: 'leaky-bucket' and queue")
      configError(() => make({ queue: true, skipFailedRequests: true }), "skipFailedRequests cannot be used with algorithm: 'leaky-bucket' and queue")
      make({ skipFailedRequests: true })
    })
  })

  describe('without queue', () => {
    beforeEach(() => t.fakeTimers(START))
    afterEach(() => t.realTimers())

    it('decides exactly like the token bucket', async () => {
      const variants: HitLimitOptions<Req>[] = [
        { limit: 10, window: '1s' },
        { limit: 10, window: '1s', burst: 3 },
        { limit: 7, window: 900, cost: (req) => req.cost ?? 1 },
        { limits: [{ limit: 3, window: '1s' }, { limit: 12, window: '10s' }] }
      ]
      let denied = 0
      let seed = 7
      const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
      for (const options of variants) {
        const leaky = make(options)
        const token = make({ ...options, algorithm: 'token-bucket' })
        for (let i = 0; i < 150; i++) {
          const req = { cost: Math.floor(random() * 4) }
          const [a, b] = [await checkLimit(leaky, req), await checkLimit(token, req)]
          expect(a).toEqual(b)
          if (!a.allowed) denied++
          await t.advance(Math.floor(random() * 120))
        }
      }
      expect(denied).toBeGreaterThan(50)
    })
  })

  describe('with queue: one request per drain interval', () => {
    beforeEach(() => t.fakeTimers(START))
    afterEach(() => t.realTimers())

    const start = (config: ReturnType<typeof make>, req: Req = {}) => {
      const entry: { at?: number; result?: HitLimitResult } = {}
      checkLimit(config, req, signalHook(req.signal)).then(result => {
        entry.result = result
        entry.at = Date.now() - START
      })
      return entry
    }
    const settle = () => t.advance(0)
    // Waits land on whole ms and may come one ms late (float rounding), never early
    const expectTimes = (entries: Array<{ at?: number; result?: HitLimitResult }>, times: number[]) => {
      entries.forEach((entry, i) => {
        expect(entry.result?.allowed).toBe(true)
        expect(entry.at).toBeGreaterThanOrEqual(times[i])
        expect(entry.at).toBeLessThanOrEqual(times[i] + 2)
      })
    }

    it('requests that arrive together leave evenly spaced, where the token bucket lets them all go', async () => {
      const token = make({ algorithm: 'token-bucket', limit: 10, window: '1s', queue: true })
      const together = Array.from({ length: 10 }, () => start(token))
      await settle()
      expectTimes(together, Array(10).fill(0))

      const leaky = make({ limit: 10, window: '1s', queue: true })
      const timers = t.timerCount() // the stores' own
      const spaced = Array.from({ length: 10 }, () => start(leaky))
      await settle()
      expect(spaced.filter(e => e.at !== undefined).length).toBe(1)
      await t.advance(1000)
      expectTimes(spaced, spaced.map((_, i) => i * 100))
      expect(t.timerCount()).toBe(timers)
    })

    it('goes on at the same pace when the bucket is full, in arrival order', async () => {
      const config = make({ limit: 10, window: '1s', burst: 3, queue: true })
      const all = Array.from({ length: 9 }, () => start(config))
      await t.advance(1000)
      expectTimes(all, all.map((_, i) => i * 100))
      expect(waiting(config)).toBe(0)
    })

    it('requests slower than the drain are not delayed, and a late one only by what is left', async () => {
      const config = make({ limit: 10, window: '1s', queue: true })
      const first = start(config)
      await t.advance(150)
      const second = start(config)
      await t.advance(40)
      const third = start(config)
      await t.advance(100)
      expectTimes([first, second, third], [0, 150, 250])
    })

    it('a request that costs more keeps the next one waiting longer', async () => {
      const config = make({ limit: 10, window: '1s', queue: true, cost: (req) => req.cost ?? 1 })
      const all = [start(config, { cost: 3 }), start(config, { cost: 2 }), start(config)]
      await t.advance(600)
      expectTimes(all, [0, 300, 500])
    })

    it('limiters that share a store share the pace', async () => {
      const store = memoryStore()
      const options = { limit: 10, window: '1s', queue: true }
      const [a, b] = [make(options, store), make(options, store)]
      const all = [start(a), start(b), start(a), start(b)]
      await t.advance(400)
      expectTimes(all, [0, 100, 200, 300])
    })

    it('a request that would wait longer than maxWait is refused at once and takes no place', async () => {
      const config = make({ limit: 10, window: '1s', queue: { maxWait: 250 } })
      const all = Array.from({ length: 6 }, () => start(config))
      await settle()
      for (const refused of all.slice(3)) {
        expect(refused.at).toBe(0)
        expect(refused.result!.allowed).toBe(false)
        expect(refused.result!.status).toBe(429)
        expect(refused.result!.info.remaining).toBe(0)
        expect(refused.result!.headers['Retry-After']).toBe('1')
      }
      await t.advance(100)
      const next = start(config)
      await t.advance(300)
      expectTimes([...all.slice(0, 3), next], [0, 100, 200, 300])
    })

    it('a full bucket: refused at once when room and the pause after it do not fit in maxWait', async () => {
      const config = make({ limit: 10, window: '1s', burst: 3, queue: { maxWait: 350 } })
      const all = Array.from({ length: 6 }, () => start(config))
      await settle()
      expect(all[3].at).toBeUndefined()
      expect(all[4].result!.allowed).toBe(false)
      expect(all[5].result!.allowed).toBe(false)
      await t.advance(400)
      expectTimes(all.slice(0, 4), [0, 100, 200, 300])
    })

    it('maxQueue counts the requests that are held back, in the bucket or before it', async () => {
      const config = make({ limit: 10, window: '1s', burst: 3, queue: { maxQueue: 4 } })
      const all = Array.from({ length: 7 }, () => start(config))
      await settle()
      expect(all[5].result!.allowed).toBe(false)
      expect(all[6].result!.allowed).toBe(false)
      expect(waiting(config, 'k')).toBe(4)
      await t.advance(500)
      expectTimes(all.slice(0, 5), [0, 100, 200, 300, 400])
      expect(waiting(config)).toBe(0)
    })

    it('a client that leaves is dropped at once; its place passes unused', async () => {
      const config = make({ limit: 10, window: '1s', queue: true })
      const timers = t.timerCount()
      const gone = new AbortController()
      const all = [start(config), start(config, { signal: gone.signal }), start(config)]
      await t.advance(50)
      gone.abort()
      await settle()
      expect(all[1].at).toBe(50)
      expect(all[1].result!.allowed).toBe(false)
      expect(wasDropped(all[1].result!)).toBe(true)
      await t.advance(250)
      expectTimes([all[0], all[2]], [0, 200])
      expect(waiting(config)).toBe(0)
      expect(t.timerCount()).toBe(timers)
    })

    it('limits: the slowest rule sets the pace', async () => {
      const config = make({ limits: [{ limit: 10, window: '1s' }, { limit: 10, window: '2s' }], queue: true })
      const all = Array.from({ length: 4 }, () => start(config))
      await t.advance(800)
      expectTimes(all, [0, 200, 400, 600])
    })

    it('limits: a small full bucket next to a large one still queues', async () => {
      const config = make({ limits: [{ limit: 2, window: 200 }, { limit: 1000, window: '10s' }], queue: { maxWait: '2s' } })
      const all = Array.from({ length: 5 }, () => start(config))
      await t.advance(600)
      expectTimes(all, [0, 100, 200, 300, 400])
    })

    it('consume(key) keeps the pace too', async () => {
      const config = make({ limit: 10, window: '1s', queue: true })
      const first = start(config)
      await settle()
      let at: number | undefined
      limiterControls(config).consume('k').then(() => { at = Date.now() - START })
      await t.advance(50)
      expect(first.at).toBe(0)
      expect(at).toBeUndefined()
      await t.advance(60)
      expect(at).toBeGreaterThanOrEqual(100)
    })
  })

  describe('with queue, on real timers', () => {
    it('20 requests at once leave 20 ms apart', async () => {
      const config = make({ limit: 50, window: '1s', queue: true })
      const begin = performance.now()
      const times = await Promise.all(Array.from({ length: 20 }, () => checkLimit(config, {}).then(() => performance.now() - begin)))
      // Never early (timers and Date round to the ms), and the last one on schedule
      times.forEach((at, i) => expect(at).toBeGreaterThanOrEqual(i * 20 - 3))
      expect(times[19]).toBeLessThan(19 * 20 + 250)
    })
  })
}
