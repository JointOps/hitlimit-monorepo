// The definition of done for a store: points 2, 4, 5 and 6 of "Definition of done, per
// store" in the 2.1 design. Concurrency (200 parallel hits, limit 50, from one store and
// from two), outage (StoreError while the backend is down, counting again after), hostile
// keys (none bleeds into another) and shutdown (nothing left running). Every store added
// in 2.1 runs it. The test framework is passed in so the Node (vitest) and Bun (bun:test)
// packages run this exact file.
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { StoreError } from '@joint-ops/hitlimit-types'
import type { TestApi } from './cost-peek.suite.js'

/** A store method that runs an algorithm: hit (fixed window), hitSliding, hitBucket. */
export type DoneAlgorithm = 'hit' | 'hitSliding' | 'hitBucket'

export interface DoneCase {
  name: string
  /**
   * The algorithms the store must support. The concurrency test runs once for each, and
   * fails when the store lacks the method.
   */
  algorithms: readonly DoneAlgorithm[]
  create(): HitLimitStore | Promise<HitLimitStore>
  /** Whether the backend is there. Read when the tests start: each test returns early when it is false. */
  available(): boolean
  /** Create a second, independent store on the same backend and prefix, as another process would. */
  createPeer?(): HitLimitStore | Promise<HitLimitStore>
  /** Stop and start the backend, for the outage test. Omit where the test cannot control it. */
  outage?: { stop(): Promise<void>; start(): Promise<void> }
  /** For a store given a client: whether that client still answers a query. Asked after the store's shutdown(). */
  clientAlive?(): Promise<boolean>
}

/**
 * The hostile keys, the long one twice: a key cut short must not land on another key's count.
 * The last ones are pairs that differ only by case, accent or a trailing space.
 */
export const HOSTILE_KEYS: readonly string[] = ['', 'a'.repeat(1000), 'a'.repeat(999) + 'b', 'a b', 'a\nb', 'a\u0000b', 'a/b#c', 'ключ', 'a', 'A', 'é', 'e', 'a ']

/** A rejected key's error is a StoreError that says what is wrong with it: the key, its length, a byte or character it cannot hold. */
export const KEY_PROBLEM = /\bkey\b|too long|length|0x00|\bnul(l)? (byte|character)|invalid byte|encoding|character/i

const N = 200
const LIMIT = 50
const WINDOW = 60_000
/** How long one call may take before it counts as hung. */
const CALL_TIMEOUT = 15_000
/** How long the backend may take to answer again after `outage.start()`. */
const RECOVERY_TIMEOUT = 30_000

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
let seq = 0
const freshKey = () => `done-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function withTimeout<T>(p: Promise<T> | T, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms) })
  ]).finally(() => clearTimeout(timer))
}

/** The call's value, or the error it threw or rejected with. */
async function settle<T>(f: () => Promise<T> | T): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await withTimeout(Promise.resolve().then(f), CALL_TIMEOUT, 'call') }
  } catch (error) {
    return { error }
  }
}

/**
 * The store's own properties that are timers still holding the event loop open: referenced
 * and not cleared (Node keeps a cleared timer's hasRef() true and marks it destroyed).
 */
function openTimers(store: HitLimitStore): string[] {
  return Object.entries(store as unknown as Record<string, any>)
    .filter(([, v]) => v !== null && typeof v === 'object' && typeof v.hasRef === 'function' && v.hasRef() && v._destroyed !== true)
    .map(([name]) => name)
}

interface Algorithm {
  name: string
  /** One request with cost 1 and limit 50; true when it was allowed, by the rule the limiter applies to that method's result. */
  allowed(store: HitLimitStore, key: string): Promise<boolean>
}

const ALGORITHMS: Record<DoneAlgorithm, Algorithm> = {
  hit: {
    name: 'fixed window (hit)',
    allowed: async (store, key) => (await store.hit(key, WINDOW, LIMIT)).count <= LIMIT
  },
  hitSliding: {
    name: 'sliding window (hitSliding)',
    allowed: async (store, key) => (await store.hitSliding!(key, 3_600_000, LIMIT, 1)).allowed
  },
  hitBucket: {
    name: 'token bucket (hitBucket)',
    allowed: async (store, key) => (await store.hitBucket!(key, LIMIT, 0.000001, 1)).allowed
  }
}

const label = (key: string) => key.length > 12 ? `${JSON.stringify(key.slice(0, 4))}…${JSON.stringify(key.slice(-4))} (${key.length} chars)` : JSON.stringify(key)

export function describeDone(t: TestApi, c: DoneCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(`${c.name}: definition of done`, () => {
    let available = false
    let store: HitLimitStore
    let peer: HitLimitStore | undefined

    beforeAll(async () => {
      available = c.available()
      if (!available) return
      store = await c.create()
      peer = await c.createPeer?.()
    }, 30_000)

    afterAll(async () => {
      for (const s of [store, peer]) {
        if (s) {
          try { await s.shutdown?.() } catch { /* the backend may be gone */ }
        }
      }
    }, 30_000)

    for (const method of c.algorithms) {
      const algorithm = ALGORITHMS[method]
      it(`200 parallel hits with limit 50 allow exactly 50: ${algorithm.name}${c.createPeer ? ', 100 from each of two stores' : ''}`, async () => {
        if (!available) return
        for (const s of [store, peer]) {
          if (s !== undefined && typeof s[method] !== 'function') throw new Error(`the case declares ${method}, but the store has no ${method}`)
        }
        const key = freshKey()
        // Every request is started before any is awaited.
        const requests = Array.from({ length: N }, (_, i) => algorithm.allowed(peer !== undefined && i % 2 === 1 ? peer : store, key))
        const allowed = await Promise.all(requests)
        expect(allowed.filter(Boolean).length).toBe(LIMIT)
      }, 60_000)
    }

    it('hostile keys keep separate counts', async () => {
      if (!available) return
      // Keys may be left from an earlier run on a shared backend.
      for (const key of HOSTILE_KEYS) await settle(() => store.reset(key))
      // Key i is hit i + 1 times, the keys taking turns, so a count that bleeds into
      // another key shows in both.
      const outcomes = HOSTILE_KEYS.map(() => [] as Array<{ value: number } | { error: unknown }>)
      for (let round = 0; round < HOSTILE_KEYS.length; round++) {
        for (const [i, key] of HOSTILE_KEYS.entries()) {
          if (round > i) continue
          const r = await settle(() => store.hit(key, WINDOW, 1000))
          outcomes[i].push('value' in r ? { value: r.value.count } : r)
        }
      }
      const problems: string[] = []
      for (const [i, key] of HOSTILE_KEYS.entries()) {
        const counts = outcomes[i].map(o => 'value' in o ? o.value : null)
        const errors = outcomes[i].flatMap(o => 'error' in o ? [o.error] : [])
        const own = Array.from({ length: i + 1 }, (_, n) => n + 1)
        if (errors.length === 0) {
          if (JSON.stringify(counts) !== JSON.stringify(own)) problems.push(`${label(key)} counted ${JSON.stringify(counts)}, not ${JSON.stringify(own)}`)
          continue
        }
        if (key === 'a') problems.push(`'a' was rejected: ${String((errors[0] as any)?.message ?? errors[0])}`)
        else if (errors.length !== outcomes[i].length) problems.push(`${label(key)} was rejected on some hits only: ${JSON.stringify(counts)}`)
        for (const err of errors) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!(err instanceof StoreError)) problems.push(`${label(key)} was rejected with ${(err as any)?.name ?? typeof err}, not a StoreError: ${msg}`)
          else if (!KEY_PROBLEM.test(msg)) problems.push(`${label(key)} was rejected with an error that does not name the key problem: ${msg}`)
        }
      }
      // Thrown as it is, so the whole list shows in either framework's report.
      if (problems.length > 0) throw new Error(`hostile keys:\n${problems.join('\n')}`)
    }, 60_000)

    it('shutdown leaves nothing open', async () => {
      if (!available) return
      const s = await c.create()
      await s.hit(freshKey(), WINDOW, 10)
      await s.shutdown?.()
      expect(openTimers(s)).toEqual([])
      // A second shutdown does not throw.
      await s.shutdown?.()
      // The client the store was given is the caller's, still open.
      if (c.clientAlive) expect(await c.clientAlive()).toBe(true)
    }, 30_000)

    const outage = c.outage
    if (outage) {
      it('fails with StoreError while the backend is down and recovers after', async () => {
        if (!available) return
        const s = await c.create()
        const key = freshKey()
        try {
          expect((await s.hit(key, WINDOW, 1000)).count).toBe(1)
          await outage.stop()
          let down: { value: unknown } | { error: unknown }
          try {
            down = await settle(() => s.hit(key, WINDOW, 1000))
          } finally {
            await outage.start()
          }
          expect('error' in down ? down.error : down.value).toBeInstanceOf(StoreError)
          // Counting returns to the store: the first call that answers, then exactly one more.
          const deadline = Date.now() + RECOVERY_TIMEOUT
          let first: number | undefined
          while (first === undefined) {
            const r = await settle(() => s.hit(key, WINDOW, 1000))
            if ('value' in r) first = r.value.count
            else if (Date.now() > deadline) throw new Error(`the store did not answer within ${RECOVERY_TIMEOUT} ms of the backend starting again: ${String((r.error as any)?.message ?? r.error)}`)
            else await sleep(200)
          }
          expect((await s.hit(key, WINDOW, 1000)).count).toBe(first + 1)
        } finally {
          try { await s.shutdown?.() } catch { /* already reported */ }
        }
      }, CALL_TIMEOUT + RECOVERY_TIMEOUT + 30_000)
    }
  })
}
