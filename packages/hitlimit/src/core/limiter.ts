import type { HitLimitInfo, HitLimitResult, ResolvedConfig } from '@joint-ops/hitlimit-types'
import { buildHeaders } from './headers.js'
import { buildBody } from './response.js'
import { logBan } from './log.js'
import { recordRejection, usesBanPolicy } from './ban.js'
import { cachedInfo, blockOf } from './block-cache.js'
import { attachReceipt, banEnd, checkWithStrategy, normalizeCost, usesDefaultCounting } from './strategy.js'
import { hasLimitFunction, limitsFor, requireStaticLimit, type RequestLimits } from './limits.js'
import type { AbortHook } from './queue.js'
import type { FallbackStore } from './fallback.js'

const isThenable = <T>(value: unknown): value is Promise<T> =>
  value !== null && typeof value === 'object' && typeof (value as Promise<T>).then === 'function'

// Fast result for optimized path - minimal object creation
export interface FastResult {
  allowed: boolean
  limit: number
  remaining: number
  resetIn: number
  resetAt: number
}

interface ResolvedKey {
  key: string
  /** The key as the key function returns it, before the group prefix: what the lists compare */
  ownKey: string
  groupId: string | undefined
}

// Resolve group-prefixed key. A promise only when the key or the group is one: every `await`
// on the way costs time on each request.
function resolveKey<TRequest>(config: ResolvedConfig<TRequest>, req: TRequest): ResolvedKey | Promise<ResolvedKey> {
  const ownKey = config.key(req)
  return isThenable<string>(ownKey) ? ownKey.then(own => addGroup(config, req, own)) : addGroup(config, req, ownKey as string)
}

function addGroup<TRequest>(config: ResolvedConfig<TRequest>, req: TRequest, ownKey: string): ResolvedKey | Promise<ResolvedKey> {
  const key = config.keyPrefix === undefined ? ownKey : config.keyPrefix + ownKey
  if (!config.group) return { key, ownKey, groupId: undefined }
  const group = typeof config.group === 'function' ? config.group(req) : config.group
  const grouped = (groupId: string): ResolvedKey => ({ key: `group:${groupId}:${key}`, ownKey, groupId })
  return isThenable<string>(group) ? group.then(grouped) : grouped(group as string)
}

// Optimized check for tiered limits - returns minimal object
export async function checkLimitFast<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest
): Promise<FastResult> {
  if (!usesDefaultCounting(config) || config.lists || config.blockCache || usesBanPolicy(config) || hasLimitFunction(config)) {
    const { allowed, info } = await checkLimit(config, req)
    return { allowed, limit: info.limit, remaining: info.remaining, resetIn: info.resetIn, resetAt: info.resetAt }
  }
  const resolved = resolveKey(config, req)
  const { key } = isThenable<ResolvedKey>(resolved) ? await resolved : resolved

  let tierName: string | undefined
  if (config.tier && config.tiers) {
    tierName = await config.tier(req)
  }
  const pending = limitsFor(config, req, tierName)
  const { limit, windowMs } = isThenable(pending) ? await pending : pending

  if (limit === Infinity) {
    return { allowed: true, limit, remaining: Infinity, resetIn: 0, resetAt: 0 }
  }

  // Atomic path: hitWithBan combines ban check + hit + violation tracking in 1 round-trip
  if (config.ban && config.store.hitWithBan) {
    const r = await config.store.hitWithBan(key, windowMs, limit, config.ban.threshold, config.ban.durationMs)
    if (r.banned && r.count === 0) {
      // Already banned
      return { allowed: false, limit, remaining: 0, resetIn: Math.max(0, Math.ceil((r.banExpiresAt - Date.now()) / 1000)), resetAt: r.banExpiresAt }
    }
    const allowed = r.count <= limit
    const now = Date.now()
    // A ban applied by this request: the client can retry when the ban ends, not the window
    const resetAt = r.banned ? r.banExpiresAt : r.resetAt
    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - r.count),
      resetIn: Math.max(0, Math.ceil((resetAt - now) / 1000)),
      resetAt
    }
  }

  // Fallback: separate calls for stores without hitWithBan
  if (config.ban) {
    const banEnds = await banEnd(config.store, key, config.ban.durationMs)
    if (banEnds !== null) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetIn: Math.max(0, Math.ceil((banEnds - Date.now()) / 1000)),
        resetAt: banEnds
      }
    }
  }

  // Read count and resetAt before awaiting: a store may reuse one result object for every
  // call (the memory store does), and other requests run while this one awaits
  const hit = config.store.hit(key, windowMs, limit)
  let count: number
  let resetAt: number
  if (isThenable(hit)) {
    const result = await hit
    count = result.count
    resetAt = result.resetAt
  } else {
    count = hit.count
    resetAt = hit.resetAt
  }
  const now = Date.now()
  const allowed = count <= limit

  // Track violations for ban
  if (!allowed && config.ban && config.store.recordViolation) {
    const violations = await config.store.recordViolation(key, config.ban.durationMs)
    if (violations >= config.ban.threshold && config.store.ban) {
      await config.store.ban(key, config.ban.durationMs)
      resetAt = now + config.ban.durationMs
    }
  }

  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - count),
    resetIn: Math.max(0, Math.ceil((resetAt - now) / 1000)),
    resetAt
  }
}

/**
 * Full check with complete info object. With `queue`, a request that would be blocked waits
 * for its turn first; `abort` (see core/queue.ts) drops it when the client goes away.
 */
export function checkLimit<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  abort?: AbortHook
): Promise<HitLimitResult> {
  return markFallback(config, check(config, req, abort))
}

/**
 * limiter.consume(key): counts a key that is already resolved (group prefix included) against
 * the top-level limit and window, with `cost` in place of the cost option. No request: key,
 * skip, tier and a cost function are never called.
 */
export function checkKey<TRequest>(
  config: ResolvedConfig<TRequest>,
  key: string,
  groupId: string | undefined,
  cost: number
): Promise<HitLimitResult> {
  requireStaticLimit(config, 'consume()')
  const limits: RequestLimits = { limit: config.limit, windowMs: config.windowMs, rules: config.limits ?? null }
  // The request is only read by a cost function, which a cost passed here replaces
  return markFallback(config, countKey(config, undefined as TRequest, key, groupId, undefined, limits, undefined, cost))
}

function markFallback<TRequest>(config: ResolvedConfig<TRequest>, pending: Promise<HitLimitResult>): Promise<HitLimitResult> {
  const fallback = config.fallback
  if (!fallback) return pending
  // fallback: mark decisions made while counting on the fallback store
  return pending.then(result => {
    if (fallback.usingFallback) result.info.fallback = true
    return result
  })
}

async function check<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  abort: AbortHook | undefined
): Promise<HitLimitResult> {
  const resolved = resolveKey(config, req)
  const { key, ownKey, groupId } = isThenable<ResolvedKey>(resolved) ? await resolved : resolved

  if (config.lists) {
    const listed = await config.lists.match(req, ownKey)
    if (listed !== null) return listedResult(config, listed, key, groupId)
  }

  let tierName: string | undefined
  if (config.tier && config.tiers) {
    tierName = await config.tier(req)
  }
  const limits = limitsFor(config, req, tierName)
  // `return await`: returning the promise itself from an async function takes two more turns
  return await countKey(config, req, key, groupId, tierName, isThenable(limits) ? await limits : limits, abort)
}

/** The answer for a request on `allowList` (nothing counted, no headers) or `blockList`. */
export function listedResult(config: ResolvedConfig<any>, listed: 'allow' | 'block', key: string, groupId: string | undefined): HitLimitResult {
  if (listed === 'allow') {
    return { allowed: true, info: { limit: Infinity, remaining: Infinity, resetIn: 0, resetAt: 0, key, group: groupId }, headers: {}, body: {} }
  }
  const { status, body } = config.lists!
  const info: HitLimitInfo = { limit: 0, remaining: 0, resetIn: 0, resetAt: 0, key, group: groupId }
  return { allowed: false, status, info, headers: {}, body: typeof body === 'function' ? body(info) : { ...body } }
}

function countKey<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  key: string,
  groupId: string | undefined,
  tierName: string | undefined,
  limits: RequestLimits,
  abort: AbortHook | undefined,
  cost?: number
): Promise<HitLimitResult> {
  const { limit } = limits
  // Infinity limit skips store entirely (no violations possible)
  if (limit === Infinity && limits.rules === null) {
    return Promise.resolve({
      allowed: true,
      info: { limit, remaining: Infinity, resetIn: 0, resetAt: 0, key, tier: tierName, group: groupId },
      headers: {},
      body: {}
    })
  }
  return config.blockCache
    ? countCached(config, config.blockCache, req, key, groupId, tierName, limits, abort, cost)
    : countOnStore(config, req, key, groupId, tierName, limits, abort, cost)
}

/** blockCache: a key known to be blocked is answered without the store. */
async function countCached<TRequest>(
  config: ResolvedConfig<TRequest>,
  cache: NonNullable<ResolvedConfig<TRequest>['blockCache']>,
  req: TRequest,
  key: string,
  groupId: string | undefined,
  tierName: string | undefined,
  limits: RequestLimits,
  abort: AbortHook | undefined,
  cost?: number
): Promise<HitLimitResult> {
  const { limit, windowMs } = limits
  const units = cost ?? (typeof config.cost === 'function' ? normalizeCost(await config.cost(req)) : config.cost ?? 1)
  const known = cache.find(key, limit, windowMs, units)
  if (known !== undefined) {
    const info: HitLimitInfo = { ...cachedInfo(known, limit), key, tier: tierName, group: groupId }
    if (config.cost !== undefined && config.cost !== 1) info.cost = units
    return { allowed: false, status: 429, info, headers: buildHeaders(info, config.headers, false, windowMs, tierName), body: buildBody(config.response, info) }
  }
  const answered = cache.ask(key)
  try {
    const result = await countOnStore(config, req, key, groupId, tierName, limits, abort, units)
    answered(result.allowed ? undefined : blockOf(config, result, limit, windowMs, units))
    return result
  } catch (error) {
    answered()
    throw error
  }
}

function countOnStore<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  key: string,
  groupId: string | undefined,
  tierName: string | undefined,
  limits: RequestLimits,
  abort: AbortHook | undefined,
  cost?: number
): Promise<HitLimitResult> {
  // cost, limits, sliding window, token bucket
  return !usesDefaultCounting(config) || (cost !== undefined && cost !== 1)
    ? checkWithStrategy(config, req, key, groupId, tierName, limits, abort, cost)
    : countHit(config, req, key, groupId, tierName, limits)
}

/** Fixed window, one unit: `store.hit`, with the ban when there is one. */
async function countHit<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  key: string,
  groupId: string | undefined,
  tierName: string | undefined,
  { limit, windowMs }: RequestLimits
): Promise<HitLimitResult> {
  // Atomic path: hitWithBan combines ban check + hit + violation tracking in 1 round-trip
  // fallback + refunds: which store counts the request (see core/fallback.ts)
  const fallback = config.refundWhen && config.fallback ? config.fallback as FallbackStore : null
  const from = fallback !== null ? fallback.stamp() : 0

  if (config.ban && config.store.hitWithBan && !usesBanPolicy(config)) {
    const r = await config.store.hitWithBan(key, windowMs, limit, config.ban.threshold, config.ban.durationMs)
    const to = fallback !== null ? fallback.stamp() : 0

    if (r.banned && r.count === 0) {
      // Already banned
      const info: HitLimitInfo = {
        limit, remaining: 0,
        resetIn: Math.max(0, Math.ceil((r.banExpiresAt - Date.now()) / 1000)),
        resetAt: r.banExpiresAt,
        key, tier: tierName, banned: true, banExpiresAt: r.banExpiresAt, group: groupId
      }
      return { allowed: false, status: 429, info, headers: buildHeaders(info, config.headers, false, windowMs, tierName), body: buildBody(config.response, info) }
    }

    const now = Date.now()
    const allowed = r.count <= limit
    const info: HitLimitInfo = {
      limit,
      remaining: Math.max(0, limit - r.count),
      resetIn: Math.max(0, Math.ceil((r.resetAt - now) / 1000)),
      resetAt: r.resetAt,
      key, tier: tierName, group: groupId
    }
    if (r.violations > 0) info.violations = r.violations
    if (r.banned) {
      // A ban applied by this request: the client can retry when the ban ends, not the window
      info.banned = true
      info.banExpiresAt = r.banExpiresAt
      info.resetAt = r.banExpiresAt
      info.resetIn = Math.max(0, Math.ceil((r.banExpiresAt - now) / 1000))
      logBan(config.logger, key, r.banExpiresAt)
    }

    const counted: HitLimitResult = { allowed, info, headers: buildHeaders(info, config.headers, allowed, windowMs, tierName), body: allowed ? {} : buildBody(config.response, info) }
    if (!allowed) counted.status = 429
    if (allowed && config.refundWhen) {
      attachReceipt(counted, { key, windowMs, limit, cost: 1, at: now, resetAt: [r.resetAt], via: fallback !== null ? [from, to] : undefined })
    }
    return counted
  }

  // Fallback: separate calls for stores without hitWithBan. A store with banExpiresAt()
  // reports when the ban ends; with only isBanned() the full ban duration is the best
  // Retry-After available (built-in stores implement both hitWithBan and banExpiresAt).
  if (config.ban) {
    const banEnds = await banEnd(config.store, key, config.ban.durationMs)
    if (banEnds !== null) {
      const info: HitLimitInfo = {
        limit,
        remaining: 0,
        resetIn: Math.max(0, Math.ceil((banEnds - Date.now()) / 1000)),
        resetAt: banEnds,
        key,
        tier: tierName,
        banned: true,
        banExpiresAt: banEnds,
        group: groupId
      }
      return {
        allowed: false,
        status: 429,
        info,
        headers: buildHeaders(info, config.headers, false, windowMs, tierName),
        body: buildBody(config.response, info)
      }
    }
  }

  // Read count and resetAt before awaiting: a store may reuse one result object for every
  // call (the memory store does), and other requests run while this one awaits
  const hit = config.store.hit(key, windowMs, limit)
  let count: number
  let resetAt: number
  if (isThenable(hit)) {
    const result = await hit
    count = result.count
    resetAt = result.resetAt
  } else {
    count = hit.count
    resetAt = hit.resetAt
  }
  const to = fallback !== null ? fallback.stamp() : 0
  const now = Date.now()
  const resetIn = Math.max(0, Math.ceil((resetAt - now) / 1000))
  const remaining = Math.max(0, limit - count)
  const allowed = count <= limit

  const info: HitLimitInfo = {
    limit,
    remaining,
    resetIn,
    resetAt,
    key,
    tier: tierName,
    group: groupId
  }

  // Track violations and check ban threshold
  if (!allowed && config.ban) await recordRejection(config, req, key, info, now)

  const counted: HitLimitResult = {
    allowed,
    info,
    headers: buildHeaders(info, config.headers, allowed, windowMs, tierName),
    body: allowed ? {} : buildBody(config.response, info)
  }
  if (!allowed) counted.status = 429
  // skipSuccessfulRequests / skipFailedRequests: remember what to give back
  if (allowed && config.refundWhen) {
    attachReceipt(counted, { key, windowMs, limit, cost: 1, at: now, resetAt: [resetAt], via: fallback !== null ? [from, to] : undefined })
  }
  return counted
}
