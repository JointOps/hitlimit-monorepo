export interface BanConfig {
  /** Number of rate limit violations before triggering a ban */
  threshold: number
  /** How long the ban lasts. Human-readable string ('1h', '30m') or milliseconds */
  duration: string | number
}

export interface HitLimitOptions<TRequest = any> {
  limit?: number
  window?: string | number
  key?: KeyGenerator<TRequest>
  tiers?: Record<string, TierConfig>
  tier?: TierResolver<TRequest>
  response?: ResponseConfig | ResponseFormatter
  headers?: HeadersConfig
  store?: HitLimitStore
  onStoreError?: StoreErrorHandler<TRequest>
  skip?: SkipFunction<TRequest>
  logger?: HitLimitLogger
  /** Ban configuration. IPs that exceed the rate limit `threshold` times get banned for `duration`. */
  ban?: BanConfig
  /** Group identifier for shared rate limits. Static string or function that resolves per-request. */
  group?: string | GroupIdResolver<TRequest>
  /**
   * Where the default key reads the client address from. Ignored when you pass `key`.
   *
   * - unset / `false`: the connection address (Express, NestJS and Fastify keep using
   *   `req.ip`, so their own `trust proxy` settings still apply).
   * - a number `n`: you run `n` proxies; the client is the `n`-th `X-Forwarded-For`
   *   entry from the right. Entries further left were sent by the client and are ignored.
   * - `true`: same as `1`.
   * - `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'`: the header that platform sets
   *   (`CF-Connecting-IP`, `X-Vercel-Forwarded-For`, `Fly-Client-IP`, right-most `X-Forwarded-For`).
   *
   * A missing, too short or malformed header falls back to the connection address,
   * or `'unknown'` where the runtime has none.
   */
  trustProxy?: TrustProxy
}

/** See {@link HitLimitOptions.trustProxy}. */
export type TrustProxy = boolean | number | 'cloudflare' | 'vercel' | 'fly' | 'aws'

export interface TierConfig {
  limit: number
  window?: string | number
}

export interface HitLimitInfo {
  limit: number
  remaining: number
  resetIn: number
  resetAt: number
  key: string
  tier?: string
  /** Whether this key is currently banned */
  banned?: boolean
  /** When the ban expires (ms timestamp), if banned */
  banExpiresAt?: number
  /** Current violation count in the current window */
  violations?: number
  /** Group ID if using grouped limits */
  group?: string
}

export interface HitLimitResult {
  allowed: boolean
  info: HitLimitInfo
  headers: Record<string, string>
  body: Record<string, any>
}

export interface FastResult {
  allowed: boolean
  limit: number
  remaining: number
  resetIn: number
  resetAt: number
}

export interface HitLimitStore {
  /** If true, hit() is guaranteed to return StoreResult (not Promise) */
  isSync?: boolean
  /**
   * Count a request against `key` and return the window's count and reset time.
   *
   * `cost` (default `1`, always an integer) is how much the request counts:
   * - `cost > 0` adds `cost`; on an unknown or expired key it starts a new window with `count: cost`.
   * - `cost === 0` returns the live window's `{ count, resetAt }` unchanged. On an unknown or
   *   expired key it returns `{ count: 0, resetAt: now + windowMs }` and creates nothing.
   * - `cost < 0` (a refund) subtracts from a live window, never below 0, and keeps its `resetAt`.
   *   On an unknown or expired key it returns `{ count: 0, resetAt: now + windowMs }` and creates nothing.
   *
   * Stores written for 1.x ignore the 4th argument; set `supportsCost` only when `hit` honours it.
   */
  hit(key: string, windowMs: number, limit: number, cost?: number): Promise<StoreResult> | StoreResult
  /**
   * Read without consuming. Returns the live window's `{ count, resetAt }`, or `null` when
   * the key has no live window (never hit, expired or reset). Never creates or changes anything.
   * Needed by features that read a counter without counting (sliding window, several limits,
   * read-without-consume); hitlimit throws a `ConfigError` at start-up when such a feature
   * is used with a store that has no `peek`.
   */
  peek?(key: string): Promise<StoreResult | null> | StoreResult | null
  /**
   * True when `hit()` honours its `cost` argument as described above, including 0 and
   * negative values (used for refunds). Features that need it (request cost, skipping
   * successful or failed requests, ...) throw a `ConfigError` at start-up when it is not set.
   */
  supportsCost?: boolean
  /**
   * Token bucket: take `cost` tokens from the bucket for `key`, atomically.
   *
   * - A bucket holds at most `capacity` tokens and starts full. It refills continuously at
   *   `refillPerMs` tokens per millisecond (fractional tokens are kept), never above `capacity`.
   * - `cost > 0`: allowed when the bucket holds at least `cost` tokens, which are then taken.
   *   A denied request takes nothing.
   * - `cost === 0` reads the bucket: always allowed, never creates or changes anything.
   * - `cost < 0` (a refund) puts `-cost` tokens back, never above `capacity`. Always allowed.
   * - `cost > capacity` can never be allowed: denied, with `retryAfterMs` set to the time a
   *   full refill takes (`ceil(capacity / refillPerMs)`), a finite value safe for headers and dates.
   *
   * Returns `tokens`: what the bucket holds after the call, unrounded (may be fractional;
   * round down for display). `retryAfterMs`: 0 when allowed, otherwise the whole number of ms
   * until the bucket holds `cost` tokens (at least 1).
   *
   * Bucket state is kept apart from the fixed-window counters, so the same key can be used
   * for both. An idle bucket expires once it would be full again, and `reset(key)` empties it
   * (the next call sees a full bucket). Network stores use the server's clock where they can.
   * hitlimit throws a `ConfigError` at start-up when `algorithm: 'token-bucket'` is used
   * with a store that has no `hitBucket`.
   */
  hitBucket?(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> | BucketResult
  reset(key: string): Promise<void> | void
  shutdown?(): Promise<void> | void
  /** Check if a key is currently banned. Returns false if ban is not supported. */
  isBanned?(key: string): Promise<boolean> | boolean
  /** Ban a key for the given duration in milliseconds. */
  ban?(key: string, durationMs: number): Promise<void> | void
  /** Record a violation and return the current violation count within the window. */
  recordViolation?(key: string, windowMs: number): Promise<number> | number
  /**
   * Atomic hit + ban check in a single round-trip. Stores that support this avoid multiple round-trips.
   * When the key is already banned: returns `count: 0`, `banned: true` and the ban's real `banExpiresAt`,
   * without counting the hit or a violation. May return synchronously (memory, SQLite).
   */
  hitWithBan?(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> | HitWithBanResult
}

export interface StoreResult {
  count: number
  resetAt: number
}

export interface HitWithBanResult extends StoreResult {
  banned: boolean
  violations: number
  banExpiresAt: number
}

/** Result of `HitLimitStore.hitBucket`. */
export interface BucketResult {
  /** True when the bucket held enough tokens and they were taken. */
  allowed: boolean
  /** Tokens left after the call, unrounded (may be fractional). */
  tokens: number
  /** 0 when allowed; otherwise whole ms until the bucket holds enough tokens for this cost. */
  retryAfterMs: number
}

export interface HitLimitLogger {
  debug(message: string, meta?: Record<string, any>): void
  info(message: string, meta?: Record<string, any>): void
  warn(message: string, meta?: Record<string, any>): void
  error(message: string, meta?: Record<string, any>): void
}

export class HitLimitError extends Error {
  constructor(message: string, public readonly code: ErrorCode) {
    super(message)
    this.name = 'HitLimitError'
  }
}

export class StoreError extends HitLimitError {
  constructor(message: string, public readonly cause?: Error) {
    super(message, 'STORE_ERROR')
    this.name = 'StoreError'
  }
}

export class ConfigError extends HitLimitError {
  constructor(message: string) {
    super(message, 'CONFIG_ERROR')
    this.name = 'ConfigError'
  }
}

export type ErrorCode =
  | 'STORE_ERROR'
  | 'STORE_TIMEOUT'
  | 'CONFIG_ERROR'
  | 'KEY_ERROR'
  | 'TIER_ERROR'

/**
 * Which standard `RateLimit` headers to send. See {@link HeadersConfig.standard}.
 */
export type StandardHeadersMode = boolean | 'draft-6' | 'draft-7' | 'draft-8'

export interface HeadersConfig {
  /**
   * The IETF `RateLimit` headers. Default `true`.
   *
   * - `true`: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (Unix time in seconds).
   * - `'draft-6'`: the same three headers, `RateLimit-Reset` in seconds from now.
   * - `'draft-7'`: `RateLimit: limit=L, remaining=R, reset=S` and `RateLimit-Policy: L;w=W`.
   * - `'draft-8'`: `RateLimit: "default";r=R;t=S` and `RateLimit-Policy: "default";q=L;w=W`
   *   (the policy is named after the tier when `tiers` is used).
   * - `false`: none.
   */
  standard?: StandardHeadersMode
  legacy?: boolean
  retryAfter?: boolean
}

export interface ResolvedConfig<TRequest = any> {
  limit: number
  windowMs: number
  key: KeyGenerator<TRequest>
  tiers?: Record<string, TierConfig>
  tier?: TierResolver<TRequest>
  response: ResponseConfig | ResponseFormatter
  headers: Required<HeadersConfig>
  store: HitLimitStore
  onStoreError: StoreErrorHandler<TRequest>
  skip?: SkipFunction<TRequest>
  logger?: HitLimitLogger
  ban: { threshold: number; durationMs: number } | null
  group: string | GroupIdResolver<TRequest> | null
}

export type KeyGenerator<TRequest = any> = (req: TRequest) => string | Promise<string>
export type TierResolver<TRequest = any> = (req: TRequest) => string | Promise<string>
export type SkipFunction<TRequest = any> = (req: TRequest) => boolean | Promise<boolean>
export type GroupIdResolver<TRequest = any> = (req: TRequest) => string | Promise<string>
export type StoreErrorHandler<TRequest = any> = (error: Error, req: TRequest) => 'allow' | 'deny' | Promise<'allow' | 'deny'>
export type ResponseFormatter = (info: HitLimitInfo) => Record<string, any>
export type ResponseConfig = Record<string, any>

export const DEFAULT_LIMIT = 100
export const DEFAULT_WINDOW = '1m'
export const DEFAULT_WINDOW_MS = 60000
export const DEFAULT_MESSAGE = 'Whoa there! Rate limit exceeded.'
