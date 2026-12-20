import {
  Module,
  DynamicModule,
  Injectable,
  CanActivate,
  ExecutionContext,
  Inject,
  SetMetadata,
  Optional,
  type Type
} from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import type { Request, Response } from 'express'
import type { HitLimitInfo, HitLimitOptions, HitLimitStore, ResolvedConfig, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptOf, settleOnFinish, type FinishableResponse } from './core/refund.js'
import { limiterControls, type LimiterControls } from './core/controls.js'
import { logBlocked, logStoreError } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver } from './core/client-ip.js'
import { closeHook, wasDropped } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

export const HITLIMIT_OPTIONS = 'HITLIMIT_OPTIONS'
export const HITLIMIT_ROUTE_OPTIONS = 'HITLIMIT_ROUTE_OPTIONS'

export interface HitLimitModuleOptions extends HitLimitOptions<Request> {}

/** Options for the `@HitLimit()` route decorator. */
export interface HitLimitRouteOptions extends HitLimitOptions<Request> {
  /**
   * A handler with its own `@HitLimit()` options counts on its own: its keys are
   * prefixed with `ControllerName.handlerName:`. Set `shared: true` to count on the
   * module-level counter instead (the 1.x behaviour). Default: false.
   */
  shared?: boolean
}

export interface HitLimitModuleAsyncOptions {
  imports?: Type<any>[]
  inject?: any[]
  useFactory: (...args: any[]) => Promise<HitLimitModuleOptions> | HitLimitModuleOptions
}

function getDefaultKey(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

const readHeader = (req: Request, name: string) => req.headers[name] as string | undefined
const setHeader: HeaderSink<Response> = (res, name, value) => { res.setHeader(name, value) }

// Without trustProxy the key is req.ip, so Express's own `trust proxy` setting applies.
// With it, hitlimit reads the address itself (see core/client-ip.ts).
function defaultKeyFor(options: HitLimitOptions<Request>): (req: Request) => string {
  if (options.trustProxy === undefined) return getDefaultKey
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return (req) => resolve(req, req.socket?.remoteAddress)
}

type GuardCheck = (request: Request, response: Response) => boolean | Promise<boolean>

// The Node response under Nest's response object: Express's `res` itself, Fastify's `reply.raw`
function nodeResponse(response: Response): FinishableResponse | null {
  const raw = ((response as unknown as { raw?: unknown }).raw ?? response) as FinishableResponse
  return typeof raw?.once === 'function' && typeof raw.removeListener === 'function' ? raw : null
}

function denyOnError(response: Response): false {
  response.status(429).json({ hitlimit: true, message: 'Rate limit error' })
  return false
}

// Builds the per-request check for one resolved config. Built once per config
// (the module config, and once per route handler with @HitLimit options).
// `keyPrefix` (per-route counters) is prepended to every store key. `defaultKey` is
// the key used when no `key` option is set (it depends on `trustProxy`).
function createCheck(config: ResolvedConfig<Request>, defaultKey: (req: Request) => string, keyPrefix = ''): GuardCheck {
  // What the simple path counts with: the store itself unless cost or an algorithm needs more.
  // null: `limits` or a cost function, which take the full path.
  const counter = simpleCounter(config)
  const fullPath = !!(config.tier && config.tiers) || !!config.ban || !!config.group || counter === null
  if (keyPrefix && fullPath) {
    const baseKey = config.key
    config = {
      ...config,
      key: (request: Request) => {
        const key = baseKey(request)
        return typeof key === 'string' ? keyPrefix + key : Promise.resolve(key).then(k => keyPrefix + k)
      }
    }
  }
  const logger = config.logger
  const refunds = !!config.refundWhen
  const queued = !!config.queue

  // Full path: tiers, ban, group, limits, a cost function or skipSuccessful/FailedRequests
  if (fullPath || counter === null) { // (counter === null is implied; repeated so TypeScript narrows it)
    return async (request, response) => {
      if (config.skip) {
        const shouldSkip = await config.skip(request)
        if (shouldSkip) {
          return true
        }
      }

      try {
        // queue: a request that would be blocked waits; a client that disconnects leaves the queue
        const result = await checkLimit(config, request, queued ? closeHook(nodeResponse(response) as Parameters<typeof closeHook>[0]) : undefined)

        for (const [key, value] of Object.entries(result.headers)) {
          response.setHeader(key, value)
        }

        if (!result.allowed) {
          response.status(429).json(result.body)
          if (!queued || !wasDropped(result)) logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
          return false
        }

        // skipSuccessfulRequests / skipFailedRequests: refund when the response has been
        // sent (Express, or Fastify's reply.raw); an aborted one is not refunded
        if (refunds) {
          const receipt = receiptOf(result)
          const raw = nodeResponse(response)
          if (receipt !== undefined && raw !== null) settleOnFinish(config, receipt, raw)
        }
        return true
      } catch (error) {
        const action = await config.onStoreError(error as Error, request)
        logStoreError(logger, error, action)
        if (action === 'deny') return denyOnError(response)
        return true
      }
    }
  }

  // Simple path: no tiers, ban or group. Mirrors the Express adapter: when the key
  // function, skip function and store all return plain values the guard returns a
  // boolean; anything that returns a promise (async key, async skip, network store)
  // is awaited from that point on and the guard returns a Promise<boolean>.
  // config.key is the route key, else the module key, else the default key.
  const keyFn = config.key === defaultKey ? undefined : config.key
  const skipFn = config.skip
  const onStoreError = config.onStoreError
  const limit = config.limit
  const windowMs = config.windowMs
  const standardHeaders = config.headers.standard === true
  const draft = draftHeaders(config.headers.standard, limit, windowMs)
  const legacyHeaders = config.headers.legacy
  const retryAfterHeader = config.headers.retryAfter
  const responseConfig = config.response

  // Errors from the key function, the store or the response formatter
  const fail = (error: unknown, request: Request, response: Response): boolean | Promise<boolean> => {
    const action = onStoreError(error as Error, request)
    if (typeof action === 'string') {
      logStoreError(logger, error, action)
      return action === 'deny' ? denyOnError(response) : true
    }
    return action.then(resolved => {
      logStoreError(logger, error, resolved)
      return resolved === 'deny' ? denyOnError(response) : true
    })
  }

  // Writes headers and, when over the limit, the 429. Returns true when the request may continue.
  const apply = (response: Response, key: string, result: StoreResult): boolean => {
    const remaining = Math.max(0, limit - result.count)
    const resetAt = result.resetAt

    if (standardHeaders) {
      response.setHeader('RateLimit-Limit', limit)
      response.setHeader('RateLimit-Remaining', remaining)
      response.setHeader('RateLimit-Reset', Math.ceil(resetAt / 1000))
    } else if (draft !== null) {
      draft(response, setHeader, remaining, resetAt)
    }
    if (legacyHeaders) {
      response.setHeader('X-RateLimit-Limit', limit)
      response.setHeader('X-RateLimit-Remaining', remaining)
      response.setHeader('X-RateLimit-Reset', Math.ceil(resetAt / 1000))
    }

    if (result.count <= limit) return true

    const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
    if (retryAfterHeader) {
      response.setHeader('Retry-After', resetIn)
    }
    const body = typeof responseConfig === 'function'
      ? responseConfig({ limit, remaining: 0, resetIn, resetAt, key })
      : { ...responseConfig, limit, remaining: 0, resetIn }
    response.status(429).json(body)
    logBlocked(logger, key, limit, resetIn)
    return false
  }

  const withKey = (request: Request, response: Response, key: string): boolean | Promise<boolean> => {
    try {
      const result = counter.hit(key, windowMs, limit)
      if (typeof (result as Promise<StoreResult>).then === 'function') {
        return (result as Promise<StoreResult>)
          .then(resolved => apply(response, key, resolved))
          .then(undefined, error => fail(error, request, response))
      }
      return apply(response, key, result as StoreResult)
    } catch (error) {
      return fail(error, request, response)
    }
  }

  const afterSkip: GuardCheck = (request, response) => {
    if (!keyFn) {
      return withKey(request, response, keyPrefix + defaultKey(request))
    }
    let key: string | Promise<string>
    try {
      key = keyFn(request)
    } catch (error) {
      return fail(error, request, response)
    }
    if (typeof key === 'string') return withKey(request, response, keyPrefix + key)
    return Promise.resolve(key).then(
      resolved => withKey(request, response, keyPrefix + resolved),
      error => fail(error, request, response)
    )
  }

  if (!skipFn) return afterSkip

  // Errors thrown by skip propagate to Nest (not through onStoreError)
  return (request, response) => {
    const skipped = skipFn(request)
    if (skipped === true) return true
    if (skipped === false) return afterSkip(request, response)
    return Promise.resolve(skipped).then(resolved => resolved ? true : afterSkip(request, response))
  }
}

// Every guard built from one module's options, so HitLimitService reaches the guard Nest
// actually runs (APP_GUARD and @UseGuards create their own instances)
const guardsByOptions = new WeakMap<object, Set<HitLimitGuard>>()

interface PerControllerChecks {
  routeOptions: HitLimitRouteOptions
  byController: WeakMap<Function, GuardCheck>
}

@Injectable()
export class HitLimitGuard implements CanActivate {
  private config: ResolvedConfig<Request>
  private store: HitLimitStore
  private reflector: Reflector
  private readonly defaultCheck: GuardCheck
  // Route options are static metadata, so each handler's merged config and check are built once.
  // A handler without route options (or with `shared: true`) maps straight to its check. A
  // decorated handler maps to its options plus one check per controller, because a handler
  // inherited by two controllers gets one counter per controller.
  private readonly checks = new WeakMap<Function, GuardCheck | PerControllerChecks>()
  // get/reset for the module counter ('') and each per-route counter built so far ('Controller.handler')
  private readonly limiters: Array<{ route: string; controls: LimiterControls<Request> }> = []

  constructor(
    @Inject(HITLIMIT_OPTIONS) private options: HitLimitModuleOptions,
    @Optional() reflector?: Reflector
  ) {
    this.reflector = reflector || new Reflector()
    this.store = options.store ?? memoryStore()
    const defaultKey = defaultKeyFor(options)
    this.config = resolveConfig(options, this.store, defaultKey)
    this.defaultCheck = createCheck(this.config, defaultKey)
    this.limiters.push({ route: '', controls: limiterControls(this.config) })
    let guards = guardsByOptions.get(options)
    if (guards === undefined) guardsByOptions.set(options, guards = new Set())
    guards.add(this)
  }

  /**
   * The client's state without counting anything, or `null` when nothing is stored for it.
   * `route` (`'LoginController.login'`) reads a handler's own `@HitLimit()` counter; without
   * it, the module-level counter. Prefer {@link HitLimitService} in your own code.
   */
  get(keyOrRequest: string | Request, route = ''): Promise<HitLimitInfo | null> {
    const limiter = this.limiters.find(l => l.route === route)
    return limiter ? limiter.controls.get(keyOrRequest) : Promise.resolve(null)
  }

  /** Clears the key on the module counter and every per-route counter (or only `route`'s). */
  async reset(keyOrRequest: string | Request, route?: string): Promise<void> {
    for (const limiter of this.limiters) {
      if (route === undefined || limiter.route === route) await limiter.controls.reset(keyOrRequest)
    }
  }

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const handler = context.getHandler()
    let entry = this.checks.get(handler)
    if (entry === undefined) {
      const routeOptions = this.reflector.get<HitLimitRouteOptions>(HITLIMIT_ROUTE_OPTIONS, handler)
      entry = routeOptions && !routeOptions.shared
        ? { routeOptions, byController: new WeakMap() }
        : this.resolveCheck(routeOptions, '')
      this.checks.set(handler, entry)
    }
    let check: GuardCheck
    if (typeof entry === 'function') {
      check = entry
    } else {
      const controller = context.getClass()
      let perController = entry.byController.get(controller)
      if (perController === undefined) {
        perController = this.resolveCheck(entry.routeOptions, `${controller?.name ?? ''}.${handler.name}:`)
        entry.byController.set(controller, perController)
      }
      check = perController
    }
    const http = context.switchToHttp()
    return check(http.getRequest<Request>(), http.getResponse<Response>())
  }

  private resolveCheck(routeOptions: HitLimitRouteOptions | undefined, keyPrefix: string): GuardCheck {
    if (!routeOptions) return this.defaultCheck
    const { shared: _shared, ...options } = routeOptions
    const merged: HitLimitModuleOptions = { ...this.options, ...options }
    // The route's own way of setting the limit replaces the module's, so module-level
    // `limit` and route-level `limits` (or the other way round) never clash.
    if (options.limits !== undefined) {
      delete merged.limit
      delete merged.window
      delete merged.tiers
      delete merged.tier
    } else if (options.limit !== undefined || options.window !== undefined || options.tiers !== undefined) {
      delete merged.limits
    }
    // The module's burst was sized for the module's limit
    if (options.burst === undefined && (options.limit !== undefined || options.limits !== undefined || options.algorithm !== undefined)) {
      delete merged.burst
    }
    const defaultKey = defaultKeyFor(merged)
    const config = resolveConfig(
      merged,
      options.store ?? this.store,
      options.key ?? defaultKey
    )
    this.limiters.push({ route: keyPrefix.slice(0, -1), controls: limiterControls(config, keyPrefix) })
    return createCheck(config, defaultKey, keyPrefix)
  }
}

/**
 * Read and clear rate limit state from your own providers and controllers:
 *
 * ```ts
 * constructor(private readonly hitlimit: HitLimitService) {}
 * await this.hitlimit.reset('user:42')        // after a password reset
 * const info = await this.hitlimit.get(req)   // { limit, remaining, resetIn, ... } or null
 * ```
 *
 * A string is what your `key` function returns for the client; a request goes through `key`,
 * `tier` and `group` like the guard. `route` (`'LoginController.login'`) targets a handler's own
 * `@HitLimit()` counter. Provided and exported by `HitLimitModule`.
 */
@Injectable()
export class HitLimitService {
  constructor(@Inject(HITLIMIT_OPTIONS) private readonly options: HitLimitModuleOptions) {}

  private guards(): HitLimitGuard[] {
    return [...(guardsByOptions.get(this.options) ?? [])]
  }

  /** The client's state on the module counter (or `route`'s), or `null` when nothing is stored. */
  async get(keyOrRequest: string | Request, route = ''): Promise<HitLimitInfo | null> {
    for (const guard of this.guards()) {
      const info = await guard.get(keyOrRequest, route)
      if (info !== null) return info
    }
    return null
  }

  /** Clears the key on the module counter and every per-route counter (or only `route`'s). */
  async reset(keyOrRequest: string | Request, route?: string): Promise<void> {
    for (const guard of this.guards()) await guard.reset(keyOrRequest, route)
  }
}

/**
 * Per-route options. A decorated handler gets its own counter (keys prefixed with
 * `ControllerName.handlerName:`); pass `shared: true` to use the module-level counter.
 */
export function HitLimit(options: HitLimitRouteOptions): MethodDecorator {
  return SetMetadata(HITLIMIT_ROUTE_OPTIONS, options)
}

@Module({})
export class HitLimitModule {
  static register(options: HitLimitModuleOptions = {}): DynamicModule {
    return {
      module: HitLimitModule,
      providers: [
        {
          provide: HITLIMIT_OPTIONS,
          useValue: options
        },
        HitLimitGuard,
        HitLimitService
      ],
      exports: [HITLIMIT_OPTIONS, HitLimitGuard, HitLimitService]
    }
  }

  static registerAsync(options: HitLimitModuleAsyncOptions): DynamicModule {
    return {
      module: HitLimitModule,
      imports: options.imports || [],
      providers: [
        {
          provide: HITLIMIT_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject || []
        },
        HitLimitGuard,
        HitLimitService
      ],
      exports: [HITLIMIT_OPTIONS, HitLimitGuard, HitLimitService]
    }
  }
}
