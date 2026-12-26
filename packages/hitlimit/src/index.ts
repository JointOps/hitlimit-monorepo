import type { Request, Response, NextFunction } from 'express'
import type { HitLimitOptions, HitLimitInfo, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptOf, settleOnFinish } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { logBlocked, logDenied, logStoreError } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { closeHook, wasDropped } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult, TierConfig, HeadersConfig, StandardHeadersMode, TrustProxy, ResolvedConfig, KeyGenerator, TierResolver, SkipFunction, StoreErrorHandler, ResponseFormatter, ResponseConfig, BanConfig, GroupIdResolver, Algorithm, CostFunction, LimitRule, QueueOptions, LimitFunction, ListOption, BlockResponse, BlockCacheOptions, BanInfo, BanHook } from '@joint-ops/hitlimit-types'
export { DEFAULT_LIMIT, DEFAULT_WINDOW, DEFAULT_WINDOW_MS, DEFAULT_MESSAGE, HitLimitError, StoreError, ConfigError } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'
export { ipv6Subnet } from './core/client-ip.js'
export { checkLimit }
export type { LimiterControls, ConsumeOptions, ConsumeResult, PointsOptions }

/**
 * The Express middleware, plus `get(keyOrReq)` and `reset(keyOrReq)` to read and clear a
 * client's state: `const limiter = hitlimit(opts); app.use(limiter); await limiter.reset('user:42')`.
 */
export type HitLimitMiddleware = ((req: Request, res: Response, next: NextFunction) => void | Promise<void>) & LimiterControls<Request>

function getDefaultKey(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

const readHeader = (req: Request, name: string) => req.headers[name] as string | undefined
const setHeader: HeaderSink<Response> = (res, name, value) => { res.setHeader(name, value) }

// Without trustProxy the key is req.ip, so Express's own `trust proxy` setting applies.
// With it, hitlimit reads the address itself (see core/client-ip.ts).
function defaultKeyFor(options: HitLimitOptions<Request>): (req: Request) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (req) => resolve(req, req.socket?.remoteAddress))
}

// Inline response builder for performance
function buildResponseBody(
  response: ResponseConfig | ResponseFormatter,
  info: HitLimitInfo
): Record<string, any> {
  if (typeof response === 'function') {
    return response(info)
  }
  return { ...response, limit: info.limit, remaining: info.remaining, resetIn: info.resetIn }
}

export function hitlimit(options: HitLimitOptions<Request> = {}): HitLimitMiddleware {
  const store = options.store ?? memoryStore()
  const defaultKey = defaultKeyFor(options)
  const config = resolveConfig(options, store, defaultKey, listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined)
  // limiter.get / limiter.reset, on whichever middleware is returned
  const controls = limiterControls(config)
  const withControls = (middleware: (req: Request, res: Response, next: NextFunction) => void | Promise<void>): HitLimitMiddleware =>
    Object.assign(middleware, controls)
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

  // Pre-compute flags
  const hasSkip = !!config.skip
  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const standardHeaders = config.headers.standard === true
  const legacyHeaders = config.headers.legacy
  const retryAfterHeader = config.headers.retryAfter
  const limit = config.limit
  const windowMs = config.windowMs
  const responseConfig = config.response
  const logger = config.logger

  // Simple path: no tiers, ban or group. Everything runs synchronously when it can:
  // a key or skip function that returns a plain value and a store that returns a
  // plain result cost no promise and no microtask. Anything that returns a promise
  // (async key, async skip, network store) is awaited from that point on.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    const deny = (res: Response) => {
      res.status(429).json({ hitlimit: true, message: 'Rate limit error' })
    }

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, req: Request, res: Response, next: NextFunction): void | Promise<void> => {
      const action = onStoreError(error as Error, req)
      if (typeof action === 'string') {
        logStoreError(logger, error, action)
        if (action === 'deny') deny(res)
        else next()
        return
      }
      return action.then(resolved => {
        logStoreError(logger, error, resolved)
        if (resolved === 'deny') deny(res)
        else next()
      }).catch(next)
    }

    // Writes headers and, when over the limit, the 429. Returns true when the request may continue.
    const apply = (res: Response, key: string, result: StoreResult): boolean => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt

      if (standardHeaders) {
        res.setHeader('RateLimit-Limit', limit)
        res.setHeader('RateLimit-Remaining', remaining)
        res.setHeader('RateLimit-Reset', Math.ceil(resetAt / 1000))
      } else if (draft !== null) {
        draft(res, setHeader, remaining, resetAt)
      }
      if (legacyHeaders) {
        res.setHeader('X-RateLimit-Limit', limit)
        res.setHeader('X-RateLimit-Remaining', remaining)
        res.setHeader('X-RateLimit-Reset', Math.ceil(resetAt / 1000))
      }

      if (result.count <= limit) return true

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      // Body first: a formatter that throws goes to onStoreError before anything of the 429 is set
      const body = buildResponseBody(responseConfig, { limit, remaining: 0, resetIn, resetAt, key })
      if (retryAfterHeader) {
        res.setHeader('Retry-After', resetIn)
      }
      res.status(429).json(body)
      logBlocked(logger, key, limit, resetIn)
      return false
    }

    const withKey = (req: Request, res: Response, next: NextFunction, key: string): void | Promise<void> => {
      let ok: boolean
      try {
        const result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') {
          return (result as Promise<StoreResult>)
            .then(resolved => apply(res, key, resolved))
            .then(allowed => { if (allowed) next() }, error => fail(error, req, res, next))
            .catch(next)
        }
        ok = apply(res, key, result as StoreResult)
      } catch (error) {
        return fail(error, req, res, next)
      }
      if (ok) next()
    }

    const afterSkip = (req: Request, res: Response, next: NextFunction): void | Promise<void> => {
      if (!keyFn) {
        return withKey(req, res, next, defaultKey(req))
      }
      let key: string | Promise<string>
      try {
        key = keyFn(req)
      } catch (error) {
        return fail(error, req, res, next)
      }
      if (typeof key === 'string') return withKey(req, res, next, key)
      return Promise.resolve(key).then(
        resolved => withKey(req, res, next, resolved),
        error => fail(error, req, res, next)
      ).catch(next)
    }

    if (!skipFn) return withControls(afterSkip)

    return withControls((req: Request, res: Response, next: NextFunction): void | Promise<void> => {
      const skipped = skipFn(req)
      if (skipped === true) { next(); return }
      if (skipped === false) return afterSkip(req, res, next)
      return Promise.resolve(skipped).then(resolved => {
        if (resolved) { next(); return }
        return afterSkip(req, res, next)
      }).catch(next)
    })
  }

  const refunds = !!config.refundWhen
  const queued = !!config.queue

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests — delegates to core checkLimit.
  // Express 4 ignores a rejected promise, so a rejection (an async skip or
  // onStoreError that fails) is handed to next() instead of hanging the request.
  const full = async (req: Request, res: Response, next: NextFunction) => {
    if (hasSkip) {
      const shouldSkip = await config.skip!(req)
      if (shouldSkip) {
        return next()
      }
    }

    try {
      // queue: a request that would be blocked waits; a client that disconnects leaves the queue
      const result = await checkLimit(config, req, queued ? closeHook(res) : undefined)

      for (const [key, value] of Object.entries(result.headers)) {
        res.setHeader(key, value)
      }

      if (!result.allowed) {
        res.status(result.status ?? 429).json(result.body)
        if (!queued || !wasDropped(result)) logDenied(logger, result)
        return
      }

      // skipSuccessfulRequests / skipFailedRequests: refund once the status is known
      if (refunds) {
        const receipt = receiptOf(result)
        if (receipt !== undefined) settleOnFinish(config, receipt, res)
      }
      next()
    } catch (error) {
      const action = await config.onStoreError(error as Error, req)
      logStoreError(logger, error, action)
      if (action === 'deny') {
        res.status(429).json({ hitlimit: true, message: 'Rate limit error' })
        return
      }
      next()
    }
  }
  return withControls((req: Request, res: Response, next: NextFunction) => full(req, res, next).catch(next))
}
