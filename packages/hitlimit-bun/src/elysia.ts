import { Elysia } from 'elysia'
import type { HitLimitOptions, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { logBlocked, logStoreError } from './core/log.js'
import { memoryStore } from './stores/memory.js'
import { compileBlockedBody, STORE_ERROR_BODY } from './blocked-response.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver } from './core/client-ip.js'

type ElysiaServer = { requestIP(request: Request): { address: string } | null }

/**
 * What `key`, `skip`, `tier`, `group` and `onStoreError` receive: the request, and the
 * server Elysia is listening with (null when the app is called through `app.handle()`).
 */
export interface ElysiaHitLimitContext {
  request: Request
  server?: ElysiaServer | null
}

export interface ElysiaHitLimitOptions extends HitLimitOptions<ElysiaHitLimitContext> {
  /**
   * @deprecated Use `store: sqliteStore({ path })` instead.
   *
   * Starting with v1.1.0, the default store is Memory, which is faster than SQLite (see the benchmarks page for current numbers).
   * If you need SQLite persistence:
   *
   * ```typescript
   * import { sqliteStore } from '@joint-ops/hitlimit-bun/stores/sqlite'
   * hitlimit({ store: sqliteStore({ path: './db.sqlite' }) })
   * ```
   */
  sqlitePath?: string
  name?: string
}

type SetContext = { headers: Record<string, unknown>, status?: unknown }

let instanceCounter = 0

// Client IP from the server Elysia is listening with; 'unknown' when there is none
// (app.handle() without listen) or it has no address for the request.
function getDefaultKey(ctx: ElysiaHitLimitContext): string {
  return ctx.server?.requestIP(ctx.request)?.address || 'unknown'
}

const readHeader = (request: Request, name: string) => request.headers.get(name)
const setHeader: HeaderSink<Record<string, unknown>> = (headers, name, value) => { headers[name] = value }

/**
 * The default key, built once per plugin: `server.requestIP(request)`, or with
 * `trustProxy` the address your proxy reports (falling back to `server.requestIP`).
 */
function addressKeyFor(options: ElysiaHitLimitOptions): (request: Request, server: ElysiaServer | null | undefined) => string {
  if (options.trustProxy === undefined) return (request, server) => server?.requestIP(request)?.address || 'unknown'
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return (request, server) => resolve(request, server?.requestIP(request)?.address)
}

const isThenable = <T>(value: unknown): value is PromiseLike<T> =>
  !!value && typeof (value as PromiseLike<T>).then === 'function'

function storeErrorResponse(set: SetContext): Response {
  set.status = 429
  return new Response(STORE_ERROR_BODY, {
    status: 429,
    headers: { 'Content-Type': 'application/json' }
  })
}

export function hitlimit(options: ElysiaHitLimitOptions = {}) {
  const pluginName = options.name ?? `hitlimit-${instanceCounter++}`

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
  const addressKey = addressKeyFor(options)
  const defaultKey = options.trustProxy === undefined
    ? getDefaultKey
    : (ctx: ElysiaHitLimitContext) => addressKey(ctx.request, ctx.server)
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
  const logger = config.logger

  // Simple path: no tiers, ban or group.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const blockedBody = compileBlockedBody(config.response, limit)
    const limitText = String(limit)
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    // Writes the rate limit headers and, when over the limit, builds the 429.
    // Returns undefined when the request may continue.
    const apply = (set: SetContext, key: string, result: StoreResult): Response | undefined => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt

      if (standardHeaders || legacyHeaders) {
        const remainingText = String(remaining)
        const resetText = String(Math.ceil(resetAt / 1000))
        if (standardHeaders) {
          set.headers['RateLimit-Limit'] = limitText
          set.headers['RateLimit-Remaining'] = remainingText
          set.headers['RateLimit-Reset'] = resetText
        }
        if (legacyHeaders) {
          set.headers['X-RateLimit-Limit'] = limitText
          set.headers['X-RateLimit-Remaining'] = remainingText
          set.headers['X-RateLimit-Reset'] = resetText
        }
      }
      if (draft !== null) draft(set.headers, setHeader, remaining, resetAt)

      if (result.count <= limit) return undefined

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      if (retryAfterHeader) {
        set.headers['Retry-After'] = String(resetIn)
      }
      const text = blockedBody(resetIn, resetAt, key)
      set.status = 429
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      for (const name in set.headers) {
        const value = set.headers[name]
        if (value != null) headers[name] = String(value)
      }
      const blocked = new Response(text, { status: 429, headers })
      logBlocked(logger, key, limit, resetIn)
      return blocked
    }

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, ctx: ElysiaHitLimitContext, set: SetContext): Response | undefined | Promise<Response | undefined> => {
      const action = onStoreError(error as Error, ctx)
      if (isThenable<'allow' | 'deny'>(action)) {
        return Promise.resolve(action).then(resolved => {
          logStoreError(logger, error, resolved)
          return resolved === 'deny' ? storeErrorResponse(set) : undefined
        })
      }
      logStoreError(logger, error, action)
      return action === 'deny' ? storeErrorResponse(set) : undefined
    }

    // Elysia decides when it builds a route whether to await a hook, from the hook's
    // source (an `async` function, or a body that calls and returns another function),
    // not from what the hook returns. A hook it treats as synchronous must therefore
    // never return a promise. That is only certain with the default key, no skip, a store
    // that declares itself synchronous (isSync) and the default onStoreError, so only that
    // case gets a hook written to be compiled as synchronous. Everything else uses a hook
    // Elysia awaits, which itself still returns plain values whenever the key, skip and
    // store do, and only waits on what actually returns a promise.
    if (!keyFn && !skipFn && counter.isSync === true && !options.onStoreError) {
      return new Elysia({ name: pluginName })
        .onBeforeHandle({ as: 'scoped' }, ({ request, server, set }) => {
          const key = addressKey(request, server)
          let blocked: Response | undefined
          try {
            blocked = apply(set as SetContext, key, counter.hit(key, windowMs, limit) as StoreResult)
          } catch (error) {
            // A store or formatter error: the default onStoreError allows the request
            logStoreError(logger, error, 'allow')
          }
          return blocked
        })
    }

    const withKey = (ctx: ElysiaHitLimitContext, set: SetContext, key: string): Response | undefined | Promise<Response | undefined> => {
      try {
        const result = counter.hit(key, windowMs, limit)
        if (isThenable<StoreResult>(result)) {
          return Promise.resolve(result)
            .then(resolved => apply(set, key, resolved))
            .then(undefined, error => fail(error, ctx, set))
        }
        return apply(set, key, result)
      } catch (error) {
        return fail(error, ctx, set)
      }
    }

    const afterSkip = (ctx: ElysiaHitLimitContext, set: SetContext): Response | undefined | Promise<Response | undefined> => {
      if (!keyFn) return withKey(ctx, set, defaultKey(ctx))
      let key: string | Promise<string>
      try {
        key = keyFn(ctx)
      } catch (error) {
        return fail(error, ctx, set)
      }
      if (typeof key === 'string') return withKey(ctx, set, key)
      return Promise.resolve(key).then(
        resolved => withKey(ctx, set, resolved),
        error => fail(error, ctx, set)
      )
    }

    // Errors thrown by skip propagate to Elysia's error handling (not through onStoreError)
    const check = (request: Request, server: ElysiaServer | null, set: SetContext): Response | undefined | Promise<Response | undefined> => {
      const ctx: ElysiaHitLimitContext = { request, server }
      if (skipFn) {
        const skipped = skipFn(ctx)
        if (skipped === true) return undefined
        if (skipped !== false) {
          return Promise.resolve(skipped).then(resolved => resolved ? undefined : afterSkip(ctx, set))
        }
      }
      return afterSkip(ctx, set)
    }

    return new Elysia({ name: pluginName })
      .onBeforeHandle({ as: 'scoped' }, ({ request, server, set }) => check(request, server, set as SetContext))
  }

  // Full path: tiers, ban or group — delegates to core checkLimit
  return new Elysia({ name: pluginName })
    .onBeforeHandle({ as: 'scoped' }, async ({ request, server, set }) => {
      const ctx: ElysiaHitLimitContext = { request, server }

      if (config.skip) {
        const shouldSkip = await config.skip(ctx)
        if (shouldSkip) {
          return
        }
      }

      try {
        const result = await checkLimit(config, ctx)

        Object.entries(result.headers).forEach(([key, value]) => {
          set.headers[key] = value
        })

        if (!result.allowed) {
          logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
          set.status = 429
          const headers: Record<string, string> = { 'Content-Type': 'application/json' }
          for (const [k, v] of Object.entries(result.headers)) {
            if (v != null) headers[k] = String(v)
          }
          return new Response(JSON.stringify(result.body), { status: 429, headers })
        }
      } catch (error) {
        const action = await config.onStoreError(error as Error, ctx)
        logStoreError(logger, error, action)
        if (action === 'deny') {
          return storeErrorResponse(set as SetContext)
        }
      }
    })
}
