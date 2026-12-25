import type { Context, Next } from 'koa'
import type { HitLimitOptions, HitLimitInfo, ResolvedConfig, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { receiptOf, settleOnFinish } from './core/refund.js'
import { logBlocked, logDenied, logStoreError } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { closeHook, wasDropped } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'
export type { LimiterControls, ConsumeOptions, ConsumeResult, PointsOptions }

/** The Koa middleware, plus `get(keyOrCtx)` and `reset(keyOrCtx)` (see {@link LimiterControls}). */
export type KoaHitLimitMiddleware = ((ctx: Context, next: Next) => Promise<void> | void) & LimiterControls<Context>

function getDefaultKey(ctx: Context): string {
  return ctx.ip || 'unknown'
}

const readHeader = (ctx: Context, name: string) => ctx.req.headers[name] as string | undefined
const setHeader: HeaderSink<Context> = (ctx, name, value) => { ctx.set(name, value) }

// Without trustProxy the key is ctx.ip, so Koa's own `app.proxy` setting applies.
// With it, hitlimit reads the address itself (see core/client-ip.ts).
function defaultKeyFor(options: HitLimitOptions<Context>): (ctx: Context) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (ctx) => resolve(ctx, ctx.req.socket?.remoteAddress))
}

// Same body shape as the full path (core buildBody) and the other adapters
function buildResponseBody(
  response: ResponseConfig | ResponseFormatter,
  info: HitLimitInfo
): Record<string, any> {
  if (typeof response === 'function') {
    return response(info)
  }
  return { ...response, limit: info.limit, remaining: info.remaining, resetIn: info.resetIn }
}

/**
 * Koa rate limiting middleware.
 *
 * The default key is `ctx.ip`, which honours Koa's `app.proxy` setting: behind a
 * trusted reverse proxy set `app.proxy = true` so `ctx.ip` is the client address
 * from `X-Forwarded-For`, otherwise it is the socket address. Or set `trustProxy`
 * and hitlimit reads the client address itself (see `HitLimitOptions.trustProxy`).
 *
 * Allowed requests get `RateLimit-*` and `X-RateLimit-*` headers (see `headers`).
 * Blocked requests get status 429, a JSON body and a `Retry-After` header; the
 * rest of the middleware chain is not run.
 *
 * When there are no tiers, ban or group and the key, skip and store all return
 * plain values (the memory store, for instance), the middleware does not wait on
 * anything before calling `next()`. Errors from the key function, the store or the
 * response formatter go to `onStoreError` (default: allow); errors thrown by
 * `skip` and by downstream middleware propagate to Koa as usual.
 *
 * @example
 * ```ts
 * import Koa from 'koa'
 * import { hitlimit } from '@joint-ops/hitlimit/koa'
 *
 * const app = new Koa()
 * app.use(hitlimit({ limit: 100, window: '1m' }))
 * app.use((ctx) => { ctx.body = 'Hello' })
 * app.listen(3000)
 * ```
 */
export function hitlimit(options: HitLimitOptions<Context> = {}): KoaHitLimitMiddleware {
  const store = options.store ?? memoryStore()
  const defaultKey = defaultKeyFor(options)
  const config = resolveConfig(options, store, defaultKey, listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined)
  return Object.assign(middlewareFor(options, config, defaultKey), limiterControls(config))
}

function middlewareFor(
  options: HitLimitOptions<Context>,
  config: ResolvedConfig<Context>,
  defaultKey: (ctx: Context) => string
): (ctx: Context, next: Next) => Promise<void> | void {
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

  const deny = (ctx: Context) => {
    ctx.status = 429
    ctx.body = { hitlimit: true, message: 'Rate limit error' }
  }

  // Simple path: no tiers, ban or group. Mirrors the Express adapter: a key or skip
  // function that returns a plain value and a store that returns a plain result are
  // never awaited, so next() runs before the middleware yields for the first time.
  // Only values that are actually promises (async key, async skip, network store)
  // are awaited. Allowed requests return next()'s promise so Koa's onion order holds.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, ctx: Context, next: Next): Promise<void> | void => {
      const action = onStoreError(error as Error, ctx)
      if (typeof action === 'string') {
        logStoreError(logger, error, action)
        if (action === 'deny') { deny(ctx); return }
        return next()
      }
      return action.then(resolved => {
        logStoreError(logger, error, resolved)
        if (resolved === 'deny') { deny(ctx); return }
        return next()
      })
    }

    // Writes headers and, when over the limit, the 429. Returns true when the request may continue.
    const apply = (ctx: Context, key: string, result: StoreResult): boolean => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt

      if (standardHeaders) {
        ctx.set('RateLimit-Limit', String(limit))
        ctx.set('RateLimit-Remaining', String(remaining))
        ctx.set('RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      } else if (draft !== null) {
        draft(ctx, setHeader, remaining, resetAt)
      }
      if (legacyHeaders) {
        ctx.set('X-RateLimit-Limit', String(limit))
        ctx.set('X-RateLimit-Remaining', String(remaining))
        ctx.set('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }

      if (result.count <= limit) return true

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      // Body first: a formatter that throws goes to onStoreError before anything of the 429 is set
      const body = buildResponseBody(responseConfig, { limit, remaining: 0, resetIn, resetAt, key })
      if (retryAfterHeader) {
        ctx.set('Retry-After', String(resetIn))
      }
      ctx.status = 429
      ctx.body = body
      logBlocked(logger, key, limit, resetIn)
      return false
    }

    const withKey = (ctx: Context, next: Next, key: string): Promise<void> | void => {
      let ok: boolean
      try {
        const result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') {
          return (result as Promise<StoreResult>)
            .then(resolved => apply(ctx, key, resolved))
            // next() runs outside the error handler so downstream errors are not sent to onStoreError
            .then(allowed => allowed ? next() : undefined, error => fail(error, ctx, next))
        }
        ok = apply(ctx, key, result as StoreResult)
      } catch (error) {
        return fail(error, ctx, next)
      }
      if (ok) return next()
    }

    const afterSkip = (ctx: Context, next: Next): Promise<void> | void => {
      if (!keyFn) {
        return withKey(ctx, next, defaultKey(ctx))
      }
      let key: string | Promise<string>
      try {
        key = keyFn(ctx)
      } catch (error) {
        return fail(error, ctx, next)
      }
      if (typeof key === 'string') return withKey(ctx, next, key)
      return Promise.resolve(key).then(
        resolved => withKey(ctx, next, resolved),
        error => fail(error, ctx, next)
      )
    }

    if (!skipFn) return afterSkip

    // Errors thrown by skip propagate to Koa (not through onStoreError)
    return (ctx: Context, next: Next): Promise<void> | void => {
      const skipped = skipFn(ctx)
      if (skipped === true) return next()
      if (skipped === false) return afterSkip(ctx, next)
      return Promise.resolve(skipped).then(resolved => resolved ? next() : afterSkip(ctx, next))
    }
  }

  const refunds = !!config.refundWhen
  const queued = !!config.queue

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests
  return async (ctx: Context, next: Next): Promise<void> => {
    if (config.skip) {
      const shouldSkip = await config.skip(ctx)
      if (shouldSkip) {
        await next()
        return
      }
    }

    try {
      // queue: a request that would be blocked waits; a client that disconnects leaves the queue
      const result = await checkLimit(config, ctx, queued ? closeHook(ctx.res) : undefined)

      for (const [key, value] of Object.entries(result.headers)) {
        ctx.set(key, value)
      }

      if (!result.allowed) {
        ctx.status = result.status ?? 429
        ctx.body = result.body
        if (!queued || !wasDropped(result)) logDenied(logger, result)
        return
      }
      // skipSuccessfulRequests / skipFailedRequests: refund when the response has been sent
      // (Koa writes it after every middleware has run; an aborted one is not refunded)
      if (refunds) {
        const receipt = receiptOf(result)
        if (receipt !== undefined) settleOnFinish(config, receipt, ctx.res)
      }
    } catch (error) {
      const action = await config.onStoreError(error as Error, ctx)
      logStoreError(logger, error, action)
      if (action === 'deny') {
        deny(ctx)
        return
      }
    }

    await next()
  }
}
