import type { IncomingMessage } from 'http'
import type { HitLimitInfo, HitLimitOptions, HitLimitResult, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { resetKey, simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { logBlocked, logStoreError } from './core/log.js'
import { headerBuilder } from './core/headers.js'
import { buildBody } from './core/response.js'
import { clientIpResolver } from './core/client-ip.js'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'

function getDefaultKey(req: IncomingMessage): string {
  return req.socket?.remoteAddress || 'unknown'
}

const readHeader = (req: IncomingMessage, name: string) => req.headers[name] as string | undefined

function defaultKeyFor(options: HitLimitOptions<IncomingMessage>): (req: IncomingMessage) => string {
  if (options.trustProxy === undefined) return getDefaultKey
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return (req) => resolve(req, req.socket?.remoteAddress)
}

export interface HitLimiter {
  check(req: IncomingMessage): HitLimitResult | Promise<HitLimitResult>
  reset(key: string): Promise<void> | void
}

export function createHitLimit(options: HitLimitOptions<IncomingMessage> = {}): HitLimiter {
  const store = options.store ?? memoryStore()
  const defaultKey = defaultKeyFor(options)
  const config = resolveConfig(options, store, defaultKey)
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const limit = config.limit
  const windowMs = config.windowMs
  const logger = config.logger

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

      return { allowed, info, headers, body }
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

    const reset = (key: string) => resetKey(config, key)

    if (!skipFn) return { check: afterSkip, reset }

    return {
      // Errors thrown by skip propagate to the caller (not through onStoreError)
      check(req: IncomingMessage): HitLimitResult | Promise<HitLimitResult> {
        const skipped = skipFn(req)
        if (skipped === true) return skippedResult()
        if (skipped === false) return afterSkip(req)
        return Promise.resolve(skipped).then(resolved => resolved ? skippedResult() : afterSkip(req))
      },
      reset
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
        if (!result.allowed) logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
        return result
      } catch (error) {
        const action = await config.onStoreError(error as Error, req)
        logStoreError(logger, error, action)
        return errorResult(action)
      }
    },

    reset(key: string) {
      return resetKey(config, key)
    }
  }
}
