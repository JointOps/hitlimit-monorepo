import type {
  HitLimitLogger, HitLimitStore, HitWithBanResult, BucketResult, SlidingResult, StoreResult
} from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { EVERY_MEMBER, type EveryMember } from '../core/members.js'

// Several stores used as one, for an app that runs in several regions with a store near
// each. Every call goes to every member at once. What differs per call is who is waited for
// (the first to answer, or all) and how the answers become one (the strictest).

type Method = 'hit' | 'peek' | 'hitBucket' | 'hitSliding' | 'reset' | 'isBanned' | 'banExpiresAt' | 'ban' | 'recordViolation'
type AnyFn = (...args: any[]) => any

const OPTIONAL = ['peek', 'hitBucket', 'hitSliding', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation'] as const

export interface MultiRegionStoreOptions {
  /** The regions' stores, two or more, of any kind. Their order does not matter. */
  stores: HitLimitStore[]
  /**
   * `'first'` (default): answer with the first store that responds, normally the nearest; the
   * others count in the background. Clients that use two regions at once can get slightly
   * more than the limit. `'all'`: wait for every store and give the strictest answer: never
   * more than the limit, but a burst can get fewer with a fixed window.
   */
  wait?: 'first' | 'all'
  /** Told when a region fails and when it answers again, once per outage. Default: `console.warn` for a failure */
  logger?: HitLimitLogger
}

const isThenable = (value: unknown): value is Promise<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as Promise<unknown>).then === 'function'

// Copied: a store may reuse one result object for every call (the memory store does)
const detach = (value: any): any => value !== null && typeof value === 'object' ? { ...value } : value

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** One of the stores: remembers whether it is failing, and what is still on its way to it. */
class Member {
  private failing = false
  private failedAt = 0
  private calls = 0
  // The last unfinished counting call per key
  private readonly counting = new Map<string, Promise<unknown>>()

  constructor(
    private readonly store: HitLimitStore,
    private readonly onFail: (error: unknown) => void,
    private readonly onRecover: () => void
  ) {}

  /**
   * Calls the store. What takes something back (a reset, a refund) waits for the counting
   * calls on the key that are still on their way: arriving first, it would find nothing.
   */
  async call(method: Method, args: any[]): Promise<any> {
    const key = args[0] as string
    const takesBack = method === 'reset' || (typeof args[3] === 'number' && args[3] < 0)
    if (takesBack) await this.counting.get(key)
    const started = ++this.calls
    try {
      const result = (this.store[method] as AnyFn)(...args)
      let value = result
      if (isThenable(result)) {
        if (!takesBack && method !== 'peek' && method !== 'isBanned' && method !== 'banExpiresAt') this.track(key, result)
        value = await result
      }
      value = detach(value)
      // Only a call made after the last failure shows that the store is back
      if (this.failing && started > this.failedAt) {
        this.failing = false
        this.onRecover()
      }
      return value
    } catch (error) {
      this.failedAt = this.calls
      if (!this.failing) {
        this.failing = true
        this.onFail(error)
      }
      throw error
    }
  }

  private track(key: string, call: Promise<unknown>): void {
    const last = Promise.allSettled([this.counting.get(key), call]).then(() => {
      if (this.counting.get(key) === last) this.counting.delete(key)
    })
    this.counting.set(key, last)
  }

  shutdown(): Promise<void> | void {
    return this.store.shutdown?.()
  }
}

const highest = (values: number[]): number => Math.max(...values)

/** The strictest of several answers to one call. */
const STRICTEST: Record<Method, (values: any[], args: any[]) => any> = {
  hit(values: StoreResult[], [, , limit]) {
    const count = highest(values.map(v => v.count))
    // Over the limit in several regions: the key is free once the last of them is
    const over = values.filter(v => v.count > limit)
    return { count, resetAt: highest((over.length > 0 ? over : values.filter(v => v.count === count)).map(v => v.resetAt)) }
  },
  peek(values: Array<StoreResult | null>) {
    const live = values.filter(v => v !== null)
    if (live.length === 0) return null
    const count = highest(live.map(v => v.count))
    return { count, resetAt: highest(live.filter(v => v.count === count).map(v => v.resetAt)) }
  },
  hitBucket: (values: BucketResult[]) => ({
    allowed: values.every(v => v.allowed),
    tokens: Math.min(...values.map(v => v.tokens)),
    retryAfterMs: highest(values.map(v => v.retryAfterMs))
  }),
  hitSliding(values: SlidingResult[], [, windowMs]) {
    const used = (v: SlidingResult) => v.previous * (1 - v.elapsedMs / windowMs) + v.current
    const denied = values.filter(v => !v.allowed)
    return (denied.length > 0 ? denied : values).reduce((a, b) => used(b) > used(a) ? b : a)
  },
  isBanned: (values: boolean[]) => values.includes(true),
  banExpiresAt(values: Array<number | null>) {
    const bans = values.filter(v => v !== null)
    return bans.length === 0 ? null : highest(bans)
  },
  recordViolation: highest,
  ban: () => undefined,
  reset: () => undefined
}

class MultiRegionStore {
  supportsCost?: boolean

  constructor(private readonly members: Member[], stores: HitLimitStore[], private readonly waitForAll: boolean) {
    const all = (test: (store: HitLimitStore) => boolean) => stores.every(test)
    // Offered only when every member has it, so the start-up checks see what all can do
    const self = this as unknown as Record<string, AnyFn>
    for (const method of OPTIONAL) {
      if (all(store => typeof store[method] === 'function')) self[method] = (...args: any[]) => this.call(method, args)
    }
    if (self.ban && self.recordViolation && self.banExpiresAt) self.hitWithBan = this.countWithBan
    if (all(store => store.supportsCost === true)) this.supportsCost = true
  }

  hit(...args: any[]): Promise<StoreResult> {
    return this.call('hit', args)
  }

  reset(key: string): Promise<void> {
    return this.call('reset', [key])
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.members.map(member => member.shutdown()))
  }

  /** See core/members.ts. Each member is seen with the methods all of them have, so all count the same way. */
  [EVERY_MEMBER]: EveryMember = async (run) => {
    await this.all(this.members.map(member => {
      const view: any = { supportsCost: this.supportsCost }
      for (const method of ['hit', 'reset', ...OPTIONAL] as const) {
        if (typeof (this as any)[method] === 'function') view[method] = (...args: any[]) => member.call(method, args)
      }
      return run(view)
    }))
  }

  private async call(method: Method, args: any[]): Promise<any> {
    const cost = args[3] as number | undefined
    const calls = this.members.map(member => member.call(method, args))
    if (this.waitForAll || method === 'reset' || method === 'ban' || (cost !== undefined && cost < 0)) {
      const answer = STRICTEST[method](await this.all(calls), args)
      if (answer?.allowed === false) await this.giveBack(method, args, calls)
      return answer
    }
    const answer = await this.first(calls)
    // The other members' calls finish in the background
    if (answer?.allowed === false) void this.giveBack(method, args, calls)
    return answer
  }

  /** A denied request takes nothing: what members with room took goes back. */
  private async giveBack(method: Method, args: any[], calls: Promise<any>[]): Promise<void> {
    await Promise.all(calls.map(async (call, i) => {
      try {
        const { allowed, window } = await call
        const [key, a, b, cost] = args
        if (allowed && cost > 0) await this.members[i].call(method, method === 'hitSliding' ? [key, a, b, -cost, window] : [key, a, b, -cost])
      } catch { /* this member failed, and said so */ }
    }))
  }

  private first(calls: Promise<any>[]): Promise<any> {
    return Promise.any(calls).catch((error: AggregateError) => { throw failed(error.errors) })
  }

  private async all(calls: Promise<any>[]): Promise<any[]> {
    const results = await Promise.allSettled(calls)
    const values = results.filter(r => r.status === 'fulfilled').map(r => r.value)
    if (values.length === 0) throw failed(results.map(r => (r as PromiseRejectedResult).reason))
    return values
  }

  // Separate calls, so that a ban is one ban() for every member, whichever counted most
  private async countWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    const store = this as unknown as Required<HitLimitStore>
    const until = await store.banExpiresAt(key)
    if (until !== null) return { count: 0, resetAt: until, banned: true, violations: 0, banExpiresAt: until }
    const { count, resetAt } = await store.hit(key, windowMs, limit)
    if (count <= limit) return { count, resetAt, banned: false, violations: 0, banExpiresAt: 0 }
    const violations = await store.recordViolation(key, banDurationMs)
    if (violations < banThreshold) return { count, resetAt, banned: false, violations, banExpiresAt: 0 }
    const banExpiresAt = Date.now() + banDurationMs
    await store.ban(key, banDurationMs)
    return { count, resetAt, banned: true, violations, banExpiresAt }
  }
}

function failed(errors: unknown[]): StoreError {
  return new StoreError(`multiRegionStore: every region failed: ${errors.map(messageOf).join('; ')}`, errors[0] instanceof Error ? errors[0] : undefined)
}

function tell(logger: HitLimitLogger | undefined, level: 'info' | 'warn', message: string, meta: Record<string, unknown>): void {
  if (logger === undefined) {
    if (level === 'warn') console.warn(`${message} (stores[${meta.region}]: ${messageOf(meta.error)})`)
    return
  }
  try {
    const returned = logger[level](message, meta) as unknown
    if (isThenable(returned)) returned.then(undefined, () => {})
  } catch { /* logging must never fail the request */ }
}

/**
 * Uses the stores of several regions as one: each request is counted in all of them, so a
 * client has one limit wherever it connects. Regions that fail are skipped (the hits they
 * miss are not replayed); when all fail, calls fail with a `StoreError`.
 */
export function multiRegionStore(options: MultiRegionStoreOptions): HitLimitStore {
  const { stores, wait = 'first', logger } = options ?? {}
  if (!Array.isArray(stores) || stores.length < 2) {
    throw new ConfigError('multiRegionStore: stores must be an array of two or more stores, one per region')
  }
  stores.forEach((store, i) => {
    if (typeof store?.hit !== 'function' || typeof store.reset !== 'function') throw new ConfigError(`multiRegionStore: stores[${i}] is not a store`)
    if (stores.indexOf(store) !== i) throw new ConfigError(`multiRegionStore: stores[${i}] is the same store as stores[${stores.indexOf(store)}], so every request would count twice in it`)
  })
  if (wait !== 'first' && wait !== 'all') throw new ConfigError(`multiRegionStore: wait must be 'first' or 'all' (got ${String(wait)})`)
  const members = stores.map((store, region) => new Member(
    store,
    error => tell(logger, 'warn', 'hitlimit: a region failed, counting on the others', { region, error }),
    () => tell(logger, 'info', 'hitlimit: a region answers again', { region })
  ))
  return new MultiRegionStore(members, stores, wait === 'all') as HitLimitStore
}
