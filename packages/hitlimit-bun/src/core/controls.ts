import type { HitLimitInfo, ResolvedConfig, StoreResult } from '@joint-ops/hitlimit-types'
import { parseWindow } from './utils.js'
import { requireCapabilities } from './capabilities.js'
import { banEnd, resetKey, ruleKey } from './strategy.js'
import { ipv6Subnet } from './client-ip.js'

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

/** `get` and `reset` on every limiter the adapters return. */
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
}

interface Target {
  key: string
  groupId: string | undefined
  tierName: string | undefined
  limit: number
  windowMs: number
}

/**
 * `get`/`reset` for one resolved config. `keyPrefix` is prepended to the key before the
 * group prefix (NestJS per-route counters).
 */
export function limiterControls<TRequest>(config: ResolvedConfig<TRequest>, keyPrefix = ''): LimiterControls<TRequest> {
  // With the default key an IPv6 address is counted under its network: group a raw address
  // the same way. An already grouped key, IPv4 and anything else come back unchanged.
  const own = (text: string): string => config.ipv6Prefix !== undefined && text.indexOf(':') !== -1
    ? ipv6Subnet(text, config.ipv6Prefix)
    : text
  const target = async (keyOrRequest: string | TRequest): Promise<Target> => {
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
    let limit = config.limit
    let windowMs = config.windowMs
    const tier = tierName !== undefined && config.tiers ? config.tiers[tierName] : undefined
    if (tier) {
      limit = tier.limit
      // resolveConfig has turned tier windows into ms (a hand-built config may not have)
      if (tier.window !== undefined) windowMs = typeof tier.window === 'number' ? tier.window : parseWindow(tier.window)
    }
    return { key, groupId, tierName, limit, windowMs }
  }

  return {
    async get(keyOrRequest) {
      const algorithm = config.algorithm ?? 'fixed-window'
      // The token bucket and the store's own sliding window are read without peek
      const native = algorithm === 'token-bucket' ||
        (algorithm === 'sliding-window' && !config.limits && typeof config.store.hitSliding === 'function')
      if (!native) requireCapabilities(config.store, { peek: true }, 'get()')
      const t = await target(keyOrRequest)
      return readInfo(config, t)
    },
    reset(keyOrRequest) {
      if (typeof keyOrRequest === 'string') {
        // Synchronous for a string key, so a memory or SQLite reset is done on return
        const text = own(keyOrRequest)
        const key = typeof config.group === 'string' ? `group:${config.group}:${keyPrefix}${text}` : keyPrefix + text
        return resetKey(config, key)
      }
      return target(keyOrRequest).then(t => resetKey(config, t.key))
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

async function readInfo(config: ResolvedConfig<any>, t: Target): Promise<HitLimitInfo | null> {
  const store = config.store
  const banEnds = config.ban ? await banEnd(store, t.key, config.ban.durationMs) : null
  const banned = banEnds !== null

  let state: (StoreResult & { limit: number; policy?: string }) | null = null
  if (config.limits) {
    const states = await Promise.all(config.limits.map(rule => read(config, ruleKey(t.key, rule), rule.limit, rule.windowMs)))
    config.limits.forEach((rule, i) => {
      const s = states[i]
      if (s === null) return
      if (state === null || rule.limit - s.count < state.limit - state.count) {
        state = { count: s.count, resetAt: s.resetAt, limit: rule.limit, policy: rule.name }
      }
    })
  } else if (t.limit !== Infinity) {
    const s = await read(config, t.key, t.limit, t.windowMs)
    if (s !== null) state = { ...s, limit: t.limit }
  }

  if (state === null && !banned) return null
  const now = Date.now()
  const limit = state !== null ? (state as { limit: number }).limit : (config.limits ? config.limits[0].limit : t.limit)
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
  if (config.limits) info.policy = state !== null ? (state as { policy?: string }).policy : config.limits[0].name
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
