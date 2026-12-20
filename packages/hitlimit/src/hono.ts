import { createMiddleware } from 'hono/factory'
import type { Context, MiddlewareHandler } from 'hono'
import type { HitLimitOptions, HitLimitInfo, ResolvedConfig, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { limiterControls, type LimiterControls } from './core/controls.js'
import { receiptOf, settle, statusOfError, type Receipt } from './core/refund.js'
import { logBlocked, logStoreError, logSetupWarning } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver } from './core/client-ip.js'
import { signalHook, wasDropped } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

/**
 * The address of the connection, from the server Hono runs on. Does what each runtime's
 * `getConnInfo` does, without importing it, so this adapter loads on every runtime
 * whether or not `@hono/node-server` is installed:
 * - Node (`@hono/node-server`): `env.incoming.socket.remoteAddress`
 * - Bun (`Bun.serve({ fetch: app.fetch })`): `env.requestIP(request)`
 * - Deno (`Deno.serve(app.fetch)`): `env.remoteAddr.hostname`
 * Returns undefined where there is none (`app.request()`, Cloudflare Workers).
 */
function connectionAddress(c: Context): string | undefined {
  const env = c.env as any
  if (env == null || typeof env !== 'object') return undefined
  const bindings = env.server ?? env
  const socket = bindings.incoming?.socket
  if (socket) return socket.remoteAddress
  if (typeof bindings.requestIP === 'function') return bindings.requestIP(c.req.raw)?.address
  const hostname = env.remoteAddr?.hostname
  return typeof hostname === 'string' ? hostname : undefined
}

const readHeader = (c: Context, name: string) => c.req.header(name)
const setHeader: HeaderSink<Context> = (c, name, value) => { c.header(name, value) }

const NO_ADDRESS =
  "hitlimit: Hono did not expose the client address, so requests are counted under the key 'unknown' and share one limit. " +
  "Behind a proxy or on a platform, set trustProxy (1, 'cloudflare', 'vercel', 'fly' or 'aws'), or pass key: (c) => ... to choose the key yourself."

/**
 * The default key: the connection address, or with `trustProxy` the address your proxy
 * reports. When neither is available the key is 'unknown' and a warning is logged
 * once (to `logger`, or `console.warn` once per process).
 */
function defaultKeyFor(options: HitLimitOptions<Context>): (c: Context) => string {
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  const logger = options.logger
  let warned = false
  return (c) => {
    const key = resolve(c, connectionAddress(c))
    if (key === 'unknown' && !warned) {
      warned = true
      logSetupWarning(logger, NO_ADDRESS)
    }
    return key
  }
}

function buildResponseBody(
  response: ResponseConfig | ResponseFormatter,
  info: HitLimitInfo
): Record<string, any> {
  if (typeof response === 'function') {
    return response(info)
  }
  return { ...response, limit: info.limit, remaining: info.remaining, resetIn: info.resetIn }
}

export type { LimiterControls }

/** The Hono middleware, plus `get(keyOrContext)` and `reset(keyOrContext)` (see {@link LimiterControls}). */
export type HonoHitLimitMiddleware = MiddlewareHandler & LimiterControls<Context>

export function hitlimit(options: HitLimitOptions<Context> = {}): HonoHitLimitMiddleware {
  const store = options.store ?? memoryStore()
  // Built only when no key is given, so a custom key never triggers the warning
  const getDefaultKey = options.key ? (() => 'unknown') : defaultKeyFor(options)
  const config = resolveConfig(options, store, getDefaultKey)
  return Object.assign(middlewareFor(options, config, getDefaultKey), limiterControls(config))
}

function middlewareFor(
  options: HitLimitOptions<Context>,
  config: ResolvedConfig<Context>,
  getDefaultKey: (c: Context) => string
): MiddlewareHandler {
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)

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

  // Simple path: no tiers, ban or group. Mirrors the Express adapter: a key or skip
  // function that returns a plain value and a store that returns a plain result are
  // never awaited, so next() runs before the middleware yields for the first time.
  // Only values that are actually promises (async key, async skip, network store)
  // are awaited. The middleware itself stays async because Hono needs `await next()`.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    // Writes headers and, when over the limit, builds the 429. Returns undefined when the request may continue.
    const apply = (c: Context, key: string, result: StoreResult): Response | undefined => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt

      if (standardHeaders) {
        c.header('RateLimit-Limit', String(limit))
        c.header('RateLimit-Remaining', String(remaining))
        c.header('RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      } else if (draft !== null) {
        draft(c, setHeader, remaining, resetAt)
      }
      if (legacyHeaders) {
        c.header('X-RateLimit-Limit', String(limit))
        c.header('X-RateLimit-Remaining', String(remaining))
        c.header('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }

      if (result.count <= limit) return undefined

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      if (retryAfterHeader) {
        c.header('Retry-After', String(resetIn))
      }
      const response = c.json(buildResponseBody(responseConfig, {
        limit, remaining: 0, resetIn, resetAt, key
      }), 429)
      logBlocked(logger, key, limit, resetIn)
      return response
    }

    return createMiddleware(async (c, next) => {
      // Errors thrown by skip propagate to Hono's error handling, as before
      if (skipFn) {
        let skipped = skipFn(c)
        if (skipped !== true && skipped !== false) skipped = await skipped
        if (skipped) {
          await next()
          return
        }
      }

      let blocked: Response | undefined
      try {
        let key = keyFn ? keyFn(c) : getDefaultKey(c)
        if (typeof key !== 'string') key = await key
        let result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') result = await result
        blocked = apply(c, key, result as StoreResult)
      } catch (error) {
        // Errors from the key function, the store or the response formatter
        let action = onStoreError(error as Error, c)
        if (typeof action !== 'string') action = await action
        logStoreError(logger, error, action)
        if (action === 'deny') {
          return c.json({ hitlimit: true, message: 'Rate limit error' }, 429)
        }
        await next()
        return
      }

      if (blocked) return blocked
      await next()
    })
  }

  const refunds = !!config.refundWhen
  const queued = !!config.queue

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests
  return createMiddleware(async (c, next) => {
    if (config.skip) {
      const shouldSkip = await config.skip(c)
      if (shouldSkip) {
        await next()
        return
      }
    }

    let receipt: Receipt | undefined
    try {
      // queue: a request that would be blocked waits; a client that disconnects leaves the queue
      const result = await checkLimit(config, c, queued ? signalHook(c.req.raw.signal) : undefined)

      for (const [key, value] of Object.entries(result.headers)) {
        c.header(key, value)
      }

      if (!result.allowed) {
        if (!queued || !wasDropped(result)) logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
        return c.json(result.body, 429)
      }
      if (refunds) receipt = receiptOf(result)
    } catch (error) {
      const action = await config.onStoreError(error as Error, c)
      logStoreError(logger, error, action)
      if (action === 'deny') {
        return c.json({ hitlimit: true, message: 'Rate limit error' }, 429)
      }
    }

    if (receipt === undefined) {
      await next()
      return
    }
    // skipSuccessfulRequests / skipFailedRequests: refund once the handler's status is known.
    // A request the client aborted meanwhile is not refunded.
    try {
      await next()
    } catch (error) {
      if (!c.req.raw.signal?.aborted) settle(config, receipt, statusOfError(error))
      throw error
    }
    if (!c.req.raw.signal?.aborted) settle(config, receipt, c.res.status)
  })
}
