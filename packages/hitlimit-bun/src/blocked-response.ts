import type { HitLimitLogger, ResponseConfig, ResponseFormatter, StandardHeadersMode } from '@joint-ops/hitlimit-types'
import { logBlocked } from './core/log.js'
import { draftHeaders, type HeaderSink } from './core/headers.js'

/** Returns the JSON text of a 429 body for one blocked request. */
export type BlockedBody = (resetIn: number, resetAt: number, key: string) => string

const isPrecomputable = (response: object, base: Record<string, unknown>): boolean => {
  // `resetIn` already in the object would keep its original position after the spread,
  // and an own `toJSON` or getter makes the output depend on more than limit and resetIn.
  if (Object.prototype.propertyIsEnumerable.call(response, 'resetIn')) return false
  if ('toJSON' in base) return false
  const descriptors = Object.getOwnPropertyDescriptors(response)
  for (const name in descriptors) {
    if (descriptors[name].get) return false
  }
  return true
}

/**
 * Builds the 429 body text. Same output as
 * `JSON.stringify({ ...response, limit, remaining: 0, resetIn })` for an object response
 * and `JSON.stringify(response(info))` for a formatter.
 *
 * For an object response the part before `resetIn` never changes, so it is serialized
 * once here and each blocked request only appends `resetIn`.
 */
export function compileBlockedBody(
  response: ResponseConfig | ResponseFormatter,
  limit: number
): BlockedBody {
  if (typeof response === 'function') {
    return (resetIn, resetAt, key) => JSON.stringify(response({ limit, remaining: 0, resetIn, resetAt, key }))
  }

  const base: Record<string, unknown> = { ...response, limit, remaining: 0 }
  let prefix: string | undefined
  if (isPrecomputable(response, base)) {
    try {
      prefix = JSON.stringify(base).slice(0, -1) + ',"resetIn":'
    } catch {
      // Not serializable (BigInt, cycle): keep failing per request, as before
    }
  }

  if (prefix === undefined) {
    return (resetIn) => JSON.stringify({ ...response, limit, remaining: 0, resetIn })
  }
  const head = prefix
  // JSON writes non-finite numbers as null; finite ones the same way String() does
  return (resetIn) => head + (Number.isFinite(resetIn) ? resetIn : 'null') + '}'
}

export interface BlockedHeadersConfig {
  standard: StandardHeadersMode
  legacy: boolean
  retryAfter: boolean
}

const setRecord: HeaderSink<Record<string, string>> = (headers, name, value) => { headers[name] = value }
const setHeaders: HeaderSink<Headers> = (headers, name, value) => { headers.set(name, value) }

/**
 * Returns a function that builds the full 429 Response for the Bun.serve adapter:
 * the body from compileBlockedBody and, in this order, Content-Type, RateLimit-*,
 * X-RateLimit-* and Retry-After.
 *
 * The Headers object and the init object are created once per limiter and only the
 * values that change are set before each Response is built. `new Response()` copies
 * the headers, so a Response never shares them with the next one.
 *
 * With a `logger`, each 429 built is logged as `hitlimit: limit exceeded`.
 * `windowMs` is only read by the `'draft-7'` and `'draft-8'` modes of `standard`
 * (for `RateLimit-Policy`).
 */
export function createBlockedResponder(
  limit: number,
  response: ResponseConfig | ResponseFormatter,
  config: BlockedHeadersConfig,
  logger?: HitLimitLogger,
  windowMs: number = 60_000
): (resetAt: number, key: string) => Response {
  const body = compileBlockedBody(response, limit)
  const { legacy, retryAfter } = config
  const standard = config.standard === true
  const draft = draftHeaders(config.standard, limit, windowMs)
  const limitText = String(limit)

  const initial: Record<string, string> = { 'Content-Type': 'application/json' }
  if (standard) {
    initial['RateLimit-Limit'] = limitText
    initial['RateLimit-Remaining'] = '0'
    initial['RateLimit-Reset'] = ''
  } else if (draft !== null) {
    // Every draft header gets its slot now; the ones that change are set per request
    draft(initial, setRecord, 0, 0)
  }
  if (legacy) {
    initial['X-RateLimit-Limit'] = limitText
    initial['X-RateLimit-Remaining'] = '0'
    initial['X-RateLimit-Reset'] = ''
  }
  if (retryAfter) initial['Retry-After'] = ''

  const headers = new Headers(initial)
  const init = { status: 429, headers }

  return (resetAt, key) => {
    const resetIn = Math.ceil((resetAt - Date.now()) / 1000)
    // Build the body first: a formatter that throws leaves the shared headers untouched
    const text = body(resetIn, resetAt, key)
    if (standard || legacy) {
      const reset = String(Math.ceil(resetAt / 1000))
      if (standard) headers.set('RateLimit-Reset', reset)
      if (legacy) headers.set('X-RateLimit-Reset', reset)
    }
    if (draft !== null) draft(headers, setHeaders, 0, resetAt)
    if (retryAfter) headers.set('Retry-After', String(resetIn))
    const blocked = new Response(text, init)
    logBlocked(logger, key, limit, resetIn)
    return blocked
  }
}

export const STORE_ERROR_BODY = '{"hitlimit":true,"message":"Rate limit error"}'

export function storeErrorResponse(): Response {
  return new Response(STORE_ERROR_BODY, {
    status: 429,
    headers: { 'Content-Type': 'application/json' }
  })
}
