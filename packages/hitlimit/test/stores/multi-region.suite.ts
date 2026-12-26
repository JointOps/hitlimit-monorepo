// multiRegionStore over members of different kinds: the shared store suites, then what only
// it does (first / strictest answers, a slow member, a failing one, reset / ban / penalty /
// reward / refunds on every member). The test framework is passed in so the Node (vitest)
// and Bun (bun:test) packages run this exact file.
import type { HitLimitLogger, HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { multiRegionStore } from '../../src/stores/multi-region.js'
import { memoryStore } from '../../src/stores/memory.js'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'
import { settleResult } from '../../src/core/refund.js'
import { describeStore } from './store.suite.js'
import { describeAlgorithms } from './algorithms.suite.js'
import { describeTokenBucket } from './bucket.suite.js'
import { describeSliding, describeBanExpiry } from './sliding.suite.js'
import { describeCostAndPeek, type TestApi } from './cost-peek.suite.js'
import { describeDone } from './done.suite.js'
import { describeOptionsOnStore } from '../integration/options-stores.suite.js'

export interface MemberKind {
  name: string
  /** A fresh store with its own key space. */
  create(): HitLimitStore
}

const quiet: HitLimitLogger = { debug() {}, info() {}, warn() {}, error() {} }
const METHODS = ['hit', 'peek', 'hitBucket', 'hitSliding', 'reset', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation', 'hitWithBan'] as const
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 500; i++) {
    if (await check()) return
    await sleep(10)
  }
  throw new Error(`never: ${what}`)
}

interface Region extends HitLimitStore {
  /** Added before every call reaches the store, in ms. */
  delay: number
  down: boolean
  calls: string[]
  /** The store itself, for looking at one region's counts. */
  inner: HitLimitStore
}

/** One region: a store that can be made slow or made to fail. */
function region(inner: HitLimitStore, delay = 0): Region {
  const r = { delay, down: false, calls: [] as string[], inner, supportsCost: inner.supportsCost, shutdown: () => inner.shutdown?.() } as any
  for (const method of METHODS) {
    r[method] = async (...args: unknown[]) => {
      r.calls.push(method)
      if (r.delay > 0) await sleep(r.delay)
      if (r.down) throw new StoreError('region down')
      const result = (inner as any)[method](...args)
      // Copied at once: the memory store reuses its result object
      return result !== null && typeof result === 'object' && typeof result.then !== 'function' ? { ...result } : result
    }
  }
  return r
}

// With wait: 'all' the answer is one region's, and each region changes window on its own
// clock: at a boundary the counts reported for one window can come from two regions. That no
// region loses a count there is tested below instead.
const ONE_CLOCK = 'concurrent requests across window boundaries lose no counts'

export type RegionSizes = ReadonlyArray<2 | 3>

/** The shared suites on stores with `sizes` members. */
export function describeMultiRegionSuites(t: TestApi, kinds: MemberKind[], sizes: RegionSizes, bucketExpiresAt: (first: HitLimitStore, key: string) => number | null): void {
  const members = (n: number) => kinds.slice(0, n).map(kind => kind.create())
  for (const [n, wait] of sizes.flatMap(n => [[n, 'first'], [n, 'all']] as const)) {
    const name = `multiRegionStore (${kinds.slice(0, n).map(kind => kind.name).join(' + ')}, wait: '${wait}')`
    const firsts = new WeakMap<object, HitLimitStore>()
    const create = () => {
      const stores = members(n)
      const store = multiRegionStore({ stores, wait, logger: quiet })
      firsts.set(store, stores[0])
      return store
    }
    describeStore(t, { name, create })
    describeAlgorithms(t, { name, create })
    const it = Object.assign((title: string, ...rest: any[]) => title === ONE_CLOCK && wait === 'all' ? undefined : (t.it as any)(title, ...rest), t.it)
    describeSliding({ ...t, it }, { name, create, tolerance: 100 })
    describeBanExpiry(t, { name, create, tolerance: 100 })
    describeCostAndPeek(t, { name, create, resetAtTolerance: 10 })
    describeTokenBucket(t, { name, create, bucketExpiresAt: (store, key) => bucketExpiresAt(firsts.get(store)!, key) })
    // Two regions that count on their own, and a down switch for all members at once
    let regions: Region[] = []
    describeDone(t, {
      name, algorithms: ['hit', 'hitSliding', 'hitBucket'], available: () => true,
      create: () => {
        const own = members(n).map(store => region(store))
        regions.push(...own)
        return multiRegionStore({ stores: own, wait, logger: quiet })
      },
      outage: {
        stop: async () => { for (const r of regions) r.down = true },
        start: async () => { for (const r of regions) r.down = false }
      }
    })
    describeOptionsOnStore(t, name, async () => ({ store: create() }), async () => true)
  }
}

/** What only this store does. */
export function describeMultiRegion(t: TestApi, kinds: MemberKind[]): void {
  const { describe, it, expect } = t
  describe('multiRegionStore', () => {
    const near = () => region(kinds[0].create())
    const far = (delay = 150) => region(kinds[1].create(), delay)
    const limiter = (store: HitLimitStore, options: HitLimitOptions<unknown> = {}) => {
      const config = resolveConfig<unknown>({ limit: 10, window: '1h', store, ...options, key: () => 'k' }, store, () => 'k')
      return { ...limiterControls(config), check: () => checkLimit(config, {}), config }
    }

    it("wait: 'first' answers from the nearest member; the far one still counts", async () => {
      const [a, b] = [near(), far(300)]
      const store = multiRegionStore({ stores: [b, a], logger: quiet })
      const started = Date.now()
      expect((await store.hit('k', 60_000, 5)).count).toBe(1)
      expect(Date.now() - started).toBeLessThan(200)
      expect(b.inner.supportsCost).toBe(true)
      await until(async () => (await b.inner.peek!('k'))?.count === 1, 'the far region counts')
      await store.shutdown!()
    })

    it("wait: 'all' waits for every member and gives the strictest result", async () => {
      const [a, b] = [near(), far()]
      await b.inner.hit('k', 60_000, 5, 5)
      const late = (await a.inner.hit('k', 90_000, 5, 1)).resetAt
      const store = multiRegionStore({ stores: [a, b], wait: 'all', logger: quiet })
      const started = Date.now()
      const r = await store.hit('k', 60_000, 5)
      expect(Date.now() - started).toBeGreaterThanOrEqual(140)
      expect(r.count).toBe(6)
      expect(r.resetAt).toBeLessThan(late) // region a is not over its limit: only b's window counts
      // With both over the limit, the key is free when the later window ends
      expect((await store.hit('k', 60_000, 1)).resetAt).toBe(late)
      expect((await store.peek!('k'))!.count).toBe(7)
      await store.ban!('k', 10_000)
      await a.inner.ban!('k', 50_000)
      expect(await store.banExpiresAt!('k')).toBeGreaterThan(Date.now() + 40_000)
      await b.inner.reset('k')
      expect(await store.isBanned!('k')).toBe(true)
      expect(await store.recordViolation!('v', 60_000)).toBe(1)
      await store.shutdown!()
    })

    for (const wait of ['first', 'all'] as const) {
      it(`wait: '${wait}': a denied request takes nothing from a region that had room`, async () => {
        const [a, b] = [near(), far(30)]
        const store = multiRegionStore({ stores: [a, b], wait, logger: quiet })
        await a.inner.hitBucket!('k', 5, 1e-9, 5)
        await a.inner.hitSliding!('k', 86_400_000, 5, 5)
        expect((await store.hitBucket!('k', 5, 1e-9, 2)).allowed).toBe(false)
        expect((await store.hitSliding!('k', 86_400_000, 5, 2)).allowed).toBe(false)
        if (wait === 'first') await until(() => b.calls.filter(c => c === 'hitBucket').length === 2 && b.calls.filter(c => c === 'hitSliding').length === 2, 'given back')
        await sleep(60)
        expect((await b.inner.hitBucket!('k', 5, 1e-9, 0)).tokens).toBeGreaterThanOrEqual(5 - 1e-3)
        expect((await b.inner.hitSliding!('k', 86_400_000, 5, 0)).current).toBe(0)
        await store.shutdown!()
      })

      it(`wait: '${wait}': a failing member is skipped and logged once per outage`, async () => {
        const [a, b, c] = [near(), far(0), region(kinds[2].create())]
        const lines: Array<[string, string, any]> = []
        const logger = { ...quiet, info: (m: string, meta?: any) => { lines.push(['info', m, meta]) }, warn: (m: string, meta?: any) => { lines.push(['warn', m, meta]) } }
        const store = multiRegionStore({ stores: [a, b, c], wait, logger })
        for (let outage = 1; outage <= 2; outage++) {
          b.down = true
          const base = (await a.inner.peek!('k'))?.count ?? 0
          const parallel = await Promise.all(Array.from({ length: 5 }, () => store.hit('k', 60_000, 100)))
          expect(Math.max(...parallel.map(r => r.count))).toBe(base + 5)
          for (let i = 0; i < 5; i++) await store.hit('k', 60_000, 100)
          await sleep(20)
          expect(lines.filter(([level]) => level === 'warn').length).toBe(outage)
          const [, message, meta] = lines.filter(([level]) => level === 'warn')[outage - 1]
          expect(message).toBe('hitlimit: a region failed, counting on the others')
          expect(meta).toEqual({ region: 1, error: expect.any(StoreError) })
          b.down = false
          await store.hit('k', 60_000, 100)
          await until(() => lines.filter(([level]) => level === 'info').length === outage, 'recovery logged')
        }
        // The missed hits are not replayed: 2 of 22 reached the region
        await until(async () => (await b.inner.peek!('k'))?.count === 2, 'region b counts again')
        await store.shutdown!()
      })
    }

    it("wait: 'all': no region loses a count across window boundaries", async () => {
      const [a, b] = [near(), region(kinds[2].create())]
      const store = multiRegionStore({ stores: [a, b], wait: 'all', logger: quiet })
      const counted = [0, 0]
      for (const [i, r] of [a, b].entries()) {
        const { hitSliding } = r
        r.hitSliding = async (...args) => {
          const result = await hitSliding!(...args)
          seen[i].set(result.window, Math.max(seen[i].get(result.window) ?? 0, result.current))
          return result
        }
      }
      const seen = [new Map<number, number>(), new Map<number, number>()]
      for (let round = 0; round < 30; round++) await Promise.all(Array.from({ length: 32 }, () => store.hitSliding!('k', 20, 1_000_000, 1)))
      for (const i of [0, 1]) for (const n of seen[i].values()) counted[i] += n
      expect(counted).toEqual([960, 960])
    })

    it('without a logger the failure is printed with console.warn, once', async () => {
      const [a, b] = [near(), far(0)]
      b.down = true
      const printed: string[] = []
      const warn = console.warn
      console.warn = (...args: unknown[]) => { printed.push(args.join(' ')) }
      try {
        const store = multiRegionStore({ stores: [a, b], wait: 'all' })
        for (let i = 0; i < 3; i++) await store.hit('k', 1000, 5)
      } finally { console.warn = warn }
      expect(printed.length).toBe(1)
      expect(printed[0]).toContain('region down')
    })

    it('a logger that throws and a member that throws synchronously change nothing', async () => {
      const bad = { ...quiet, warn() { throw new Error('logger') } }
      const broken = region(kinds[1].create())
      broken.hit = () => { throw new Error('sync') }
      const store = multiRegionStore({ stores: [near(), broken], wait: 'all', logger: bad })
      expect((await store.hit('k', 1000, 5)).count).toBe(1)
    })

    it('when every member fails: a StoreError with each reason, and fallback keeps limiting', async () => {
      const [a, b] = [near(), far(0)]
      a.down = b.down = true
      for (const wait of ['first', 'all'] as const) {
        const store = multiRegionStore({ stores: [a, b], wait, logger: quiet })
        for (const call of [() => store.hit('k', 1000, 1), () => store.reset('k'), () => store.ban!('k', 1000), () => store.isBanned!('k')]) {
          const error = await Promise.resolve(call()).then(() => null, (err: unknown) => err) as StoreError
          expect(error).toBeInstanceOf(StoreError)
          expect(error.message).toBe('multiRegionStore: every region failed: region down; region down')
        }
        const l = limiter(store, { limit: 2, fallback: true })
        expect([(await l.check()).allowed, (await l.check()).allowed, (await l.check()).allowed]).toEqual([true, true, false])
        await l.penalty('k')
      }
    })

    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      it(`reset, penalty and reward reach every member and wait for all: ${algorithm}`, async () => {
        const [a, b] = [near(), far(40)]
        const store = multiRegionStore({ stores: [a, b], logger: quiet })
        const l = limiter(store, { algorithm })
        const alone = (r: Region) => limiter(r.inner, { algorithm })
        // Region b already counted 6 that a missed
        await alone(b).penalty('k', 6)
        await l.penalty('k', 5)
        expect((await alone(a).get('k'))!.remaining).toBe(5)
        expect((await alone(b).get('k'))!.remaining).toBe(0)
        await l.reward('k', 2)
        expect((await alone(a).get('k'))!.remaining).toBe(7)
        // The fixed window counts a penalty past the limit (11 of 10, less 2); the others end at it
        expect((await alone(b).get('k'))!.remaining).toBe(algorithm === 'fixed-window' ? 1 : 2)
        // A hit still on its way to a slow region does not come in after the reset
        await l.check()
        await l.reset('k')
        expect([await alone(a).get('k'), await alone(b).get('k')]).toEqual([null, null])
        await sleep(100)
        expect(await alone(b).get('k')).toBeNull()
        await store.shutdown!()
      })

      it(`penalty during the outage of one member, and under fallback: ${algorithm}`, async () => {
        const [a, b] = [near(), far(0)]
        b.down = true
        const l = limiter(multiRegionStore({ stores: [a, b], logger: quiet }), { algorithm, fallback: true })
        await l.penalty('k', 4)
        expect((await limiter(a.inner, { algorithm }).get('k'))!.remaining).toBe(6)
      })
    }

    it('a ban reaches every member, and waits for all', async () => {
      const [a, b] = [near(), far(40)]
      const store = multiRegionStore({ stores: [a, b], logger: quiet })
      const l = limiter(store, { limit: 1, ban: { threshold: 2, duration: '10m' } })
      for (let i = 0; i < 3; i++) await l.check()
      expect([await a.inner.isBanned!('k'), await b.inner.isBanned!('k')]).toEqual([true, true])
      await store.shutdown!()
    })

    it('a refund reaches the slow member after the hit it gives back', async () => {
      const [a, b] = [near(), region(kinds[1].create())]
      let first = true
      const hit = b.hit
      b.hit = async (...args) => { if (first) { first = false; await sleep(80) } return hit(...args) }
      const store = multiRegionStore({ stores: [a, b], logger: quiet })
      const l = limiter(store, { skipSuccessfulRequests: true })
      const result = await l.check()
      await settleResult(l.config, result, 200)
      expect([(await a.inner.peek!('k'))?.count ?? 0, (await b.inner.peek!('k'))?.count ?? 0]).toEqual([0, 0])
      await store.shutdown!()
    })

    it('offers what every member can do; anything else is a ConfigError when the limiter starts', async () => {
      const old = memoryStore() as any
      const plain: HitLimitStore = { hit: (k, w, l) => old.hit(k, w, l), reset: k => old.reset(k) }
      const store = multiRegionStore({ stores: [memoryStore(), plain] })
      expect(METHODS.filter(m => typeof store[m] === 'function')).toEqual(['hit', 'reset'])
      expect(store.supportsCost).toBeUndefined()
      expect(() => limiter(store, { algorithm: 'token-bucket' })).toThrow(ConfigError)
      expect(() => limiter(store, { cost: 2 })).toThrow(ConfigError)
      expect((await limiter(store).check()).allowed).toBe(true)
    })

    it('members with and without their own hitSliding count the same sliding window', async () => {
      const built = memoryStore() as any
      const without: HitLimitStore = { supportsCost: true, hit: (...a) => built.hit(...a), peek: k => built.peek(k), reset: k => built.reset(k) }
      const own = memoryStore()
      const l = limiter(multiRegionStore({ stores: [own, without], wait: 'all' }), { algorithm: 'sliding-window' })
      await l.check()
      await l.penalty('k', 3)
      await l.reward('k', 1)
      expect((await l.get('k'))!.remaining).toBe(7)
      expect((await limiter({ ...without, peek: k => own.peek!(k) }, { algorithm: 'sliding-window' }).get('k'))!.remaining).toBe(7)
    })

    it('wrong options are a ConfigError', () => {
      const one = memoryStore()
      for (const options of [undefined, {}, { stores: [] }, { stores: [one] }, { stores: [one, one] }, { stores: [one, {}] }, { stores: [one, null] }, { stores: [one, memoryStore()], wait: 'any' }]) {
        expect(() => multiRegionStore(options as any)).toThrow(ConfigError)
      }
    })
  })
}
