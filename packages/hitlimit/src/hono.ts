import { createMiddleware } from 'hono/factory'
import type { Context } from 'hono'
import type { HitLimitOptions, HitLimitInfo, ResponseConfig, ResponseFormatter, StoreResult } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './core/config.js'
import { checkLimit } from './core/limiter.js'
import { logBlocked, logStoreError } from './core/log.js'
import { memoryStore } from './stores/memory.js'

function getDefaultKey(c: Context): string {
  return c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    || c.req.header('x-real-ip')
    || 'unknown'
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

export function hitlimit(options: HitLimitOptions<Context> = {}) {
  const store = options.store ?? memoryStore()
  const config = resolveConfig(options, store, getDefaultKey)

  const hasTiers = !!(config.tier && config.tiers)
  const hasBan = !!config.ban
  const hasGroup = !!config.group
  const standardHeaders = config.headers.standard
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
  if (!hasTiers && !hasBan && !hasGroup) {
    const keyFn = options.key
    const skipFn = config.skip
    const onStoreError = config.onStoreError

    // Writes headers and, when over the limit, builds the 429. Returns undefined when the request may continue.
    const apply = (c: Context, key: string, result: StoreResult): Response | undefined => {
      const remaining = Math.max(0, limit - result.count)
      const resetAt = result.resetAt

      if (standardHeaders) {
        c.header('RateLimit-Limit', String(limit))
        c.header('RateLimit-Remaining', String(remaining))
        c.header('RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }
      if (legacyHeaders) {
        c.header('X-RateLimit-Limit', String(limit))
        c.header('X-RateLimit-Remaining', String(remaining))
        c.header('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)))
      }

      if (result.count <= limit) return undefined

      const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
      if (retryAfterHeader) {
        c.header('Retry-After', String(resetIn))
      }
      const response = c.json(buildResponseBody(responseConfig, {
        limit, remaining: 0, resetIn, resetAt, key
      }), 429)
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
      try {
        let key = keyFn ? keyFn(c) : getDefaultKey(c)
        if (typeof key !== 'string') key = await key
        let result = store.hit(key, windowMs, limit)
        if (typeof (result as Promise<StoreResult>).then === 'function') result = await result
        blocked = apply(c, key, result as StoreResult)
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
    })
  }

  // Full path: async with checkLimit
  return createMiddleware(async (c, next) => {
    if (config.skip) {
      const shouldSkip = await config.skip(c)
      if (shouldSkip) {
        await next()
        return
      }
    }

    try {
      const result = await checkLimit(config, c)

      for (const [key, value] of Object.entries(result.headers)) {
        c.header(key, value)
      }

      if (!result.allowed) {
        logBlocked(logger, result.info.key, result.info.limit, result.info.resetIn)
        return c.json(result.body, 429)
      }
    } catch (error) {
      const action = await config.onStoreError(error as Error, c)
      logStoreError(logger, error, action)
      if (action === 'deny') {
        return c.json({ hitlimit: true, message: 'Rate limit error' }, 429)
      }
    }

    await next()
  })
}
