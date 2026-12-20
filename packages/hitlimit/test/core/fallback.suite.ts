// Shared tests for the `fallback` option (core/fallback.ts), run through the core
// (resolveConfig + checkLimit, and the adapters' simple-path counter) with a fake clock.
// The test framework is passed in so the Node (vitest) and Bun (bun:test) packages run
// this exact file.
import type { HitLimitLogger, HitLimitOptions, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { simpleCounter } from '../../src/core/strategy.js'
import { limiterControls } from '../../src/core/controls.js'
import { settleResult } from '../../src/core/refund.js'
import { fallbackStore } from '../../src/core/fallback.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface FallbackTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
  beforeEach: (fn: () => void) => void
  afterEach: (fn: () => void) => void
  /** Freeze Date.now() at `ms` (only Date; timers stay real). */
  setNow: (ms: number) => void
  /** Back to the real clock. */
  realTime: () => void
}

const START = Date.UTC(2026, 0, 1, 0, 0, 0)

type Mode = 'sync' | 'async'

/**
 * A memory store that can be taken down. Down, every method throws (sync) or rejects (async).
 * `calls` counts calls per method, `failures` the calls that failed.
 */
function flakyStore(mode: Mode = 'sync', base: HitLimitStore = memoryStore()) {
  const calls: Record<string, number> = {}
  let down = false
  let failures = 0
  const store: Record<string, unknown> = { supportsCost: base.supportsCost }
  if (mode === 'sync') store.isSync = true
  for (const name of ['hit', 'peek', 'hitBucket', 'hitSliding', 'hitWithBan', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation', 'reset'] as const) {
    const method = (base as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[name]
    if (typeof method !== 'function') continue
    store[name] = (...args: unknown[]) => {
      calls[name] = (calls[name] ?? 0) + 1
      handle.onCall?.(name, args)
      if (down) {
        failures++
        const error = new Error('store down')
        if (mode === 'sync') throw error
        return Promise.reject(error)
      }
      const value = method.apply(base, args)
      return mode === 'sync' ? value : Promise.resolve(value)
    }
  }
  const handle = {
    store: store as unknown as HitLimitStore,
    base,
    calls,
    get failures() { return failures },
    down() { down = true },
    up() { down = false },
    /** Runs at the start of every call, before the store decides whether it is down. */
    onCall: undefined as ((name: string, args: unknown[]) => void) | undefined
  }
  return handle
}

function recordingLogger() {
  const events: Array<[string, string, any]> = []
  const logger: HitLimitLogger = {
    debug() {},
    info(message, meta) { events.push(['info', message, meta]) },
    warn(message, meta) { events.push(['warn', message, meta]) },
    error() {}
  }
  return { logger, events }
}

const isThenable = (value: unknown) => !!value && typeof (value as Promise<unknown>).then === 'function'

export function describeFallback(t: FallbackTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t
  let now = START
  const at = (ms: number) => { now = START + ms; t.setNow(now) }
  const advance = (ms: number) => { now += ms; t.setNow(now) }

  beforeEach(() => at(0))
  afterEach(() => t.realTime())

  const make = (options: HitLimitOptions<unknown>, store: HitLimitStore) =>
    resolveConfig<unknown>({ key: () => 'k', fallback: true, ...options, store }, memoryStore(), () => 'k')

  const allowedCount = async (config: ReturnType<typeof make>, n: number) => {
    const out: boolean[] = []
    for (let i = 0; i < n; i++) out.push((await checkLimit(config, {})).allowed)
    return out
  }

  const configError = (fn: () => unknown, text: string | RegExp) => {
    expect(fn).toThrow(ConfigError)
    expect(fn).toThrow(text)
  }

  describe('start-up checks', () => {
    it('only valid values are accepted', () => {
      const primary = memoryStore()
      configError(() => make({ fallback: 'redis' as any }, primary), "fallback must be true, 'memory' or a store such as memoryStore() (got 'redis')")
      configError(() => make({ fallback: {} as any }, primary), 'fallback must be true')
      configError(() => make({ fallback: undefined, fallbackRetry: '1s' }, primary), 'fallbackRetry only applies with fallback')
      configError(() => make({ fallbackRetry: 'soon' }, primary), "fallbackRetry: 'soon' is not a window")
      configError(() => make({ fallback: primary }, primary), 'fallback is the same store as store')
    })

    it('false or unset: no wrapper, the default path is untouched', () => {
      const primary = memoryStore()
      for (const fallback of [undefined, false] as const) {
        const config = make({ fallback }, primary)
        expect(config.store).toBe(primary)
        expect(config.fallback).toBeNull()
        expect(simpleCounter(config)).toBe(primary)
      }
    })

    it('has no effect without a store option (the default memory store does not fail)', () => {
      const defaultStore = memoryStore()
      const config = resolveConfig<unknown>({ fallback: true }, defaultStore, () => 'k')
      expect(config.store).toBe(defaultStore)
    })

    it("'memory' and true make an in-process fallback; a store can be passed", async () => {
      for (const fallback of [true, 'memory'] as const) {
        const flaky = flakyStore()
        const config = make({ limit: 2, fallback }, flaky.store)
        flaky.down()
        expect(await allowedCount(config, 3)).toEqual([true, true, false])
      }
      const own = memoryStore()
      const flaky = flakyStore()
      const config = make({ limit: 2, fallback: own }, flaky.store)
      flaky.down()
      await checkLimit(config, {})
      expect((own.peek!('k') as StoreResult).count).toBe(1)
    })

    it('capability checks run against both stores', () => {
      const legacy: HitLimitStore = { hit: () => ({ count: 1, resetAt: Date.now() + 1000 }), reset() {} }
      configError(() => make({ fallback: legacy, algorithm: 'sliding-window' }, memoryStore()),
        "algorithm: 'sliding-window' (on the fallback store) needs a store that supports")
      configError(() => make({ fallback: legacy, algorithm: 'token-bucket' }, memoryStore()), /on the fallback store.*token buckets/)
      configError(() => make({ fallback: true, cost: 2 }, legacy), /^cost needs a store/)
    })

    it('the wrapper offers a method only when both stores have it', () => {
      const legacy: HitLimitStore = { hit: () => ({ count: 1, resetAt: 0 }), reset() {} }
      const wrapped = fallbackStore(memoryStore(), legacy, 1000)
      expect(wrapped.peek).toBeUndefined()
      expect(wrapped.hitBucket).toBeUndefined()
      expect(wrapped.hitWithBan).toBeUndefined()
      expect(wrapped.supportsCost).toBeUndefined()
      expect(wrapped.isSync).toBeUndefined()
      const both = fallbackStore(memoryStore(), memoryStore(), 1000)
      expect(typeof both.peek).toBe('function')
      expect(typeof both.hitBucket).toBe('function')
      expect(typeof both.hitWithBan).toBe('function')
      expect(typeof both.isBanned).toBe('function')
      expect(both.supportsCost).toBe(true)
      expect(both.isSync).toBe(true)
      for (const name of ['hitSliding', 'banExpiresAt'] as const) {
        expect(typeof both[name]).toBe(typeof (memoryStore() as HitLimitStore)[name])
      }
    })
  })

  for (const mode of ['sync', 'async'] as const) {
    describe(`primary fails (${mode})`, () => {
      it('the request is counted on the fallback and blocked at the limit', async () => {
        const flaky = flakyStore(mode)
        const config = make({ limit: 3 }, flaky.store)
        flaky.down()
        expect(await allowedCount(config, 4)).toEqual([true, true, true, false])
        const result = await checkLimit(config, {})
        expect(result.info.fallback).toBe(true)
        expect(result.info.remaining).toBe(0)
      })

      it('the circuit stays open for fallbackRetry: the primary is not called', async () => {
        const flaky = flakyStore(mode)
        const config = make({ limit: 100, fallbackRetry: '2s' }, flaky.store)
        flaky.down()
        await allowedCount(config, 10)
        expect(flaky.calls.hit).toBe(1)
        advance(1999)
        await allowedCount(config, 5)
        expect(flaky.calls.hit).toBe(1)
      })

      it('after fallbackRetry one request probes the primary; success moves back to it', async () => {
        const flaky = flakyStore(mode)
        const config = make({ limit: 100, fallbackRetry: '1s' }, flaky.store)
        await allowedCount(config, 2) // 2 on the primary
        flaky.down()
        await allowedCount(config, 3) // 3 on the fallback (the first one tried the primary)
        advance(1000)
        // Still down: the probe fails, the circuit opens again for another second
        expect((await checkLimit(config, {})).info.fallback).toBe(true)
        expect(flaky.calls.hit).toBe(4)
        await allowedCount(config, 3)
        expect(flaky.calls.hit).toBe(4)
        flaky.up()
        advance(1000)
        const probe = await checkLimit(config, {})
        expect(probe.info.fallback).toBeUndefined()
        expect(probe.info.remaining).toBe(97) // the primary's own count: 2 + this one
        await allowedCount(config, 2)
        expect(flaky.calls.hit).toBe(7)
        expect((flaky.base.peek!('k') as StoreResult).count).toBe(5)
      })

      it('the logger hears once per switch, not per request', async () => {
        const { logger, events } = recordingLogger()
        const flaky = flakyStore(mode)
        const config = make({ limit: 100, logger }, flaky.store)
        flaky.down()
        await allowedCount(config, 5)
        advance(1000)
        await allowedCount(config, 5) // failed probe: no new warning
        expect(events.filter(e => e[1].includes('fallback'))).toHaveLength(1)
        expect(events[0][0]).toBe('warn')
        expect(events[0][1]).toBe('hitlimit: store failed, counting on the fallback store')
        expect(events[0][2].error.message).toBe('store down')
        expect(events[0][2].retryInMs).toBe(1000)
        flaky.up()
        advance(1000)
        await allowedCount(config, 5)
        expect(events.filter(e => e[0] === 'info' && e[1] === 'hitlimit: store recovered, counting on it again')).toHaveLength(1)
        flaky.down()
        await allowedCount(config, 2)
        expect(events.filter(e => e[0] === 'warn' && e[1].includes('fallback'))).toHaveLength(2)
        // no 'store error' events: onStoreError was never consulted
        expect(events.filter(e => e[1] === 'hitlimit: store error')).toHaveLength(0)
      })

      it('onStoreError is consulted only when the fallback fails too', async () => {
        const flaky = flakyStore(mode)
        const fallback = flakyStore(mode)
        const config = make({ limit: 100, fallback: fallback.store }, flaky.store)
        flaky.down()
        expect((await checkLimit(config, {})).allowed).toBe(true)
        fallback.down()
        await expect(checkLimit(config, {})).rejects.toThrow('store down')
      })
    })
  }

  describe('synchronous stores', () => {
    it('a sync primary and a sync fallback stay synchronous, also when the primary throws', () => {
      const flaky = flakyStore('sync')
      const config = make({ limit: 2 }, flaky.store)
      const counter = simpleCounter(config)!
      expect(counter).toBe(config.store)
      expect(config.store.isSync).toBe(true)
      const first = counter.hit('k', 60_000, 2)
      expect(isThenable(first)).toBe(false)
      flaky.down()
      const second = counter.hit('k', 60_000, 2)
      expect(isThenable(second)).toBe(false)
      expect((second as StoreResult).count).toBe(1) // the fallback starts from zero
    })

    it('an async primary makes the wrapper async (isSync unset)', () => {
      const config = make({}, flakyStore('async').store)
      expect(config.store.isSync).toBeUndefined()
    })
  })

  describe('half-open: a single probe', () => {
    it('requests made while the probe is in flight use the fallback', async () => {
      let release: () => void = () => {}
      let probes = 0
      let failing = true
      const base = memoryStore()
      const slow: HitLimitStore = {
        supportsCost: true,
        hit(key, windowMs, limit, cost) {
          if (failing) return Promise.reject(new Error('down'))
          probes++
          if (probes > 1) return base.hit(key, windowMs, limit, cost) as StoreResult
          return new Promise(resolve => { release = () => resolve(base.hit(key, windowMs, limit, cost) as StoreResult) })
        },
        reset(key) { base.reset(key) }
      }
      const config = make({ limit: 100 }, slow)
      await checkLimit(config, {}) // opens the circuit
      failing = false
      advance(1000)
      const probe = checkLimit(config, {})
      const during = await Promise.all([checkLimit(config, {}), checkLimit(config, {})])
      expect(probes).toBe(1)
      expect(during.every(r => r.info.fallback === true)).toBe(true)
      release()
      expect((await probe).info.fallback).toBeUndefined()
      await checkLimit(config, {})
      expect(probes).toBe(2)
    })
  })

  describe('every algorithm works on the fallback', () => {
    const cases: Array<[string, HitLimitOptions<unknown>, boolean[]]> = [
      ['fixed window', { limit: 2 }, [true, true, false]],
      ['sliding window', { limit: 2, algorithm: 'sliding-window' }, [true, true, false]],
      ['token bucket', { limit: 2, algorithm: 'token-bucket' }, [true, true, false]],
      ['limits', { limits: [{ limit: 2, window: '1s' }, { limit: 5, window: '1m' }] }, [true, true, false]],
      ['cost', { limit: 10, cost: 4 }, [true, true, false]],
      ['ban', { limit: 1, ban: { threshold: 1, duration: '1m' } }, [true, false, false]]
    ]
    for (const [name, options, expected] of cases) {
      it(name, async () => {
        const flaky = flakyStore('async')
        const config = make(options, flaky.store)
        flaky.down()
        expect(await allowedCount(config, expected.length)).toEqual(expected)
        // and the simple path, where the config takes it
        const counter = simpleCounter(config)
        if (counter !== null && !config.ban) {
          const r = await counter.hit('other', config.windowMs, config.limit)
          expect(r.count).toBeGreaterThan(0)
        }
      })
    }
  })

  describe('controls during an outage', () => {
    it('get() reads the store in use; reset() clears it and the fallback', async () => {
      const flaky = flakyStore('sync')
      const config = make({ limit: 5 }, flaky.store)
      const controls = limiterControls(config)
      await allowedCount(config, 2)
      expect((await controls.get('k'))!.remaining).toBe(3)
      flaky.down()
      await allowedCount(config, 1)
      expect((await controls.get('k'))!.remaining).toBe(4) // the fallback's count
      await controls.reset('k')
      expect(await controls.get('k')).toBeNull()
      flaky.up()
      advance(1000)
      await controls.reset('k') // probes the primary, which recovers and is cleared
      expect(flaky.base.peek!('k')).toBeNull()
    })
  })

  describe('reset() during an outage', () => {
    for (const mode of ['sync', 'async'] as const) {
      it(`clears the primary too, so its old count does not come back after recovery (${mode})`, async () => {
        const { logger, events } = recordingLogger()
        // The primary can still be written by reset while hit fails (a partial outage), or not at all
        const flaky = flakyStore(mode)
        const config = make({ limit: 1, fallbackRetry: '1s', logger }, flaky.store)
        expect(await allowedCount(config, 2)).toEqual([true, false]) // the primary is full
        flaky.down()
        await allowedCount(config, 1) // opens the circuit
        flaky.up()
        // Up again, but the circuit is still open: reset must reach the primary anyway
        await limiterControls(config).reset('k')
        expect(flaky.base.peek!('k')).toBeNull()
        advance(1000)
        expect((await checkLimit(config, {})).allowed).toBe(true)
        expect(events.filter(e => e[1].startsWith('hitlimit: reset failed'))).toHaveLength(0)
      })

      it(`a primary that is still down is logged, not thrown, when the fallback was cleared (${mode})`, async () => {
        const { logger, events } = recordingLogger()
        const flaky = flakyStore(mode)
        const config = make({ limit: 1, logger }, flaky.store)
        flaky.down()
        await allowedCount(config, 2)
        await limiterControls(config).reset('k')
        const failed = events.filter(e => e[1] === 'hitlimit: reset failed on the store, cleared on the fallback')
        expect(failed).toHaveLength(1)
        expect(failed[0][2]).toMatchObject({ key: 'k' })
        expect(failed[0][2].error.message).toBe('store down')
        // the fallback was cleared, and the breaker was not touched by the reset
        expect((await checkLimit(config, {})).allowed).toBe(true)
      })
    }
  })

  describe('refunds go to the store that counted the request', () => {
    for (const mode of ['sync', 'async'] as const) {
      it(`counted on the fallback, refunded after recovery: the primary is not credited (${mode})`, async () => {
        const flaky = flakyStore(mode)
        const config = make({ limit: 3, fallbackRetry: 50, skipFailedRequests: true }, flaky.store)
        await allowedCount(config, 3) // the primary is full
        flaky.down()
        await checkLimit(config, {}) // opens the circuit, counted on the fallback
        const onFallback = await checkLimit(config, {})
        expect(onFallback.allowed).toBe(true)
        expect(onFallback.info.fallback).toBe(true)
        flaky.up()
        advance(60)
        expect((await checkLimit(config, {})).allowed).toBe(false) // back on the primary, full
        // (the fixed window counts blocked requests too, as in 1.x)
        expect((flaky.base.peek!('k') as StoreResult).count).toBe(4)
        await settleResult(config, onFallback, 500)
        expect((flaky.base.peek!('k') as StoreResult).count).toBe(4)
        expect((await checkLimit(config, {})).allowed).toBe(false)
      })

      it(`counted on the primary, refunded during an outage: dropped, the fallback is not credited (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const config = make({ limit: 2, skipFailedRequests: true, fallback }, flaky.store)
        const counted = await checkLimit(config, {})
        flaky.down()
        expect(await allowedCount(config, 3)).toEqual([true, true, false]) // the fallback is full
        expect((fallback.peek!('k') as StoreResult).count).toBe(3)
        await settleResult(config, counted, 500)
        expect((fallback.peek!('k') as StoreResult).count).toBe(3)
        expect((await checkLimit(config, {})).allowed).toBe(false)
        // the primary still holds the request: it was not refunded there either
        expect((flaky.base.peek!('k') as StoreResult).count).toBe(1)
      })

      it(`counted and refunded on the same store still works (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
          const config = make({ limit: 2, algorithm, skipFailedRequests: true, fallback, key: () => algorithm }, flaky.store)
          flaky.up()
          const onPrimary = await checkLimit(config, {})
          await settleResult(config, onPrimary, 500)
          expect(await allowedCount(config, 3)).toEqual([true, true, false])
        }
      })
    }
  })

  // With cost, limits or queue on the fixed window (and the sliding window on a store without
  // hitSliding), a request is counted first and its cost handed back when it does not fit.
  // The two store calls can land on either side of a switch between the stores.
  describe('hit-then-refund of a blocked request around a failure', () => {
    const count = (store: HitLimitStore, key = 'k') => (store.peek!(key) as StoreResult | null)?.count ?? 0

    for (const mode of ['sync', 'async'] as const) {
      it(`during an outage a blocked request counts nothing on the fallback and never reaches the primary (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const config = make({ limit: 4, cost: 2, fallback }, flaky.store)
        flaky.down()
        expect(await allowedCount(config, 5)).toEqual([true, true, false, false, false])
        expect(count(fallback)).toBe(4)
        expect(flaky.calls.hit).toBe(1) // the call that opened the circuit
        expect(count(flaky.base)).toBe(0)
      })

      it(`a request whose hit fails on the primary is counted once, on the fallback only (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const config = make({ limit: 10, cost: 2, fallback }, flaky.store)
        await allowedCount(config, 1)
        flaky.down()
        const result = await checkLimit(config, {})
        expect(result.allowed).toBe(true)
        expect(result.info.remaining).toBe(8) // the fallback's own count
        expect(count(fallback)).toBe(2)
        expect(count(flaky.base)).toBe(2)
      })

      it(`the primary fails between the hit and its refund: the fallback is not credited and the client stays blocked (${mode})`, async () => {
        const { logger, events } = recordingLogger()
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const config = make({ limit: 4, cost: 2, fallback, logger, fallbackRetry: '1s' }, flaky.store)
        // What an earlier outage in the same window left on the fallback
        fallback.hit('k', 60_000, 4, 2)
        expect(await allowedCount(config, 2)).toEqual([true, true]) // the primary is full: 4 of 4
        // The next hit reaches the primary; the primary goes down before the refund does
        flaky.onCall = (name, args) => { if (name === 'hit' && (args[3] as number) < 0) flaky.down() }
        const blocked = await checkLimit(config, {})
        flaky.onCall = undefined
        expect(blocked.allowed).toBe(false)
        // The refund is not replayed on the fallback, which never counted the request
        expect(count(fallback)).toBe(2)
        // The primary keeps the cost of the blocked request: over-counted, never under-counted
        expect(count(flaky.base)).toBe(6)
        expect(events.filter(e => e[1] === 'hitlimit: refund failed')).toHaveLength(1)
        expect(events.filter(e => e[1] === 'hitlimit: store failed, counting on the fallback store')).toHaveLength(1)
        // The failed refund opened the circuit: the next request is counted on the fallback
        const next = await checkLimit(config, {})
        expect(next.info.fallback).toBe(true)
        expect(next.allowed).toBe(true)
        expect(count(fallback)).toBe(4)
        // Recovery: back on the primary, where the client is still over the limit
        flaky.up()
        advance(1000)
        const back = await checkLimit(config, {})
        expect(back.info.fallback).toBeUndefined()
        expect(back.allowed).toBe(false)
        expect(count(flaky.base)).toBe(6) // this blocked request was refunded on the primary
        expect(count(fallback)).toBe(4)
      })

      it(`the retry time passes between the hit and its refund: the refund stays on the fallback, the primary is not credited (${mode})`, async () => {
        const fallback = flakyStore(mode)
        const flaky = flakyStore(mode)
        const config = make({ limit: 4, cost: 2, fallback: fallback.store, fallbackRetry: '1s' }, flaky.store)
        expect(await allowedCount(config, 3)).toEqual([true, true, false]) // the primary is full: 4 of 4
        flaky.down()
        expect(await allowedCount(config, 2)).toEqual([true, true]) // the fallback is full too
        // The primary is back and the retry time passes while the fallback counts the next request
        fallback.onCall = (name, args) => { if (name === 'hit' && (args[3] as number) > 0) { flaky.up(); advance(1000) } }
        const hitsOnPrimary = flaky.calls.hit
        const blocked = await checkLimit(config, {})
        fallback.onCall = undefined
        expect(blocked.allowed).toBe(false)
        expect(flaky.calls.hit).toBe(hitsOnPrimary) // the refund was not sent to the primary as a probe
        expect(count(flaky.base)).toBe(4) // still full: the client was not given anything back there
        expect(count(fallback.base)).toBe(4) // the refund reached the store that counted the request
        // The next request probes the primary and counting moves back to it
        const back = await checkLimit(config, {})
        expect(back.info.fallback).toBeUndefined()
        expect(back.allowed).toBe(false)
        expect(flaky.calls.hit).toBe(hitsOnPrimary + 2) // its hit and its refund
        expect(count(flaky.base)).toBe(4)
      })

      it(`a refund is never the probe (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const store = fallbackStore(flaky.store, fallback, 1000)
        await store.hit('k', 60_000, 10, 4)
        flaky.down()
        await store.hit('k', 60_000, 10, 4) // opens the circuit; counted on the fallback
        flaky.up()
        advance(1000)
        await store.hit('k', 60_000, 10, -4)
        expect(flaky.calls.hit).toBe(2)
        expect(store.usingFallback).toBe(true)
        expect(count(fallback)).toBe(0)
        expect(count(flaky.base)).toBe(4)
        await store.hit('k', 60_000, 10, 4) // the next request to count is the probe
        expect(flaky.calls.hit).toBe(3)
        expect(store.usingFallback).toBe(false)
        expect(count(flaky.base)).toBe(8)
      })

      it(`recovery: a client over the limit before the outage is still over it afterwards (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const config = make({ limit: 4, cost: 2, fallback, fallbackRetry: '1s' }, flaky.store)
        expect(await allowedCount(config, 3)).toEqual([true, true, false])
        expect(count(flaky.base)).toBe(4)
        flaky.down()
        // The fallback starts from zero (documented): a fresh allowance for the outage, no more
        expect(await allowedCount(config, 4)).toEqual([true, true, false, false])
        flaky.up()
        advance(1000)
        const probe = await checkLimit(config, {})
        expect(probe.info.fallback).toBeUndefined()
        expect(probe.allowed).toBe(false)
        expect(probe.info.remaining).toBe(0)
        expect(await allowedCount(config, 2)).toEqual([false, false])
        // Nothing done during the outage, and none of the blocked requests since, changed the primary's count
        expect(count(flaky.base)).toBe(4)
        expect(count(fallback)).toBe(4)
      })

      it(`limits: an outage between the read and the count charges every rule once, on the fallback (${mode})`, async () => {
        const fallback = memoryStore()
        const flaky = flakyStore(mode)
        const config = make({ limits: [{ limit: 2, window: '1s' }, { limit: 5, window: '1m' }], fallback }, flaky.store)
        expect(await allowedCount(config, 1)).toEqual([true])
        // The rules are read on the primary, which goes down before they are counted
        flaky.onCall = (name) => { if (name === 'hit') flaky.down() }
        const result = await checkLimit(config, {})
        flaky.onCall = undefined
        expect(result.allowed).toBe(true)
        for (const key of ['k:1000', 'k:60000']) {
          expect(count(flaky.base, key)).toBe(1) // the first request only
          expect(count(fallback, key)).toBe(1)
        }
      })
    }
  })

  describe('a probe that never settles', () => {
    it('is given up on after another fallbackRetry: the next request probes again', async () => {
      const base = memoryStore()
      let mode: 'down' | 'hang' | 'up' = 'down'
      let calls = 0
      const primary: HitLimitStore = {
        supportsCost: true,
        hit(key, windowMs, limit, cost) {
          calls++
          if (mode === 'down') return Promise.reject(new Error('down'))
          if (mode === 'hang') return new Promise<StoreResult>(() => {})
          return Promise.resolve({ ...(base.hit(key, windowMs, limit, cost) as StoreResult) })
        },
        reset(key) { base.reset(key) }
      }
      const config = make({ limit: 100, fallbackRetry: '1s' }, primary)
      await checkLimit(config, {}) // opens the circuit
      mode = 'hang'
      advance(1000)
      void checkLimit(config, {}) // the probe: never settles
      expect((await checkLimit(config, {})).info.fallback).toBe(true)
      expect(calls).toBe(2)
      advance(999)
      expect((await checkLimit(config, {})).info.fallback).toBe(true)
      expect(calls).toBe(2)
      mode = 'up'
      advance(1)
      const probe = await checkLimit(config, {})
      expect(probe.info.fallback).toBeUndefined()
      expect(calls).toBe(3)
      expect((await checkLimit(config, {})).info.fallback).toBeUndefined()
    })

    it('a late answer from a superseded probe changes nothing', async () => {
      const base = memoryStore()
      let settle: ((ok: boolean) => void) | null = null
      let failing = true
      const primary: HitLimitStore = {
        supportsCost: true,
        hit(key, windowMs, limit, cost) {
          if (settle === null && !failing) {
            return new Promise<StoreResult>((resolve, reject) => {
              settle = (ok) => ok ? resolve({ ...(base.hit(key, windowMs, limit, cost) as StoreResult) }) : reject(new Error('late'))
            })
          }
          return Promise.reject(new Error('down'))
        },
        reset(key) { base.reset(key) }
      }
      const config = make({ limit: 100, fallbackRetry: '1s' }, primary)
      await checkLimit(config, {}) // opens
      failing = false
      advance(1000)
      const first = checkLimit(config, {}) // probe 1, hangs
      advance(1000)
      await checkLimit(config, {}) // probe 2: fails at once, the circuit opens again
      settle!(true) // probe 1 answers late, successfully
      await first
      // still on the fallback: the old probe did not close the circuit
      expect((await checkLimit(config, {})).info.fallback).toBe(true)
    })
  })

  describe('response formatter', () => {
    it('sees info.fallback on the simple path while the fallback is in use', async () => {
      const seen: unknown[] = []
      const flaky = flakyStore('sync')
      const config = make({ limit: 1, response: (info) => { seen.push(info.fallback); return {} } }, flaky.store)
      const format = config.response as (info: any) => unknown
      format({ limit: 1, remaining: 0, resetIn: 1, resetAt: 0, key: 'k' })
      flaky.down()
      simpleCounter(config)!.hit('k', 60_000, 1)
      format({ limit: 1, remaining: 0, resetIn: 1, resetAt: 0, key: 'k' })
      expect(seen).toEqual([undefined, true])
    })
  })
}
