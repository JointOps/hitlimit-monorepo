import {
  Module,
  DynamicModule,
  Injectable,
  CanActivate,
  ExecutionContext,
  Inject,
  SetMetadata,
  Optional,
  type OnModuleInit,
  type Type
} from '@nestjs/common'
import { DiscoveryModule, DiscoveryService, Reflector } from '@nestjs/core'
import type { Request, Response } from 'express'
import type { HitLimitInfo, HitLimitOptions, HitLimitResult, HitLimitStore, ResolvedConfig, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptOf, settleOnFinish, type FinishableResponse } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { logBlocked, logDenied, logStoreError } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { closeHook, wasDropped } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

export type { ConsumeOptions, ConsumeResult, PointsOptions }

export const HITLIMIT_OPTIONS = 'HITLIMIT_OPTIONS'
export const HITLIMIT_ROUTE_OPTIONS = 'HITLIMIT_ROUTE_OPTIONS'

/** Options for `penalty` and `reward`. */
export interface NestPointsOptions extends PointsOptions {
  /** `'LoginController.login'`: that handler's own `@HitLimit()` counter. Default: the module counter. */
  route?: string
}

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

/**
 * The response object Nest hands the guard: Express's `res` (`setHeader`, `status().json()`)
 * or, on `@nestjs/platform-fastify`, a FastifyReply (`header`, `code().send()`). The guard
 * writes to either; an error while writing is not a store error and propagates to Nest.
 */
type NestResponse = Response
interface ReplyLike {
  header(name: string, value: unknown): unknown
  code(status: number): ReplyLike
  send(body: unknown): unknown
}

/** How the guard writes headers and the 429 to one kind of response. */
interface ResponseWriter {
  header: HeaderSink<NestResponse>
  number(response: NestResponse, name: string, value: number): void
  block(response: NestResponse, body: unknown, status?: number): void
}

const expressWriter: ResponseWriter = {
  header: (res, name, value) => { res.setHeader(name, value) },
  number: (res, name, value) => { res.setHeader(name, value) },
  block: (res, body, status = 429) => { res.status(status).json(body) }
}

const fastifyWriter: ResponseWriter = {
  header: (res, name, value) => { (res as unknown as ReplyLike).header(name, value) },
  number: (res, name, value) => { (res as unknown as ReplyLike).header(name, value) },
  block: (res, body, status = 429) => { (res as unknown as ReplyLike).code(status).send(body) }
}

// Express's res (and any Node ServerResponse) has setHeader; a FastifyReply does not
const writerFor = (response: NestResponse): ResponseWriter =>
  typeof (response as { setHeader?: unknown }).setHeader === 'function' ? expressWriter : fastifyWriter

// Without trustProxy the key is req.ip, so Express's own `trust proxy` setting applies.
// With it, hitlimit reads the address itself (see core/client-ip.ts).
function defaultKeyFor(options: HitLimitOptions<Request>): (req: Request) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (req) => resolve(req, req.socket?.remoteAddress))
}

// The client's own address for allowList / blockList entries that are addresses
const addressFor = (options: HitLimitOptions<Request>) => listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined

type GuardCheck = (request: Request, response: Response) => boolean | Promise<boolean>

// The Node response under Nest's response object: Express's `res` itself, Fastify's `reply.raw`
function nodeResponse(response: Response): FinishableResponse | null {
  const raw = ((response as unknown as { raw?: unknown }).raw ?? response) as FinishableResponse
  return typeof raw?.once === 'function' && typeof raw.removeListener === 'function' ? raw : null
}

const STORE_ERROR_BODY = { hitlimit: true, message: 'Rate limit error' } as const

function denyOnError(response: Response): false {
  writerFor(response).block(response, { ...STORE_ERROR_BODY })
  return false
}

// Builds the per-request check for one resolved config. Built once per config
// (the module config, and once per route handler with @HitLimit options).
// `keyPrefix` (per-route counters) is prepended to every store key. `defaultKey` is
// the key used when no `key` option is set (it depends on `trustProxy`).
//
// Only the key function, the store and the response formatter go to onStoreError.
// Writing the headers or the 429 happens outside that, so an error there (a response
// object the guard cannot write to) propagates to Nest instead of letting the request in.
function createCheck(config: ResolvedConfig<Request>, defaultKey: (req: Request) => string, keyPrefix = ''): GuardCheck {
  // What the simple path counts with: the store itself unless cost or an algorithm needs more.
  // null: `limits` or a cost function, which take the full path.
  const counter = simpleCounter(config)
  const fullPath = !!(config.tier && config.tiers) || !!config.ban || !!config.group || counter === null
  if (keyPrefix && fullPath) {
    config = { ...config, keyPrefix }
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

      let result: HitLimitResult
      try {
        // queue: a request that would be blocked waits; a client that disconnects leaves the queue
        result = await checkLimit(config, request, queued ? closeHook(nodeResponse(response) as Parameters<typeof closeHook>[0]) : undefined)
      } catch (error) {
        const action = await config.onStoreError(error as Error, request)
        logStoreError(logger, error, action)
        if (action === 'deny') return denyOnError(response)
        return true
      }

      const writer = writerFor(response)
      for (const name in result.headers) writer.header(response, name, result.headers[name])

      if (!result.allowed) {
        writer.block(response, result.body, result.status)
        if (!queued || !wasDropped(result)) logDenied(logger, result)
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

  // The 429 body (the formatter may throw: the caller sends that to onStoreError)
  const blockedBody = (key: string, resetIn: number, resetAt: number): unknown =>
    typeof responseConfig === 'function'
      ? responseConfig({ limit, remaining: 0, resetIn, resetAt, key })
      : { ...responseConfig, limit, remaining: 0, resetIn }

  // Writes headers and, when over the limit, the 429 (`body` set). Returns true when the
  // request may continue. Runs outside onStoreError: a write error propagates.
  const write = (response: Response, key: string, count: number, resetAt: number, body: unknown, resetIn: number): boolean => {
    const writer = writerFor(response)
    const remaining = Math.max(0, limit - count)

    if (standardHeaders) {
      writer.number(response, 'RateLimit-Limit', limit)
      writer.number(response, 'RateLimit-Remaining', remaining)
      writer.number(response, 'RateLimit-Reset', Math.ceil(resetAt / 1000))
    } else if (draft !== null) {
      draft(response, writer.header, remaining, resetAt)
    }
    if (legacyHeaders) {
      writer.number(response, 'X-RateLimit-Limit', limit)
      writer.number(response, 'X-RateLimit-Remaining', remaining)
      writer.number(response, 'X-RateLimit-Reset', Math.ceil(resetAt / 1000))
    }

    if (count <= limit) return true

    if (retryAfterHeader) writer.number(response, 'Retry-After', resetIn)
    writer.block(response, body)
    logBlocked(logger, key, limit, resetIn)
    return false
  }

  // The store's answer, read at once (a synchronous store may reuse one result object)
  const decide = (request: Request, response: Response, key: string, result: StoreResult): boolean | Promise<boolean> => {
    const count = result.count
    const resetAt = result.resetAt
    if (count <= limit) return write(response, key, count, resetAt, undefined, 0)
    const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
    let body: unknown
    try {
      body = blockedBody(key, resetIn, resetAt)
    } catch (error) {
      return fail(error, request, response)
    }
    return write(response, key, count, resetAt, body, resetIn)
  }

  const withKey = (request: Request, response: Response, key: string): boolean | Promise<boolean> => {
    let result: StoreResult | Promise<StoreResult>
    try {
      result = counter.hit(key, windowMs, limit)
    } catch (error) {
      return fail(error, request, response)
    }
    if (typeof (result as Promise<StoreResult>).then === 'function') {
      return (result as Promise<StoreResult>).then(
        resolved => decide(request, response, key, resolved),
        error => fail(error, request, response)
      )
    }
    return decide(request, response, key, result as StoreResult)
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

interface PerControllerChecks {
  routeOptions: HitLimitRouteOptions
  byController: WeakMap<Function, GuardCheck>
}

const defaultReflector = new Reflector()

/**
 * Everything one module's options count with: the store, the module-level check and one
 * check per `@HitLimit()` handler. Shared by every guard built from those options and by
 * HitLimitService (APP_GUARD and @UseGuards create their own guard instances, and each
 * one counts on the same counters).
 */
class Limiters {
  private readonly store: HitLimitStore
  private readonly defaultCheck: GuardCheck
  // Route options are static metadata, so each handler's merged config and check are built once.
  // A handler without route options (or with `shared: true`) maps straight to its check. A
  // decorated handler maps to its options plus one check per controller, because a handler
  // inherited by two controllers gets one counter per controller.
  private readonly checks = new WeakMap<Function, GuardCheck | PerControllerChecks>()
  // get/reset for the module counter ('') and each per-route counter ('Controller.handler')
  private readonly limiters: Array<{ route: string; controls: LimiterControls<Request> }> = []

  constructor(private readonly options: HitLimitModuleOptions) {
    this.store = options.store ?? memoryStore()
    const defaultKey = defaultKeyFor(options)
    const config = resolveConfig(options, this.store, defaultKey, addressFor(options))
    this.defaultCheck = createCheck(config, defaultKey)
    this.limiters.push({ route: '', controls: limiterControls(config) })
  }

  /** The check for a handler of a controller, built (and its config validated) on first use. */
  checkFor(handler: Function, controller: Function, reflector: Reflector): GuardCheck {
    let entry = this.checks.get(handler)
    if (entry === undefined) {
      const routeOptions = reflector.get<HitLimitRouteOptions>(HITLIMIT_ROUTE_OPTIONS, handler)
      entry = routeOptions && !routeOptions.shared
        ? { routeOptions, byController: new WeakMap() }
        : this.resolveCheck(routeOptions, '')
      this.checks.set(handler, entry)
    }
    if (typeof entry === 'function') return entry
    let perController = entry.byController.get(controller)
    if (perController === undefined) {
      perController = this.resolveCheck(entry.routeOptions, `${controller?.name ?? ''}.${handler.name}:`)
      entry.byController.set(controller, perController)
    }
    return perController
  }

  get(keyOrRequest: string | Request, route = ''): Promise<HitLimitInfo | null> {
    const limiter = this.limiters.find(l => l.route === route)
    return limiter ? limiter.controls.get(keyOrRequest) : Promise.resolve(null)
  }

  async reset(keyOrRequest: string | Request, route?: string): Promise<void> {
    for (const limiter of this.limiters) {
      if (route === undefined || limiter.route === route) await limiter.controls.reset(keyOrRequest)
    }
  }

  consume(key: string, options?: ConsumeOptions, route = ''): Promise<ConsumeResult> {
    const limiter = this.limiters.find(l => l.route === route)
    // Counting nothing for an unknown route would let everything through
    if (!limiter) return Promise.reject(new ConfigError(`consume(): no limiter for route '${route}'. Use 'Controller.handler' of a handler with @HitLimit(), after it has been built (the first request, or start-up with HitLimitModule).`))
    return limiter.controls.consume(key, options)
  }

  points(method: 'penalty' | 'reward', keyOrRequest: string | Request, points: number | undefined, { route = '', tier }: NestPointsOptions = {}): Promise<void> {
    const limiter = this.limiters.find(l => l.route === route)
    if (!limiter) return Promise.reject(new ConfigError(`${method}(): no limiter for route '${route}'. Use 'Controller.handler' of a handler with @HitLimit(), after it has been built (the first request, or start-up with HitLimitModule).`))
    return limiter.controls[method](keyOrRequest, points, { tier })
  }

  block(keyOrRequest: string | Request, duration: string | number | undefined, { route = '' }: { route?: string } = {}): Promise<void> {
    const limiter = this.limiters.find(l => l.route === route)
    if (!limiter) return Promise.reject(new ConfigError(`block(): no limiter for route '${route}'. Use 'Controller.handler' of a handler with @HitLimit(), after it has been built (the first request, or start-up with HitLimitModule).`))
    return limiter.controls.block(keyOrRequest, duration)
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
      options.key ?? defaultKey,
      addressFor(merged)
    )
    const check = createCheck(config, defaultKey, keyPrefix)
    if (keyPrefix) this.limiters.push({ route: keyPrefix.slice(0, -1), controls: limiterControls(config, keyPrefix) })
    return check
  }
}

// One Limiters per module options object
const limitersByOptions = new WeakMap<object, Limiters>()

function limitersFor(options: HitLimitModuleOptions): Limiters {
  let limiters = limitersByOptions.get(options)
  if (limiters === undefined) limitersByOptions.set(options, limiters = new Limiters(options))
  return limiters
}

// Every method a controller class has, its own and inherited ones (a subclass's override wins)
function handlersOf(controller: Function): Function[] {
  const seen = new Set<string>()
  const handlers: Function[] = []
  for (let proto = controller.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || seen.has(name)) continue
      seen.add(name)
      const value = Object.getOwnPropertyDescriptor(proto, name)?.value
      if (typeof value === 'function') handlers.push(value)
    }
  }
  return handlers
}

@Injectable()
export class HitLimitGuard implements CanActivate {
  private readonly limiters: Limiters
  private readonly reflector: Reflector

  constructor(
    @Inject(HITLIMIT_OPTIONS) options: HitLimitModuleOptions,
    @Optional() reflector?: Reflector
  ) {
    this.reflector = reflector || defaultReflector
    this.limiters = limitersFor(options)
  }

  /**
   * The client's state without counting anything, or `null` when nothing is stored for it.
   * `route` (`'LoginController.login'`) reads a handler's own `@HitLimit()` counter; without
   * it, the module-level counter. Prefer {@link HitLimitService} in your own code.
   */
  get(keyOrRequest: string | Request, route = ''): Promise<HitLimitInfo | null> {
    return this.limiters.get(keyOrRequest, route)
  }

  /**
   * Clears the key on the module counter and every per-route counter; with `route`, only that
   * route's counter (`''`: only the module counter).
   */
  reset(keyOrRequest: string | Request, route?: string): Promise<void> {
    return this.limiters.reset(keyOrRequest, route)
  }

  /**
   * Counts the key on the module counter (or `route`'s) without a request. See
   * {@link HitLimitService.consume}.
   */
  consume(key: string, options?: ConsumeOptions, route = ''): Promise<ConsumeResult> {
    return this.limiters.consume(key, options, route)
  }

  /**
   * Uses up points on the module counter (or `route`'s) without a request, for example after a
   * failed login. An unknown `route` is a `ConfigError`. See {@link LimiterControls.penalty}.
   */
  penalty(keyOrRequest: string | Request, points?: number, options?: NestPointsOptions): Promise<void> {
    return this.limiters.points('penalty', keyOrRequest, points, options)
  }

  /** Gives points back on the module counter (or `route`'s). See {@link LimiterControls.reward}. */
  reward(keyOrRequest: string | Request, points?: number, options?: NestPointsOptions): Promise<void> {
    return this.limiters.points('reward', keyOrRequest, points, options)
  }

  /**
   * Refuses the key on the module counter (or `route`'s) for `duration` (default `ban.duration`),
   * until `reset`. Needs the `ban` option. See {@link LimiterControls.block}.
   */
  block(keyOrRequest: string | Request, duration?: string | number, options?: { route?: string }): Promise<void> {
    return this.limiters.block(keyOrRequest, duration, options)
  }

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const check = this.limiters.checkFor(context.getHandler(), context.getClass(), this.reflector)
    const http = context.switchToHttp()
    return check(http.getRequest<Request>(), http.getResponse<Response>())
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
export class HitLimitService implements OnModuleInit {
  private readonly limiters: Limiters

  constructor(
    @Inject(HITLIMIT_OPTIONS) options: HitLimitModuleOptions,
    @Optional() @Inject(DiscoveryService) private readonly discovery?: DiscoveryService
  ) {
    this.limiters = limitersFor(options)
  }

  /**
   * Builds every `@HitLimit()` handler's limiter when the module starts, so a route's
   * options that cannot work (a `ConfigError`) fail start-up, and `get`/`reset` reach every
   * route's counter before the route is first hit (after a restart on a shared store).
   */
  onModuleInit(): void {
    if (!this.discovery) return
    for (const wrapper of this.discovery.getControllers()) {
      const controller = wrapper.metatype as Function | null | undefined
      if (typeof controller !== 'function') continue
      for (const handler of handlersOf(controller)) {
        if (defaultReflector.get(HITLIMIT_ROUTE_OPTIONS, handler) !== undefined) {
          this.limiters.checkFor(handler, controller, defaultReflector)
        }
      }
    }
  }

  /** The client's state on the module counter (or `route`'s), or `null` when nothing is stored. */
  get(keyOrRequest: string | Request, route = ''): Promise<HitLimitInfo | null> {
    return this.limiters.get(keyOrRequest, route)
  }

  /**
   * Clears the key on the module counter and on every `@HitLimit()` route's counter. With
   * `route` (`'LoginController.login'`), only that route's counter; `''` is only the module counter.
   */
  reset(keyOrRequest: string | Request, route?: string): Promise<void> {
    return this.limiters.reset(keyOrRequest, route)
  }

  /**
   * Counts the key on the module counter (or `route`'s) as the guard counts a request
   * resolving to it, for code without a request (a queue consumer, a scheduled job), and says
   * whether it is within the limit. Requests and `consume` share one count. An unknown `route`
   * is a `ConfigError`. Options and semantics: {@link LimiterControls.consume}.
   */
  consume(key: string, options?: ConsumeOptions, route = ''): Promise<ConsumeResult> {
    return this.limiters.consume(key, options, route)
  }

  /**
   * Uses up points on the module counter (or `route`'s) without a request, for example after a
   * failed login. An unknown `route` is a `ConfigError`. See {@link LimiterControls.penalty}.
   */
  penalty(keyOrRequest: string | Request, points?: number, options?: NestPointsOptions): Promise<void> {
    return this.limiters.points('penalty', keyOrRequest, points, options)
  }

  /** Gives points back on the module counter (or `route`'s). See {@link LimiterControls.reward}. */
  reward(keyOrRequest: string | Request, points?: number, options?: NestPointsOptions): Promise<void> {
    return this.limiters.points('reward', keyOrRequest, points, options)
  }

  /**
   * Refuses the key on the module counter (or `route`'s) for `duration` (default `ban.duration`),
   * until `reset`. Needs the `ban` option. See {@link LimiterControls.block}.
   */
  block(keyOrRequest: string | Request, duration?: string | number, options?: { route?: string }): Promise<void> {
    return this.limiters.block(keyOrRequest, duration, options)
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
      imports: [DiscoveryModule],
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
      imports: [DiscoveryModule, ...(options.imports || [])],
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
