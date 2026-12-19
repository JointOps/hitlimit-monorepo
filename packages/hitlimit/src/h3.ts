import { getRequestIP } from 'h3'
import type { H3Event } from 'h3'
import type { HitLimitOptions, HitLimitInfo, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { logBlocked, logStoreError } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver } from './core/client-ip.js'
import { memoryStore } from './stores/memory.js'

export type { HitLimitOptions, HitLimitInfo, HitLimitResult, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
export { memoryStore } from './stores/memory.js'

/**
 * What the handler returns: `undefined` to let the request through (h3 then runs
 * the next middleware or the route handler), or the JSON body of the 429.
 */
export type H3HitLimitResult = Record<string, any> | undefined

/** An h3 event handler that works as global middleware, route middleware or a Nitro server middleware. */
export type H3HitLimitHandler = (event: H3Event) => H3HitLimitResult | Promise<H3HitLimitResult>

function getDefaultKey(event: H3Event): string {
  return getRequestIP(event) || 'unknown'
}

const readHeader = (event: H3Event, name: string) => event.req.headers.get(name)
const setHeader: HeaderSink<Headers> = (headers, name, value) => { headers.set(name, value) }

// Without trustProxy the key is getRequestIP(event): the address the server runtime
// resolved, X-Forwarded-For not read. With it, hitlimit reads the header itself.
function defaultKeyFor(options: HitLimitOptions<H3Event>): (event: H3Event) => string {
  if (options.trustProxy === undefined) return getDefaultKey
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return (event) => resolve(event, getRequestIP(event))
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

const ERROR_BODY = { hitlimit: true, message: 'Rate limit error' } as const

/**
 * Rate limiting for h3 v2 (and Nitro v3 / frameworks built on h3 v2).
 *
 * Returns a plain event handler `(event) => body | undefined`:
 * - when the request is allowed it sets the `RateLimit-*` / `X-RateLimit-*` headers
 *   on `event.res.headers` and returns `undefined`, so h3 continues with the next
 *   middleware or the route handler (h3 merges those headers into whatever the
 *   handler returns, including a raw `Response`);
 * - when the request is blocked it sets `event.res.status = 429`, the headers and
 *   `Retry-After`, and returns the JSON body, which ends the request.
 *
 * Use it with `app.use(...)`, in a route's `middleware` array
 * (`defineHandler({ middleware: [limiter], handler })`) or as the default export of a
 * Nitro `server/middleware/*.ts` file (`defineHandler(hitlimit(...))`).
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
 * Written against h3 v2 (`event.req`, `event.res`); h3 v1 is not supported.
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
  const config = resolveConfig(options, store, defaultKey)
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

  const deny = (event: H3Event): H3HitLimitResult => {
    event.res.status = 429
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
      const headers = event.res.headers

      if (standardHeaders) {
        headers.set('RateLimit-Limit', String(limit))
        headers.set('RateLimit-Remaining', String(remaining))
        headers.set('RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      } else if (draft !== null) {
        draft(headers, setHeader, remaining, resetAt)
      }
      if (legacyHeaders) {
        headers.set('X-RateLimit-Limit', String(limit))
        headers.set('X-RateLimit-Remaining', String(remaining))
        headers.set('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }

      if (result.count <= limit) return undefined

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      if (retryAfterHeader) {
        headers.set('Retry-After', String(resetIn))
      }
      const body = buildResponseBody(responseConfig, { limit, remaining: 0, resetIn, resetAt, key })
      event.res.status = 429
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

  // Full path: tiers, ban or group — delegates to core checkLimit
  return async (event: H3Event): Promise<H3HitLimitResult> => {
    if (config.skip) {
      const shouldSkip = await config.skip(event)
      if (shouldSkip) return undefined
    }

    try {
      const result = await checkLimit(config, event)

      const headers = event.res.headers
      for (const [key, value] of Object.entries(result.headers)) {
        headers.set(key, value)
      }

      if (!result.allowed) {
        event.res.status = 429
        logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
        return result.body
      }
      return undefined
    } catch (error) {
      const action = await config.onStoreError(error as Error, event)
      logStoreError(logger, error, action)
      return action === 'deny' ? deny(event) : undefined
    }
  }
}
