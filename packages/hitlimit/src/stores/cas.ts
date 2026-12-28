import { createHash } from 'node:crypto'
import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { bucketStep, slideStep } from './sql/sqlite.js'

// The store behind DynamoDB, etcd and Memcached: servers that cannot run the counting
// themselves but can write a value only if nobody changed it since it was read
// (compare-and-swap). A call reads the state, works out the new one here and writes it on
// that condition; when another process was faster, it reads again.
//
// Calls for one key in this process never compete with each other: while one write is under
// way the others wait, and are then applied in order and stored by a single write, each with
// its own result. So the number of writers on a key is the number of processes, not the
// number of requests, and 200 requests at once need a few writes instead of 200 retries.
//
// Time is this process's clock (these servers offer none inside a write). Every state
// carries when it expires, checked on every read: the server's own expiry only cleans up.

/** What a state is for: fixed-window hits, a ban, violations, a token bucket, a sliding window. */
export type Kind = 'h' | 'b' | 'v' | 't' | 's'
export const KINDS: readonly Kind[] = ['h', 'b', 'v', 't', 's']

/**
 * Hits and violations: [count, resetAt]. Ban: [expiresAt]. Token bucket: [tokens, updatedAt,
 * expiresAt]. Sliding window: [window index, window ms, current, previous, expiresAt].
 * The last number is always when it expires (ms since the epoch).
 */
export type State = number[]

export interface Stored {
  state: State
  /** What `write` compares: it stores only if the server still holds exactly what was read. */
  token: unknown
}

interface Call { over: boolean }
interface Waiting {
  call: Call
  step: (state: State | null, now: number) => { result: unknown, next?: State }
  resolve: (value: any) => void
  reject: (err: unknown) => void
}

// Another process writing the same key makes a write fail and be tried again, after a short
// random pause. Each failure means some other process succeeded.
const ATTEMPTS = 50

export const expiresAt = (state: State): number => state[state.length - 1]
const live = (state: State | null | undefined, now: number): State | null =>
  state != null && expiresAt(state) > now ? state : null

/** A key too long or not allowed on the server, as 64 characters. */
export const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex')

const DEFAULT_TIMEOUT = 2000

export function checkTimeout(name: string, timeout: unknown): number {
  if (timeout === undefined) return DEFAULT_TIMEOUT
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new ConfigError(`${name}: timeout must be a number of ms above 0`)
  }
  return timeout
}

/** The sliding and bucket steps never go back in time: another process's clock may be ahead of this one's. */
const latest = (now: number, seen: number | undefined): number => seen !== undefined && seen > now ? seen : now

const count = (windowMs: number, cost: number) => (state: State | null, now: number): { result: StoreResult, next?: State } => {
  if (state === null) {
    if (cost <= 0) return { result: { count: 0, resetAt: now + windowMs } }
    return { result: { count: cost, resetAt: now + windowMs }, next: [cost, now + windowMs] }
  }
  const total = Math.max(0, state[0] + cost)
  return { result: { count: total, resetAt: state[1] }, next: total === state[0] ? undefined : [total, state[1]] }
}

const slide = (windowMs: number, limit: number, cost: number, window?: number) => (state: State | null, now: number): { result: SlidingResult, next?: State } => {
  const row = state === null ? null : { win: state[0], ms: state[1], curr: state[2], prev: state[3] }
  const at = latest(now, row !== null && row.ms === windowMs ? row.win * windowMs : undefined)
  const { result, write } = slideStep(row, at, windowMs, limit, cost, window)
  return { result, next: write as State | undefined }
}

const bucket = (capacity: number, refillPerMs: number, cost: number) => (state: State | null, now: number): { result: BucketResult, next?: State } => {
  const at = latest(now, state?.[1])
  const { result, write, remove } = bucketStep(state === null ? null : { tokens: state[0], updated_at: state[1] }, at, capacity, refillPerMs, cost)
  // A full bucket reads the same as none: stored as already expired
  return { result, next: remove === true ? [capacity, at, now] : write as State | undefined }
}

export abstract class CasStore implements HitLimitStore {
  readonly supportsCost = true
  private readonly waiting = new Map<string, Waiting[]>()

  constructor(protected readonly name: string, protected readonly timeout: number) {}

  /** The state the server holds, expired or not, or null. */
  protected abstract read(kind: Kind, key: string): Promise<Stored | null>
  /** Stores `state` if the server still holds what `token` was read with (null: nothing). False when it does not. */
  protected abstract write(kind: Kind, key: string, state: State, token: unknown): Promise<boolean>
  protected abstract remove(key: string): Promise<unknown>
  /** Runs before a call's first request. */
  protected ready(): Promise<void> | void {}
  /** A clearer error for one the client threw, or undefined. */
  protected explain(_err: unknown): StoreError | undefined { return undefined }

  /** One store call: fails with a StoreError when anything goes wrong or no answer comes in time. */
  protected async call<T>(run: (call: Call) => Promise<T>): Promise<T> {
    const call: Call = { over: false }
    try {
      return await this.timed(async () => {
        const ready = this.ready()
        if (ready !== undefined) await ready
        return run(call)
      })
    } catch (err) {
      if (err instanceof StoreError || err instanceof ConfigError) throw err
      throw this.explain(err) ?? new StoreError(`${this.name}: the call failed: ${(err as Error)?.message || String(err)}`, err as Error)
    } finally {
      call.over = true
    }
  }

  private async timed<T>(run: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new StoreError(`${this.name}: no answer within ${this.timeout} ms`)), this.timeout)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The live state, without waiting for this process's own writes under way. */
  private load(kind: Kind, key: string): Promise<State | null> {
    return this.call(async () => live((await this.read(kind, key))?.state, Date.now()))
  }

  /** Reads the state, applies `step` and stores what it says. */
  protected change<T>(call: Call, kind: Kind, key: string, step: (state: State | null, now: number) => { result: T, next?: State }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: Waiting = { call, step, resolve, reject }
      const id = kind + key
      const queue = this.waiting.get(id)
      if (queue !== undefined) {
        queue.push(entry)
        return
      }
      const own = [entry]
      this.waiting.set(id, own)
      void this.drain(kind, key, id, own)
    })
  }

  private async drain(kind: Kind, key: string, id: string, queue: Waiting[]): Promise<void> {
    while (queue.length > 0) {
      const batch = queue.splice(0)
      try {
        await this.apply(kind, key, batch)
      } catch (err) {
        for (const entry of batch) entry.reject(err)
      }
    }
    this.waiting.delete(id)
  }

  private async apply(kind: Kind, key: string, batch: Waiting[]): Promise<void> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(50, 2 ** attempt)))
      // A call that has already failed (its time was up) is not counted
      const entries = batch.filter(entry => !entry.call.over)
      if (entries.length === 0) return
      const stored = await this.timed(() => this.read(kind, key))
      const now = Date.now()
      let state = live(stored?.state, now)
      let last: State | undefined
      const results = entries.map(entry => {
        const { result, next } = entry.step(state, now)
        if (next !== undefined) {
          last = next
          state = live(next, now)
        }
        return result
      })
      if (last === undefined || await this.timed(() => this.write(kind, key, last!, stored === null ? null : stored.token))) {
        entries.forEach((entry, i) => entry.resolve(results[i]))
        return
      }
    }
    throw new StoreError(`${this.name}: other processes kept changing this key (tried ${ATTEMPTS} times); the request was not counted`)
  }

  hit(key: string, windowMs: number, _limit: number, cost = 1): Promise<StoreResult> {
    if (cost !== 0) return this.call(call => this.change(call, 'h', key, count(windowMs, cost)))
    return this.load('h', key).then(state => state === null ? { count: 0, resetAt: Date.now() + windowMs } : { count: state[0], resetAt: state[1] })
  }

  peek(key: string): Promise<StoreResult | null> {
    return this.load('h', key).then(state => state === null ? null : { count: state[0], resetAt: state[1] })
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    const step = slide(windowMs, limit, cost, window)
    if (cost !== 0) return this.call(call => this.change(call, 's', key, step))
    return this.load('s', key).then(state => step(state, Date.now()).result)
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    const step = bucket(capacity, refillPerMs, cost)
    if (cost !== 0) return this.call(call => this.change(call, 't', key, step))
    return this.load('t', key).then(state => step(state, Date.now()).result)
  }

  isBanned(key: string): Promise<boolean> {
    return this.load('b', key).then(state => state !== null)
  }

  banExpiresAt(key: string): Promise<number | null> {
    return this.load('b', key).then(state => state === null ? null : state[0])
  }

  private banFor(key: string, durationMs: number): Promise<number> {
    return this.call(call => this.change(call, 'b', key, (_state, now) => ({ result: now + durationMs, next: [now + durationMs] })))
  }

  async ban(key: string, durationMs: number): Promise<void> {
    await this.banFor(key, durationMs)
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.call(call => this.change(call, 'v', key, count(windowMs, 1))).then(r => r.count)
  }

  // Each part is exact on its own; together they are several calls, as in the MongoDB store
  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    const until = await this.banExpiresAt(key)
    if (until !== null) return { count: 0, resetAt: until, banned: true, violations: 0, banExpiresAt: until }
    const { count, resetAt } = await this.hit(key, windowMs, limit)
    if (count <= limit) return { count, resetAt, banned: false, violations: 0, banExpiresAt: 0 }
    const violations = await this.recordViolation(key, banDurationMs)
    if (violations < banThreshold) return { count, resetAt, banned: false, violations, banExpiresAt: 0 }
    const banExpiresAt = await this.banFor(key, banDurationMs)
    return { count, resetAt, banned: true, violations, banExpiresAt }
  }

  reset(key: string): Promise<void> {
    return this.call(async () => { await this.remove(key) })
  }

  shutdown(): void {
    // Nothing of its own is open: the client belongs to whoever created it.
  }
}
