import type { BanInfo, HitLimitOptions, HitLimitInfo, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { refundControl, statusOfError } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions } from './core/controls.js'
import { logBlocked, logDenied, logStoreError, logSetupWarning } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { rejectQueue, signalHook, wasDropped } from './core/queue.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
export type { ConsumeOptions, ConsumeResult, PointsOptions }
export { memoryStore } from './stores/memory.js'

/**
 * Options for the Web-standard adapter. Same as {@link HitLimitOptions}, except that
 * `key`, `skip`, `tier`, `group` and `onStoreError` also receive the optional
 * `context` passed to `check()` / `limit()` (with {@link withHitLimit}: the second
 * argument your platform passes to the handler, such as Deno's `ServeHandlerInfo`,
 * a Cloudflare Worker's `env` or a Next.js route's `{ params }`).
 */
export interface WebHitLimitOptions<TContext = unknown, TRequest extends Request = Request>
  extends Omit<HitLimitOptions<TRequest>, 'key' | 'skip' | 'tier' | 'group' | 'onStoreError' | 'cost' | 'limit' | 'tiers' | 'limits' | 'allowList' | 'blockList' | 'onBan'> {
  /**
   * Returns the key to count requests by. Without it the key is the client address
   * as described by `trustProxy`. With neither, it is the first `X-Forwarded-For`
   * entry, then `X-Real-IP`, then `'unknown'`, which a client can forge; a warning
   * says so once at start-up.
   */
  key?: (request: TRequest, context: TContext) => string | Promise<string>
  /** Return true to let the request through without counting it. Errors thrown here propagate. */
  skip?: (request: TRequest, context: TContext) => boolean | Promise<boolean>
  /** Returns the name of the entry in `tiers` that applies to this request. */
  tier?: (request: TRequest, context: TContext) => string | Promise<string>
  /** Group identifier for shared rate limits: a static string or a function that resolves per request. */
  group?: string | ((request: TRequest, context: TContext) => string | Promise<string>)
  /** Called when the key function, the store or the response formatter fails. Default: allow. */
  onStoreError?: (error: Error, request: TRequest, context: TContext) => 'allow' | 'deny' | Promise<'allow' | 'deny'>
  /**
   * How much one request counts: a whole number ≥ 1 (default `1`) or a function. A function's
   * result is rounded down; 0, negative or not a number counts 0 (checked, never blocked or counted).
   */
  cost?: number | ((request: TRequest, context: TContext) => number | Promise<number>)
  limit?: number | ((request: TRequest, context: TContext) => number | Promise<number>)
  tiers?: Record<string, { limit: number | ((request: TRequest, context: TContext) => number | Promise<number>); window?: string | number }>
  limits?: Array<{ limit: number | ((request: TRequest, context: TContext) => number | Promise<number>); window: string | number; name?: string }>
  /** As in `HitLimitOptions`; receives `(info, request, context)`, the last two `undefined` when `consume(key)` caused the ban. */
  onBan?: (info: BanInfo, request: TRequest | undefined, context: TContext | undefined) => unknown
  /** As in `HitLimitOptions`; a function receives `(request, key, context)`. Address entries need `trustProxy`. */
  allowList?: readonly string[] | ((request: TRequest, key: string, context: TContext) => boolean | Promise<boolean>)
  /** As in `HitLimitOptions`; a function receives `(request, key, context)`. Address entries need `trustProxy`. */
  blockList?: readonly string[] | ((request: TRequest, key: string, context: TContext) => boolean | Promise<boolean>)
}

/** The outcome of {@link WebHitLimiter.limit}. */
export interface WebHitLimitDecision {
  /** The ready 429 `Response` when the request is blocked, `null` when it may continue. */
  response: Response | null
  /**
   * The rate limit headers for this request (`RateLimit-*`, `X-RateLimit-*` and, when
   * blocked, `Retry-After`, as configured by `headers`). Set them on your own response
   * when the request is allowed; a blocked `response` already carries them.
   * Empty when the request was skipped or the store failed.
   */
  headers: Record<string, string>
  /** Limit details for this request, or `null` when it was skipped or the store failed. */
  info: HitLimitInfo | null
}

type ContextArg<TContext> = undefined extends TContext ? [context?: TContext] : [context: TContext]

/** A rate limiter for code that handles a `Request` and returns a `Response`. */
export interface WebHitLimiter<TContext = unknown, TRequest extends Request = Request> {
  /**
   * Counts the request. Returns `null` when it may continue, or the 429 `Response` to
   * return. Synchronous when key, skip and store are (the memory store, for instance).
   */
  check(request: TRequest, ...context: ContextArg<TContext>): Response | null | Promise<Response | null>
  /**
   * Like `check()`, but also returns the headers to add to an allowed response and
   * the limit info.
   */
  limit(request: TRequest, ...context: ContextArg<TContext>): WebHitLimitDecision | Promise<WebHitLimitDecision>
  /**
   * The client's current state without counting anything, or `null` when nothing is stored
   * for it. Pass the request (and context) to resolve `key`, `tier` and `group` as `check()`
   * does, or a string: what your `key` function returns (a static `group` prefix is added).
   * Throws a `ConfigError` when the store has no `peek` (every built-in store has it).
   * A string needs no context.
   */
  get(key: string): Promise<HitLimitInfo | null>
  get(keyOrRequest: string | TRequest, ...context: ContextArg<TContext>): Promise<HitLimitInfo | null>
  /**
   * Clears everything stored for the key: every window and rule, the token bucket and, on
   * the built-in stores, the ban and violation count. Same key rules as `get`.
   */
  reset(key: string): Promise<void> | void
  reset(keyOrRequest: string | TRequest, ...context: ContextArg<TContext>): Promise<void> | void
  /**
   * Counts the key as a request resolving to it would be counted, without a request (a
   * server action, a background job), and says whether it is within the limit. Same key
   * rules as a string passed to `get`; the options and answer are `LimiterControls.consume`'s.
   */
  consume(key: string, options?: ConsumeOptions): Promise<ConsumeResult>
  /** Uses up points without a request, for example after a failed login; see `LimiterControls.penalty`. With a request, `context` is what your option functions receive. */
  penalty(keyOrRequest: string | TRequest, points?: number, options?: PointsOptions & { context?: TContext }): Promise<void>
  /** Gives points back; see `LimiterControls.reward`. */
  reward(keyOrRequest: string | TRequest, points?: number, options?: PointsOptions & { context?: TContext }): Promise<void>
  /** Refuses the key for `duration` (default `ban.duration`), until `reset`. Needs the `ban` option; see `LimiterControls.block`. */
  block(keyOrRequest: string | TRequest, duration?: string | number, options?: { context?: TContext }): Promise<void>
  /**
   * With `skipSuccessfulRequests` or `skipFailedRequests`: tell the limiter how a request that
   * `check()` / `limit()` let through ended. With a `status`, it is refunded when the option says
   * so; without one it is refunded unconditionally. Blocked, skipped and uncounted requests have
   * nothing to refund. Never rejects (store errors go to `logger.warn`). {@link withHitLimit}
   * does this for you. Throws a `ConfigError` when neither option is set.
   */
  refund(request: TRequest, status?: number): Promise<void>
}

interface WebEvent<TContext, TRequest> {
  request: TRequest
  context: TContext
}

// The 1.x default key, kept when neither `key` nor `trustProxy` is set (with a warning)
function getForwardedKey(request: Request): string {
  const headers = request.headers
  const forwarded = headers.get('x-forwarded-for')
  if (forwarded) {
    const comma = forwarded.indexOf(',')
    const first = (comma === -1 ? forwarded : forwarded.slice(0, comma)).trim()
    if (first) return first
  }
  return headers.get('x-real-ip') || 'unknown'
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

const readHeader = (request: Request, name: string) => request.headers.get(name)
const setRecord: HeaderSink<Record<string, string>> = (headers, name, value) => { headers[name] = value }

const UNTRUSTED_DEFAULT_KEY =
  'hitlimit/web: the default key reads the first X-Forwarded-For entry, which any client can set to dodge the limit. ' +
  "Set trustProxy to what runs in front of your app (1 for one proxy, or 'cloudflare', 'vercel', 'fly', 'aws'), " +
  'or pass key: (request) => ... to choose the key yourself.'

// The Web API has no socket, so there is no connection address to fall back on.
function defaultKeyFor<TRequest extends Request>(options: WebHitLimitOptions<any, TRequest>): (request: TRequest) => string {
  if (options.key) return getForwardedKey // never called: the custom key wins
  if (options.trustProxy === undefined) {
    logSetupWarning(options.logger, UNTRUSTED_DEFAULT_KEY)
    return withIpv6Subnet(options.ipv6Subnet, getForwardedKey)
  }
  if (!options.trustProxy) {
    throw new ConfigError(
      'hitlimit/web: trustProxy: false leaves no client address (a Web Request has no socket), so every request would share one limit. ' +
      "Set trustProxy to what runs in front of your app (1, 'cloudflare', 'vercel', 'fly' or 'aws'), or pass key: (request) => ..."
    )
  }
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (request) => resolve(request, undefined))
}

// The client's own address for allowList / blockList entries that are addresses. Without
// trustProxy the only address is one the client can write itself, which would let anyone
// onto an allow list and off a block list.
function addressFor<TRequest extends Request>(options: WebHitLimitOptions<any, TRequest>): ((request: TRequest) => string) | undefined {
  if (!listsNeedAddress(options as HitLimitOptions<any>)) return undefined
  if (!options.trustProxy) {
    throw new ConfigError(
      'hitlimit/web: IP addresses and ranges in allowList / blockList need trustProxy: a Web Request has no connection address, and X-Forwarded-For can be forged. ' +
      "Set trustProxy to what runs in front of your app (1, 'cloudflare', 'vercel', 'fly' or 'aws'), or pass a function: (request) => ..."
    )
  }
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return (request) => resolve(request, undefined)
}

function jsonResponse(body: Record<string, any>, headers: Record<string, string>, status = 429): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  })
}

const errorDecision = (action: 'allow' | 'deny'): WebHitLimitDecision => ({
  response: action === 'deny'
    ? new Response('{"hitlimit":true,"message":"Rate limit error"}', {
        status: 429,
        headers: { 'Content-Type': 'application/json' }
      })
    : null,
  headers: {},
  info: null
})

const skippedDecision = (): WebHitLimitDecision => ({ response: null, headers: {}, info: null })

// Options passed to createHitLimit() by withHitLimit(), which handles the request and so can queue it
const handlesRequest = new WeakSet<object>()

const isThenable = <T>(value: T | Promise<T>): value is Promise<T> =>
  typeof (value as Promise<T> | null)?.then === 'function'

/**
 * Creates a rate limiter for anything that handles a Web `Request` and returns a
 * `Response`: Next.js route handlers and middleware, Remix, SvelteKit and Astro
 * endpoints, Deno, Cloudflare Workers, Bun.
 *
 * - `check(request, context?)` returns `null` when the request may continue, or the
 *   ready 429 `Response` (JSON body plus `RateLimit-*`, `X-RateLimit-*` and
 *   `Retry-After` headers, the same as the other adapters).
 * - `limit(request, context?)` returns `{ response, headers, info }`: use it when you
 *   want to put the `RateLimit-*` headers on your own successful response.
 * - {@link withHitLimit} wraps a handler and does both for you.
 *
 * **Default key.** The Web API has no socket, so there is no peer address to key on.
 * Set `trustProxy` to say what runs in front of your app: `'cloudflare'`, `'vercel'`,
 * `'fly'`, `'aws'`, or the number of proxies that append to `X-Forwarded-For` (the
 * client is that many entries from the right). Or supply a `key`: a user id, an API
 * key, or the platform's address (`info.remoteAddr.hostname` on Deno via the context
 * argument). With neither, the key is the first `X-Forwarded-For` entry, then
 * `X-Real-IP`, then `'unknown'` (the 1.x behaviour); a client can forge those, so a
 * warning is logged once at start-up. Requests that resolve to `'unknown'` share one counter.
 *
 * With no tiers, ban or group, and a key, skip and store that return plain values,
 * `check()` and `limit()` return synchronously. Errors from the key function, the
 * store or the response formatter go to `onStoreError` (default: allow); errors
 * thrown by `skip` propagate to the caller.
 *
 * @example
 * ```ts
 * // app/api/hello/route.ts (Next.js)
 * import { createHitLimit } from '@joint-ops/hitlimit/web'
 *
 * const limiter = createHitLimit({ limit: 10, window: '1m', key: (req) => req.headers.get('x-api-key') ?? 'anon' })
 *
 * export async function GET(request: Request) {
 *   const { response, headers } = await limiter.limit(request)
 *   if (response) return response
 *   return Response.json({ hello: 'world' }, { headers })
 * }
 * ```
 */
export function createHitLimit<TContext = unknown, TRequest extends Request = Request>(
  options: WebHitLimitOptions<TContext, TRequest> = {}
): WebHitLimiter<TContext, TRequest> {
  type Event = WebEvent<TContext, TRequest>

  const store = options.store ?? memoryStore()
  const keyFn = options.key
  const getDefaultKey = defaultKeyFor(options)
  const skipFn = options.skip
  const tierFn = options.tier
  const groupOpt = options.group
  const costOpt = options.cost
  const onStoreError = options.onStoreError ?? (() => 'allow' as const)

  // Core works on a single request value; the full path passes { request, context }.
  const withContext = <T>(value: T | ((request: TRequest, context: TContext) => T | Promise<T>)) =>
    typeof value === 'function' ? (e: Event) => (value as (request: TRequest, context: TContext) => T | Promise<T>)(e.request, e.context) : value
  const list = (value: WebHitLimitOptions<TContext, TRequest>['allowList']) =>
    typeof value === 'function' ? (e: Event, key: string) => value(e.request, key, e.context) : value
  const { limits, tiers, onBan } = options
  const coreOptions: HitLimitOptions<Event> = {
    ...options,
    limit: withContext(options.limit) as HitLimitOptions<Event>['limit'],
    // Anything that is not the expected shape is passed on for the core to refuse
    limits: (Array.isArray(limits) ? limits.map(rule => rule && { ...rule, limit: withContext(rule.limit) }) : limits) as HitLimitOptions<Event>['limits'],
    tiers: (tiers !== null && typeof tiers === 'object'
      ? Object.fromEntries(Object.entries(tiers).map(([name, tier]) => [name, tier && { ...tier, limit: withContext(tier.limit) }]))
      : tiers) as HitLimitOptions<Event>['tiers'],
    onBan: (typeof onBan === 'function' ? (info, e) => onBan(info, e?.request, e?.context) : onBan) as HitLimitOptions<Event>['onBan'],
    allowList: list(options.allowList),
    blockList: list(options.blockList),
    key: keyFn ? (e: Event) => keyFn(e.request, e.context) : undefined,
    tier: tierFn ? (e: Event) => tierFn(e.request, e.context) : undefined,
    group: typeof groupOpt === 'function' ? (e: Event) => groupOpt(e.request, e.context) : groupOpt,
    cost: typeof costOpt === 'function' ? (e: Event) => costOpt(e.request, e.context) : costOpt,
    skip: undefined,
    onStoreError: undefined
  }
  const clientAddress = addressFor(options)
  const config = resolveConfig(coreOptions, store, (e: Event) => getDefaultKey(e.request), clientAddress && ((e: Event) => clientAddress(e.request)))
  if (!handlesRequest.has(options)) {
    rejectQueue(config, 'createHitLimit().check() / .limit()', 'Wrap the handler with withHitLimit(options, handler) instead, which waits before calling it.')
  }
  const queued = !!config.queue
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

  // Errors from the key function, the store or the response formatter
  const fail = (error: unknown, request: TRequest, context: TContext): WebHitLimitDecision | Promise<WebHitLimitDecision> => {
    const action = onStoreError(error as Error, request, context)
    if (typeof action === 'string') {
      logStoreError(logger, error, action)
      return errorDecision(action)
    }
    return action.then(resolved => {
      logStoreError(logger, error, resolved)
      return errorDecision(resolved)
    })
  }

  let decide: (request: TRequest, context: TContext) => WebHitLimitDecision | Promise<WebHitLimitDecision>
  // skipSuccessfulRequests / skipFailedRequests: a receipt per allowed request, for refund()
  const refunds = refundControl<TRequest>(config)
  const controls = limiterControls(config, '', options.onStoreError !== undefined)

  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    // Simple path: no tiers, ban or group. Mirrors the Express adapter: when the key
    // function, skip function and store all return plain values, the decision is
    // returned synchronously. Anything that returns a promise (async key, async skip,
    // network store) is awaited from that point on.
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    const build = (key: string, result: StoreResult): WebHitLimitDecision => {
      // Read everything now: sync stores may reuse one result object across calls.
      const count = result.count
      const resetAt = result.resetAt
      const remaining = Math.max(0, limit - count)
      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      const resetSec = String(Math.ceil(resetAt / 1000))
      const headers: Record<string, string> = {}

      if (standardHeaders) {
        headers['RateLimit-Limit'] = String(limit)
        headers['RateLimit-Remaining'] = String(remaining)
        headers['RateLimit-Reset'] = resetSec
      } else if (draft !== null) {
        draft(headers, setRecord, remaining, resetAt)
      }
      if (legacyHeaders) {
        headers['X-RateLimit-Limit'] = String(limit)
        headers['X-RateLimit-Remaining'] = String(remaining)
        headers['X-RateLimit-Reset'] = resetSec
      }

      const info: HitLimitInfo = { limit, remaining, resetIn, resetAt, key }
      if (count <= limit) return { response: null, headers, info }

      if (retryAfterHeader) {
        headers['Retry-After'] = String(resetIn)
      }
      const body = buildResponseBody(responseConfig, info)
      const response = jsonResponse(body, headers)
      logBlocked(logger, key, limit, resetIn)
      return { response, headers, info }
    }

    const withKey = (request: TRequest, context: TContext, key: string): WebHitLimitDecision | Promise<WebHitLimitDecision> => {
      try {
        const result = counter.hit(key, windowMs, limit)
        if (isThenable(result)) {
          return result
            .then(resolved => build(key, resolved))
            .then(undefined, error => fail(error, request, context))
        }
        return build(key, result)
      } catch (error) {
        return fail(error, request, context)
      }
    }

    const afterSkip = (request: TRequest, context: TContext): WebHitLimitDecision | Promise<WebHitLimitDecision> => {
      if (!keyFn) {
        return withKey(request, context, getDefaultKey(request))
      }
      let key: string | Promise<string>
      try {
        key = keyFn(request, context)
      } catch (error) {
        return fail(error, request, context)
      }
      if (typeof key === 'string') return withKey(request, context, key)
      return Promise.resolve(key).then(
        resolved => withKey(request, context, resolved),
        error => fail(error, request, context)
      )
    }

    decide = !skipFn
      ? afterSkip
      // Errors thrown by skip propagate to the caller (not through onStoreError)
      : (request, context) => {
          const skipped = skipFn(request, context)
          if (skipped === true) return skippedDecision()
          if (skipped === false) return afterSkip(request, context)
          return Promise.resolve(skipped).then(resolved => resolved ? skippedDecision() : afterSkip(request, context))
        }
  } else {
    // Full path: tiers, ban or group — delegates to core checkLimit
    decide = async (request, context) => {
      if (skipFn && await skipFn(request, context)) return skippedDecision()

      try {
        // queue (withHitLimit): a request that would be blocked waits; an aborted one leaves the queue
        const result = await checkLimit(config, { request, context }, queued ? signalHook(request.signal) : undefined)
        if (result.allowed) refunds.keep(request, result)
        else if (!queued || !wasDropped(result)) logDenied(logger, result)
        return {
          response: result.allowed ? null : jsonResponse(result.body, result.headers, result.status),
          headers: result.headers,
          info: result.info
        }
      } catch (error) {
        const action = await onStoreError(error as Error, request, context)
        logStoreError(logger, error, action)
        return errorDecision(action)
      }
    }
  }

  const toResponse = (decision: WebHitLimitDecision) => decision.response

  return {
    check(request: TRequest, context?: TContext): Response | null | Promise<Response | null> {
      const decision = decide(request, context as TContext)
      return isThenable(decision) ? decision.then(toResponse) : decision.response
    },
    limit(request: TRequest, context?: TContext) {
      return decide(request, context as TContext)
    },
    get(keyOrRequest: string | TRequest, context?: TContext) {
      return controls.get(typeof keyOrRequest === 'string' ? keyOrRequest : { request: keyOrRequest, context: context as TContext })
    },
    reset(keyOrRequest: string | TRequest, context?: TContext) {
      return controls.reset(typeof keyOrRequest === 'string' ? keyOrRequest : { request: keyOrRequest, context: context as TContext })
    },
    consume: controls.consume,
    penalty: (keyOrRequest: string | TRequest, points?: number, options: PointsOptions & { context?: TContext } = {}) =>
      controls.penalty(typeof keyOrRequest === 'string' ? keyOrRequest : { request: keyOrRequest, context: options.context as TContext }, points, options),
    reward: (keyOrRequest: string | TRequest, points?: number, options: PointsOptions & { context?: TContext } = {}) =>
      controls.reward(typeof keyOrRequest === 'string' ? keyOrRequest : { request: keyOrRequest, context: options.context as TContext }, points, options),
    block: (keyOrRequest: string | TRequest, duration?: string | number, options: { context?: TContext } = {}) =>
      controls.block(typeof keyOrRequest === 'string' ? keyOrRequest : { request: keyOrRequest, context: options.context as TContext }, duration),
    refund: refunds.refund
  } as WebHitLimiter<TContext, TRequest>
}

// Sets the headers in place; responses with immutable headers (Response.redirect(),
// a fetch() result) are copied first.
function withHeaders(response: Response, headers: Record<string, string>): Response {
  try {
    for (const name in headers) response.headers.set(name, headers[name])
    return response
  } catch {
    const copy = new Headers(response.headers)
    for (const name in headers) copy.set(name, headers[name])
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: copy
    })
  }
}

/**
 * Wraps a `(request, ...rest) => Response` handler with rate limiting. Over the limit
 * it returns the 429 without calling the handler; otherwise it calls the handler and
 * adds the `RateLimit-*` / `X-RateLimit-*` headers to its response (in place, or on a
 * copy when the response's headers are immutable). The first extra argument is passed
 * to `key`, `skip`, `tier`, `group` and `onStoreError` as `context`, and every argument
 * is passed through to the handler. Errors thrown by the handler propagate; they are
 * not sent to `onStoreError`. See {@link createHitLimit} for the default key and
 * `trustProxy`.
 *
 * Returns a plain `Response` when both the limiter and the handler are synchronous.
 *
 * @example
 * ```ts
 * // Cloudflare Worker
 * import { withHitLimit } from '@joint-ops/hitlimit/web'
 *
 * export default {
 *   fetch: withHitLimit(
 *     { limit: 100, window: '1m', trustProxy: 'cloudflare' },
 *     (req, env, ctx) => new Response('Hello')
 *   )
 * }
 * ```
 */
export function withHitLimit<TRequest extends Request = Request, TArgs extends unknown[] = unknown[]>(
  options: WebHitLimitOptions<TArgs[0], TRequest>,
  handler: (request: TRequest, ...rest: TArgs) => Response | Promise<Response>
): (request: TRequest, ...rest: TArgs) => Response | Promise<Response> {
  handlesRequest.add(options)
  const limiter = createHitLimit<TArgs[0], TRequest>(options)
  const limitFn = limiter.limit as (request: TRequest, context: TArgs[0]) => WebHitLimitDecision | Promise<WebHitLimitDecision>
  const refunds = !!(options.skipSuccessfulRequests || options.skipFailedRequests)

  const respond = (decision: WebHitLimitDecision, request: TRequest, rest: TArgs): Response | Promise<Response> => {
    if (decision.response) return decision.response
    const headers = decision.headers
    if (refunds) return respondAndSettle(request, rest, headers)
    const res = handler(request, ...rest)
    if (isThenable(res)) return res.then(resolved => withHeaders(resolved, headers))
    return withHeaders(res, headers)
  }

  // skipSuccessfulRequests / skipFailedRequests: refund from the handler's Response status
  // (a handler that throws counts as its error's status, else 500). Nothing is refunded
  // when the client aborted the request meanwhile.
  const respondAndSettle = async (request: TRequest, rest: TArgs, headers: Record<string, string>): Promise<Response> => {
    let res: Response
    try {
      res = await handler(request, ...rest)
    } catch (error) {
      if (!request.signal?.aborted) limiter.refund(request, statusOfError(error))
      throw error
    }
    if (!request.signal?.aborted) limiter.refund(request, res.status)
    return withHeaders(res, headers)
  }

  return (request: TRequest, ...rest: TArgs): Response | Promise<Response> => {
    const decision = limitFn(request, rest[0])
    if (isThenable(decision)) return decision.then(resolved => respond(resolved, request, rest))
    return respond(decision, request, rest)
  }
}
