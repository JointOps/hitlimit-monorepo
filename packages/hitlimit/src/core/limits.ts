import type { ResolvedConfig, ResolvedLimitRule } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { parseWindow } from './utils.js'

// The limit one request is checked against: the top-level one, its tier's, or the rules of
// `limits`, with a `limit` function called for that request.

/** What one request is checked against. With `limits`, `rules` (never empty) replaces the other two. */
export interface RequestLimits {
  limit: number
  windowMs: number
  rules: ResolvedLimitRule[] | null
}

/** True when some limit is a function, so it is only known per request. */
export function hasLimitFunction(config: ResolvedConfig<any>): boolean {
  if (config.limitFn) return true
  if (config.limits) return config.limits.some(rule => rule.limitFn !== undefined)
  if (config.tiers) for (const name in config.tiers) if (typeof config.tiers[name].limit === 'function') return true
  return false
}

/** Refuses a string key where the limit can only come from a request. */
export function requireStaticLimit(config: ResolvedConfig<any>, method: string): void {
  if (config.limitFn || config.limits?.some(rule => rule.limitFn !== undefined)) {
    throw new ConfigError(`${method} with a string cannot tell the limit: limit is a function, which needs the request. ${method === 'consume()' ? 'Give this limiter a number as its limit.' : 'Pass the request instead of the key.'}`)
  }
}

function checkedLimit(value: unknown): number {
  if (typeof value === 'number' && value >= 0) return Math.floor(value)
  throw new ConfigError(`The limit function must return a number of at least 0, or Infinity for no limit (got ${typeof value === 'string' ? `'${value}'` : String(value)})`)
}

/**
 * The limits for one request. Calls the limit functions that apply to it, once each. A promise
 * only when there is one to call: every `await` on the way costs time on each request.
 */
export function limitsFor<TRequest>(
  config: ResolvedConfig<TRequest>,
  req: TRequest,
  tierName: string | undefined
): RequestLimits | Promise<RequestLimits> {
  if (config.limits) {
    if (config.limits.some(rule => rule.limitFn !== undefined)) return callLimits(config, req, undefined)
    return { limit: config.limit, windowMs: config.windowMs, rules: config.limits }
  }
  const tier = tierName !== undefined && config.tiers ? config.tiers[tierName] : undefined
  if (tier) {
    if (typeof tier.limit === 'function') return callLimits(config, req, tier)
    return { limit: tier.limit, windowMs: tierWindow(config, tier), rules: null }
  }
  return config.limitFn ? callLimits(config, req, undefined) : { limit: config.limit, windowMs: config.windowMs, rules: null }
}

type LimitCall = (req: unknown) => number | Promise<number>
type ResolvedTier = NonNullable<ResolvedConfig<any>['tiers']>[string]

// resolveConfig has turned tier windows into ms (a hand-built config may not have)
const tierWindow = (config: ResolvedConfig<any>, tier: ResolvedTier): number =>
  tier.window === undefined ? config.windowMs : typeof tier.window === 'number' ? tier.window : parseWindow(tier.window)

async function callLimits<TRequest>(config: ResolvedConfig<TRequest>, req: TRequest, tier: ResolvedTier | undefined): Promise<RequestLimits> {
  if (config.limits) {
    const rules = await Promise.all(config.limits.map(async rule =>
      rule.limitFn === undefined ? rule : { limit: checkedLimit(await rule.limitFn(req)), windowMs: rule.windowMs, name: rule.name }))
    // Infinity: the rule does not limit this request
    const limiting = rules.filter(rule => rule.limit !== Infinity)
    return { limit: Infinity, windowMs: config.windowMs, rules: limiting.length === 0 ? null : limiting }
  }
  if (tier) return { limit: checkedLimit(await (tier.limit as LimitCall)(req)), windowMs: tierWindow(config, tier), rules: null }
  const { fn, burst } = config.limitFn!
  const limit = checkedLimit(await fn(req))
  // The bucket holds `burst` and refills at limit per window (see `burst` in config.ts)
  if (burst !== undefined && limit > 0 && limit !== Infinity) return { limit: burst, windowMs: burst * config.windowMs / limit, rules: null }
  return { limit, windowMs: config.windowMs, rules: null }
}
