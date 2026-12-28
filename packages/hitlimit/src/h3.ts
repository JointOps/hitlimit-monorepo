// Type-only import: nothing from h3 is loaded at runtime, so this adapter works with
// whichever major the app installed (h3 v1 >= 1.8 / Nitro 2 / Nuxt 3-4, or h3 v2 / Nitro 3).
import type { H3Event } from 'h3'
import type { HitLimitOptions, HitLimitInfo, ResolvedConfig, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptOf, settle, settleOnFinish, statusOfError, type FinishableResponse, type Receipt } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { logBlocked, logDenied, logStoreError, logSetupWarning } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { closeHook, signalHook, wasDropped, type AbortHook } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'

/**
 * What the handler returns: `undefined` to let the request through (h3 then runs
 * the next middleware or the route handler), or the JSON body of the 429.
 */
export type H3HitLimitResult = Record<string, any> | undefined

export type { LimiterControls, ConsumeOptions, ConsumeResult, PointsOptions }

/**
 * An h3 event handler that works as global middleware, route middleware or a Nitro server
 * middleware, with `get(keyOrEvent)` and `reset(keyOrEvent)` (see {@link LimiterControls}).
 */
export type H3HitLimitHandler = ((event: H3Event, next?: () => unknown) => H3HitLimitResult | Promise<H3HitLimitResult>) & LimiterControls<H3Event>

// The parts of each major's event this adapter uses.
// h3 v2: `event.req` is a Web Request, `event.res` holds the status and headers.
interface V2Event {
  req: Request & { ip?: string; context?: { clientAddress?: string } }
  res: { status?: number; headers: Headers }
  context?: Record<string, any>
}
// h3 v1 (>= 1.8): `event.node.req` / `event.node.res` (real Node objects, or h3's mocks
// for web requests), `event.headers` the request headers.
interface V1Event {
  node: { req: { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }; res: FinishableResponse & { setHeader(name: string, value: string): unknown } }
  headers?: Headers
  context?: { clientAddress?: string }
}

const isV2 = (event: unknown): boolean => typeof (event as V2Event).req?.headers?.get === 'function'

// getRequestIP(event) of either major, without importing h3
function requestIP(event: H3Event): string | undefined {
  if (isV2(event)) {
    const req = (event as unknown as V2Event).req
    return req.context?.clientAddress || req.ip || undefined
  }
  const v1 = event as unknown as V1Event
  return v1.context?.clientAddress || v1.node?.req?.socket?.remoteAddress || undefined
}

function readHeader(event: H3Event, name: string): string | null | undefined {
  if (isV2(event)) return (event as unknown as V2Event).req.headers.get(name)
  const v1 = event as unknown as V1Event
  if (v1.headers !== undefined) return v1.headers.get(name)
  const value = v1.node.req.headers[name]
  return Array.isArray(value) ? value.join(', ') : value
}

// Where response headers go: event.res.headers (v2) or the Node response (v1)
type HeaderTarget = Headers | V1Event['node']['res']
const setWebHeader: HeaderSink<HeaderTarget> = (headers, name, value) => { (headers as Headers).set(name, value) }
const setNodeHeader: HeaderSink<HeaderTarget> = (res, name, value) => { (res as V1Event['node']['res']).setHeader(name, value) }

function setStatus(event: H3Event, status: number): void {
  if (isV2(event)) (event as unknown as V2Event).res.status = status
  else (event as unknown as V1Event).node.res.statusCode = status
}

function getDefaultKey(event: H3Event): string {
  return requestIP(event) || 'unknown'
}

// Without trustProxy the key is the address the server runtime resolved (h3's
// getRequestIP(event)), X-Forwarded-For not read. With it, hitlimit reads the header itself.
function defaultKeyFor(options: HitLimitOptions<H3Event>): (event: H3Event) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (event) => resolve(event, requestIP(event)))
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

// The status h3 will answer with for what the next handler returned
function statusOfValue(value: unknown, event: H3Event): number {
  if (value instanceof Response) return value.status
  if (typeof value === 'symbol') return 404 // h3's "not found" marker
  return (event as unknown as V2Event).res.status ?? 200
}

const ERROR_BODY = { hitlimit: true, message: 'Rate limit error' } as const

type H3Fn = (event: H3Event, next?: () => unknown) => H3HitLimitResult | Promise<H3HitLimitResult>

const NO_NEXT =
  'hitlimit: the h3 limiter was called without next(), so skipSuccessfulRequests / skipFailedRequests cannot see the response ' +
  'and nothing is refunded. Register it as middleware (app.use(limiter), or a route\'s middleware: [limiter]), ' +
  'or pass h3\'s next along when you call it yourself: return limiter(event, next).'

/**
 * Rate limiting for h3 v1 (>= 1.8: Nitro 2, Nuxt 3 and 4) and h3 v2 (Nitro 3). The
 * adapter does not import h3; it reads whichever event shape it is given.
 *
 * Returns a plain event handler `(event) => body | undefined`:
 * - when the request is allowed it sets the `RateLimit-*` / `X-RateLimit-*` headers
 *   (v2: on `event.res.headers`; v1: on `event.node.res`) and returns `undefined`, so h3
 *   continues with the next middleware or the route handler;
 * - when the request is blocked it sets the status to 429, the headers and
 *   `Retry-After`, and returns the JSON body, which ends the request.
 *
 * Use it with `app.use(...)`, in a route's `middleware` array (v2:
 * `defineHandler({ middleware: [limiter], handler })`) or as the default export of a
 * Nitro `server/middleware/*.ts` file (`defineEventHandler(hitlimit(...))`).
 *
 * The returned handler also has `get(keyOrEvent)` and `reset(keyOrEvent)` to read and clear
 * a client's state. With `skipSuccessfulRequests` / `skipFailedRequests` the refund happens
 * once the response status is known (v2: after the rest of the chain, through `next()`;
 * v1: when the Node response finishes; an aborted request is not refunded).
 *
 * The default key is `getRequestIP(event)`: the address the server runtime resolved
 * (the socket address, or the client address if the server is configured to trust a
 * proxy). `X-Forwarded-For` is deliberately not read, because a client can set it.
 * Behind a reverse proxy or CDN, set `trustProxy` (the number of proxies, or
 * `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'`): the key is then read from that
 * header, counting `X-Forwarded-For` from the right, with `getRequestIP(event)` as
 * the fallback. If no address is known the key is `'unknown'`, shared by every such request.
 *
 * Errors from the key function, the store or the response formatter go to
 * `onStoreError` (default: allow); errors thrown by `skip` propagate to h3.
 * With no tiers, ban or group, and a key, skip and store that return plain values
 * (the memory store, for instance), the handler returns synchronously.
 *
 * @example
 * ```ts
 * import { H3, serve } from 'h3'
 * import { hitlimit } from '@joint-ops/hitlimit/h3'
 *
 * const app = new H3()
 * app.use(hitlimit({ limit: 100, window: '1m' }))
 * app.get('/', () => 'Hello')
 * serve(app, { port: 3000 })
 * ```
 */
export function hitlimit(options: HitLimitOptions<H3Event> = {}): H3HitLimitHandler {
  const store = options.store ?? memoryStore()
  const defaultKey = defaultKeyFor(options)
  const config = resolveConfig(options, store, defaultKey, listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined)
  // `__is_handler__` is what h3 v1's defineEventHandler sets: it keeps v1 from warning about
  // an implicit handler conversion when the limiter is passed to app.use() directly
  return Object.assign(handlerFor(options, config, defaultKey), limiterControls(config), { __is_handler__: true })
}

function handlerFor(
  options: HitLimitOptions<H3Event>,
  config: ResolvedConfig<H3Event>,
  defaultKey: (event: H3Event) => string
): H3Fn {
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

  // skipSuccessfulRequests / skipFailedRequests: run the rest of the chain, then refund from
  // its status (a thrown error counts as its own status, else 500). An aborted request is not refunded.
  const settleAfter = async (event: H3Event, next: () => unknown, receipt: Receipt): Promise<any> => {
    let value: unknown
    try {
      value = await next()
    } catch (error) {
      if (!event.req.signal?.aborted) settle(config, receipt, statusOfError(error))
      throw error
    }
    if (!event.req.signal?.aborted) settle(config, receipt, statusOfValue(value, event))
    return value
  }

  const deny = (event: H3Event): H3HitLimitResult => {
    setStatus(event, 429)
    return { ...ERROR_BODY }
  }

  // Simple path: no tiers, ban or group. Mirrors the Express adapter: a key or skip
  // function that returns a plain value and a store that returns a plain result are
  // never awaited, so the handler returns synchronously. Only values that are actually
  // promises (async key, async skip, network store) are awaited.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, event: H3Event): H3HitLimitResult | Promise<H3HitLimitResult> => {
      const action = onStoreError(error as Error, event)
      if (typeof action === 'string') {
        logStoreError(logger, error, action)
        return action === 'deny' ? deny(event) : undefined
      }
      return action.then(resolved => {
        logStoreError(logger, error, resolved)
        return resolved === 'deny' ? deny(event) : undefined
      })
    }

    // Writes headers and, when over the limit, returns the 429 body.
    const apply = (event: H3Event, key: string, result: StoreResult): H3HitLimitResult => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt
      const v2 = isV2(event)
      const target: HeaderTarget = v2 ? (event as unknown as V2Event).res.headers : (event as unknown as V1Event).node.res
      const set = v2 ? setWebHeader : setNodeHeader

      if (standardHeaders) {
        set(target, 'RateLimit-Limit', String(limit))
        set(target, 'RateLimit-Remaining', String(remaining))
        set(target, 'RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      } else if (draft !== null) {
        draft(target, set, remaining, resetAt)
      }
      if (legacyHeaders) {
        set(target, 'X-RateLimit-Limit', String(limit))
        set(target, 'X-RateLimit-Remaining', String(remaining))
        set(target, 'X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }

      if (result.count <= limit) return undefined

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      // Body first: a formatter that throws goes to onStoreError before anything of the 429 is set
      const body = buildResponseBody(responseConfig, { limit, remaining: 0, resetIn, resetAt, key })
      if (retryAfterHeader) {
        set(target, 'Retry-After', String(resetIn))
      }
      setStatus(event, 429)
      logBlocked(logger, key, limit, resetIn)
      return body
    }

    const withKey = (event: H3Event, key: string): H3HitLimitResult | Promise<H3HitLimitResult> => {
      try {
        const result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') {
          return (result as Promise<StoreResult>)
            .then(resolved => apply(event, key, resolved))
            .then(undefined, error => fail(error, event))
        }
        return apply(event, key, result as StoreResult)
      } catch (error) {
        return fail(error, event)
      }
    }

    const afterSkip = (event: H3Event): H3HitLimitResult | Promise<H3HitLimitResult> => {
      if (!keyFn) {
        return withKey(event, defaultKey(event))
      }
      let key: string | Promise<string>
      try {
        key = keyFn(event)
      } catch (error) {
        return fail(error, event)
      }
      if (typeof key === 'string') return withKey(event, key)
      return Promise.resolve(key).then(
        resolved => withKey(event, resolved),
        error => fail(error, event)
      )
    }

    if (!skipFn) return afterSkip

    // Errors thrown by skip propagate to h3 (not through onStoreError)
    return (event: H3Event): H3HitLimitResult | Promise<H3HitLimitResult> => {
      const skipped = skipFn(event)
      if (skipped === true) return undefined
      if (skipped === false) return afterSkip(event)
      return Promise.resolve(skipped).then(resolved => resolved ? undefined : afterSkip(event))
    }
  }

  const refunds = !!config.refundWhen
  const queued = !!config.queue
  let warnedNoNext = false
  // queue: a client that disconnects leaves the queue (v2: the Request's signal; v1: the Node response)
  const abortOf = (event: H3Event): AbortHook | undefined => isV2(event)
    ? signalHook((event as unknown as V2Event).req.signal)
    : closeHook((event as unknown as V1Event).node.res as unknown as Parameters<typeof closeHook>[0])

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests
  return async (event: H3Event, next?: () => unknown): Promise<H3HitLimitResult> => {
    if (config.skip) {
      const shouldSkip = await config.skip(event)
      if (shouldSkip) return undefined
    }

    let receipt: Receipt | undefined
    try {
      const result = await checkLimit(config, event, queued ? abortOf(event) : undefined)

      const v2 = isV2(event)
      const target: HeaderTarget = v2 ? (event as unknown as V2Event).res.headers : (event as unknown as V1Event).node.res
      const set = v2 ? setWebHeader : setNodeHeader
      for (const [key, value] of Object.entries(result.headers)) {
        set(target, key, value)
      }

      if (!result.allowed) {
        setStatus(event, result.status ?? 429)
        if (!queued || !wasDropped(result)) logDenied(logger, result)
        return result.body
      }
      if (refunds) receipt = receiptOf(result)
    } catch (error) {
      const action = await config.onStoreError(error as Error, event)
      logStoreError(logger, error, action)
      return action === 'deny' ? deny(event) : undefined
    }

    if (receipt === undefined) return undefined
    // skipSuccessfulRequests / skipFailedRequests
    if (isV2(event)) {
      // v2 passes next(): run the rest of the chain here and refund from its result
      if (typeof next === 'function') return settleAfter(event, next, receipt)
      // Called by hand without next: the response is out of reach, say so once
      if (!warnedNoNext) {
        warnedNoNext = true
        logSetupWarning(logger, NO_NEXT)
      }
      return undefined
    }
    // v1: refund when the Node response (or h3's mock of one) finishes; not when it is aborted
    settleOnFinish(config, receipt, (event as unknown as V1Event).node.res)
    return undefined
  }
}
