import type { HitLimitInfo, HitLimitResult, ResolvedConfig } from '@joint-ops/hitlimit-types'
import { parseWindow } from './utils.js'
import { buildHeaders } from './headers.js'
import { buildBody } from './response.js'
import { logBan } from './log.js'
import { attachReceipt, banEnd, checkWithStrategy, usesDefaultCounting } from './strategy.js'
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

// Resolve group-prefixed key
async function resolveKey<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest
): Promise<{ key: string; groupId: string | undefined }> {
  let key = await config.key(req)
  let groupId: string | undefined

  if (config.group) {
    groupId = typeof config.group === 'function'
      ? await config.group(req)
      : config.group
    key = `group:${groupId}:${key}`
  }

  return { key, groupId }
}

// Resolve tier-specific limit and window
function resolveTier<TRequest>(
  config: ResolvedConfig<TRequest>,
  tierName: string | undefined
): { limit: number; windowMs: number } {
  if (tierName && config.tiers) {
    const tierConfig = config.tiers[tierName]
    if (tierConfig) {
      // resolveConfig has turned tier windows into ms (a hand-built config may not have)
      return {
        limit: tierConfig.limit,
        windowMs: tierConfig.window === undefined ? config.windowMs : typeof tierConfig.window === 'number' ? tierConfig.window : parseWindow(tierConfig.window)
      }
    }
  }
  return { limit: config.limit, windowMs: config.windowMs }
}

// Optimized check for tiered limits - returns minimal object
export async function checkLimitFast<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest
): Promise<FastResult> {
  if (!usesDefaultCounting(config)) {
    const { allowed, info } = await checkLimit(config, req)
    return { allowed, limit: info.limit, remaining: info.remaining, resetIn: info.resetIn, resetAt: info.resetAt }
  }
  const { key } = await resolveKey(config, req)

  let tierName: string | undefined
  if (config.tier && config.tiers) {
    tierName = await config.tier(req)
  }
  const { limit, windowMs } = resolveTier(config, tierName)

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
  // The request is only read by a cost function, which a cost passed here replaces
  return markFallback(config, countKey(config, undefined as TRequest, key, groupId, undefined, config.limit, config.windowMs, undefined, cost))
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
  const { key, groupId } = await resolveKey(config, req)

  let tierName: string | undefined
  if (config.tier && config.tiers) {
    tierName = await config.tier(req)
  }
  const { limit, windowMs } = resolveTier(config, tierName)
  return countKey(config, req, key, groupId, tierName, limit, windowMs, abort)
}

async function countKey<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  key: string,
  groupId: string | undefined,
  tierName: string | undefined,
  limit: number,
  windowMs: number,
  abort: AbortHook | undefined,
  cost?: number
): Promise<HitLimitResult> {
  // Infinity limit skips store entirely (no violations possible)
  if (limit === Infinity && !config.limits) {
    return {
      allowed: true,
      info: { limit, remaining: Infinity, resetIn: 0, resetAt: 0, key, tier: tierName, group: groupId },
      headers: {},
      body: {}
    }
  }

  // cost, limits, sliding window, token bucket
  if (!usesDefaultCounting(config) || (cost !== undefined && cost !== 1)) {
    return checkWithStrategy(config, req, key, groupId, tierName, limit, windowMs, abort, cost)
  }

  // Atomic path: hitWithBan combines ban check + hit + violation tracking in 1 round-trip
  // fallback + refunds: which store counts the request (see core/fallback.ts)
  const fallback = config.refundWhen && config.fallback ? config.fallback as FallbackStore : null
  const from = fallback !== null ? fallback.stamp() : 0

  if (config.ban && config.store.hitWithBan) {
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
      return { allowed: false, info, headers: buildHeaders(info, config.headers, false, windowMs, tierName), body: buildBody(config.response, info) }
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
  if (!allowed && config.ban && config.store.recordViolation) {
    const violations = await config.store.recordViolation(key, config.ban.durationMs)
    info.violations = violations
    if (violations >= config.ban.threshold && config.store.ban) {
      await config.store.ban(key, config.ban.durationMs)
      info.banned = true
      info.banExpiresAt = now + config.ban.durationMs
      info.resetAt = info.banExpiresAt
      info.resetIn = Math.ceil(config.ban.durationMs / 1000)
      logBan(config.logger, key, info.banExpiresAt)
    }
  }

  const counted: HitLimitResult = {
    allowed,
    info,
    headers: buildHeaders(info, config.headers, allowed, windowMs, tierName),
    body: allowed ? {} : buildBody(config.response, info)
  }
  // skipSuccessfulRequests / skipFailedRequests: remember what to give back
  if (allowed && config.refundWhen) {
    attachReceipt(counted, { key, windowMs, limit, cost: 1, at: now, resetAt: [resetAt], via: fallback !== null ? [from, to] : undefined })
  }
  return counted
}
