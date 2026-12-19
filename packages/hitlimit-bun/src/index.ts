import type { HitLimitOptions, HitLimitResult, StoreResult, TrustProxy } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { resetKey, simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { logBlocked, logStoreError } from './core/log.js'
import { memoryStore } from './stores/memory.js'
import { createBlockedResponder, storeErrorResponse } from './blocked-response.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver } from './core/client-ip.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult, TierConfig, HeadersConfig, StandardHeadersMode, TrustProxy, ResolvedConfig, KeyGenerator, TierResolver, SkipFunction, StoreErrorHandler, ResponseFormatter, ResponseConfig, BanConfig, GroupIdResolver, Algorithm, CostFunction, LimitRule } from '@joint-ops/hitlimit-types'
export { DEFAULT_LIMIT, DEFAULT_WINDOW, DEFAULT_WINDOW_MS, DEFAULT_MESSAGE } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'
export { checkLimit }

export interface BunHitLimitOptions extends HitLimitOptions<Request> {
  /**
   * @deprecated Use `store: sqliteStore({ path })` instead.
   *
   * Starting with v1.1.0, the default store is Memory, which is faster than SQLite (see the benchmarks page for current numbers).
   * If you need SQLite persistence:
   *
   * ```typescript
   * import { sqliteStore } from '@joint-ops/hitlimit-bun/stores/sqlite'
   * hitlimit({ store: sqliteStore({ path: './db.sqlite' }) }, handler)
   * ```
   */
  sqlitePath?: string
}

type BunServer = { requestIP(req: Request): { address: string } | null }

type FetchHandler = (req: Request, server: BunServer) => Response | Promise<Response>

const isThenable = <T>(value: unknown): value is PromiseLike<T> =>
  !!value && typeof (value as PromiseLike<T>).then === 'function'

const readHeader = (req: Request, name: string) => req.headers.get(name)
const setHeaders: HeaderSink<Headers> = (headers, name, value) => { headers.set(name, value) }

/**
 * The default key, built once per limiter: `server.requestIP(req)`, or with `trustProxy`
 * the address your proxy reports (falling back to `server.requestIP(req)`).
 */
function addressKeyFor(trustProxy: TrustProxy | undefined): (req: Request, server: BunServer | null | undefined) => string {
  if (trustProxy === undefined) return (req, server) => server?.requestIP(req)?.address || 'unknown'
  const resolve = clientIpResolver(trustProxy, readHeader)
  return (req, server) => resolve(req, server?.requestIP(req)?.address)
}

export function hitlimit(
  options: BunHitLimitOptions,
  handler: FetchHandler
): (req: Request, server: BunServer) => Response | Promise<Response> {
  // Which server each in-flight request came from, for default key resolution in
  // checkLimit (one limiter may be shared by several servers)
  const servers = new WeakMap<Request, BunServer>()
  const addressKey = addressKeyFor(options.trustProxy)

  const defaultKey = (req: Request) => addressKey(req, servers.get(req))

  // Deprecation warning for sqlitePath
  if (options.sqlitePath && !options.store) {
    console.warn(
      '[hitlimit-bun] DEPRECATION WARNING: ' +
      'sqlitePath is deprecated and will be ignored. ' +
      'Use store: sqliteStore({ path }) instead. ' +
      'See migration guide: https://hitlimit.jointops.dev/docs/migration/v1.1.0'
    )
  }

  const store = options.store ?? memoryStore()
  const config = resolveConfig(options, store, options.key ?? defaultKey)
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

  // Pre-compute flags
  const hasSkip = !!config.skip
  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const standardHeaders = config.headers.standard === true
  const legacyHeaders = config.headers.legacy
  const limit = config.limit
  const windowMs = config.windowMs
  const logger = config.logger

  // Simple path: no tiers, ban or group. Everything runs synchronously when it can:
  // a key or skip function that returns a plain value and a store that returns a plain
  // result cost no promise and no microtask, and the fetch handler returns whatever the
  // user's handler returned (a Response or a Promise). Anything that returns a promise
  // (async key, async skip, network store) is awaited from that point on.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const blocked = createBlockedResponder(limit, config.response, config.headers, logger, windowMs)
    const draft = draftHeaders(config.headers.standard, limit, windowMs)
    const addHeaders = standardHeaders || legacyHeaders || draft !== null
    const limitText = String(limit)

    const withRateLimitHeaders = (res: Response, remainingCount: number, resetAt: number): Response => {
      const remaining = String(remainingCount)
      const resetAtSec = String(Math.ceil(resetAt / 1000))
      const headers = new Headers(res.headers)
      if (standardHeaders) {
        headers.set('RateLimit-Limit', limitText)
        headers.set('RateLimit-Remaining', remaining)
        headers.set('RateLimit-Reset', resetAtSec)
      } else if (draft !== null) {
        draft(headers, setHeaders, remainingCount, resetAt)
      }
      if (legacyHeaders) {
        headers.set('X-RateLimit-Limit', limitText)
        headers.set('X-RateLimit-Remaining', remaining)
        headers.set('X-RateLimit-Reset', resetAtSec)
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    }

    // Errors from the key function, the store or the response formatter. On 'allow' the
    // handler runs here, outside any try, so its own errors propagate and it runs once.
    const fail = (error: unknown, req: Request, server: BunServer): Response | Promise<Response> => {
      const action = onStoreError(error as Error, req)
      if (isThenable<'allow' | 'deny'>(action)) {
        return Promise.resolve(action).then(resolved => {
          logStoreError(logger, error, resolved)
          return resolved === 'deny' ? storeErrorResponse() : handler(req, server)
        })
      }
      logStoreError(logger, error, action)
      return action === 'deny' ? storeErrorResponse() : handler(req, server)
    }

    const finish = (req: Request, server: BunServer, key: string, result: StoreResult): Response | Promise<Response> => {
      if (result.count <= limit) {
        if (!addHeaders) return handler(req, server)
        // Snapshot now: sync stores may reuse one result object across calls, so
        // `result` can describe another request by the time an async handler resolves.
        const remaining = Math.max(0, limit - result.count)
        const resetAt = result.resetAt
        const res = handler(req, server)
        if (isThenable<Response>(res)) {
          return Promise.resolve(res).then(resolved => withRateLimitHeaders(resolved, remaining, resetAt))
        }
        return withRateLimitHeaders(res, remaining, resetAt)
      }
      let response: Response
      try {
        response = blocked(result.resetAt, key)
      } catch (error) {
        return fail(error, req, server)
      }
      return response
    }

    const withKey = (req: Request, server: BunServer, key: string): Response | Promise<Response> => {
      let result: StoreResult | Promise<StoreResult>
      try {
        result = counter.hit(key, windowMs, limit)
        if (isThenable<StoreResult>(result)) {
          return Promise.resolve(result).then(
            resolved => finish(req, server, key, resolved),
            error => fail(error, req, server)
          )
        }
      } catch (error) {
        return fail(error, req, server)
      }
      return finish(req, server, key, result)
    }

    const afterSkip = (req: Request, server: BunServer): Response | Promise<Response> => {
      if (!keyFn) {
        return withKey(req, server, addressKey(req, server))
      }
      let key: string | Promise<string>
      try {
        key = keyFn(req)
      } catch (error) {
        return fail(error, req, server)
      }
      if (typeof key === 'string') return withKey(req, server, key)
      return Promise.resolve(key).then(
        resolved => withKey(req, server, resolved),
        error => fail(error, req, server)
      )
    }

    if (!skipFn) return afterSkip

    // Errors thrown by skip propagate (not through onStoreError)
    return (req: Request, server: BunServer): Response | Promise<Response> => {
      const skipped = skipFn(req)
      if (skipped === true) return handler(req, server)
      if (skipped === false) return afterSkip(req, server)
      return Promise.resolve(skipped).then(resolved => resolved ? handler(req, server) : afterSkip(req, server))
    }
  }

  // Full path: tiers, ban or group — delegates to core checkLimit
  return async (req: Request, server: BunServer) => {
    servers.set(req, server)

    if (hasSkip) {
      const shouldSkip = await config.skip!(req)
      if (shouldSkip) {
        return handler(req, server)
      }
    }

    // The handler runs outside the try so its own errors propagate and it is never re-run.
    let result: HitLimitResult
    try {
      result = await checkLimit(config, req)

      if (!result.allowed) {
        logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
        return new Response(JSON.stringify(result.body), {
          status: 429,
          headers: { 'Content-Type': 'application/json', ...result.headers }
        })
      }
    } catch (error) {
      const action = await config.onStoreError(error as Error, req)
      logStoreError(logger, error, action)
      if (action === 'deny') {
        return storeErrorResponse()
      }
      return handler(req, server)
    }

    const res = await handler(req, server)

    // Add rate limit headers to allowed response
    const headerEntries = Object.entries(result.headers)
    if (headerEntries.length > 0) {
      const newHeaders = new Headers(res.headers)
      for (const [key, value] of headerEntries) {
        newHeaders.set(key, value)
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: newHeaders
      })
    }

    return res
  }
}

export interface HitLimiter {
  check(req: Request, server: BunServer): Response | null | Promise<Response | null>
  reset(key: string): Promise<void> | void
}

export function createHitLimit(options: BunHitLimitOptions = {}): HitLimiter {
  const servers = new WeakMap<Request, BunServer>()
  const addressKey = addressKeyFor(options.trustProxy)

  const defaultKey = (req: Request) => addressKey(req, servers.get(req))

  // Deprecation warning for sqlitePath
  if (options.sqlitePath && !options.store) {
    console.warn(
      '[hitlimit-bun] DEPRECATION WARNING: ' +
      'sqlitePath is deprecated and will be ignored. ' +
      'Use store: sqliteStore({ path }) instead. ' +
      'See migration guide: https://hitlimit.jointops.dev/docs/migration/v1.1.0'
    )
  }

  const store = options.store ?? memoryStore()
  const config = resolveConfig(options, store, options.key ?? defaultKey)
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const logger = config.logger
  const reset = (key: string) => resetKey(config, key)

  // Simple path: no tiers, ban or group. Same rules as hitlimit(): check() returns
  // `Response | null` directly when the key function, skip function and store all return
  // plain values, and a Promise once one of them returns a promise.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const limit = config.limit
    const windowMs = config.windowMs
    const blocked = createBlockedResponder(limit, config.response, config.headers, logger, windowMs)

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, req: Request): Response | null | Promise<Response | null> => {
      const action = onStoreError(error as Error, req)
      if (isThenable<'allow' | 'deny'>(action)) {
        return Promise.resolve(action).then(resolved => {
          logStoreError(logger, error, resolved)
          return resolved === 'deny' ? storeErrorResponse() : null
        })
      }
      logStoreError(logger, error, action)
      return action === 'deny' ? storeErrorResponse() : null
    }

    const finish = (req: Request, key: string, result: StoreResult): Response | null | Promise<Response | null> => {
      if (result.count <= limit) return null
      try {
        return blocked(result.resetAt, key)
      } catch (error) {
        return fail(error, req)
      }
    }

    const withKey = (req: Request, key: string): Response | null | Promise<Response | null> => {
      try {
        const result = counter.hit(key, windowMs, limit)
        if (isThenable<StoreResult>(result)) {
          return Promise.resolve(result).then(
            resolved => finish(req, key, resolved),
            error => fail(error, req)
          )
        }
        return finish(req, key, result)
      } catch (error) {
        return fail(error, req)
      }
    }

    const afterSkip = (req: Request, server: BunServer): Response | null | Promise<Response | null> => {
      if (!keyFn) {
        return withKey(req, addressKey(req, server))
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

    if (!skipFn) return { check: afterSkip, reset }

    return {
      // Errors thrown by skip propagate to the caller (not through onStoreError)
      check(req: Request, server: BunServer): Response | null | Promise<Response | null> {
        const skipped = skipFn(req)
        if (skipped === true) return null
        if (skipped === false) return afterSkip(req, server)
        return Promise.resolve(skipped).then(resolved => resolved ? null : afterSkip(req, server))
      },
      reset
    }
  }

  // Full path: tiers, ban or group — delegates to core checkLimit
  return {
    async check(req: Request, server: BunServer): Promise<Response | null> {
      servers.set(req, server)

      if (config.skip) {
        const shouldSkip = await config.skip(req)
        if (shouldSkip) {
          return null
        }
      }

      try {
        const result = await checkLimit(config, req)

        if (!result.allowed) {
          logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
          return new Response(JSON.stringify(result.body), {
            status: 429,
            headers: { 'Content-Type': 'application/json', ...result.headers }
          })
        }

        return null
      } catch (error) {
        const action = await config.onStoreError(error as Error, req)
        logStoreError(logger, error, action)
        if (action === 'deny') {
          return storeErrorResponse()
        }
        return null
      }
    },

    reset
  }
}
