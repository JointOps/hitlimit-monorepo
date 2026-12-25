import { createMiddleware } from 'hono/factory'
import type { Context, MiddlewareHandler } from 'hono'
import type { WSContext, WSEvents, WSMessageReceive } from 'hono/ws'
import type { HitLimitOptions, HitLimitInfo, ResolvedConfig, ResponseConfig, ResponseFormatter, StandardHeadersMode, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { receiptOf, settle, statusOfError, type Receipt } from './core/refund.js'
import { logBlocked, logDenied, logStoreError, logSetupWarning } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { signalHook, wasDropped } from './core/queue.js'
import { messageLimiter, type MessageLimitOptions } from './core/messages.js'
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
  const resolve = withIpv6Subnet(options.ipv6Subnet, clientIpResolver(options.trustProxy, readHeader))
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

export type { LimiterControls, ConsumeOptions, ConsumeResult, PointsOptions }

/** The Hono middleware, plus `get(keyOrContext)` and `reset(keyOrContext)` (see {@link LimiterControls}). */
export type HonoHitLimitMiddleware = MiddlewareHandler & LimiterControls<Context>

export function hitlimit(options: HitLimitOptions<Context> = {}): HonoHitLimitMiddleware {
  const store = options.store ?? memoryStore()
  // Built only when no key is given, so a custom key never triggers the warning
  const getDefaultKey = options.key ? (() => 'unknown') : defaultKeyFor(options)
  const config = resolveConfig(options, store, getDefaultKey, listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined)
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
    const limitText = String(limit)
    // A header every allowed response gets, to tell whether a Response the handler built
    // itself (which does not carry c.header()'s headers) still needs them. null: no headers.
    const marker = markerHeader(config.headers.standard, legacyHeaders)

    // The rate limit headers, on the context (before the handler) or on a Response's Headers (after it)
    const writeHeaders = <T>(target: T, sink: HeaderSink<T>, remaining: number, resetAt: number): void => {
      if (standardHeaders) {
        sink(target, 'RateLimit-Limit', limitText)
        sink(target, 'RateLimit-Remaining', String(remaining))
        sink(target, 'RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      } else if (draft !== null) {
        draft(target, sink, remaining, resetAt)
      }
      if (legacyHeaders) {
        sink(target, 'X-RateLimit-Limit', limitText)
        sink(target, 'X-RateLimit-Remaining', String(remaining))
        sink(target, 'X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }
    }

    // Writes headers and, when over the limit, builds the 429. Returns undefined when the request may continue.
    const apply = (c: Context, key: string, count: number, resetAt: number): Response | undefined => {
      writeHeaders(c, setHeader, Math.max(0, limit - count), resetAt)

      if (count <= limit) return undefined

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      // Body first: a formatter that throws goes to onStoreError before anything of the 429 is set
      const body = buildResponseBody(responseConfig, { limit, remaining: 0, resetIn, resetAt, key })
      if (retryAfterHeader) {
        c.header('Retry-After', String(resetIn))
      }
      const response = c.json(body, 429)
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
      let count: number
      let resetAt: number
      try {
        let key = keyFn ? keyFn(c) : getDefaultKey(c)
        if (typeof key !== 'string') key = await key
        let result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') result = await result
        // Read at once: a synchronous store may reuse one result object for the next request
        count = (result as StoreResult).count
        resetAt = (result as StoreResult).resetAt
        blocked = apply(c, key, count, resetAt)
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
      // A Response the handler built itself: give it the headers too
      if (marker !== null && c.res?.headers.has(marker) === false) {
        const remaining = Math.max(0, limit - count)
        addHeaders(c, (headers) => writeHeaders(headers, setWebHeader, remaining, resetAt))
      }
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
    let headers: Record<string, string> | undefined
    try {
      // queue: a request that would be blocked waits; a client that disconnects leaves the queue
      const result = await checkLimit(config, c, queued ? signalHook(c.req.raw.signal) : undefined)

      headers = result.headers
      for (const key in headers) {
        c.header(key, headers[key])
      }

      if (!result.allowed) {
        if (!queued || !wasDropped(result)) logDenied(logger, result)
        return c.json(result.body, (result.status ?? 429) as 429)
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
    } else {
      // skipSuccessfulRequests / skipFailedRequests: refund once the handler's status is known.
      // A request the client aborted meanwhile is not refunded.
      try {
        await next()
      } catch (error) {
        if (!c.req.raw.signal?.aborted) settle(config, receipt, statusOfError(error))
        throw error
      }
      if (!c.req.raw.signal?.aborted) settle(config, receipt, c.res.status)
    }
    // A Response the handler built itself: give it the headers too
    if (headers !== undefined) {
      const all = headers
      let marker: string | undefined
      for (const name in all) { marker = name; break }
      if (marker !== undefined && c.res?.headers.has(marker) === false) {
        addHeaders(c, (target) => { for (const name in all) target.set(name, all[name]) })
      }
    }
  })
}

/** The header that tells whether a response already has the rate limit headers; null when none are sent. */
function markerHeader(standard: StandardHeadersMode, legacy: boolean): string | null {
  if (standard === true || standard === 'draft-6') return 'RateLimit-Remaining'
  if (standard === 'draft-7' || standard === 'draft-8') return 'RateLimit'
  return legacy ? 'X-RateLimit-Remaining' : null
}

const setWebHeader: HeaderSink<Headers> = (headers, name, value) => { headers.set(name, value) }

/**
 * Adds headers to the Response the handler returned. A Response built with `new Response()`
 * does not include what `c.header()` set before the handler ran, so they are written onto it
 * here. A Response with immutable headers (`Response.redirect()`, a `fetch()` result) is
 * copied first.
 */
function addHeaders(c: Context, write: (headers: Headers) => void): void {
  const res = c.res
  try {
    write(res.headers)
    return
  } catch {
    // immutable headers: copy the Response below
  }
  let copy: Response
  try {
    copy = new Response(res.body, res)
  } catch {
    return // a status a Response cannot be built with (101): leave it as it is
  }
  write(copy.headers)
  c.res = copy
}

/** Options of {@link limitMessages}: the limiter's own, `key(ws, c)`, `cost(message, ws, c)` and `onLimit`. */
export type HonoLimitMessagesOptions = MessageLimitOptions<WSContext<any>, Context, WSMessageReceive>

/**
 * Limits the messages clients send on WebSocket connections. Wraps the function given to
 * `upgradeWebSocket`: a message over the limit never reaches `onMessage`.
 *
 *     app.get('/ws', upgradeWebSocket(limitMessages({ limit: 20, window: '10s' }, (c) => ({
 *       onMessage(event, ws) { ws.send('got it') }
 *     }))))
 *
 * Connection attempts are HTTP requests: put `hitlimit()` in front of the route to limit
 * those. While the store's answer is awaited, at most 10,000 messages or 16 MB per socket
 * wait; more are over the limit.
 */
export function limitMessages(
  options: HonoLimitMessagesOptions,
  createEvents: (c: Context) => WSEvents<any> | Promise<WSEvents<any>>
): (c: Context) => Promise<WSEvents<any>> {
  const limiter = messageLimiter<WSContext<any>, Context, WSMessageReceive>(options, {
    name: 'Hono',
    close: (socket, code, reason) => socket.close(code, reason)
  })
  const { trustProxy, ipv6Subnet, logger } = options
  const address = options.key === undefined ? defaultKeyFor({ trustProxy, ipv6Subnet, logger }) : () => ''
  const listAddress = limiter.needsListAddress ? defaultKeyFor({ trustProxy, ipv6Subnet: false, logger }) : () => ''
  return async (c) => {
    const connection = limiter.connect(c, address(c), listAddress(c))
    const events = await createEvents(c)
    return {
      ...events,
      onMessage(event, ws) { connection.receive(ws, event.data, () => events.onMessage?.(event, ws)) },
      onClose(event, ws) { connection.after(() => events.onClose?.(event, ws)) }
    }
  }
}
