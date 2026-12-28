import type { HitLimitInfo, ResolvedConfig, StoreErrorHandler, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { limitsFor, requireStaticLimit, type RequestLimits } from './limits.js'
import { requireCapabilities } from './capabilities.js'
import { banEnd, resetKey, ruleKey } from './strategy.js'
import { releaseClaim } from './ban.js'
import { givePoints, takePoints } from './points.js'
import { ipv6Subnet } from './client-ip.js'
import { checkKey, listedResult } from './limiter.js'
import { allowOnStoreError, isCount, windowOf } from './config.js'
import { logDenied, logStoreError } from './log.js'

// limiter.get(keyOrRequest) and limiter.reset(keyOrRequest): read a client's state without
// counting, and clear it.
//
// Which key: a request goes through the configured `key` (and `tier`, `group`) exactly as
// the middleware does. A string is what your `key` function returns for the client
// (`'user:42'`, an IP address); a static `group` adds the same `group:<id>:` prefix the
// middleware stores under. With the default key, an IPv6 address is grouped into its network
// the way the middleware groups it (`ipv6Subnet`), so `get('2001:db8::1')` finds the client.
// With a `group` function the group cannot be known from a string,
// so the string is used as the full stored key (`group:<id>:<key>`), or pass the request.
//
// limiter.consume(key) counts a string key the way a request resolving to it is counted, for
// code that has no request (a server action, a job, a queue worker). It uses the same key
// rules as a string passed to `get`.

/** Options for {@link LimiterControls.consume}. */
export interface ConsumeOptions {
  /** How much this call counts: a whole number of at least 1. Default: the limiter's `cost` when it is a number, else 1. */
  cost?: number
  /**
   * Decides when the store fails: `'allow'` or `'deny'`. Receives the error and the key as passed
   * to `consume`. Without it, a store error allows, unless the limiter has its own
   * `onStoreError`: that handler takes a request, so `consume` throws a `ConfigError` instead.
   */
  onStoreError?: StoreErrorHandler<string>
}

/** What {@link LimiterControls.consume} answers. */
export interface ConsumeResult {
  /** True when the key was counted and is within the limit (or the store failed and the outcome was `'allow'`). */
  allowed: boolean
  /** The limit details, as a request gets them; `null` when the store failed. */
  info: HitLimitInfo | null
}

/** `get`, `reset`, `consume`, `penalty`, `reward` and `block` on every limiter the adapters return. */
export interface LimiterControls<TRequest> {
  /**
   * The client's current state, without counting anything: `limit`, `remaining`, `resetIn`,
   * `resetAt`, the `key` as stored, and `banned: true` when the key is banned. `null` when
   * nothing is counted for the key (never seen, expired, reset or every request refunded; with
   * the token bucket: a full bucket), for every algorithm and store.
   *
   * Pass the request to apply `tiers` (a string is reported against the top-level `limit`
   * and `window`). With `limits`, the numbers describe the rule with the least left and
   * `policy` names it. Throws a `ConfigError` when the store has no `peek` (every built-in
   * store has it), except with the token bucket and a store's own `hitSliding`.
   */
  get(keyOrRequest: string | TRequest): Promise<HitLimitInfo | null>
  /**
   * Clears everything stored for the key: its counter (every window the sliding window uses,
   * every rule of `limits`, its token bucket) and, on the built-in stores, its ban and
   * violation count. The next request starts fresh.
   *
   * Returns a promise for network stores. With a synchronous store (memory, SQLite) and a
   * string key, the reset has happened when the call returns, as in 1.x.
   */
  reset(keyOrRequest: string | TRequest): Promise<void> | void
  /**
   * Counts the key as a request resolving to it would be counted, and says whether it is
   * within the limit: for code without a request (a server action, a background job).
   * Requests and `consume` with the same key share one count.
   *
   * Same key rules as a string passed to `get`: the top-level `limit` and `window` (or `limits`)
   * apply, not `tiers`. `algorithm`, `ban`, `queue` (it waits its turn) and `fallback` apply;
   * `key`, `skip`, `tier` and a `cost` function are not called. No headers, no response, and
   * nothing is given back by `skipSuccessfulRequests` / `skipFailedRequests` (there is no status).
   * Throws a `ConfigError` for a `cost` that is not a whole number of at least 1.
   */
  consume(key: string, options?: ConsumeOptions): Promise<ConsumeResult>
  /**
   * Uses up `points` (default 1) of the key's limit without a request, for example after a
   * failed login. It never blocks by itself, but the next request may be blocked: a fixed
   * window can go over the limit; a sliding window or token bucket ends exactly at it. Not a
   * violation, so it does not count towards a `ban`. With `limits`, it applies to every rule.
   *
   * With `tiers`, pass the request, or a string with `{ tier }`. With a `limit` function, pass
   * the request. Rejects when the store fails, and with a `ConfigError` when the store does not
   * support `cost`.
   */
  penalty(keyOrRequest: string | TRequest, points?: number, options?: PointsOptions): Promise<void>
  /** Gives `points` (default 1) back to the key, never below nothing used. Otherwise like `penalty`. */
  reward(keyOrRequest: string | TRequest, points?: number, options?: PointsOptions): Promise<void>
  /**
   * Refuses every request of the key for `duration` (`'1h'` or ms; default: `ban.duration`),
   * whatever its count, as an ordinary ban does. `reset` lifts it. A new block replaces the
   * one before, also when it ends sooner. It does not call `onBan` and does not make the
   * client's next ban longer.
   *
   * Needs the `ban` option, because requests only look for bans with it: a `ConfigError`
   * otherwise. Requests that never reach the store (`skip`, `allowList`, a limit of
   * `Infinity`) are not refused. Rejects when the store fails.
   */
  block(keyOrRequest: string | TRequest, duration?: string | number): Promise<void>
}

/** Options for {@link LimiterControls.penalty} and {@link LimiterControls.reward}. */
export interface PointsOptions {
  /** With `tiers` and a string key: the tier whose limit applies. */
  tier?: string
}

interface Target<TRequest> {
  key: string
  groupId: string | undefined
  tierName: string | undefined
  /** The request, when one was passed (a `limit` function needs it) */
  req: TRequest | undefined
}

/**
 * `get`/`reset`/`consume` for one resolved config. `keyPrefix` is prepended to the key before
 * the group prefix (NestJS per-route counters). `requestOnStoreError`: the limiter has an
 * `onStoreError` that takes a request (the Web adapter keeps its own outside the config).
 */
export function limiterControls<TRequest>(
  config: ResolvedConfig<TRequest>,
  keyPrefix = '',
  requestOnStoreError = config.onStoreError !== allowOnStoreError
): LimiterControls<TRequest> {
  // With the default key an IPv6 address is counted under its network: group a raw address
  // the same way. An already grouped key, IPv4 and anything else come back unchanged.
  const own = (text: string): string => config.ipv6Prefix !== undefined && text.indexOf(':') !== -1
    ? ipv6Subnet(text, config.ipv6Prefix)
    : text
  const target = async (keyOrRequest: string | TRequest): Promise<Target<TRequest>> => {
    let key: string
    let groupId: string | undefined
    let tierName: string | undefined
    if (typeof keyOrRequest === 'string') {
      key = keyPrefix + own(keyOrRequest)
      if (typeof config.group === 'string') {
        groupId = config.group
        key = `group:${groupId}:${key}`
      }
    } else {
      const req = keyOrRequest
      key = keyPrefix + await config.key(req)
      if (config.group) {
        groupId = typeof config.group === 'function' ? await config.group(req) : config.group
        key = `group:${groupId}:${key}`
      }
      if (config.tier && config.tiers) tierName = await config.tier(req)
    }
    return { key, groupId, tierName, req: typeof keyOrRequest === 'string' ? undefined : keyOrRequest }
  }
  // What a target is checked against. A string has no request for a limit function to read
  const limitsOf = (t: Target<TRequest>, method: string): RequestLimits | Promise<RequestLimits> => {
    if (t.req === undefined) requireStaticLimit(config, method)
    return limitsFor(config, t.req as TRequest, t.tierName)
  }

  // penalty and reward: `run` on the key, or on every rule of `limits`
  const points = async (method: string, run: typeof takePoints, keyOrRequest: string | TRequest, count: number, options: PointsOptions): Promise<void> => {
    if (!isCount(count)) throw new ConfigError(`${method}: points must be a whole number of at least 1 (got ${String(count)})`)
    if (config.algorithm !== 'token-bucket') {
      const native = config.algorithm === 'sliding-window' && typeof config.store.hitSliding === 'function'
      if (!native) requireCapabilities(config.store, { cost: true, peek: config.algorithm === 'sliding-window' }, method)
    }
    const t = await target(keyOrRequest)
    if (t.req === undefined && config.tiers && config.tier) {
      if (options.tier === undefined) throw new ConfigError(`${method} with a string needs the tier when the limiter has tiers: pass { tier: '...' } as the third argument, or pass the request.`)
      if (!Object.prototype.hasOwnProperty.call(config.tiers, options.tier)) throw new ConfigError(`${method}: there is no tier '${options.tier}'`)
      if (typeof config.tiers[options.tier].limit === 'function') throw new ConfigError(`${method} with a string cannot tell the limit of tier '${options.tier}': it is a function, which needs the request. Pass the request instead of the key.`)
      t.tierName = options.tier
    }
    const { limit, windowMs, rules } = await limitsOf(t, method)
    if (rules !== null) await Promise.all(rules.map(rule => run(config, ruleKey(t.key, rule), rule.limit, rule.windowMs, count)))
    else if (limit !== Infinity) await run(config, t.key, limit, windowMs, count)
    config.blockCache?.delete(t.key)
  }

  return {
    penalty: (keyOrRequest, count = 1, options = {}) => points('penalty()', takePoints, keyOrRequest, count, options),
    reward: (keyOrRequest, count = 1, options = {}) => points('reward()', givePoints, keyOrRequest, count, options),
    async block(keyOrRequest, duration) {
      if (!config.ban) throw new ConfigError("block() needs the ban option: without it requests do not look for bans. Add ban: { threshold, duration }, with a threshold no client reaches (1_000_000) to ban only by hand.")
      if (typeof config.store.ban !== 'function') throw new ConfigError('block() needs a store with ban(). Built-in stores have it; add it to your custom store.')
      const durationMs = duration === undefined ? config.ban.durationMs : windowOf(duration, 'block(): duration')
      const { key } = await target(keyOrRequest)
      await config.store.ban(key, durationMs)
      await releaseClaim(config, key)
      // A remembered block could outlast this one
      config.blockCache?.delete(key)
    },
    async get(keyOrRequest) {
      const algorithm = config.algorithm ?? 'fixed-window'
      // The token bucket and the store's own sliding window are read without peek
      const native = algorithm === 'token-bucket' ||
        (algorithm === 'sliding-window' && !config.limits && typeof config.store.hitSliding === 'function')
      if (!native) requireCapabilities(config.store, { peek: true }, 'get()')
      const t = await target(keyOrRequest)
      return readInfo(config, t, await limitsOf(t, 'get()'))
    },
    reset(keyOrRequest) {
      if (typeof keyOrRequest === 'string') {
        // Synchronous for a string key, so a memory or SQLite reset is done on return
        const text = own(keyOrRequest)
        const key = typeof config.group === 'string' ? `group:${config.group}:${keyPrefix}${text}` : keyPrefix + text
        return resetKey(config, key)
      }
      return target(keyOrRequest).then(t => resetKey(config, t.key))
    },
    async consume(key, options = {}) {
      if (typeof key !== 'string') throw new ConfigError(`consume() takes the key as a string (got ${typeof key})`)
      const cost = options.cost ?? (typeof config.cost === 'number' ? config.cost : 1)
      if (!isCount(cost)) throw new ConfigError(`consume(): cost must be a whole number of at least 1 (got ${String(cost)})`)
      if (cost !== 1) requireCapabilities(config.store, { cost: true }, 'consume() with a cost')
      const onStoreError = options.onStoreError ?? (requestOnStoreError ? null : allowOnStoreError)
      if (onStoreError === null) {
        // Called without the request it was written for, a handler that reads it would throw
        // (or decide on undefined) only during an outage: refuse now instead
        throw new ConfigError(
          "consume() cannot call the onStoreError option: it takes a request, and consume() has none. " +
          "Pass one to consume(): limiter.consume(key, { onStoreError: (error, key) => 'deny' })."
        )
      }
      requireStaticLimit(config, 'consume()')
      const t = await target(key)
      if (config.lists) {
        // Array entries only (a function list needs a request). With the default key the key is
        // the client address, so the address as passed and its IPv6 network are both compared
        const listed = [config.lists.matchKey(key), config.lists.matchKey(own(key))]
        const answer = listed.includes('block') ? 'block' : listed.includes('allow') ? 'allow' : null
        if (answer !== null) {
          const result = listedResult(config, answer, t.key, t.groupId)
          if (!result.allowed) logDenied(config.logger, result)
          return { allowed: result.allowed, info: result.info }
        }
      }
      try {
        const result = await checkKey(config, t.key, t.groupId, cost)
        if (!result.allowed) logDenied(config.logger, result)
        return { allowed: result.allowed, info: result.info }
      } catch (error) {
        const action = await onStoreError(error as Error, key)
        logStoreError(config.logger, error, action)
        return { allowed: action !== 'deny', info: null }
      }
    }
  }
}

/**
 * Counted state for one key and window, or null when there is none: nothing stored, or
 * nothing counted that still matters (a count of 0, every request refunded, a previous
 * sliding window that has decayed away), the same for every algorithm and store.
 */
async function read(config: ResolvedConfig<any>, key: string, limit: number, windowMs: number): Promise<StoreResult | null> {
  const store = config.store
  const algorithm = config.algorithm ?? 'fixed-window'
  if (algorithm === 'token-bucket') {
    if (limit === 0) return null // no bucket: a limit function returned 0
    const refillPerMs = limit / windowMs
    const bucket = await store.hitBucket!(key, limit, refillPerMs, 0)
    const tokens = bucket.tokens
    if (tokens >= limit) return null
    return { count: limit - Math.floor(tokens), resetAt: Date.now() + Math.ceil((limit - tokens) / refillPerMs) }
  }
  if (algorithm === 'sliding-window' && typeof store.hitSliding === 'function') {
    // The store's own sliding state, read without counting (cost 0)
    const r = await store.hitSliding(key, windowMs, limit, 0)
    const estimate = Math.floor(r.previous * (1 - r.elapsedMs / windowMs) + r.current)
    if (estimate <= 0 && r.current <= 0) return null
    return { count: estimate, resetAt: Date.now() - r.elapsedMs + windowMs }
  }
  if (algorithm === 'sliding-window') {
    const now = Date.now()
    const w = Math.floor(now / windowMs)
    const [current, previous] = await Promise.all([store.peek!(key + ':' + w), store.peek!(key + ':' + (w - 1))])
    if (current === null && previous === null) return null
    const elapsed = now - w * windowMs
    const prev = previous === null ? 0 : previous.count
    const count = current === null ? 0 : current.count
    const estimate = Math.floor(prev * (1 - elapsed / windowMs) + count)
    if (estimate <= 0 && count <= 0) return null
    return { count: estimate, resetAt: (w + 1) * windowMs }
  }
  const result = await store.peek!(key)
  return result === null || result.count <= 0 ? null : { count: result.count, resetAt: result.resetAt }
}

async function readInfo(config: ResolvedConfig<any>, t: Target<any>, { limit: topLimit, windowMs, rules }: RequestLimits): Promise<HitLimitInfo | null> {
  const store = config.store
  const banEnds = config.ban ? await banEnd(store, t.key, config.ban.durationMs) : null
  const banned = banEnds !== null

  let state: (StoreResult & { limit: number; policy?: string }) | null = null
  if (rules !== null) {
    const states = await Promise.all(rules.map(rule => read(config, ruleKey(t.key, rule), rule.limit, rule.windowMs)))
    rules.forEach((rule, i) => {
      const s = states[i]
      if (s === null) return
      if (state === null || rule.limit - s.count < state.limit - state.count) {
        state = { count: s.count, resetAt: s.resetAt, limit: rule.limit, policy: rule.name }
      }
    })
  } else if (topLimit !== Infinity) {
    const s = await read(config, t.key, topLimit, windowMs)
    if (s !== null) state = { ...s, limit: topLimit }
  }

  if (state === null && !banned) return null
  const now = Date.now()
  const limit = state !== null ? (state as { limit: number }).limit : (rules !== null ? rules[0].limit : topLimit)
  let resetAt = state !== null ? (state as StoreResult).resetAt : now
  const info: HitLimitInfo = {
    limit,
    remaining: state !== null ? Math.max(0, limit - (state as StoreResult).count) : limit,
    resetIn: 0,
    resetAt,
    key: t.key
  }
  if (t.tierName !== undefined) info.tier = t.tierName
  if (t.groupId !== undefined) info.group = t.groupId
  if (rules !== null) info.policy = state !== null ? (state as { policy?: string }).policy : rules[0].name
  if (banEnds !== null) {
    // Exact with a store that has banExpiresAt(); with only isBanned(), the full ban
    // duration from now (the latest the ban can end)
    info.banned = true
    info.remaining = 0
    resetAt = Math.max(resetAt, banEnds)
    info.banExpiresAt = banEnds
    info.resetAt = resetAt
  }
  info.resetIn = Math.max(0, Math.ceil((resetAt - now) / 1000))
  return info
}
