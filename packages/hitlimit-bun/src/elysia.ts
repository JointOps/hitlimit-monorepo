import { Elysia } from 'elysia'
// Namespace import: StatusMap is not exported by every 1.x release
import * as elysiaModule from 'elysia'
import type { HitLimitInfo, HitLimitOptions, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptBook, settle } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions } from './core/controls.js'
import { logBlocked, logDenied, logStoreError } from './core/log.js'
import { memoryStore } from './stores/memory.js'
import { compileBlockedBody, STORE_ERROR_BODY } from './blocked-response.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { signalHook, wasDropped } from './core/queue.js'

export type { ConsumeOptions, ConsumeResult, PointsOptions }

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

/**
 * `get(keyOrContext)` and `reset(keyOrContext)`: read a client's state without counting
 * anything (`null` when nothing is stored for it), and clear it. Available in handlers as
 * `hitlimit` (`({ hitlimit, request, server }) => ...`) and on the plugin itself
 * (`const limiter = hitlimit(opts); app.use(limiter); await limiter.hitlimit.reset('user:42')`).
 *
 * A string is what your `key` function returns for the client (a static `group` prefix is
 * added). Pass the handler's context (anything with `request` and `server`) to resolve `key`,
 * `tier` and `group` like the plugin. `get` throws a `ConfigError` when the store has no `peek`
 * (every built-in store has it).
 */
export interface ElysiaLimiterControls {
  get(keyOrContext: string | ElysiaHitLimitContext): Promise<HitLimitInfo | null>
  reset(keyOrContext: string | ElysiaHitLimitContext): Promise<void> | void
  /**
   * Counts the key as a request resolving to it would be counted, for code without a request,
   * and says whether it is within the limit. Requests and `consume` share one count.
   */
  consume(key: string, options?: ConsumeOptions): Promise<ConsumeResult>
  /** Uses up points without a request, for example after a failed login; see `LimiterControls.penalty`.  */
  penalty(keyOrContext: string | ElysiaHitLimitContext, points?: number, options?: PointsOptions): Promise<void>
  /** Gives points back; see `LimiterControls.reward`. */
  reward(keyOrContext: string | ElysiaHitLimitContext, points?: number, options?: PointsOptions): Promise<void>
  /** Refuses the key for `duration` (default `ban.duration`), until `reset`. Needs the `ban` option; see `LimiterControls.block`. */
  block(keyOrContext: string | ElysiaHitLimitContext, duration?: string | number): Promise<void>
}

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
  type AddressKey = (request: Request, server: ElysiaServer | null | undefined) => string
  if (options.trustProxy === undefined) {
    return withIpv6Subnet<AddressKey>(options.ipv6Subnet, (request, server) => server?.requestIP(request)?.address || 'unknown')
  }
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet<AddressKey>(options.ipv6Subnet, (request, server) => resolve(request, server?.requestIP(request)?.address))
}

const isThenable = <T>(value: unknown): value is PromiseLike<T> =>
  !!value && typeof (value as PromiseLike<T>).then === 'function'

const statusNames = (elysiaModule as { StatusMap?: Record<string, number> }).StatusMap

/**
 * The status of the response Elysia sent: a returned `Response`'s own status, a `status(code, ...)`
 * value's code, else `set.status` (a number or a name such as 'Unauthorized').
 */
function sentStatus(ctx: { set: { status?: unknown }, response?: unknown, responseValue?: unknown }): number {
  const value = ctx.responseValue ?? ctx.response
  if (value instanceof Response) return value.status
  const code = (value as { code?: unknown } | null)?.code
  if (typeof code === 'number' && value !== null && typeof value === 'object' && 'response' in value) return code
  const status = ctx.set.status
  if (typeof status === 'number') return status
  if (typeof status === 'string' && statusNames?.[status] !== undefined) return statusNames[status]
  return 200
}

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
      'See migration guide: https://hitlimit.jointops.dev/docs/guides/migrating-to-2#sqlite-path'
    )
  }

  const store = options.store ?? memoryStore()
  const addressKey = addressKeyFor(options)
  const defaultKey = options.trustProxy === undefined
    ? withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
    : (ctx: ElysiaHitLimitContext) => addressKey(ctx.request, ctx.server)
  // The client's own address for allowList / blockList entries that are addresses
  const address = listsNeedAddress(options) ? addressKeyFor({ ...options, ipv6Subnet: false }) : undefined
  const listAddress = address && ((ctx: ElysiaHitLimitContext) => address(ctx.request, ctx.server))
  const config = resolveConfig(options, store, defaultKey, listAddress)
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)
  const core = limiterControls(config)
  // Only request and server matter, whatever else the handler's context carries
  const toContext = (value: string | ElysiaHitLimitContext) =>
    typeof value === 'string' ? value : { request: value.request, server: value.server }
  const controls: ElysiaLimiterControls = {
    get: (keyOrContext) => core.get(toContext(keyOrContext)),
    reset: (keyOrContext) => core.reset(toContext(keyOrContext)),
    consume: core.consume,
    penalty: (keyOrContext, points, options) => core.penalty(toContext(keyOrContext), points, options),
    reward: (keyOrContext, points, options) => core.reward(toContext(keyOrContext), points, options),
    block: (keyOrContext, duration) => core.block(toContext(keyOrContext), duration)
  }
  // The plugin, with `hitlimit` in every handler's context and on the plugin object
  const base = () => new Elysia({ name: pluginName }).decorate('hitlimit', controls)
  const expose = <T extends object>(plugin: T): T & { hitlimit: ElysiaLimiterControls } =>
    Object.assign(plugin, { hitlimit: controls })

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
      // Body first: a formatter that throws goes to onStoreError before anything of the 429 is set
      const text = blockedBody(resetIn, resetAt, key)
      if (retryAfterHeader) {
        set.headers['Retry-After'] = String(resetIn)
      }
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
      return expose(base()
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
        }))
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

    return expose(base()
      .onBeforeHandle({ as: 'scoped' }, ({ request, server, set }) => check(request, server, set as SetContext)))
  }

  // skipSuccessfulRequests / skipFailedRequests: refund after the response has been sent
  // (onAfterResponse; onResponse before Elysia 1.1). A request the client aborted is not refunded.
  const receipts = config.refundWhen ? receiptBook<Request>() : null
  const queued = !!config.queue

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests
  const plugin = base()
    .onBeforeHandle({ as: 'scoped' }, async ({ request, server, set }) => {
      const ctx: ElysiaHitLimitContext = { request, server }

      if (config.skip) {
        const shouldSkip = await config.skip(ctx)
        if (shouldSkip) {
          return
        }
      }

      try {
        // queue: a request that would be blocked waits; a client that disconnects leaves the queue
        const result = await checkLimit(config, ctx, queued ? signalHook(request.signal) : undefined)

        Object.entries(result.headers).forEach(([key, value]) => {
          set.headers[key] = value
        })

        if (!result.allowed) {
          if (!queued || !wasDropped(result)) logDenied(logger, result)
          const status = result.status ?? 429
          set.status = status
          const headers: Record<string, string> = { 'Content-Type': 'application/json' }
          for (const [k, v] of Object.entries(result.headers)) {
            if (v != null) headers[k] = String(v)
          }
          return new Response(JSON.stringify(result.body), { status, headers })
        }
        if (receipts !== null) receipts.keep(request, result)
      } catch (error) {
        const action = await config.onStoreError(error as Error, ctx)
        logStoreError(logger, error, action)
        if (action === 'deny') {
          return storeErrorResponse(set as SetContext)
        }
      }
    })
  if (receipts === null) return expose(plugin)

  const afterResponse = (ctx: any) => {
    const receipt = receipts.take(ctx.request)
    if (receipt !== undefined && !ctx.request.signal?.aborted) settle(config, receipt, sentStatus(ctx))
  }
  const hooks = plugin as any
  return expose((typeof hooks.onAfterResponse === 'function'
    ? hooks.onAfterResponse({ as: 'scoped' }, afterResponse)
    : hooks.onResponse({ as: 'scoped' }, afterResponse)) as typeof plugin)
}
