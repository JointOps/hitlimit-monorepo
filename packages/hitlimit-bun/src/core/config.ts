import type {
  Algorithm,
  HitLimitOptions,
  HitLimitStore,
  KeyGenerator,
  ResolvedConfig,
  ResolvedLimitRule,
  ResponseFormatter
} from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { parseWindow } from './utils.js'
import type { TierConfig } from '@joint-ops/hitlimit-types'
import { checkStandardHeaders } from './headers.js'
import { parseIpv6Subnet, parseTrustProxy } from './client-ip.js'
import { requireCapabilities, type StoreCapabilities } from './capabilities.js'
import { fallbackStore, resolveFallbackOption } from './fallback.js'
import { resolveLists } from './lists.js'
import { resolveBlockCache } from './block-cache.js'

const ALGORITHMS: ReadonlyArray<Algorithm> = ['fixed-window', 'sliding-window', 'token-bucket', 'leaky-bucket']

const show = (value: unknown) => typeof value === 'string' ? `'${value}'` : String(value)
export const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1

/** The `onStoreError` used when none is given. consume() tells it apart from one that takes a request. */
export const allowOnStoreError = (): 'allow' => 'allow'

export function windowOf(window: string | number, where: string): number {
  let ms: number
  try {
    ms = parseWindow(window)
  } catch {
    ms = NaN
  }
  if (!(ms > 0) || ms === Infinity) {
    throw new ConfigError(`${where}: ${show(window)} is not a window. Use a number of milliseconds or a string like '30s', '1m', '1h', '1d'.`)
  }
  return ms
}

function resolveLimits(options: HitLimitOptions<any>): ResolvedLimitRule[] | null {
  const limits = options.limits
  if (limits === undefined) return null
  for (const other of ['limit', 'window', 'tiers'] as const) {
    if (options[other] !== undefined) {
      throw new ConfigError(
        `Use either limits or ${other}, not both. ` +
        (other === 'tiers'
          ? 'limits sets the same rules for every request; tiers sets one limit per tier.'
          : `Move it into a rule: limits: [{ limit: 100, window: '1m' }, ...].`)
      )
    }
  }
  if (!Array.isArray(limits) || limits.length === 0) {
    throw new ConfigError("limits must be a non-empty array of rules, e.g. limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }]")
  }
  const rules: ResolvedLimitRule[] = []
  const windows = new Set<number>()
  const names = new Set<string>()
  limits.forEach((rule, i) => {
    if (rule === null || typeof rule !== 'object') {
      throw new ConfigError(`limits[${i}] must be an object like { limit: 100, window: '1m' }`)
    }
    if (typeof rule.limit !== 'function' && !isCount(rule.limit)) {
      throw new ConfigError(`limits[${i}].limit must be a whole number of at least 1, or a function (req) => number (got ${show(rule.limit)})`)
    }
    const windowMs = windowOf(rule.window, `limits[${i}].window`)
    if (windows.has(windowMs)) {
      throw new ConfigError(`limits has two rules with the same window (${show(rule.window)}). Keep one, with the lower limit.`)
    }
    windows.add(windowMs)
    if (rule.name !== undefined && typeof rule.name !== 'string') {
      throw new ConfigError(`limits[${i}].name must be a string`)
    }
    const name = rule.name ?? (typeof rule.window === 'string' ? rule.window : `${rule.window}ms`)
    if (names.has(name)) {
      throw new ConfigError(`limits has two rules named '${name}'. Give each rule its own name.`)
    }
    names.add(name)
    rules.push(typeof rule.limit === 'function'
      ? { limit: Infinity, limitFn: rule.limit, windowMs, name }
      : { limit: rule.limit, windowMs, name })
  })
  return rules
}

function checkCost(cost: unknown, limits: Array<[number, string]>): void {
  if (cost === undefined || typeof cost === 'function') return
  if (!isCount(cost)) {
    throw new ConfigError(
      `cost must be a whole number of at least 1, or a function (req) => number (got ${show(cost)}). ` +
      'To let some requests through without counting them, return 0 from a cost function, or use skip.'
    )
  }
  for (const [limit, where] of limits) {
    if (cost > limit) {
      throw new ConfigError(`cost: ${cost} is more than limit: ${limit}${where}, so every request would be blocked. Lower the cost or raise the limit.`)
    }
  }
}

export function resolveConfig<TRequest>(
  options: HitLimitOptions<TRequest>,
  defaultStore: HitLimitStore,
  defaultKey: KeyGenerator<TRequest>,
  /** The client's own address (not grouped into its IPv6 network), for address entries of the lists */
  clientAddress: (req: TRequest) => string | undefined = () => undefined
): ResolvedConfig<TRequest> {
  // Wrong values fail here, at start-up, with a message that says what to write
  checkStandardHeaders(options.headers?.standard)
  parseTrustProxy(options.trustProxy)
  const ipv6Prefix = parseIpv6Subnet(options.ipv6Subnet)

  const primary = options.store ?? defaultStore
  // fallback: count on a second store while the first fails (core/fallback.ts)
  const fallback = resolveFallbackOption(options, primary, (value) => windowOf(value, 'fallbackRetry'))
  const fallbackState = fallback === null ? null : fallbackStore(primary, fallback.store, fallback.retryMs, options.logger)
  const store: HitLimitStore = fallbackState ?? primary
  // Both stores must be able to do what the options need; the wrapper offers what both have
  const need = (needs: StoreCapabilities, feature: string) => {
    requireCapabilities(primary, needs, feature)
    if (fallback !== null) requireCapabilities(fallback.store, needs, `${feature} (on the fallback store)`)
  }
  const queue = resolveQueue(options.queue)
  const chosen = options.algorithm ?? 'fixed-window'
  if (!ALGORITHMS.includes(chosen)) {
    throw new ConfigError(`algorithm must be 'fixed-window', 'sliding-window' or 'token-bucket', or 'leaky-bucket' (got ${show(chosen)})`)
  }
  // A leaky bucket decides like a token bucket. It differs with `queue` only: see `leaky` in core/strategy.ts
  const leaky = chosen === 'leaky-bucket'
  const algorithm = leaky ? 'token-bucket' : chosen
  const limits = resolveLimits(options)

  const lists = resolveLists(options, clientAddress)

  // A limit function is called per request (core/limits.ts); until then there is no number
  const limitFn = typeof options.limit === 'function' ? options.limit : null
  let limit = typeof options.limit === 'function' ? Infinity : options.limit ?? 100
  let windowMs = windowOf(options.window ?? '1m', 'window')
  const tiers = resolveTiers(options.tiers, chosen)

  if (algorithm === 'token-bucket' && !limits && limitFn === null && !isCount(limit) && !(tiers && limit === Infinity)) {
    throw new ConfigError(`algorithm: '${chosen}' needs limit to be a whole number of at least 1: the bucket size and the tokens added per window (got ${show(limit)})`)
  }
  if (algorithm !== 'token-bucket' && !isLimit(limit)) {
    throw new ConfigError(`limit must be a whole number (0 blocks every request), or Infinity for no limit (got ${show(limit)})`)
  }

  // Every limit a request can be checked against, for the static cost check. A limit of 0
  // blocks on purpose, so it is left out.
  const applicable: Array<[number, string]> = limits
    ? limits.map(rule => [rule.limit, ` (rule '${rule.name}')`])
    : [[limit, '']]
  if (!limits && tiers) {
    for (const name in tiers) {
      const own = tiers[name].limit
      if (typeof own === 'number' && own > 0) applicable.push([own, ` (tier '${name}')`])
    }
  }
  if (applicable[0][0] === 0) applicable.shift()

  if (options.burst !== undefined) {
    if (algorithm !== 'token-bucket') {
      throw new ConfigError("burst only applies to algorithm: 'token-bucket' or 'leaky-bucket'. Add algorithm: 'token-bucket', or remove burst.")
    }
    if (!isCount(options.burst)) {
      throw new ConfigError(`burst must be a whole number of at least 1 (got ${show(options.burst)})`)
    }
    if (options.tiers) {
      throw new ConfigError('burst cannot be used with tiers: each tier\'s limit is its bucket size. Remove burst.')
    }
    if (limits) {
      throw new ConfigError("burst cannot be used with limits: each rule's limit is its bucket size. Remove burst.")
    }
    // The bucket holds `burst` tokens and still refills at limit per window, so it takes
    // burst * window / limit to refill completely. Headers report that bucket.
    if (limitFn === null) {
      windowMs = options.burst * windowMs / limit
      limit = options.burst
    }
    applicable[0] = [options.burst, ' (burst)']
  }

  checkCost(options.cost, applicable)
  const usesCost = options.cost !== undefined && options.cost !== 1

  if (usesCost) need({ cost: true }, 'cost')
  if (limits) need({ peek: true, cost: true }, 'limits')
  // The sliding window runs on the store's own hitSliding, or is built from peek + hit with cost
  if (algorithm === 'sliding-window' && typeof store.hitSliding !== 'function') {
    try {
      need({ peek: true, cost: true }, "algorithm: 'sliding-window'")
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error
      throw new ConfigError(
        `${error.message} Or add a hitSliding(key, windowMs, limit, cost, window?) method, which counts the sliding window in one call (then peek and supportsCost are not needed for it).`
      )
    }
  }
  if (algorithm === 'token-bucket') need({ bucket: true }, `algorithm: '${chosen}'`)

  const refundWhen = resolveRefundWhen(options)
  if (refundWhen !== null && leaky && queue !== null) {
    throw new ConfigError(
      `${options.skipSuccessfulRequests ? 'skipSuccessfulRequests' : 'skipFailedRequests'} cannot be used with algorithm: 'leaky-bucket' and queue: ` +
      "giving a request back would let the next ones leave early. Use algorithm: 'token-bucket', or remove one of them."
    )
  }
  if (refundWhen !== null && algorithm !== 'token-bucket') {
    // Token buckets give tokens back through hitBucket, already required above
    need({ cost: true }, options.skipSuccessfulRequests ? 'skipSuccessfulRequests' : 'skipFailedRequests')
  }
  // A queued request is re-checked while it waits; a blocked check gives back what it counted
  if (queue !== null && algorithm !== 'token-bucket') need({ cost: true }, 'queue')

  // Bans count violations with the store's own ban methods. The plain fixed window can
  // also use a store's hitWithBan. Without either, a ban would never start
  const hasBanMethods = typeof store.isBanned === 'function' && typeof store.recordViolation === 'function' && typeof store.ban === 'function'
  const plainWindow = !(usesCost || limits || algorithm !== 'fixed-window' || queue !== null)
  if (options.ban && !hasBanMethods && !(plainWindow && typeof store.hitWithBan === 'function')) {
    const feature = plainWindow ? '' : ` with ${usesCost ? 'cost' : limits ? 'limits' : queue !== null && algorithm === 'fixed-window' ? 'queue' : `algorithm: '${chosen}'`}`
    throw new ConfigError(`ban${feature} needs a store with isBanned(), recordViolation() and ban(). Built-in stores have them; add them to your custom store.`)
  }

  const ban = resolveBan(options.ban)
  if (options.onBan !== undefined) {
    if (typeof options.onBan !== 'function') throw new ConfigError(`onBan must be a function (info, req) => void (got ${show(options.onBan)})`)
    if (ban === null) throw new ConfigError('onBan only applies with ban. Add ban: { threshold, duration }, or remove onBan.')
  }
  // Both set the ban themselves (core/ban.ts), so hitWithBan alone is not enough
  if ((ban?.levels !== undefined || options.onBan) && !hasBanMethods) {
    throw new ConfigError(`${options.onBan ? 'onBan' : 'ban.backoff'} needs a store with isBanned(), recordViolation() and ban(). Built-in stores have them; add them to your custom store.`)
  }
  const blockCache = resolveBlockCache(options)

  // A static cost is applied on the adapters' fast path, whose 429 body is built from a
  // short info object; a formatter still gets `info.cost` there.
  let response = options.response ?? { hitlimit: true, message: 'Whoa there! Rate limit exceeded.' }
  if (typeof response === 'function' && typeof options.cost === 'number' && usesCost) {
    const format = response as ResponseFormatter
    const cost = options.cost
    response = (info) => format(info.cost === undefined ? { ...info, cost } : info)
  }
  // fallback: a formatter also sees `info.fallback` on the adapters' fast path
  if (typeof response === 'function' && fallbackState !== null) {
    const format = response as ResponseFormatter
    response = (info) => format(fallbackState.usingFallback && info.fallback === undefined ? { ...info, fallback: true } : info)
  }

  return {
    limit,
    windowMs,
    key: options.key ?? defaultKey,
    ipv6Prefix: options.key === undefined && ipv6Prefix !== 128 ? ipv6Prefix : undefined,
    tiers,
    tier: options.tier,
    response,
    headers: {
      standard: options.headers?.standard ?? true,
      legacy: options.headers?.legacy ?? true,
      retryAfter: options.headers?.retryAfter ?? true
    },
    store,
    onStoreError: options.onStoreError ?? allowOnStoreError,
    skip: options.skip,
    logger: options.logger,
    ban,
    onBan: options.onBan ?? null,
    blockCache,
    group: options.group ?? null,
    cost: options.cost ?? 1,
    algorithm,
    leaky,
    limits,
    refundWhen,
    queue,
    fallback: fallbackState,
    limitFn: limitFn === null ? null : options.burst === undefined ? { fn: limitFn } : { fn: limitFn, burst: options.burst },
    lists
  }
}

const isLimit = (value: unknown): value is number =>
  value === Infinity || (typeof value === 'number' && Number.isInteger(value) && value >= 0)

/**
 * `tiers`, checked, with each tier's window in ms (so requests never parse it). A tier's
 * limit is a whole number or Infinity (no limit; such requests skip the store). 0 blocks every
 * request of the tier, except with the token bucket, where the limit is the bucket size.
 */
function resolveTiers(tiers: HitLimitOptions<any>['tiers'], algorithm: Algorithm): Record<string, TierConfig> | undefined {
  if (tiers === undefined) return undefined
  if (tiers === null || typeof tiers !== 'object') {
    throw new ConfigError(`tiers must be an object of tier names to { limit, window? }, e.g. tiers: { free: { limit: 100 }, pro: { limit: 1000, window: '1m' } } (got ${show(tiers)})`)
  }
  const resolved: Record<string, TierConfig> = {}
  for (const name in tiers) {
    const tier = tiers[name]
    if (tier === null || typeof tier !== 'object') {
      throw new ConfigError(`tiers.${name} must be an object like { limit: 100, window: '1m' } (got ${show(tier)})`)
    }
    if (typeof tier.limit === 'function') {
      // Called per request (core/limits.ts)
    } else if (algorithm === 'token-bucket' || algorithm === 'leaky-bucket') {
      if (!isCount(tier.limit) && tier.limit !== Infinity) {
        throw new ConfigError(`tiers.${name}.limit must be a whole number of at least 1 with algorithm: '${algorithm}' (the bucket size), or Infinity for no limit (got ${show(tier.limit)})`)
      }
    } else if (!isLimit(tier.limit)) {
      throw new ConfigError(`tiers.${name}.limit must be a whole number (0 blocks every request of the tier), or Infinity for no limit (got ${show(tier.limit)})`)
    }
    resolved[name] = tier.window === undefined
      ? { limit: tier.limit }
      : { limit: tier.limit, window: windowOf(tier.window, `tiers.${name}.window`) }
  }
  return resolved
}

const MAX_BAN_LEVELS = 32

/** The `ban` option, checked: null when off. */
function resolveBan(ban: HitLimitOptions<any>['ban']): ResolvedConfig['ban'] {
  if (!ban) return null
  if (typeof ban !== 'object') {
    throw new ConfigError(`ban must be an object like { threshold: 5, duration: '15m' } (got ${show(ban)})`)
  }
  if (!isCount(ban.threshold)) {
    throw new ConfigError(`ban.threshold must be a whole number of at least 1: how many blocked requests lead to a ban (got ${show(ban.threshold)})`)
  }
  const durationMs = windowOf(ban.duration, 'ban.duration')
  const { backoff } = ban
  if (backoff === undefined) {
    if (ban.maxDuration !== undefined) throw new ConfigError('ban.maxDuration only applies with ban.backoff. Add backoff, for example 2, or remove maxDuration.')
    return { threshold: ban.threshold, durationMs }
  }
  if (typeof backoff !== 'number' || !(backoff > 1) || backoff === Infinity) {
    throw new ConfigError(`ban.backoff must be a number above 1: how many times longer each further ban lasts (got ${show(backoff)})`)
  }
  if (ban.maxDuration === undefined) {
    throw new ConfigError("ban.backoff needs ban.maxDuration, the longest a ban may last, for example maxDuration: '1d'")
  }
  const maxDurationMs = windowOf(ban.maxDuration, 'ban.maxDuration')
  if (maxDurationMs < durationMs) throw new ConfigError('ban.maxDuration must be at least ban.duration')
  // How many bans it takes to reach maxDuration; each is one read when a key is banned
  let levels = 1
  for (let ms = durationMs; ms < maxDurationMs && levels <= MAX_BAN_LEVELS; ms *= backoff) levels++
  if (levels > MAX_BAN_LEVELS) {
    throw new ConfigError(`ban.backoff: ${backoff} takes more than ${MAX_BAN_LEVELS} bans to get from ban.duration to ban.maxDuration. Use a larger backoff or a shorter maxDuration.`)
  }
  return { threshold: ban.threshold, durationMs, backoff, maxDurationMs, levels }
}

/** The `queue` option: null when off, else the wait budget and the queue length per key. */
function resolveQueue(option: HitLimitOptions<any>['queue']): { maxWaitMs: number; maxQueue: number } | null {
  if (option === undefined || option === false) return null
  if (option !== true && (option === null || typeof option !== 'object')) {
    throw new ConfigError(`queue must be true or { maxWait, maxQueue } (got ${show(option)})`)
  }
  const { maxWait = '5s', maxQueue = 100 } = option === true ? {} : option
  const maxWaitMs = windowOf(maxWait, 'queue.maxWait')
  if (!isCount(maxQueue)) {
    throw new ConfigError(`queue.maxQueue must be a whole number of at least 1: how many requests may wait per key (got ${show(maxQueue)})`)
  }
  return { maxWaitMs, maxQueue }
}

const defaultIsFailure = (status: number) => status >= 400

/**
 * `skipSuccessfulRequests` / `skipFailedRequests` / `isFailure` as one predicate: true
 * when a response with this status gives back what its request counted. null when
 * neither option is set (requests are never refunded and adapters add no hooks).
 */
function resolveRefundWhen(options: HitLimitOptions<any>): ((status: number) => boolean) | null {
  const { skipSuccessfulRequests: skipSuccessful, skipFailedRequests: skipFailed, isFailure } = options
  for (const [name, value] of [['skipSuccessfulRequests', skipSuccessful], ['skipFailedRequests', skipFailed]] as const) {
    if (value !== undefined && typeof value !== 'boolean') {
      throw new ConfigError(`${name} must be true or false (got ${show(value)})`)
    }
  }
  if (isFailure !== undefined && typeof isFailure !== 'function') {
    throw new ConfigError(`isFailure must be a function (status) => boolean (got ${show(isFailure)})`)
  }
  if (skipSuccessful && skipFailed) {
    throw new ConfigError(
      'skipSuccessfulRequests and skipFailedRequests cannot both be true: every response would be refunded, so nothing would ever count. ' +
      'Keep the one you mean, or use skip to let requests through without counting them.'
    )
  }
  if (!skipSuccessful && !skipFailed) {
    if (isFailure !== undefined) {
      throw new ConfigError('isFailure only applies with skipSuccessfulRequests or skipFailedRequests. Add one of them, or remove isFailure.')
    }
    return null
  }
  const failed = isFailure ?? defaultIsFailure
  return skipSuccessful ? (status) => !failed(status) : (status) => failed(status)
}
