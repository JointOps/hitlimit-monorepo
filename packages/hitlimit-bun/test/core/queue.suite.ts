// Shared tests for the `queue` option (core/queue.ts), run through the core (resolveConfig +
// checkLimit) on the memory store with fake timers. The test framework is passed in so the
// Node (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitLogger, HitLimitOptions, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { simpleCounter } from '../../src/core/strategy.js'
import { limiterControls } from '../../src/core/controls.js'
import { settleResult } from '../../src/core/refund.js'
import { signalHook, waiting, wasDropped } from '../../src/core/queue.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface QueueTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
  beforeEach: (fn: () => void) => void
  afterEach: (fn: () => void) => void
  /** Fake timers and Date, starting at `now`. */
  fakeTimers: (now: number) => void
  /** Move fake time on by `ms`, running timers and the promise callbacks they start. */
  advance: (ms: number) => Promise<void>
  /** Timers currently pending. */
  timerCount: () => number
  realTimers: () => void
}

// A second boundary, so fixed windows of 1s start here
const START = Date.UTC(2026, 0, 1, 0, 0, 0)

type Req = { id?: number; signal?: AbortSignal }

export function describeQueue(t: QueueTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t

  let store: HitLimitStore
  let baseTimers = 0
  beforeEach(() => {
    t.fakeTimers(START)
    store = memoryStore()
    baseTimers = t.timerCount()
  })
  afterEach(() => t.realTimers())

  const make = (options: HitLimitOptions<Req>) =>
    resolveConfig<Req>({ key: () => 'k', ...options }, store, () => 'k')

  /** Starts a request; `done` says whether it has finished, `result` holds it then. */
  const start = (config: ReturnType<typeof make>, req: Req = {}) => {
    const entry: { done: boolean; result?: HitLimitResult; at?: number } = { done: false }
    const promise = checkLimit(config, req, signalHook(req.signal)).then(result => {
      entry.done = true
      entry.result = result
      entry.at = Date.now() - START
      return result
    })
    return Object.assign(entry, { promise })
  }
  const burst = async (config: ReturnType<typeof make>, n: number) => {
    const out: boolean[] = []
    for (let i = 0; i < n; i++) out.push((await checkLimit(config, {})).allowed)
    return out
  }
  const configError = (fn: () => unknown, text: string | RegExp) => {
    expect(fn).toThrow(ConfigError)
    expect(fn).toThrow(text)
  }
  const count = () => (store.peek!('k') as StoreResult | null)?.count ?? 0

  describe('start-up', () => {
    it('validates the option', () => {
      configError(() => make({ queue: 'yes' as any }), "queue must be true or { maxWait, maxQueue } (got 'yes')")
      configError(() => make({ queue: { maxWait: 'soon' } }), "queue.maxWait: 'soon' is not a window")
      configError(() => make({ queue: { maxWait: 0 } }), 'queue.maxWait: 0 is not a window')
      configError(() => make({ queue: { maxQueue: 0 } }), 'queue.maxQueue must be a whole number of at least 1')
      configError(() => make({ queue: { maxQueue: 1.5 } }), 'queue.maxQueue must be a whole number')
    })

    it('defaults: 5s and 100 per key', () => {
      expect(make({ queue: true }).queue).toEqual({ maxWaitMs: 5000, maxQueue: 100 })
      expect(make({ queue: { maxWait: '2s' } }).queue).toEqual({ maxWaitMs: 2000, maxQueue: 100 })
    })

    it('unset or false adds no per-request work: the simple path counts on the store itself', () => {
      for (const queue of [undefined, false] as const) {
        const config = make({ queue })
        expect(config.queue).toBeNull()
        expect(simpleCounter(config)).toBe(store)
      }
      expect(simpleCounter(make({ queue: true }))).toBeNull()
    })

    it('needs a store that can give back a blocked check', () => {
      const legacy: HitLimitStore = { hit: () => ({ count: 1, resetAt: Date.now() + 1000 }), reset() {} }
      expect(() => resolveConfig<Req>({ queue: true }, legacy, () => 'k')).toThrow(/^queue needs a store that supports the cost argument/)
    })
  })

  describe('waiting', () => {
    it('the 11th request in a 10/s window is delayed, not rejected, and goes through after the reset', async () => {
      const config = make({ limit: 10, window: '1s', queue: true })
      expect(await burst(config, 10)).toEqual(Array(10).fill(true))
      const eleventh = start(config)
      await t.advance(500)
      expect(eleventh.done).toBe(false)
      expect(waiting(config, 'k')).toBe(1)
      await t.advance(500)
      expect(eleventh.done).toBe(true)
      expect(eleventh.result!.allowed).toBe(true)
      expect(eleventh.at).toBe(1000)
      // Counted once, in the new window
      expect(count()).toBe(1)
      expect(waiting(config)).toBe(0)
      expect(t.timerCount()).toBe(baseTimers)
    })

    it('consume(key) waits in the same line as the requests', async () => {
      const config = make({ limit: 2, window: '1s', queue: true })
      expect(await burst(config, 2)).toEqual([true, true])
      let result: { allowed: boolean } | undefined
      limiterControls(config).consume('k').then(r => { result = r })
      await t.advance(500)
      expect(result).toBeUndefined()
      expect(waiting(config, 'k')).toBe(1)
      await t.advance(500)
      expect(result!.allowed).toBe(true)
      expect(count()).toBe(1)
    })

    it('token bucket: waits the time a token takes, not a whole second', async () => {
      const config = make({ limit: 10, window: '1s', algorithm: 'token-bucket', queue: true })
      await burst(config, 10)
      const next = start(config)
      await t.advance(99)
      expect(next.done).toBe(false)
      // The token is due at 100 ms exactly; a wait that lands on a whole ms comes back one ms
      // later, because float rounding may leave the bucket a hair short at that ms
      await t.advance(2)
      expect(next.done).toBe(true)
      expect(next.result!.allowed).toBe(true)
      expect(next.at).toBe(101)
    })

    it('sliding window: waits until the estimate drops below the limit', async () => {
      const config = make({ limit: 4, window: '1s', algorithm: 'sliding-window', queue: true })
      await burst(config, 4)
      const next = start(config)
      await t.advance(999)
      expect(next.done).toBe(false)
      await t.advance(300)
      expect(next.done).toBe(true)
      expect(next.result!.allowed).toBe(true)
      expect(next.at).toBeGreaterThan(1000)
      expect(next.at).toBeLessThanOrEqual(1300)
    })

    it('limits: waits for the rule that blocks', async () => {
      const config = make({ limits: [{ limit: 2, window: '1s' }, { limit: 3, window: '1m' }], queue: { maxWait: '1m' } })
      await burst(config, 2)
      const third = start(config)
      await t.advance(1000)
      expect(third.result?.allowed).toBe(true)
      const fourth = start(config) // the minute rule is full now
      await t.advance(1000)
      expect(fourth.done).toBe(false)
      await t.advance(58_000)
      expect(fourth.result?.allowed).toBe(true)
    })

    it('waiters are served in arrival order, and a newcomer does not overtake them', async () => {
      const config = make({ limit: 2, window: '1s', queue: true })
      await burst(config, 2)
      const order: number[] = []
      const waiters = [1, 2, 3, 4].map(id => start(config, { id }))
      waiters.forEach((w, i) => w.promise.then(() => order.push(i + 1)))
      await t.advance(1000)
      expect(order).toEqual([1, 2])
      // A newcomer arriving while 3 and 4 wait joins behind them
      const late = start(config, { id: 5 })
      late.promise.then(() => order.push(5))
      await t.advance(1000)
      expect(order).toEqual([1, 2, 3, 4])
      await t.advance(1000)
      expect(order).toEqual([1, 2, 3, 4, 5])
      expect(waiters.every(w => w.result!.allowed)).toBe(true)
    })

    it('a waiter woken when the slot is already taken waits again within its budget', async () => {
      const config = make({ limit: 1, window: '1s', queue: { maxWait: '3s' } })
      await burst(config, 1)
      const a = start(config)
      const b = start(config)
      await t.advance(1000)
      expect(a.result?.allowed).toBe(true)
      expect(b.done).toBe(false) // checked straight after a, found the window full again
      await t.advance(1000)
      expect(b.result?.allowed).toBe(true)
      expect(b.at).toBe(2000)
    })

    it('blocked checks while waiting count nothing; cost is counted once', async () => {
      const config = make({ limit: 10, window: '1s', cost: 4, queue: true })
      await burst(config, 2) // 8 used
      const next = start(config)
      await t.advance(10)
      expect(count()).toBe(8)
      await t.advance(990)
      expect(next.result!.allowed).toBe(true)
      expect(next.result!.info.cost).toBe(4)
      expect(count()).toBe(4)
    })
  })

  describe('rejected straight away', () => {
    it('when the wait would exceed maxWait: 429 with the real Retry-After, no waiting', async () => {
      const config = make({ limit: 2, window: '1m', queue: { maxWait: '5s' } })
      await burst(config, 2)
      const result = await checkLimit(config, {})
      expect(result.allowed).toBe(false)
      expect(result.headers['Retry-After']).toBe('60')
      expect(waiting(config)).toBe(0)
      expect(t.timerCount()).toBe(baseTimers)
    })

    it('when maxQueue requests already wait for the key', async () => {
      const config = make({ limit: 1, window: '1s', queue: { maxQueue: 2 } })
      await burst(config, 1)
      const waiters = [start(config), start(config)]
      await t.advance(0)
      const third = await checkLimit(config, {})
      expect(third.allowed).toBe(false)
      expect(third.headers['Retry-After']).toBe('1')
      expect(waiting(config, 'k')).toBe(2)
      await t.advance(3000)
      expect(waiters.every(w => w.result!.allowed)).toBe(true)
    })

    it('banned requests are never queued', async () => {
      const config = make({ limit: 1, window: '1s', queue: { maxWait: '10s' }, ban: { threshold: 1, duration: '1m' } })
      await burst(config, 1)
      // Rejected (its wait of 1s fits, so it waits, and goes through): no violation
      const waited = start(config)
      await t.advance(1000)
      expect(waited.result!.allowed).toBe(true)
      expect(waited.result!.info.violations).toBeUndefined()
      store.ban!('k', 60_000)
      const banned = await checkLimit(config, {})
      expect(banned.allowed).toBe(false)
      expect(banned.info.banned).toBe(true)
      expect(waiting(config)).toBe(0)
    })

    it('a request finally rejected after waiting gets a fresh Retry-After and counts as a violation', async () => {
      const config = make({ limit: 1, window: '1s', queue: { maxWait: '1s', maxQueue: 5 }, ban: { threshold: 5, duration: '1m' } })
      await burst(config, 1)
      const a = start(config)
      const b = start(config) // behind a; a takes the next slot, b's budget runs out
      await t.advance(1000)
      expect(a.result!.allowed).toBe(true)
      expect(b.result!.allowed).toBe(false)
      expect(Number(b.result!.headers['Retry-After'])).toBeGreaterThanOrEqual(1)
      expect(b.result!.info.violations).toBe(1)
      expect(waiting(config)).toBe(0)
      expect(t.timerCount()).toBe(baseTimers)
    })
  })

  describe('decided up front from the place in the line', () => {
    it('fixed window: a request two windows back is rejected at once when maxWait is one window', async () => {
      const config = make({ limit: 2, window: '1s', queue: { maxWait: 1500 } })
      await burst(config, 2)
      // Two fit in the next window (at 1000 ms); the third would need the window after (2000 ms)
      const waiters = [start(config), start(config)]
      await t.advance(0)
      const third = start(config)
      await t.advance(0)
      expect(third.done).toBe(true)
      expect(third.result!.allowed).toBe(false)
      expect(waiting(config, 'k')).toBe(2)
      await t.advance(1000)
      expect(waiters.every(w => w.result!.allowed)).toBe(true)
    })

    it('token bucket: the wait grows with the tokens the waiters ahead need', async () => {
      // 10 tokens per second: one every 100 ms
      const config = make({ limit: 10, window: '1s', algorithm: 'token-bucket', queue: { maxWait: 250 } })
      await burst(config, 10)
      const a = start(config) // ~100 ms
      const b = start(config) // ~200 ms
      await t.advance(0)
      expect(waiting(config, 'k')).toBe(2)
      const c = start(config) // ~300 ms: past maxWait
      await t.advance(0)
      expect(c.done).toBe(true)
      expect(c.result!.allowed).toBe(false)
      expect(waiting(config, 'k')).toBe(2)
      await t.advance(250)
      expect(a.result!.allowed).toBe(true)
      expect(b.result!.allowed).toBe(true)
    })

    it('a cost function above the limit is rejected at once, never queued and never counted', async () => {
      for (const value of [11, 1e9, Infinity]) {
        const config = make({ limit: 10, window: '1s', cost: () => value, queue: { maxWait: '5s' } })
        const entry = start(config)
        await t.advance(0)
        expect(entry.done).toBe(true)
        expect(entry.result!.allowed).toBe(false)
        expect(waiting(config)).toBe(0)
        expect(t.timerCount()).toBe(baseTimers)
        expect(count()).toBe(0)
      }
    })
  })

  describe('bans while waiting', () => {
    it('a client banned while its request waits is rejected with the ban, not let through', async () => {
      const config = make({ limit: 1, window: '1s', ban: { threshold: 1, duration: '1m' }, queue: { maxWait: '3s', maxQueue: 1 } })
      expect((await checkLimit(config, {})).allowed).toBe(true)
      const queued = start(config)
      await t.advance(10)
      expect(waiting(config, 'k')).toBe(1)
      // The line is full: rejected, a violation, which bans the client
      const third = await checkLimit(config, {})
      expect(third.info.banned).toBe(true)
      await t.advance(3000)
      expect(queued.result!.allowed).toBe(false)
      expect(queued.result!.info.banned).toBe(true)
      expect(Number(queued.result!.headers['Retry-After'])).toBeGreaterThan(50)
      expect(waiting(config)).toBe(0)
    })
  })

  describe('clients that leave', () => {
    it('an aborted waiter leaves the line, frees its place and leaves no timer or listener', async () => {
      const config = make({ limit: 1, window: '1s', queue: true })
      await burst(config, 1)
      const controller = new AbortController()
      let listeners = 0
      const signal = controller.signal
      const add = signal.addEventListener.bind(signal)
      const remove = signal.removeEventListener.bind(signal)
      signal.addEventListener = ((...args: Parameters<typeof add>) => { listeners++; add(...args) }) as typeof add
      signal.removeEventListener = ((...args: Parameters<typeof remove>) => { listeners--; remove(...args) }) as typeof remove
      const gone = start(config, { signal })
      const next = start(config)
      await t.advance(10)
      expect(waiting(config, 'k')).toBe(2)
      expect(listeners).toBe(1)
      controller.abort()
      await t.advance(0)
      expect(gone.done).toBe(true)
      expect(gone.result!.allowed).toBe(false)
      expect(wasDropped(gone.result!)).toBe(true)
      expect(listeners).toBe(0)
      expect(waiting(config, 'k')).toBe(1)
      await t.advance(990)
      // The next one got the slot the aborted one would have had
      expect(next.result!.allowed).toBe(true)
      expect(count()).toBe(1)
      expect(waiting(config)).toBe(0)
      expect(t.timerCount()).toBe(baseTimers)
    })

    it('a client that leaves while its check is counting is not counted', async () => {
      const base = memoryStore()
      let gate: (() => void) | null = null
      // A store whose hit waits for the test, so the abort lands mid-check
      const slow: HitLimitStore = {
        supportsCost: true,
        hit: (key, windowMs, limit, cost) => {
          const value = { ...(base.hit(key, windowMs, limit, cost) as StoreResult) }
          if (gate === null) return value
          return new Promise<StoreResult>(resolve => { gate = () => resolve(value) })
        },
        peek: (key) => base.peek!(key),
        reset: (key) => base.reset(key)
      }
      const config = resolveConfig<Req>({ key: () => 'k', limit: 1, window: '1s', queue: true }, slow, () => 'k')
      await checkLimit(config, {})
      const controller = new AbortController()
      const gone = start(config, { signal: controller.signal })
      await t.advance(10)
      gate = () => {}
      await t.advance(990) // the recheck starts and waits in the store
      expect(gone.done).toBe(false)
      controller.abort()
      gate!()
      await t.advance(0)
      expect(gone.done).toBe(true)
      expect(gone.result!.allowed).toBe(false)
      expect(wasDropped(gone.result!)).toBe(true)
      expect((base.peek!('k') as StoreResult | null)?.count ?? 0).toBe(0)
    })

    it('an already aborted request does not wait', async () => {
      const config = make({ limit: 1, window: '1s', queue: true })
      await burst(config, 1)
      const controller = new AbortController()
      controller.abort()
      const result = await checkLimit(config, { signal: controller.signal }, signalHook(controller.signal))
      expect(result.allowed).toBe(false)
      expect(waiting(config)).toBe(0)
      expect(t.timerCount()).toBe(baseTimers)
    })
  })

  describe('with other options', () => {
    it('skipFailedRequests: a queued request that fails is refunded', async () => {
      const config = make({ limit: 1, window: '1s', queue: true, skipFailedRequests: true })
      await burst(config, 1)
      const next = start(config)
      await t.advance(1000)
      expect(next.result!.allowed).toBe(true)
      expect(count()).toBe(1)
      await settleResult(config, next.result!, 500)
      expect(count()).toBe(0)
    })

    it('a store error while waiting goes to the caller (onStoreError) and frees the line', async () => {
      let failing = false
      const base = memoryStore()
      const flaky: HitLimitStore = {
        supportsCost: true,
        hit: (...args) => { if (failing) throw new Error('down'); return base.hit(...args) },
        peek: (key) => base.peek!(key),
        reset: (key) => base.reset(key)
      }
      const config = resolveConfig<Req>({ key: () => 'k', limit: 1, window: '1s', queue: true }, flaky, () => 'k')
      await checkLimit(config, {})
      const next = checkLimit(config, {})
      const caught = next.then(() => 'ok', (error: Error) => error.message)
      await t.advance(10)
      failing = true
      await t.advance(990)
      expect(await caught).toBe('down')
      expect(waiting(config)).toBe(0)
    })

    it('logger: nothing is logged for a request that waited and went through', async () => {
      const events: string[] = []
      const logger: HitLimitLogger = { debug() {}, error() {}, info: (m) => { events.push(m) }, warn: (m) => { events.push(m) } }
      const config = make({ limit: 1, window: '1s', queue: true, logger })
      await burst(config, 1)
      const next = start(config)
      await t.advance(1000)
      expect(next.result!.allowed).toBe(true)
      expect(events).toEqual([])
    })
  })
}
