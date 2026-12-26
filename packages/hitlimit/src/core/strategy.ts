import type {
  BucketResult,
  HitLimitInfo,
  HitLimitLogger,
  HitLimitResult,
  HitLimitStore,
  ResolvedConfig,
  ResolvedLimitRule,
  SlidingResult,
  StoreResult
} from '@joint-ops/hitlimit-types'
import { parseWindow } from './utils.js'
import { buildHeaders } from './headers.js'
import { buildBody } from './response.js'
import { banKeys, recordRejection } from './ban.js'
import { noteBlockEnd } from './block-cache.js'
import { inLine, markDropped, pause, waitForSlot, waiting, type AbortHook, type QueueEstimate } from './queue.js'
import type { FallbackStore } from './fallback.js'
import type { RequestLimits } from './limits.js'

// How a request is counted: fixed window with a cost, sliding window, token bucket.
//
// Every counter answers in the shape of a store result, measured against `limit`:
// the request is allowed when `count <= limit`, and `limit - count` is what is left.
// A blocked request has counted nothing (it was refunded or never taken), so blocked
// traffic cannot push the reset later. Counters return a plain value whenever the
// store does, so the synchronous fast paths of the adapters stay synchronous.
//
// The default configuration (fixed window, cost 1, no `limits`) does not use any of
// this: the adapters call the store directly, exactly as before.

/** What a counter's `hit` answers: a store result, plus the sliding window it counted in when the store said so. */
export interface CountResult extends StoreResult {
  /** Native sliding window: the index of the window the request was counted in (pass it to `refund`) */
  window?: number
  /** Blocked: when the request would fit, to the ms (`resetAt` is that rounded up to whole seconds, for the headers). Used by the queue. */
  retryAt?: number
  /** Token bucket, allowed: when everything counted before this request has drained (ms). Used by the leaky bucket. */
  drainedAt?: number
}

/** What the adapters' simple path calls instead of `store.hit` when a feature needs it. */
export interface Counter {
  /** True when every call returns a plain value (the store is synchronous). */
  isSync?: boolean
  /**
   * Count `cost` (default: the static `cost` option) and say whether it fits. Blocked requests
   * count nothing. `now` (default `Date.now()`) picks the sliding window's slot.
   */
  hit(key: string, windowMs: number, limit: number, cost?: number, now?: number): CountResult | Promise<CountResult>
  /** What `hit` would answer, without counting. */
  peek(key: string, windowMs: number, limit: number, cost: number): StoreResult | Promise<StoreResult>
  /**
   * Give back `cost` counted by an earlier `hit` (made at time `at`, default now; `window`:
   * the window that `hit` reported, which takes precedence over `at`).
   */
  refund(key: string, windowMs: number, limit: number, cost: number, at?: number, window?: number): unknown
  /** Every store key `key` uses for this window. */
  keys(key: string, windowMs: number): string[]
}

type MaybePromise<T> = T | Promise<T>

const isThenable = <T>(value: unknown): value is Promise<T> =>
  value !== null && typeof value === 'object' && typeof (value as Promise<T>).then === 'function'

function then<T, R>(value: MaybePromise<T>, fn: (value: T) => R): MaybePromise<Awaited<R>> | R {
  return isThenable<T>(value) ? value.then(fn) as Promise<Awaited<R>> : fn(value)
}

// Whole seconds from now (at least one): a blocked request's resetAt, so Retry-After
// and the reset headers agree and never say 0.
const blockedUntil = (now: number, waitMs: number) => now + Math.max(1, Math.ceil(waitMs / 1000)) * 1000

// A blocked answer: resetAt in whole seconds for the headers, retryAt exact (used by the queue)
function blockedResult(count: number, now: number, waitMs: number): CountResult {
  const result: CountResult = { count, resetAt: blockedUntil(now, waitMs), retryAt: now + waitMs }
  return result
}

// A refund that fails must not turn a blocked request into an allowed one (which the
// store-error path would do by default); it is logged and the request stays blocked.
function refundSafely(logger: HitLimitLogger | undefined, key: string, run: () => unknown): unknown {
  const report = (error: unknown) => {
    if (logger === undefined) return
    try { logger.warn('hitlimit: refund failed', { key, error }) } catch { /* never fail the request */ }
  }
  try {
    const result = run()
    if (isThenable(result)) return result.then(undefined, report)
    return result
  } catch (error) {
    report(error)
    return undefined
  }
}

/** Fixed window where a request may count more (or less) than 1. Needs `supportsCost`. */
export function fixedCostCounter(store: HitLimitStore, defaultCost: number, logger?: HitLimitLogger): Counter {
  return {
    isSync: store.isSync,
    hit(key, windowMs, limit, cost = defaultCost) {
      return then(store.hit(key, windowMs, limit, cost), (result) => {
        // Copy now: sync stores may reuse one result object for the refund below.
        const count = result.count
        const resetAt = result.resetAt
        if (cost === 0) return { count: count < limit ? count : limit, resetAt }
        if (count <= limit) return { count, resetAt }
        // Over: hand the cost back (hit-then-refund keeps the check atomic: every
        // concurrent request sees the others' cost, so nothing is ever over-admitted).
        return then(refundSafely(logger, key, () => store.hit(key, windowMs, limit, -cost)), () => ({ count, resetAt }))
      })
    },
    peek(key, windowMs, limit, cost) {
      return then(store.peek!(key), (result) => {
        const count = (result === null ? 0 : result.count) + cost
        const resetAt = result === null ? Date.now() + windowMs : result.resetAt
        return { count: cost === 0 && count > limit ? limit : count, resetAt }
      })
    },
    refund(key, windowMs, limit, cost) {
      return refundSafely(logger, key, () => store.hit(key, windowMs, limit, -cost))
    },
    keys: (key) => [key]
  }
}

// How long until a blocked sliding-window request of `cost` fits, in ms from now.
// `base` is the current window's count without this request, `prev` the previous
// window's count, `elapsed` the time since the current window started. The estimate
// is `floor(prev * (1 - elapsed / W) + base + cost)` and must be `<= limit`.
function slidingWait(prev: number, base: number, cost: number, limit: number, elapsed: number, windowMs: number): number {
  // The previous window's share must fall below `room` (strictly, because of the floor)
  const room = limit - cost - base + 1
  if (room > 0) {
    // It decays to 0 by the end of this window, so the request fits before then
    const position = windowMs * (1 - room / prev)
    return Math.max(0, position - elapsed) + 1
  }
  // This window alone is too full: wait until it becomes the previous one and decays
  const toNext = windowMs - elapsed
  const nextRoom = limit - cost + 1
  if (nextRoom <= 0) return toNext + windowMs // the cost never fits; report a full window
  if (base < nextRoom) return toNext
  return toNext + windowMs * (1 - nextRoom / base) + 1
}

/**
 * Sliding window: the weighted two-window counter. The estimate is the previous window's
 * count, weighted by how much of it still overlaps the last W, plus the current count,
 * rounded down. Uses the store's own `hitSliding` when it has one (one call per request),
 * otherwise builds it from `hit` + `peek`. Chosen once, when the counter is built.
 */
export function slidingCounter(store: HitLimitStore, defaultCost: number, logger?: HitLimitLogger): Counter {
  return typeof store.hitSliding === 'function'
    ? nativeSlidingCounter(store, defaultCost, logger)
    : genericSlidingCounter(store, defaultCost, logger)
}

/**
 * The sliding window on the store's `hitSliding`: one atomic call decides and counts, and
 * the answer is turned into the same numbers the generic version gives.
 */
function nativeSlidingCounter(store: HitLimitStore, defaultCost: number, logger?: HitLimitLogger): Counter {
  // `current` includes this request's cost; `allowed` is the store's decision (or a peek's)
  const answer = (
    allowed: boolean, current: number, r: SlidingResult, cost: number, limit: number, windowMs: number
  ): CountResult => {
    const now = Date.now()
    const elapsed = r.elapsedMs
    const estimate = Math.floor(r.previous * (1 - elapsed / windowMs) + current)
    if (allowed) {
      // now - elapsed: where the window started, on this process's clock
      return { count: estimate < limit ? estimate : limit, resetAt: now - elapsed + windowMs, window: r.window }
    }
    const wait = slidingWait(r.previous, current - cost, cost, limit, elapsed, windowMs)
    return blockedResult(estimate > limit ? estimate : limit + 1, now, wait)
  }

  return {
    isSync: store.isSync,
    hit(key, windowMs, limit, cost = defaultCost) {
      return then(store.hitSliding!(key, windowMs, limit, cost), (r) =>
        // A denied request was not counted: its cost is added back for the estimate
        answer(r.allowed || cost === 0, r.allowed ? r.current : r.current + cost, r, cost, limit, windowMs))
    },
    peek(key, windowMs, limit, cost) {
      return then(store.hitSliding!(key, windowMs, limit, 0), (r) => {
        const current = r.current + cost
        const fits = cost === 0 || Math.floor(r.previous * (1 - r.elapsedMs / windowMs) + current) <= limit
        return answer(fits, current, r, cost, limit, windowMs)
      })
    },
    refund(key, windowMs, limit, cost, at, window) {
      // The window the request was counted in, even if time has moved on since
      const target = window ?? Math.floor((at ?? Date.now()) / windowMs)
      return refundSafely(logger, key, () => store.hitSliding!(key, windowMs, limit, -cost, target))
    },
    // The store keeps sliding state under the key itself; reset(key) clears it
    keys: (key) => [key]
  }
}

/**
 * The sliding window on `hit` + `peek` of any store. Window `w = floor(now / W)` is counted
 * under `${key}:${w}` (kept for 2W so the next window can read it).
 */
function genericSlidingCounter(store: HitLimitStore, defaultCost: number, logger?: HitLimitLogger): Counter {
  const decide = (
    current: number, prev: number, cost: number, limit: number,
    now: number, windowStart: number, windowMs: number
  ): StoreResult => {
    const elapsed = now - windowStart
    const estimate = Math.floor(prev * (1 - elapsed / windowMs) + current)
    if (estimate <= limit || cost === 0) {
      return { count: estimate < limit ? estimate : limit, resetAt: windowStart + windowMs }
    }
    const wait = slidingWait(prev, current - cost, cost, limit, elapsed, windowMs)
    return blockedResult(estimate, now, wait)
  }

  return {
    isSync: store.isSync,
    hit(key, windowMs, limit, cost = defaultCost, at) {
      const now = at ?? Date.now()
      const w = Math.floor(now / windowMs)
      const currentKey = key + ':' + w
      const current = store.hit(currentKey, windowMs * 2, limit, cost)
      // Read the count before the next store call: sync stores may reuse the result object
      const currentCount = isThenable<StoreResult>(current) ? current : current.count
      const previous = store.peek!(key + ':' + (w - 1))
      const finish = (count: number, prev: StoreResult | null) => {
        const result = decide(count, prev === null ? 0 : prev.count, cost, limit, now, w * windowMs, windowMs)
        if (result.count <= limit) return result
        return then(refundSafely(logger, currentKey, () => store.hit(currentKey, windowMs * 2, limit, -cost)), () => result)
      }
      if (isThenable(currentCount) || isThenable(previous)) {
        return Promise.all([currentCount, previous]).then(([c, p]) =>
          finish(typeof c === 'number' ? c : c.count, p))
      }
      return finish(currentCount as number, previous as StoreResult | null)
    },
    peek(key, windowMs, limit, cost) {
      const now = Date.now()
      const w = Math.floor(now / windowMs)
      const current = store.peek!(key + ':' + w)
      const previous = store.peek!(key + ':' + (w - 1))
      const finish = (c: StoreResult | null, p: StoreResult | null) =>
        decide((c === null ? 0 : c.count) + cost, p === null ? 0 : p.count, cost, limit, now, w * windowMs, windowMs)
      if (isThenable(current) || isThenable(previous)) {
        return Promise.all([current, previous]).then(([c, p]) => finish(c, p))
      }
      return finish(current as StoreResult | null, previous as StoreResult | null)
    },
    refund(key, windowMs, limit, cost, at, window) {
      // The slot the request was counted in, even if the window has moved on since
      const currentKey = key + ':' + (window ?? Math.floor((at ?? Date.now()) / windowMs))
      return refundSafely(logger, currentKey, () => store.hit(currentKey, windowMs * 2, limit, -cost))
    },
    keys(key, windowMs) {
      const w = Math.floor(Date.now() / windowMs)
      return [key + ':' + w, key + ':' + (w - 1)]
    }
  }
}

/**
 * Token bucket on the store's `hitBucket`: `limit` tokens, refilled at `limit` per
 * `windowMs` (with `burst`, the config already holds limit = burst and the window
 * that burst takes to refill, so the rate is unchanged).
 */
export function bucketCounter(store: HitLimitStore, defaultCost: number, logger?: HitLimitLogger): Counter {
  const toResult = (bucket: BucketResult, limit: number, refillPerMs: number, cost: number): CountResult => {
    const now = Date.now()
    if (!bucket.allowed) {
      let wait = Math.ceil(bucket.retryAfterMs)
      // The tokens are there after (cost - tokens) / rate ms. When that lands on a whole ms,
      // float rounding decides whether the store sees them at that ms or one ms later: the
      // queue is given the later one, so it never comes back early
      if (cost <= limit) {
        const need = (cost - bucket.tokens) / refillPerMs
        const whole = Math.round(need)
        if (Math.abs(need - whole) < 1e-6 && wait <= whole) wait = whole + 1
      }
      // Headers keep the store's wait (whole seconds); only the queue's retryAt moves
      const result = blockedResult(limit + 1, now, bucket.retryAfterMs)
      result.retryAt = now + wait
      return result
    }
    const tokens = bucket.tokens
    // resetAt: when the bucket is full again
    return {
      count: limit - Math.floor(tokens),
      resetAt: now + Math.max(0, Math.ceil((limit - tokens) / refillPerMs)),
      drainedAt: now + Math.max(0, Math.ceil((limit - tokens - cost) / refillPerMs - 1e-6))
    }
  }

  // A bucket of size 0 (a limit function returned 0) never fills: decided without the store
  const empty = (windowMs: number, cost: number): CountResult =>
    cost > 0 ? blockedResult(1, Date.now(), windowMs) : { count: 0, resetAt: Date.now() }

  return {
    isSync: store.isSync,
    hit(key, windowMs, limit, cost = defaultCost) {
      if (limit === 0) return empty(windowMs, cost)
      const refillPerMs = limit / windowMs
      return then(store.hitBucket!(key, limit, refillPerMs, cost), (bucket) => toResult(bucket, limit, refillPerMs, cost))
    },
    peek(key, windowMs, limit, cost) {
      if (limit === 0) return empty(windowMs, cost)
      const refillPerMs = limit / windowMs
      return then(store.hitBucket!(key, limit, refillPerMs, 0), (bucket) => {
        if (bucket.tokens >= cost) return toResult({ allowed: true, tokens: bucket.tokens - cost, retryAfterMs: 0 }, limit, refillPerMs, cost)
        const retryAfterMs = cost > limit ? Math.ceil(limit / refillPerMs) : Math.ceil((cost - bucket.tokens) / refillPerMs)
        return toResult({ allowed: false, tokens: bucket.tokens, retryAfterMs }, limit, refillPerMs, cost)
      })
    },
    refund(key, windowMs, limit, cost) {
      return refundSafely(logger, key, () => store.hitBucket!(key, limit, limit / windowMs, -cost))
    },
    keys: (key) => [key]
  }
}

/**
 * When the ban on `key` ends (ms epoch), or `null` when it is not banned. The store's
 * `banExpiresAt()` gives the exact time in the one call `isBanned()` would cost; a store
 * without it falls back to `isBanned()`, and then the full ban duration from now is the
 * latest the ban can end, so that is what is reported.
 */
export function banEnd(store: HitLimitStore, key: string, durationMs: number): MaybePromise<number | null> {
  if (typeof store.banExpiresAt === 'function') return store.banExpiresAt(key)
  if (typeof store.isBanned !== 'function') return null
  return then(store.isBanned(key), (banned) => banned ? Date.now() + durationMs : null)
}

const counters = new WeakMap<ResolvedConfig<any>, Counter>()

/** True when the config uses none of cost, limits or a non-default algorithm. */
function isDefault(config: ResolvedConfig<any>): boolean {
  return (config.cost === undefined || config.cost === 1) &&
    (config.algorithm === undefined || config.algorithm === 'fixed-window') &&
    !config.limits &&
    // queue: blocked re-checks must count nothing, which the counters guarantee
    !config.queue
}

/** The counter for a config's algorithm and cost; built once per config. */
export function counterFor(config: ResolvedConfig<any>): Counter {
  let counter = counters.get(config)
  if (counter === undefined) {
    const cost = typeof config.cost === 'number' ? config.cost : 1
    const algorithm = config.algorithm ?? 'fixed-window'
    counter = algorithm === 'sliding-window'
      ? slidingCounter(config.store, cost, config.logger)
      : algorithm === 'token-bucket'
        ? bucketCounter(config.store, cost, config.logger)
        : fixedCostCounter(config.store, cost, config.logger)
    counters.set(config, counter)
  }
  return counter
}

/**
 * What the adapters' simple path counts with, chosen once at construction:
 * - the store itself for the default configuration (the exact 1.x code path);
 * - a counter for a static `cost`, `'sliding-window'` or `'token-bucket'`;
 * - `null` when the request must take the full path (`limits`, or a `cost` function).
 */
export function simpleCounter(config: ResolvedConfig<any>): Pick<Counter, 'hit' | 'isSync'> | null {
  // skipSuccessfulRequests / skipFailedRequests: the full path keeps a receipt for the refund
  if (config.refundWhen) return null
  // queue: a blocked request waits, which only the full path does
  if (config.queue) return null
  // allowList / blockList, a limit function and blockCache run on the full path
  if (config.lists || config.limitFn || config.blockCache) return null
  if (isDefault(config)) return config.store
  if (config.limits || typeof config.cost === 'function') return null
  return counterFor(config)
}

/** Every window a key may be counted under: the base window, each tier's, each rule's. */
function windowsOf(config: ResolvedConfig<any>): number[] {
  const windows = new Set<number>([config.windowMs])
  if (config.tiers) {
    for (const name in config.tiers) {
      // resolveConfig has turned tier windows into ms (a hand-built config may not have)
      const tier = config.tiers[name]
      if (tier.window !== undefined) windows.add(typeof tier.window === 'number' ? tier.window : parseWindow(tier.window))
    }
  }
  return [...windows]
}

/**
 * Clears everything stored for `key` (the key as the limiter builds it, group prefix
 * included): its counter, the windows the sliding window uses and each rule of `limits`.
 */
export function resetKey(config: ResolvedConfig<any>, key: string): Promise<void> | void {
  config.blockCache?.delete(key)
  const done = resetStored(config, key)
  // Again when the store is done: a request may have been refused, and remembered, meanwhile
  if (config.blockCache && isThenable(done)) return done.finally(() => config.blockCache!.delete(key))
  return done
}

function resetStored(config: ResolvedConfig<any>, key: string): Promise<void> | void {
  const extra = banKeys(config, key)
  if (isDefault(config) && extra.length === 0) return config.store.reset(key)
  const counter = counterFor(config)
  const keys = new Set<string>([key, ...extra])
  if (config.limits) {
    for (const rule of config.limits) for (const k of counter.keys(ruleKey(key, rule), rule.windowMs)) keys.add(k)
  } else {
    for (const windowMs of windowsOf(config)) for (const k of counter.keys(key, windowMs)) keys.add(k)
  }
  const pending: Promise<unknown>[] = []
  for (const k of keys) {
    const done = config.store.reset(k)
    if (isThenable(done)) pending.push(done)
  }
  if (pending.length > 0) return Promise.all(pending).then(() => undefined)
}

/** The store key a rule of `limits` counts `key` under. */
export const ruleKey = (key: string, rule: ResolvedLimitRule) => key + ':' + rule.windowMs

/**
 * The integer a cost function's result counts as: fractions rounded down; negative numbers,
 * `NaN` and non-numbers are 0. `Infinity` stays `Infinity` (more than any limit: blocked).
 */
export function normalizeCost(value: unknown): number {
  if (typeof value !== 'number' || !(value > 0)) return 0
  return Math.floor(value)
}

interface Decision {
  count: number
  resetAt: number
  /** Blocked: when the request would fit, to the ms, when the counter knows (see CountResult) */
  retryAt?: number
  limit: number
  windowMs: number
  policy: string | undefined
  /** With limits, allowed: what each rule's hit answered (a fixed window's resetAt bounds its refund) */
  counted?: CountResult[]
  /** Native sliding window, without limits: the window the request was counted in */
  window?: number
  /** The key turned out banned when a queued request was checked again: when the ban ends */
  banEnds?: number
  /** Token bucket, allowed: when everything counted before it has drained (with limits: on every rule) */
  drainedAt?: number
  /** With fallback and refunds: the wrapper's stamps before and after counting */
  via?: [number, number]
}

/**
 * What an allowed request counted, kept for `skipSuccessfulRequests` /
 * `skipFailedRequests` so the refund gives back exactly that (see core/refund.ts).
 */
export interface Receipt {
  /** The key as stored (group prefix included; with limits, before the rule suffix) */
  key: string
  windowMs: number
  limit: number
  cost: number
  /** When it was counted: picks the sliding window's slot */
  at: number
  /** With limits: the rules that applied to the request, with their numbers */
  rules?: ResolvedLimitRule[] | null
  /** Fixed window: when each counted window ends (one per rule with limits). A later refund is dropped. */
  resetAt: number[]
  /**
   * Native sliding window: the window each rule's request was counted in, as the store
   * reported it (it may use its own clock), so the refund reaches it after a rollover too.
   */
  windows?: (number | undefined)[]
  /**
   * With `fallback`: the wrapper's stamps from before and after the request was counted, so
   * the refund goes to the store that counted it, or is dropped (see `FallbackStore.pinned`).
   */
  via?: [number, number]
}

const receipts = new WeakMap<HitLimitResult, Receipt>()

/** Records what an allowed result counted. Only called when the config refunds. */
export function attachReceipt(result: HitLimitResult, receipt: Receipt): void {
  receipts.set(result, receipt)
}

/** What `result` counted, when the config refunds and the request was allowed and counted. */
export function receiptOf(result: HitLimitResult): Receipt | undefined {
  return receipts.get(result)
}

// `limits`: every rule must allow the request. Rules are read first (peek), so a request
// blocked by one rule counts against none; only then are they all counted. A rule that
// turns out full at that point (a concurrent request got there first) blocks the request,
// and the rules that did count it are refunded.
async function checkRules(counter: Counter, key: string, rules: ResolvedLimitRule[], cost: number, at: number): Promise<Decision> {
  const decision = (results: StoreResult[], blocked: boolean): Decision => {
    let pick = -1
    for (let i = 0; i < rules.length; i++) {
      const over = results[i].count > rules[i].limit
      if (blocked) {
        // The rule that blocks longest decides when to come back
        if (over && (pick === -1 || results[i].resetAt > results[pick].resetAt)) pick = i
      } else if (pick === -1 || rules[i].limit - results[i].count < rules[pick].limit - results[pick].count) {
        pick = i
      }
    }
    const rule = rules[pick]
    const r = results[pick] as CountResult
    return { count: r.count, resetAt: r.resetAt, retryAt: r.retryAt, limit: rule.limit, windowMs: rule.windowMs, policy: rule.name }
  }

  const peeked = await Promise.all(rules.map(rule => counter.peek(ruleKey(key, rule), rule.windowMs, rule.limit, cost)))
  if (cost === 0) return decision(peeked, false)
  if (peeked.some((result, i) => result.count > rules[i].limit)) return decision(peeked, true)

  const counted = await Promise.all(rules.map(rule => {
    // Copy: sync stores may reuse one result object across calls
    return Promise.resolve(counter.hit(ruleKey(key, rule), rule.windowMs, rule.limit, cost, at)).then((r): CountResult => ({ count: r.count, resetAt: r.resetAt, window: r.window, retryAt: r.retryAt, drainedAt: r.drainedAt }))
  }))
  const over = counted.map((result, i) => result.count > rules[i].limit)
  if (!over.some(Boolean)) return { ...decision(counted, false), counted, drainedAt: Math.max(...counted.map(r => r.drainedAt ?? 0)) }
  await Promise.all(rules.map((rule, i) => over[i] ? undefined : counter.refund(ruleKey(key, rule), rule.windowMs, rule.limit, cost, at, counted[i].window)))
  return decision(counted, true)
}

/**
 * The full check for a config that uses `cost`, `limits` or another algorithm, after the
 * key, tier, limit and window are known. Bans use the store's `banExpiresAt` (or `isBanned`),
 * `recordViolation` and `ban` (checked at start-up), not `hitWithBan`, whose counting is
 * the fixed window's.
 */
export async function checkWithStrategy<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  key: string,
  groupId: string | undefined,
  tierName: string | undefined,
  limits: RequestLimits,
  abort?: AbortHook,
  costOverride?: number
): Promise<HitLimitResult> {
  const { limit, windowMs, rules } = limits
  // consume(key) passes its cost and no request, so the cost function is never called without one
  const cost = costOverride ?? (typeof config.cost === 'function' ? normalizeCost(await config.cost(req)) : (config.cost ?? 1))
  // info.cost is reported when the cost option (or a cost passed to consume) is used
  const reportedCost = (config.cost === undefined || config.cost === 1) && (costOverride === undefined || costOverride === 1) ? undefined : cost
  const store = config.store

  // A ban: the numbers describe the first rule with limits
  const banned = (banEnds: number): HitLimitResult => {
    const rule = rules !== null ? rules[0] : undefined
    const info: HitLimitInfo = {
      limit: rule ? rule.limit : limit, remaining: 0, resetIn: Math.max(0, Math.ceil((banEnds - Date.now()) / 1000)), resetAt: banEnds,
      key, tier: tierName, banned: true, banExpiresAt: banEnds, group: groupId
    }
    if (reportedCost !== undefined) info.cost = reportedCost
    if (rule) info.policy = rule.name
    const headers = buildHeaders(info, config.headers, false, rule ? rule.windowMs : windowMs, rule ? rule.name : tierName)
    return { allowed: false, status: 429, info, headers, body: buildBody(config.response, info) }
  }

  const banEnds = config.ban ? await banEnd(store, key, config.ban.durationMs) : null
  if (banEnds !== null) return banned(banEnds)

  const counter = counterFor(config)
  // A cost above the limit (of any rule) can never fit: it is blocked without counting and never queued
  const fits = rules !== null ? rules.every(rule => cost <= rule.limit) : cost <= limit
  // fallback + refunds: which store counts the request (see core/fallback.ts)
  const fallback = config.refundWhen && config.fallback ? config.fallback as FallbackStore : null
  const count = async (at: number): Promise<Decision> => {
    if (rules !== null) return checkRules(counter, key, rules, cost, at)
    if (!fits) {
      // Read without counting, for the headers (a fixed window on a store without peek: a full window)
      if (typeof store.peek !== 'function' && (config.algorithm ?? 'fixed-window') === 'fixed-window') {
        const now = Date.now()
        return { count: limit + 1, resetAt: blockedUntil(now, windowMs), retryAt: now + windowMs, limit, windowMs, policy: tierName }
      }
      const r = await counter.peek(key, windowMs, limit, cost) as CountResult
      return { count: r.count > limit ? r.count : limit + 1, resetAt: r.resetAt, retryAt: r.retryAt, limit, windowMs, policy: tierName }
    }
    const from = fallback !== null ? fallback.stamp() : 0
    const r = await counter.hit(key, windowMs, limit, cost, at)
    const d: Decision = { count: r.count, resetAt: r.resetAt, retryAt: r.retryAt, limit, windowMs, policy: tierName, window: r.window, drainedAt: r.drainedAt }
    if (fallback !== null) d.via = [from, fallback.stamp()]
    return d
  }
  let at = Date.now()
  let d: Decision
  let dropped = false
  if (config.queue && cost > 0 && fits) {
    // queue: a request that would be blocked waits for a slot (core/queue.ts). When others
    // already wait for this key it joins them without checking, so it cannot overtake them.
    const arrived = at
    const first = inLine(config, key) > 0 ? null : await count(at)
    if (first !== null && first.count <= first.limit) {
      d = first
    } else {
      const outcome = await waitForSlot(config, key, first, {
        cost,
        check: async () => {
          // Banned while it waited (by this client's other requests): rejected with the ban
          if (config.ban) {
            const ends = await banEnd(store, key, config.ban.durationMs)
            if (ends !== null) return { count: limit + 1, resetAt: ends, retryAt: Infinity, limit, windowMs, policy: tierName, banEnds: ends }
          }
          const t = Date.now()
          const next = await count(t)
          at = t
          return next
        },
        // The client left while its check counted it: give the cost back
        release: (counted) => giveBack(counter, rules, key, cost, at, counted, windowMs, limit),
        estimate: queueEstimate(config, limits)
      }, abort, config.leaky ? leakyRoom(config, key, cost, limits) : undefined)
      d = outcome.decision
      dropped = outcome.dropped
      if (d.banEnds !== undefined) return banned(d.banEnds)
      if (d.count > d.limit && (outcome.waited || first === null)) {
        // Rejected on an older decision: say when to come back from now
        const now = Date.now()
        d = { ...d, resetAt: Math.max(d.resetAt, blockedUntil(now, (d.retryAt ?? d.resetAt) - now)) }
      }
    }
    if (config.leaky && d.count <= d.limit && d.drainedAt! > Date.now()) {
      // It fits, but others are ahead of it in the bucket: it leaves when they have drained
      const { maxWaitMs, maxQueue } = config.queue
      const tooLong = d.drainedAt! - maxWaitMs - arrived
      // (from the line, its place was kept and, without `limits`, its pause was planned for)
      if ((tooLong > 0 && (d === first || rules !== null)) || (d === first && waiting(config, key) >= maxQueue)) {
        await giveBack(counter, rules, key, cost, at, d, windowMs, limit)
        const now = Date.now()
        const wait = Math.max(tooLong, cost * d.windowMs / d.limit)
        d = { count: d.limit + 1, resetAt: blockedUntil(now, wait), retryAt: now + wait, limit: d.limit, windowMs: d.windowMs, policy: d.policy }
      } else if (await pause(config, key, d.drainedAt!, abort)) {
        dropped = true
        d = { ...d, count: d.limit + 1 }
      }
    }
  } else {
    d = await count(at)
  }

  const now = Date.now()
  const allowed = d.count <= d.limit
  const info: HitLimitInfo = {
    limit: d.limit,
    remaining: Math.max(0, d.limit - d.count),
    resetIn: Math.max(0, Math.ceil((d.resetAt - now) / 1000)),
    resetAt: d.resetAt,
    key, tier: tierName, group: groupId
  }
  if (reportedCost !== undefined) info.cost = reportedCost
  if (rules !== null) info.policy = d.policy

  // A client that left the queue is not a violation
  if (!allowed && !dropped && config.ban) await recordRejection(config, req, key, info, now)

  const result: HitLimitResult = {
    allowed,
    info,
    headers: buildHeaders(info, config.headers, allowed, d.windowMs, d.policy),
    body: allowed ? {} : buildBody(config.response, info)
  }
  if (!allowed) {
    result.status = 429
    if (config.blockCache) noteBlockEnd(result, d.retryAt ?? d.resetAt)
  }
  if (allowed && cost > 0 && config.refundWhen) {
    attachReceipt(result, {
      key, windowMs, limit, cost, at,
      rules,
      resetAt: d.counted ? d.counted.map(r => r.resetAt) : [d.resetAt],
      windows: d.counted ? d.counted.map(r => r.window) : [d.window],
      via: d.via
    })
  }
  if (dropped) markDropped(result)
  return result
}

/** Gives back what an allowed decision counted (a queued request whose client left during its check). */
function giveBack(
  counter: Counter, rules: ResolvedLimitRule[] | null, key: string, cost: number, at: number,
  d: Decision, windowMs: number, limit: number
): unknown {
  if (rules !== null) {
    return Promise.all(rules.map((rule, i) =>
      counter.refund(ruleKey(key, rule), rule.windowMs, rule.limit, cost, at, d.counted?.[i].window)))
  }
  return counter.refund(key, windowMs, limit, cost, at, d.window)
}

/**
 * Leaky bucket: what is left of `queue` for a request that waits for room. Once it fits, the
 * bucket is full in front of it, and it pauses until that has drained. With `limits` the pause
 * depends on every rule, so it is only checked afterwards.
 */
function leakyRoom(config: ResolvedConfig<any>, key: string, cost: number, { limit, windowMs, rules }: RequestLimits): { maxWaitMs: number; maxQueue: number } {
  const { maxWaitMs, maxQueue } = config.queue!
  return {
    maxWaitMs: rules !== null ? maxWaitMs : maxWaitMs - (limit - cost) * windowMs / limit,
    maxQueue: maxQueue - (waiting(config, key) - inLine(config, key))
  }
}

/**
 * The earliest a queued request could fit, from its place in the line, where the algorithm
 * makes that exact: `units` (the cost of every waiter after the head, plus its own) on top
 * of the head, which fits at `retryAt`. Ignores refunds and resets, which can only free room.
 * - token bucket: the tokens come back at limit per window, one after another;
 * - fixed window: each window after the head's holds at most `limit`.
 * Sliding window and `limits`: null (only the head's wait is known).
 */
function queueEstimate(config: ResolvedConfig<any>, { limit, windowMs, rules }: RequestLimits): QueueEstimate | undefined {
  if (rules !== null) return undefined
  const algorithm = config.algorithm ?? 'fixed-window'
  if (algorithm === 'token-bucket') {
    const msPerUnit = windowMs / limit
    return (retryAt, _headCost, units) => retryAt + units * msPerUnit
  }
  if (algorithm === 'fixed-window') {
    return (retryAt, headCost, units) => retryAt + (Math.ceil((headCost + units) / limit) - 1) * windowMs
  }
  return undefined
}

export { isDefault as usesDefaultCounting }
