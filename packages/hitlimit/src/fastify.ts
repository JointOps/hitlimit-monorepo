import fp from 'fastify-plugin'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { HitLimitOptions, HitLimitInfo, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { listsNeedAddress } from './core/lists.js'
import { simpleCounter } from './core/strategy.js'
import { checkLimit } from './core/limiter.js'
import { receiptBook, settle } from './core/refund.js'
import { limiterControls, type ConsumeOptions, type ConsumeResult, type PointsOptions, type LimiterControls } from './core/controls.js'
import { logBlocked, logDenied, logStoreError } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'
import { clientIpResolver, withIpv6Subnet } from './core/client-ip.js'
import { closeHook, wasDropped } from './core/queue.js'
import { memoryStore } from './stores/memory.js'

type HookDone = (err?: Error) => void

export type { LimiterControls, ConsumeOptions, ConsumeResult, PointsOptions }

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * `get(keyOrRequest)` and `reset(keyOrRequest)` for the limiter registered in this scope
     * (the first one, when several are registered in the same scope; a child scope's own
     * limiter, when it has one, else the parent's): read a client's state without counting,
     * and clear it. `await app.hitlimit.reset('user:42')`.
     */
    hitlimit: LimiterControls<FastifyRequest>
    /**
     * Every limiter registered with a `name`, by name: `await app.hitlimits.login.reset('user:42')`.
     * One object per app, set on the scope of the first named registration and inherited by
     * its child scopes (register a limiter in the root scope and `app.hitlimits` sees them all).
     */
    hitlimits: Record<string, LimiterControls<FastifyRequest>>
  }
}

/** Options of the Fastify plugin. */
export interface FastifyHitLimitOptions extends HitLimitOptions<FastifyRequest> {
  /**
   * Exposes this limiter's `get`/`reset` as `fastify.hitlimits[name]`, so a second limiter
   * (in the same scope or another one) is reachable from anywhere. Unique per app.
   */
  name?: string
}

// The named limiters of each app. Every scope of an app shares its `server`.
const namedByServer = new WeakMap<object, Record<string, LimiterControls<FastifyRequest>>>()

function getDefaultKey(req: FastifyRequest): string {
  return req.ip || 'unknown'
}

const readHeader = (req: FastifyRequest, name: string) => req.headers[name] as string | undefined
const setHeader: HeaderSink<FastifyReply> = (reply, name, value) => { reply.header(name, value) }

// Without trustProxy the key is request.ip, so Fastify's own `trustProxy` option applies.
// With it, hitlimit reads the address itself (see core/client-ip.ts).
function defaultKeyFor(options: HitLimitOptions<FastifyRequest>): (req: FastifyRequest) => string {
  if (options.trustProxy === undefined) return withIpv6Subnet(options.ipv6Subnet, getDefaultKey)
  const resolve = clientIpResolver(options.trustProxy, readHeader)
  return withIpv6Subnet(options.ipv6Subnet, (req) => resolve(req, req.socket?.remoteAddress))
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

async function hitlimitPlugin(
  fastify: FastifyInstance,
  pluginOptions: FastifyHitLimitOptions
) {
  const { name, ...options } = pluginOptions
  const store = options.store ?? memoryStore()
  const defaultKey = defaultKeyFor(options)
  const config = resolveConfig(options, store, defaultKey, listsNeedAddress(options) ? defaultKeyFor({ ...options, key: undefined, ipv6Subnet: false }) : undefined)
  // What the simple path counts with: the store itself unless cost or an algorithm needs more
  const counter = simpleCounter(config)
  const controls = limiterControls(config)

  if (name !== undefined) {
    if (typeof name !== 'string' || name === '') throw new ConfigError(`name must be a non-empty string (got ${String(name)})`)
    const owner = (fastify.server ?? fastify) as object
    let named = namedByServer.get(owner)
    if (named === undefined) namedByServer.set(owner, named = {})
    if (Object.prototype.hasOwnProperty.call(named, name)) {
      throw new ConfigError(`A hitlimit named '${name}' is already registered in this app. Give each limiter its own name.`)
    }
    named[name] = controls
    if (!fastify.hasDecorator('hitlimits')) fastify.decorate('hitlimits', named)
  }

  // fastify.hitlimit.get / .reset: the first limiter of each scope. A child scope gets its
  // own (Fastify lets a scope shadow a decorator it inherited); a second limiter in the same
  // scope keeps the first one's and is reachable through `name`.
  if (!Object.prototype.hasOwnProperty.call(fastify, 'hitlimit')) fastify.decorate('hitlimit', controls)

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
  // function that returns a plain value and a store that returns a plain result run
  // synchronously and call done() before the hook returns. Anything that returns a
  // promise (async key, async skip, network store) is awaited from that point on.
  // This is a callback-style hook, so it must never return a promise: Fastify would
  // then continue the chain a second time when that promise resolved.
  if (!hasTiers && !hasBan && !hasGroup && counter !== null) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError
    const draft = draftHeaders(config.headers.standard, limit, windowMs)

    const deny = (reply: FastifyReply) => {
      reply.status(429).send({ hitlimit: true, message: 'Rate limit error' })
    }

    // Errors from the key function, the store or the response formatter
    const fail = (error: unknown, request: FastifyRequest, reply: FastifyReply, done: HookDone): void => {
      let action: ReturnType<typeof onStoreError>
      try {
        action = onStoreError(error as Error, request)
      } catch (handlerError) {
        // A throwing onStoreError fails the request, as it did when the hook was async
        done(handlerError as Error)
        return
      }
      if (typeof action === 'string') {
        logStoreError(logger, error, action)
        if (action === 'deny') deny(reply)
        else done()
        return
      }
      action.then(resolved => {
        logStoreError(logger, error, resolved)
        if (resolved === 'deny') deny(reply)
        else done()
      }, done)
    }

    // Writes headers and, when over the limit, the 429. Returns true when the request may continue.
    const apply = (reply: FastifyReply, key: string, result: StoreResult): boolean => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt

      if (standardHeaders) {
        reply.header('RateLimit-Limit', limit)
        reply.header('RateLimit-Remaining', remaining)
        reply.header('RateLimit-Reset', Math.ceil(resetAt / 1000))
      } else if (draft !== null) {
        draft(reply, setHeader, remaining, resetAt)
      }
      if (legacyHeaders) {
        reply.header('X-RateLimit-Limit', limit)
        reply.header('X-RateLimit-Remaining', remaining)
        reply.header('X-RateLimit-Reset', Math.ceil(resetAt / 1000))
      }

      if (result.count <= limit) return true

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      // Body first: a formatter that throws goes to onStoreError before anything of the 429 is set
      const body = buildResponseBody(responseConfig, { limit, remaining: 0, resetIn, resetAt, key })
      if (retryAfterHeader) {
        reply.header('Retry-After', resetIn)
      }
      reply.status(429).send(body)
      logBlocked(logger, key, limit, resetIn)
      return false
    }

    const withKey = (request: FastifyRequest, reply: FastifyReply, done: HookDone, key: string): void => {
      let ok: boolean
      try {
        const result = counter.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') {
          (result as Promise<StoreResult>)
            .then(resolved => apply(reply, key, resolved))
            .then(allowed => { if (allowed) done() }, error => fail(error, request, reply, done))
          return
        }
        ok = apply(reply, key, result as StoreResult)
      } catch (error) {
        fail(error, request, reply, done)
        return
      }
      if (ok) done()
    }

    const afterSkip = (request: FastifyRequest, reply: FastifyReply, done: HookDone): void => {
      if (!keyFn) {
        withKey(request, reply, done, defaultKey(request))
        return
      }
      let key: string | Promise<string>
      try {
        key = keyFn(request)
      } catch (error) {
        fail(error, request, reply, done)
        return
      }
      if (typeof key === 'string') {
        withKey(request, reply, done, key)
        return
      }
      Promise.resolve(key).then(
        resolved => withKey(request, reply, done, resolved),
        error => fail(error, request, reply, done)
      )
    }

    if (!skipFn) {
      fastify.addHook('onRequest', afterSkip)
      return
    }

    // Errors thrown by skip propagate: synchronously to Fastify's hook runner, or via done(err).
    fastify.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done: HookDone) => {
      const skipped = skipFn(request)
      if (skipped === true) { done(); return }
      if (skipped === false) { afterSkip(request, reply, done); return }
      Promise.resolve(skipped).then(resolved => {
        if (resolved) done()
        else afterSkip(request, reply, done)
      }, done)
    })
    return
  }

  // skipSuccessfulRequests / skipFailedRequests: refund in onResponse, which Fastify runs
  // once the response has been sent. An aborted response does not finish, so it is not refunded.
  const receipts = config.refundWhen ? receiptBook<FastifyRequest>() : null
  if (receipts !== null) {
    fastify.addHook('onResponse', (request: FastifyRequest, reply: FastifyReply, done: HookDone) => {
      const receipt = receipts.take(request)
      // Fastify also runs onResponse on a response error; one that was cut off is not refunded
      const cutOff = reply.raw.destroyed && !reply.raw.writableFinished
      if (receipt !== undefined && !cutOff) settle(config, receipt, reply.statusCode)
      done()
    })
  }

  const queued = !!config.queue

  // Full path: async with checkLimit
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (config.skip) {
      const shouldSkip = await config.skip(request)
      if (shouldSkip) return
    }

    try {
      // queue: a request that would be blocked waits; a client that disconnects leaves the queue
      const result = await checkLimit(config, request, queued ? closeHook(reply.raw) : undefined)

      for (const [key, value] of Object.entries(result.headers)) {
        reply.header(key, value)
      }

      if (!result.allowed) {
        reply.status(result.status ?? 429).send(result.body)
        if (!queued || !wasDropped(result)) logDenied(logger, result)
        return
      }
      if (receipts !== null) receipts.keep(request, result)
    } catch (error) {
      const action = await config.onStoreError(error as Error, request)
      logStoreError(logger, error, action)
      if (action === 'deny') {
        reply.status(429).send({ hitlimit: true, message: 'Rate limit error' })
        return
      }
    }
  })
}

export const hitlimit = fp(hitlimitPlugin, {
  name: 'hitlimit',
  fastify: '>=4.0.0'
})
