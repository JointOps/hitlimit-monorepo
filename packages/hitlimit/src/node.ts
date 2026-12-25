import type { IncomingMessage } from 'http'
import type { HitLimitInfo, HitLimitOptions, HitLimitResult, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { refundControl } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { logBlocked, logDenied, logStoreError } from './core/log.js'
import { headerBuilder } from './core/headers.js'
import { buildBody } from './core/response.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { rejectQueue } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'

function getDefaultKey(req: IncomingMessage): string {
  return req.socket?.remoteAddress || 'unknown'
}

const readHeader = (req: IncomingMessage, name: string) => req.headers[name] as string | undefined

function defaultKeyFor(options: HitLimitOptions<IncomingMessage>): (req: IncomingMessage) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (req) => resolve(req, req.socket?.remoteAddress))
}

export type { LimiterControls, ConsumeOptions, ConsumeResult, PointsOptions }

export interface HitLimiter extends LimiterControls<IncomingMessage> {
  check(req: IncomingMessage): HitLimitResult | Promise<HitLimitResult>
  /**
   * With `skipSuccessfulRequests` or `skipFailedRequests`: tell the limiter how the request
   * that `check(req)` let through ended. With a `status`, it is refunded when the option says
   * so; without one it is refunded unconditionally. Requests that were blocked, skipped or
   * never counted have nothing to refund. Never rejects (store errors go to `logger.warn`).
   * Throws a `ConfigError` when neither option is set.
   */
  refund(req: IncomingMessage, status?: number): Promise<void>
}

export function createHitLimit(options: HitLimitOptions<IncomingMessage> = {}): HitLimiter {
  const store = options.store ?? memoryStore()
  const defaultKey = defaultKeyFor(options)
  const config = resolveConfig(options, store, defaultKey, listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined)
  rejectQueue(config, 'createHitLimit().check()', "Use a middleware that handles the request (for example hitlimit() from '@joint-ops/hitlimit' with Express or Connect), or have the client retry after Retry-After.")
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const limit = config.limit
  const windowMs = config.windowMs
  const logger = config.logger

  // skipSuccessfulRequests / skipFailedRequests: check() keeps a receipt per request for refund()
  const refunds = refundControl<IncomingMessage>(config)
  // get(keyOrReq) / reset(keyOrReq) / consume(key)
  const { get, reset, consume, penalty, reward } = limiterControls(config)

  const skippedResult = (): HitLimitResult => ({
    allowed: true,
    info: { limit, remaining: limit, resetIn: 0, resetAt: 0, key: '' },
    headers: {},
    body: {}
  })

  const errorResult = (action: 'allow' | 'deny'): HitLimitResult => action === 'deny'
    ? {
        allowed: false,
        info: { limit, remaining: 0, resetIn: 0, resetAt: 0, key: '' },
        headers: {},
        body: { hitlimit: true, message: 'Rate limit error' }
      }
    : {
        allowed: true,
        info: { limit, remaining: limit, resetIn: 0, resetAt: 0, key: '' },
        headers: {},
        body: {}
      }

  // Simple path: no tiers, ban or group. Mirrors the Express adapter: when the key
  // function, skip function and store all return plain values, check() returns a plain
  // result. Anything that returns a promise (async key, async skip, network store) is
  // awaited from that point on and check() returns a promise.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const buildHeaders = headerBuilder(config.headers, limit, windowMs)

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, req: IncomingMessage): HitLimitResult | Promise<HitLimitResult> => {
      const action = onStoreError(error as Error, req)
      if (typeof action === 'string') {
        logStoreError(logger, error, action)
        return errorResult(action)
      }
      return action.then(resolved => {
        logStoreError(logger, error, resolved)
        return errorResult(resolved)
      })
    }

    // Body of a 429. Only reached when the request is blocked, so it also logs it.
    const blockedBody = (info: HitLimitInfo): Record<string, any> => {
      const body = buildBody(config.response, info)
      logBlocked(logger, info.key, limit, info.resetIn)
      return body
    }

    const build = (key: string, result: StoreResult): HitLimitResult => {
      const allowed = result.count <= limit
      const remaining = Math.max(0, limit - result.count)
      const resetIn = Math.ceil((result.resetAt - Date.now()) / 1000)

      const info = { limit, remaining, resetIn, resetAt: result.resetAt, key }
      const headers = buildHeaders(info, allowed)
      const body = allowed ? {} : blockedBody(info)

      return allowed ? { allowed, info, headers, body } : { allowed, status: 429, info, headers, body }
    }

    const withKey = (req: IncomingMessage, key: string): HitLimitResult | Promise<HitLimitResult> => {
      try {
        const result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') {
          return (result as Promise<StoreResult>)
            .then(resolved => build(key, resolved))
            .then(undefined, error => fail(error, req))
        }
        return build(key, result as StoreResult)
      } catch (error) {
        return fail(error, req)
      }
    }

    const afterSkip = (req: IncomingMessage): HitLimitResult | Promise<HitLimitResult> => {
      if (!keyFn) {
        return withKey(req, defaultKey(req))
      }
      let key: string | Promise<string>
      try {
        key = keyFn(req)
      } catch (error) {
        return fail(error, req)
      }
      if (typeof key === 'string') return withKey(req, key)
      return Promise.resolve(key).then(
        resolved => withKey(req, resolved),
        error => fail(error, req)
      )
    }

    if (!skipFn) return { check: afterSkip, get, reset, consume, penalty, reward, refund: refunds.refund }

    return {
      // Errors thrown by skip propagate to the caller (not through onStoreError)
      check(req: IncomingMessage): HitLimitResult | Promise<HitLimitResult> {
        const skipped = skipFn(req)
        if (skipped === true) return skippedResult()
        if (skipped === false) return afterSkip(req)
        return Promise.resolve(skipped).then(resolved => resolved ? skippedResult() : afterSkip(req))
      },
      get,
      reset,
      consume,
      penalty,
      reward,
      refund: refunds.refund
    }
  }

  // Full async path: tiers, ban or group — delegates to core checkLimit
  return {
    async check(req: IncomingMessage): Promise<HitLimitResult> {
      if (config.skip) {
        const shouldSkip = await config.skip(req)
        if (shouldSkip) return skippedResult()
      }

      try {
        const result = await checkLimit(config, req)
        if (!result.allowed) logDenied(logger, result)
        else refunds.keep(req, result)
        return result
      } catch (error) {
        const action = await config.onStoreError(error as Error, req)
        logStoreError(logger, error, action)
        return errorResult(action)
      }
    },

    get,
    reset,
    consume,
    penalty,
    reward,
    refund: refunds.refund
  }
}
