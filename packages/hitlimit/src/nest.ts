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
import type { HitLimitOptions, HitLimitStore, ResolvedConfig, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { checkLimit } from './core/limiter.js'
import { memoryStore } from './stores/memory.js'

export const HITLIMIT_OPTIONS = 'HITLIMIT_OPTIONS'
export const HITLIMIT_ROUTE_OPTIONS = 'HITLIMIT_ROUTE_OPTIONS'

export interface HitLimitModuleOptions extends HitLimitOptions<Request> {}

export interface HitLimitModuleAsyncOptions {
  imports?: Type<any>[]
  inject?: any[]
  useFactory: (...args: any[]) => Promise<HitLimitModuleOptions> | HitLimitModuleOptions
}

function getDefaultKey(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

type GuardCheck = (request: Request, response: Response) => boolean | Promise<boolean>

function denyOnError(response: Response): false {
  response.status(429).json({ hitlimit: true, message: 'Rate limit error' })
  return false
}

// Builds the per-request check for one resolved config. Built once per config
// (the module config, and once per route handler with @HitLimit options).
function createCheck(config: ResolvedConfig<Request>): GuardCheck {
  const store = config.store

  // Full path: tiers, ban or group — delegates to core checkLimit
  if ((config.tier && config.tiers) || config.ban || config.group) {
    return async (request, response) => {
      if (config.skip) {
        const shouldSkip = await config.skip(request)
        if (shouldSkip) {
          return true
        }
      }

      try {
        const result = await checkLimit(config, request)

        for (const [key, value] of Object.entries(result.headers)) {
          response.setHeader(key, value)
        }

        if (!result.allowed) {
          response.status(429).json(result.body)
          return false
        }

        return true
      } catch (error) {
        const action = await config.onStoreError(error as Error, request)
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
  const keyFn = config.key === getDefaultKey ? undefined : config.key
  const skipFn = config.skip
  const onStoreError = config.onStoreError
  const limit = config.limit
  const windowMs = config.windowMs
  const standardHeaders = config.headers.standard
  const legacyHeaders = config.headers.legacy
  const retryAfterHeader = config.headers.retryAfter
  const responseConfig = config.response

  // Errors from the key function, the store or the response formatter
  const fail = (error: unknown, request: Request, response: Response): boolean | Promise<boolean> => {
    const action = onStoreError(error as Error, request)
    if (typeof action === 'string') return action === 'deny' ? denyOnError(response) : true
    return action.then(resolved => resolved === 'deny' ? denyOnError(response) : true)
  }

  // Writes headers and, when over the limit, the 429. Returns true when the request may continue.
  const apply = (response: Response, key: string, result: StoreResult): boolean => {
    const remaining = Math.max(0, limit - result.count)
    const resetAt = result.resetAt

    if (standardHeaders) {
      response.setHeader('RateLimit-Limit', limit)
      response.setHeader('RateLimit-Remaining', remaining)
      response.setHeader('RateLimit-Reset', Math.ceil(resetAt / 1000))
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
    return false
  }

  const withKey = (request: Request, response: Response, key: string): boolean | Promise<boolean> => {
    try {
      const result = store.hit(key, windowMs, limit)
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
      return withKey(request, response, request.ip || request.socket?.remoteAddress || 'unknown')
    }
    let key: string | Promise<string>
    try {
      key = keyFn(request)
    } catch (error) {
      return fail(error, request, response)
    }
    if (typeof key === 'string') return withKey(request, response, key)
    return Promise.resolve(key).then(
      resolved => withKey(request, response, resolved),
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

@Injectable()
export class HitLimitGuard implements CanActivate {
  private config: ResolvedConfig<Request>
  private store: HitLimitStore
  private reflector: Reflector
  private readonly defaultCheck: GuardCheck
  // Route options are static metadata, so each handler's merged config and check are built once
  private readonly checks = new WeakMap<Function, GuardCheck>()

  constructor(
    @Inject(HITLIMIT_OPTIONS) private options: HitLimitModuleOptions,
    @Optional() reflector?: Reflector
  ) {
    this.reflector = reflector || new Reflector()
    this.store = options.store ?? memoryStore()
    this.config = resolveConfig(options, this.store, getDefaultKey)
    this.defaultCheck = createCheck(this.config)
  }

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const handler = context.getHandler()
    let check = this.checks.get(handler)
    if (check === undefined) {
      check = this.resolveCheck(handler)
      this.checks.set(handler, check)
    }
    const http = context.switchToHttp()
    return check(http.getRequest<Request>(), http.getResponse<Response>())
  }

  private resolveCheck(handler: Function): GuardCheck {
    const routeOptions = this.reflector.get<HitLimitOptions<Request>>(HITLIMIT_ROUTE_OPTIONS, handler)
    if (!routeOptions) return this.defaultCheck
    return createCheck(resolveConfig(
      { ...this.options, ...routeOptions },
      routeOptions.store ?? this.store,
      routeOptions.key ?? getDefaultKey
    ))
  }
}

export function HitLimit(options: HitLimitOptions<Request>): MethodDecorator {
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
        HitLimitGuard
      ],
      exports: [HITLIMIT_OPTIONS, HitLimitGuard]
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
        HitLimitGuard
      ],
      exports: [HITLIMIT_OPTIONS, HitLimitGuard]
    }
  }
}
