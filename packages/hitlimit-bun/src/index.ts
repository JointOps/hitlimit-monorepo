import type { HitLimitInfo, HitLimitOptions, HitLimitResult, ResolvedConfig, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptOf, refundControl, settle, statusOfError } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions } from './core/controls.js'
import { logDenied, logStoreError } from './core/log.js'
import { memoryStore } from './stores/memory.js'
import { createBlockedResponder, storeErrorResponse } from './blocked-response.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { rejectQueue, signalHook, wasDropped } from './core/queue.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult, TierConfig, HeadersConfig, StandardHeadersMode, TrustProxy, ResolvedConfig, KeyGenerator, TierResolver, SkipFunction, StoreErrorHandler, ResponseFormatter, ResponseConfig, BanConfig, GroupIdResolver, Algorithm, CostFunction, LimitRule, QueueOptions, LimitFunction, ListOption, BlockResponse, BlockCacheOptions, BanInfo, BanHook } from '@joint-ops/hitlimit-types'
export { DEFAULT_LIMIT, DEFAULT_WINDOW, DEFAULT_WINDOW_MS, DEFAULT_MESSAGE, HitLimitError, StoreError, ConfigError } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'
export { ipv6Subnet } from './core/client-ip.js'
export { checkLimit }
export type { ConsumeOptions, ConsumeResult, PointsOptions }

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

/** The server as a handler gets it: Bun's own, of which these are the parts typed here. */
type HandlerServer = BunServer & {
  upgrade(req: Request, options?: { headers?: HeadersInit; data?: any }): boolean
}

/**
 * The handler wrapped by {@link hitlimit}. It may return `undefined` (after `server.upgrade(req)`
 * hands the connection to the WebSocket handlers): that is passed through untouched.
 */
type FetchHandler<R extends Response | undefined = Response> = (req: Request, server: HandlerServer) => R | Promise<R>

/**
 * `get(keyOrRequest, server?)` and `reset(keyOrRequest, server?)`: read a client's state
 * without counting anything (`null` when nothing is stored for it), and clear it.
 *
 * A string is what your `key` function returns for the client (a static `group` prefix is
 * added); a request goes through `key`, `tier` and `group` like the limiter. With the default
 * key, pass the `server` too so the client address can be read. `get` throws a `ConfigError`
 * when the store has no `peek` (every built-in store has it).
 */
export interface BunLimiterControls {
  get(keyOrRequest: string | Request, server?: BunServer): Promise<HitLimitInfo | null>
  reset(keyOrRequest: string | Request, server?: BunServer): Promise<void> | void
  /**
   * Counts the key as a request resolving to it would be counted, for code without a request
   * (a job, a queue worker), and says whether it is within the limit. Requests and `consume`
   * share one count. Same key rules as a string passed to `get`.
   */
  consume(key: string, options?: ConsumeOptions): Promise<ConsumeResult>
  /** Uses up points without a request, for example after a failed login; see `LimiterControls.penalty`. Pass `server` with a request when the default key is used. */
  penalty(keyOrRequest: string | Request, points?: number, options?: PointsOptions & { server?: BunServer }): Promise<void>
  /** Gives points back; see `LimiterControls.reward`. */
  reward(keyOrRequest: string | Request, points?: number, options?: PointsOptions & { server?: BunServer }): Promise<void>
  /** Refuses the key for `duration` (default `ban.duration`), until `reset`. Needs the `ban` option; see `LimiterControls.block`. */
  block(keyOrRequest: string | Request, duration?: string | number, options?: { server?: BunServer }): Promise<void>
}

/**
 * The fetch handler returned by {@link hitlimit}, with `get` and `reset`. `R` includes
 * `undefined` only when the wrapped handler may return it.
 */
export type HitLimitFetch<R extends Response | undefined = Response> =
  ((req: Request, server: BunServer) => R | Promise<R>) & BunLimiterControls

function bunControls(config: ResolvedConfig<Request>, servers: WeakMap<Request, BunServer>): BunLimiterControls {
  const controls = limiterControls(config)
  const withServer = (keyOrRequest: string | Request, server: BunServer | undefined) => {
    if (typeof keyOrRequest !== 'string' && server !== undefined) servers.set(keyOrRequest, server)
    return keyOrRequest
  }
  return {
    get: (keyOrRequest, server) => controls.get(withServer(keyOrRequest, server)),
    reset: (keyOrRequest, server) => controls.reset(withServer(keyOrRequest, server)),
    consume: controls.consume,
    penalty: (keyOrRequest, points, options) => controls.penalty(withServer(keyOrRequest, options?.server), points, options),
    reward: (keyOrRequest, points, options) => controls.reward(withServer(keyOrRequest, options?.server), points, options),
    block: (keyOrRequest, duration, options) => controls.block(withServer(keyOrRequest, options?.server), duration)
  }
}

const isThenable = <T>(value: unknown): value is PromiseLike<T> =>
  !!value && typeof (value as PromiseLike<T>).then === 'function'

const readHeader = (req: Request, name: string) => req.headers.get(name)
const setHeaders: HeaderSink<Headers> = (headers, name, value) => { headers.set(name, value) }

/**
 * The default key, built once per limiter: `server.requestIP(req)`, or with `trustProxy`
 * the address your proxy reports (falling back to `server.requestIP(req)`).
 */
function addressKeyFor(options: BunHitLimitOptions): (req: Request, server: BunServer | null | undefined) => string {
  type AddressKey = (req: Request, server: BunServer | null | undefined) => string
  if (options.trustProxy === undefined) {
    return withIpv6Subnet<AddressKey>(options.ipv6Subnet, (req, server) => server?.requestIP(req)?.address || 'unknown')
  }
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet<AddressKey>(options.ipv6Subnet, (req, server) => resolve(req, server?.requestIP(req)?.address))
}

// The client's own address for allowList / blockList entries that are addresses
function listAddressFor(options: BunHitLimitOptions, servers: WeakMap<Request, BunServer>): ((req: Request) => string) | undefined {
  if (!listsNeedAddress(options)) return undefined
  const address = addressKeyFor({ ...options, ipv6Subnet: false })
  return (req) => address(req, servers.get(req))
}

export function hitlimit(options: BunHitLimitOptions, handler: FetchHandler): HitLimitFetch
export function hitlimit(options: BunHitLimitOptions, handler: FetchHandler<Response | undefined>): HitLimitFetch<Response | undefined>
export function hitlimit(
  options: BunHitLimitOptions,
  handler: FetchHandler<Response | undefined>
): HitLimitFetch<any> {
  // Inside, the handler's result is only passed on, and the server is the one Bun passed in
  const { fetch, config, servers } = buildFetch(options, handler as InnerHandler)
  return Object.assign(fetch, bunControls(config, servers))
}

type InnerHandler = (req: Request, server: BunServer) => Response | Promise<Response>

function buildFetch(
  options: BunHitLimitOptions,
  handler: InnerHandler
): { fetch: (req: Request, server: BunServer) => Response | Promise<Response>; config: ResolvedConfig<Request>; servers: WeakMap<Request, BunServer> } {
  // Which server each in-flight request came from, for default key resolution in
  // checkLimit (one limiter may be shared by several servers)
  const servers = new WeakMap<Request, BunServer>()
  const addressKey = addressKeyFor(options)

  const defaultKey = (req: Request) => addressKey(req, servers.get(req))

  // Deprecation warning for sqlitePath
  if (options.sqlitePath && !options.store) {
    console.warn(
      '[hitlimit-bun] DEPRECATION WARNING: ' +
      'sqlitePath is deprecated and will be ignored. ' +
      'Use store: sqliteStore({ path }) instead. ' +
      'See migration guide: https://hitlimit.jointops.dev/docs/guides/migrating-to-2#sqlite-path'
    )
  }

  const store = options.store ?? memoryStore()
  const config = resolveConfig(options, store, options.key ?? defaultKey, listAddressFor(options, servers))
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
      // Not a Response (undefined after server.upgrade(req)): nothing to add headers to
      if (!(res instanceof Response)) return res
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

    if (!skipFn) return { fetch: afterSkip, config, servers }

    // Errors thrown by skip propagate (not through onStoreError)
    const fetch = (req: Request, server: BunServer): Response | Promise<Response> => {
      const skipped = skipFn(req)
      if (skipped === true) return handler(req, server)
      if (skipped === false) return afterSkip(req, server)
      return Promise.resolve(skipped).then(resolved => resolved ? handler(req, server) : afterSkip(req, server))
    }
    return { fetch, config, servers }
  }

  const refunds = !!config.refundWhen
  const queued = !!config.queue

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests
  const fetch = async (req: Request, server: BunServer) => {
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
      // queue: a request that would be blocked waits; a client that disconnects leaves the queue
      result = await checkLimit(config, req, queued ? signalHook(req.signal) : undefined)

      if (!result.allowed) {
        if (!queued || !wasDropped(result)) logDenied(logger, result)
        return new Response(JSON.stringify(result.body), {
          status: result.status ?? 429,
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

    // skipSuccessfulRequests / skipFailedRequests: refund from the handler's Response status
    // (a handler that throws counts as its error's status, else 500). Nothing is refunded
    // when the client disconnected meanwhile.
    const receipt = refunds ? receiptOf(result) : undefined
    let res: Response
    if (receipt === undefined) {
      res = await handler(req, server)
    } else {
      try {
        res = await handler(req, server)
      } catch (error) {
        if (!req.signal?.aborted) settle(config, receipt, statusOfError(error))
        throw error
      }
      // Not a Response (undefined after server.upgrade(req)): no status to settle on
      if (res instanceof Response && !req.signal?.aborted) settle(config, receipt, res.status)
    }
    if (!(res instanceof Response)) return res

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
  return { fetch, config, servers }
}

export interface HitLimiter extends BunLimiterControls {
  check(req: Request, server: BunServer): Response | null | Promise<Response | null>
  /**
   * With `skipSuccessfulRequests` or `skipFailedRequests`: tell the limiter how a request that
   * `check()` let through ended. With a `status`, it is refunded when the option says so;
   * without one it is refunded unconditionally. Blocked, skipped and uncounted requests have
   * nothing to refund. Never rejects (store errors go to `logger.warn`). Throws a
   * `ConfigError` when neither option is set.
   */
  refund(req: Request, status?: number): Promise<void>
}

export function createHitLimit(options: BunHitLimitOptions = {}): HitLimiter {
  const servers = new WeakMap<Request, BunServer>()
  const addressKey = addressKeyFor(options)

  const defaultKey = (req: Request) => addressKey(req, servers.get(req))

  // Deprecation warning for sqlitePath
  if (options.sqlitePath && !options.store) {
    console.warn(
      '[hitlimit-bun] DEPRECATION WARNING: ' +
      'sqlitePath is deprecated and will be ignored. ' +
      'Use store: sqliteStore({ path }) instead. ' +
      'See migration guide: https://hitlimit.jointops.dev/docs/guides/migrating-to-2#sqlite-path'
    )
  }

  const store = options.store ?? memoryStore()
  const config = resolveConfig(options, store, options.key ?? defaultKey, listAddressFor(options, servers))
  rejectQueue(config, 'createHitLimit().check()', 'Use hitlimit(options, handler), which waits before calling the handler.')
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const logger = config.logger
  const { get, reset, consume, penalty, reward, block } = bunControls(config, servers)
  // skipSuccessfulRequests / skipFailedRequests: check() keeps a receipt per request for refund()
  const refunds = refundControl<Request>(config)
  const refund = refunds.refund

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

    if (!skipFn) return { check: afterSkip, get, reset, consume, penalty, reward, block, refund }

    return {
      // Errors thrown by skip propagate to the caller (not through onStoreError)
      check(req: Request, server: BunServer): Response | null | Promise<Response | null> {
        const skipped = skipFn(req)
        if (skipped === true) return null
        if (skipped === false) return afterSkip(req, server)
        return Promise.resolve(skipped).then(resolved => resolved ? null : afterSkip(req, server))
      },
      get,
      reset,
      consume,
      penalty,
      reward,
      block,
      refund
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
          logDenied(logger, result)
          return new Response(JSON.stringify(result.body), {
            status: result.status ?? 429,
            headers: { 'Content-Type': 'application/json', ...result.headers }
          })
        }

        refunds.keep(req, result)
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

    get,
    reset,
    consume,
    penalty,
    reward,
    block,
    refund
  }
}
