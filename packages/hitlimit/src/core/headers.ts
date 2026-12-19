import type { HitLimitInfo, HeadersConfig, StandardHeadersMode } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

/** Policy name used by `standard: 'draft-8'` when the limit has no name of its own. */
export const DEFAULT_POLICY = 'default'

/** Sets one header on whatever an adapter writes headers to (a response, a Headers, a plain object). */
export type HeaderSink<T> = (target: T, name: string, value: string) => void

/**
 * Writes the `'draft-6'`, `'draft-7'` or `'draft-8'` standard headers for one request.
 * Built once per limit and window by {@link draftHeaders}, so a request only formats
 * the numbers that change. `standard: true` (the 1.x headers) is written by the
 * adapters themselves, exactly as before.
 */
export type DraftHeaderWriter = <T>(target: T, sink: HeaderSink<T>, remaining: number, resetAt: number) => void

const MODES: ReadonlyArray<StandardHeadersMode> = [true, false, 'draft-6', 'draft-7', 'draft-8']

/** Throws a `ConfigError` at start-up when `headers.standard` is not a known mode. */
export function checkStandardHeaders(mode: unknown): void {
  if (mode === undefined || MODES.includes(mode as StandardHeadersMode)) return
  throw new ConfigError(
    `headers.standard must be true, false, 'draft-6', 'draft-7' or 'draft-8' (got ${typeof mode === 'string' ? `'${mode}'` : String(mode)})`
  )
}

// Seconds until resetAt, never negative
function secondsUntil(resetAt: number): string {
  const seconds = Math.ceil((resetAt - Date.now()) / 1000)
  return seconds > 0 ? String(seconds) : '0'
}

// A Structured Field string (RFC 8941): quoted, `\` and `"` escaped, printable ASCII only
function sfString(value: string): string {
  let out = '"'
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0x22 || code === 0x5c) out += '\\' + value[i]
    else if (code >= 0x20 && code <= 0x7e) out += value[i]
    else out += '_'
  }
  return out + '"'
}

/**
 * The writer for a draft mode, or `null` for `true` / `false` (which the adapters
 * handle themselves). `policy` names the quota in `'draft-8'` (a tier name, for
 * instance); other modes ignore it.
 */
export function draftHeaders(
  mode: StandardHeadersMode,
  limit: number,
  windowMs: number,
  policy: string = DEFAULT_POLICY
): DraftHeaderWriter | null {
  const window = String(Math.max(1, Math.ceil(windowMs / 1000)))

  if (mode === 'draft-6') {
    const limitText = String(limit)
    return (target, sink, remaining, resetAt) => {
      sink(target, 'RateLimit-Limit', limitText)
      sink(target, 'RateLimit-Remaining', String(remaining))
      sink(target, 'RateLimit-Reset', secondsUntil(resetAt))
    }
  }

  if (mode === 'draft-7') {
    const head = `limit=${limit}, remaining=`
    const policyText = `${limit};w=${window}`
    return (target, sink, remaining, resetAt) => {
      sink(target, 'RateLimit', head + remaining + ', reset=' + secondsUntil(resetAt))
      sink(target, 'RateLimit-Policy', policyText)
    }
  }

  if (mode === 'draft-8') {
    const name = sfString(policy)
    const head = name + ';r='
    const policyText = `${name};q=${limit};w=${window}`
    return (target, sink, remaining, resetAt) => {
      sink(target, 'RateLimit', head + remaining + ';t=' + secondsUntil(resetAt))
      sink(target, 'RateLimit-Policy', policyText)
    }
  }

  return null
}

const setRecord: HeaderSink<Record<string, string>> = (target, name, value) => { target[name] = value }

/**
 * All headers for one request as a plain object. `windowMs` and `policy` are only
 * read by the draft modes of `standard`. For a fixed limit and window, build the
 * function once with {@link headerBuilder} instead.
 */
export function buildHeaders(
  info: HitLimitInfo,
  config: Required<HeadersConfig>,
  allowed: boolean,
  windowMs: number = 60_000,
  policy?: string
): Record<string, string> {
  const standard = config.standard
  const draft = standard === true || !standard ? null : draftHeaders(standard, info.limit, windowMs, policy)
  return build(info, config, allowed, draft)
}

/** {@link buildHeaders} for one fixed limit and window, with the header mode resolved once. */
export function headerBuilder(
  config: Required<HeadersConfig>,
  limit: number,
  windowMs: number,
  policy?: string
): (info: HitLimitInfo, allowed: boolean) => Record<string, string> {
  const draft = draftHeaders(config.standard, limit, windowMs, policy)
  return (info, allowed) => build(info, config, allowed, draft)
}

function build(
  info: HitLimitInfo,
  config: Required<HeadersConfig>,
  allowed: boolean,
  draft: DraftHeaderWriter | null
): Record<string, string> {
  const headers: Record<string, string> = {}

  if (config.standard === true) {
    headers['RateLimit-Limit'] = String(info.limit)
    headers['RateLimit-Remaining'] = String(info.remaining)
    headers['RateLimit-Reset'] = String(Math.ceil(info.resetAt / 1000))
  } else if (draft !== null) {
    draft(headers, setRecord, info.remaining, info.resetAt)
  }

  if (config.legacy) {
    headers['X-RateLimit-Limit'] = String(info.limit)
    headers['X-RateLimit-Remaining'] = String(info.remaining)
    headers['X-RateLimit-Reset'] = String(Math.ceil(info.resetAt / 1000))
  }

  if (!allowed && config.retryAfter) {
    // When banned, Retry-After reflects ban duration, not window reset
    headers['Retry-After'] = String(info.resetIn)
  }

  if (info.banned) {
    headers['X-RateLimit-Ban'] = 'true'
    if (info.banExpiresAt) {
      headers['X-RateLimit-Ban-Expires'] = String(Math.ceil(info.banExpiresAt / 1000))
    }
  }

  return headers
}
