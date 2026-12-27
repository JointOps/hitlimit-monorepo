export interface BanConfig {
  /** Number of rate limit violations before triggering a ban */
  threshold: number
  /** How long the ban lasts. Human-readable string ('1h', '30m') or milliseconds */
  duration: string | number
  /**
   * Makes each further ban of the same key this many times longer than the last: with
   * `duration: '10m', backoff: 2, maxDuration: '1d'` the bans last 10, 20, 40 minutes, and so on.
   * A number above 1. Needs `maxDuration`.
   */
  backoff?: number
  /**
   * With `backoff`: the longest a ban may last. Earlier bans are forgotten once this much time
   * has passed since the key's last ban ended. At least `duration`.
   */
  maxDuration?: string | number
}

/** What `onBan` receives. */
export interface BanInfo {
  /** The banned key, as stored (`info.key`). */
  key: string
  /** How long the ban lasts, in ms. */
  duration: number
  /** When it ends (ms timestamp). */
  expiresAt: number
}

/** See {@link HitLimitOptions.onBan}. */
export type BanHook<TRequest = any> = (info: BanInfo, req: TRequest | undefined) => unknown

/** See {@link HitLimitOptions.blockCache}. */
export interface BlockCacheOptions {
  /** Most keys remembered at once. When full, the oldest is dropped. Default `10000`. */
  maxKeys?: number
}

export interface HitLimitOptions<TRequest = any> {
  /**
   * How many requests are allowed per `window`. Default `100`. `0` blocks every request, `Infinity` is no limit.
   *
   * A function `(req) => number | Promise<number>` decides per request, for example from the
   * signed-in user's plan. It is called once, after `skip` and after the key is resolved, and
   * may also be used on a tier and on a rule of `limits`. Fractions are rounded down. `NaN`, a
   * negative number or anything else that is not a number is an error for that request, handled
   * by `onStoreError`. With `algorithm: 'token-bucket'` it sets the refill rate, and the bucket
   * size too unless `burst` is set.
   */
  limit?: number | LimitFunction<TRequest>
  window?: string | number
  key?: KeyGenerator<TRequest>
  tiers?: Record<string, TierConfig<TRequest>>
  tier?: TierResolver<TRequest>
  response?: ResponseConfig | ResponseFormatter
  headers?: HeadersConfig
  store?: HitLimitStore
  onStoreError?: StoreErrorHandler<TRequest>
  skip?: SkipFunction<TRequest>
  logger?: HitLimitLogger
  /**
   * Ban configuration. A key (by default the client address) that is blocked `threshold`
   * times within `duration` is banned for `duration`: every request is rejected until the ban ends.
   */
  ban?: BanConfig
  /** Group identifier for shared rate limits. Static string or function that resolves per-request. */
  group?: string | GroupIdResolver<TRequest>
  /**
   * Where the default key reads the client address from. Ignored when you pass `key`.
   *
   * - unset (default): each adapter's own default. Express, NestJS, Fastify and Koa use the
   *   framework's `req.ip` / `ctx.ip`, so the framework's own proxy setting (`trust proxy`,
   *   `trustProxy`, `app.proxy`) still applies. Node.js HTTP, Hono, h3, `Bun.serve` and Elysia
   *   use the connection address. `@joint-ops/hitlimit/web`, which has no connection to read,
   *   uses the first `X-Forwarded-For` entry (which a client can forge) and warns once.
   * - `false` or `0`: always the connection address, read from the socket. On Express, NestJS,
   *   Fastify and Koa this is not `req.ip`: the framework's proxy setting no longer applies.
   *   `@joint-ops/hitlimit/web` throws a `ConfigError`, because it has no connection address.
   * - a number `n` of 1 or more: you run `n` proxies; the client is the `n`-th `X-Forwarded-For`
   *   entry from the right. Entries further left were sent by the client and are ignored.
   * - `true`: same as `1`.
   * - `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'`: the header that platform sets
   *   (`CF-Connecting-IP`, `X-Vercel-Forwarded-For`, `Fly-Client-IP`, right-most `X-Forwarded-For`).
   *
   * A missing, too short or malformed header falls back to the connection address,
   * or `'unknown'` where the runtime has none. Any other value throws a `ConfigError`
   * when the limiter is created.
   */
  trustProxy?: TrustProxy
  /**
   * How the default key groups IPv6 clients. Default `56`. Ignored when you pass `key`.
   *
   * One IPv6 customer usually controls a whole /56 or /64, so a limit counted per address
   * is dodged by changing address. The default key therefore counts an IPv6 client by its
   * network: `2001:db8:abcd:12ff::1` is counted under `'2001:db8:abcd:1200::/56'`, which is
   * also what `info.key` shows and what `get` / `reset` take as a string.
   *
   * - a whole number from 1 to 128: the prefix length (`64` for one network per /64).
   * - `false` or `128`: every IPv6 address on its own (the 1.x behaviour).
   *
   * IPv4 clients are not affected, including IPv4-mapped IPv6 (`::ffff:1.2.3.4`); the
   * loopback address `::1` is kept as it is. Any other value throws a `ConfigError` when
   * the limiter is created. For a custom `key`, the `ipv6Subnet(ip, prefix)` function
   * exported by the package does the same grouping.
   */
  ipv6Subnet?: number | false
  /**
   * How much one request counts. Default `1`.
   *
   * - A whole number ≥ 1: every request counts that much (`cost: 5` with `limit: 100` allows 20 requests).
   * - A function `(req) => number | Promise<number>`: decided per request. Fractions are rounded
   *   down; `0`, negative numbers, `NaN` and non-numbers count as `0` (the request is checked
   *   but never blocked and never counted).
   *
   * A request that costs more than what is left is blocked and counts nothing, so a cheaper
   * request can still get through. Needs a store with `supportsCost` (every built-in store).
   */
  cost?: number | CostFunction<TRequest>
  /**
   * Several limits on the same route, all of which must allow the request, for example
   * a burst limit plus a sustained one:
   * `limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m', name: 'minute' }]`.
   *
   * Use instead of `limit` / `window` / `tiers`. A request blocked by one rule counts
   * against none of them. The headers describe the rule with the least left, and
   * `info.policy` names it (the rule's `name`, or its window as written, e.g. `'1s'`; a window
   * given in milliseconds is named like `'1000ms'`).
   * Needs a store with `peek` and `supportsCost` (every built-in store).
   */
  limits?: LimitRule<TRequest>[]
  /**
   * How requests are counted. Default `'fixed-window'`.
   *
   * - `'fixed-window'`: `limit` requests per `window`; the count starts over when the window ends.
   * - `'sliding-window'`: `limit` requests in any `window`-long stretch (weighted estimate of the
   *   previous and current window), so a burst at a window boundary cannot double the limit.
   * - `'token-bucket'`: a bucket of `limit` tokens (or `burst`) that refills continuously,
   *   `limit` tokens per `window`. Allows short bursts while holding the average rate.
   * - `'leaky-bucket'`: a bucket with room for `limit` requests (or `burst`) that drains evenly,
   *   `limit` per `window`. On its own it decides exactly like `'token-bucket'`. With `queue`,
   *   requests that arrive together go on one per drain interval instead of all at once.
   */
  algorithm?: Algorithm
  /**
   * `algorithm: 'token-bucket'` and `'leaky-bucket'` only: the bucket size, i.e. how many requests may arrive at once.
   * Default: `limit`. The refill rate stays `limit` per `window`. Cannot be combined with
   * `tiers` or `limits` (each tier's or rule's `limit` is its bucket size).
   */
  burst?: number
  /**
   * Count only requests whose response is a failure (see `isFailure`). Default `false`.
   *
   * The classic use is a login route: `hitlimit({ limit: 5, window: '15m', skipSuccessfulRequests: true })`
   * allows five failed attempts, and successful logins never use up the limit.
   *
   * Every request is counted when it arrives (so concurrent requests are still limited)
   * and refunded when its response turns out to be a success. A response that never
   * finishes (the client disconnects first) is not refunded. Blocked (429) responses
   * from hitlimit are never refunded. `check()`-style APIs (`createHitLimit()`) never see the
   * response: call `limiter.refund(request, status)` yourself. Needs a store with
   * `supportsCost`, or with a token or leaky bucket only `hitBucket` (every built-in
   * store has both); other stores throw a `ConfigError` when the limiter is created.
   */
  skipSuccessfulRequests?: boolean
  /**
   * Count only requests whose response is a success (see `isFailure`). Default `false`.
   * Requests that fail (5xx from a broken dependency, 4xx from bad input) are refunded
   * when their response is sent, so they do not use up the client's limit.
   * Cannot be combined with `skipSuccessfulRequests` (nothing would ever count). The same
   * rules and store requirements as `skipSuccessfulRequests` apply.
   */
  skipFailedRequests?: boolean
  /**
   * Decides whether a response counts as a failure for `skipSuccessfulRequests` and
   * `skipFailedRequests`. Receives the response status code. Default: `status >= 400`.
   * Where the adapter sees an error thrown by the handler, it counts as the error's own
   * `status` / `statusCode` when it has one (100 to 599), else as status 500.
   */
  isFailure?: (status: number) => boolean
  /**
   * A store to count on while `store` is failing, so an outage of Redis (or any network
   * store) keeps rate limiting instead of handing every request to `onStoreError`.
   *
   * - `true` or `'memory'`: an in-process memory store (default `maxKeys`).
   * - a store: that store.
   * - unset / `false`: no fallback (default).
   *
   * When a call to `store` throws, rejects or times out, the request is counted on the
   * fallback instead. The primary store is then skipped for `fallbackRetry`, after which one
   * request tries it again; if that works, counting moves back to it. `onStoreError` is only
   * consulted when the fallback fails too. `logger.warn` is called once when switching to the
   * fallback, `logger.info` once on recovery. Decisions made on the fallback have
   * `info.fallback: true`.
   *
   * Counts on an in-process fallback are per process and start from zero, so during an
   * outage each process allows up to `limit`; bans recorded on `store` are not known to it.
   * Has no effect without `store` (the default memory store does not fail). The fallback
   * must be a different store from `store`, and must support what the other options need
   * (`cost`, `limits`, the algorithm), or a `ConfigError` is thrown when the limiter is created.
   */
  fallback?: boolean | 'memory' | HitLimitStore
  /**
   * With `fallback`: how long the failing store is left alone before one request tries it
   * again. Default `'1s'`. A string like `'5s'` or milliseconds. Setting it without
   * `fallback` throws a `ConfigError`.
   */
  fallbackRetry?: string | number
  /**
   * Wait instead of rejecting: a request that would be blocked waits in this process until
   * it fits, then continues, instead of getting a 429. Default: off.
   *
   * - `true`: wait up to `'5s'`, at most 100 waiting requests per key.
   * - `{ maxWait, maxQueue }`: your own limits (`maxWait`: a string like `'2s'` or ms;
   *   `maxQueue`: waiting requests per key).
   *
   * A request that is certain not to fit within `maxWait`, or that finds `maxQueue` requests
   * already waiting for its key, gets the normal 429 straight away. Any other blocked request
   * waits, and still gets the 429 if `maxWait` runs out before it fits (for example when
   * other processes sharing the store take the room first). Waiters for a key are served in
   * arrival order. A client that disconnects while waiting leaves the queue. Banned requests
   * are never queued, and neither is a request whose `cost` is above the limit. Works with
   * every algorithm; `'token-bucket'` and `'sliding-window'` give short, even waits. Waiting
   * requests hold their connection open, so keep `maxWait` and `maxQueue` small.
   *
   * Only available on adapters that handle the request (middleware, plugins, the NestJS
   * guard, `withHitLimit`, Bun's `hitlimit(options, handler)`). `check()`-style APIs
   * (`createHitLimit().check()` / `.limit()`) throw a `ConfigError` when created with it.
   * A waiting request is checked again and gives back what a blocked check counted, so the
   * store needs `supportsCost`, or with a token or leaky bucket only `hitBucket` (every
   * built-in store has both); other stores throw a `ConfigError` when the limiter is created.
   */
  queue?: boolean | QueueOptions
  /**
   * Requests that are never limited: not counted, no rate limit headers, as with `skip`.
   *
   * An array of IP addresses, CIDR ranges (`'10.0.0.0/8'`, `'2001:db8::/32'`) and other
   * strings, or a function `(req, key) => boolean | Promise<boolean>`. Addresses and ranges
   * match the client address (see `trustProxy`), even with a custom `key`; any other string
   * must equal the key (what `key` returns, before a `group` prefix). A wrong range throws a
   * `ConfigError` when the limiter is created. A request on both lists is blocked.
   */
  allowList?: ListOption<TRequest>
  /**
   * Requests that are always refused: answered at once with 403 (see `blockResponse`), without
   * counting and without a store call. Entries are written as in `allowList`.
   */
  blockList?: ListOption<TRequest>
  /** The answer for a request on `blockList`. Default: status 403 and `{ hitlimit: true, message: 'Forbidden' }`. */
  blockResponse?: BlockResponse
  /**
   * Remember blocked keys in this process: until the block ends, their requests get the 429
   * without a store call. Default: off. `true`, or `{ maxKeys }` (default 10,000 keys).
   *
   * With `ban`, only banned keys are remembered, because rejections before a ban count towards
   * it. `reset`, `penalty` and `reward` on this limiter forget the key; a reset made by another
   * process is only seen when the remembered block ends. Cannot be combined with `queue`,
   * `limits`, `skipSuccessfulRequests` or `skipFailedRequests` (a `ConfigError`).
   */
  blockCache?: boolean | BlockCacheOptions
  /**
   * Called once when a key becomes banned, with the key, how long the ban lasts and when it
   * ends, and the request (`undefined` when `consume(key)` caused it). Not awaited; an error in
   * it is logged with `logger.warn` and never affects the response. Needs `ban`.
   */
  onBan?: BanHook<TRequest>
}

/** See {@link HitLimitOptions.limit}. */
export type LimitFunction<TRequest = any> = (req: TRequest) => number | Promise<number>

/** See {@link HitLimitOptions.allowList}. */
export type ListOption<TRequest = any> = readonly string[] | ((req: TRequest, key: string) => boolean | Promise<boolean>)

/** See {@link HitLimitOptions.blockResponse}. */
export interface BlockResponse {
  /** The HTTP status, 400 to 599. Default `403`. */
  status?: number
  /** The JSON body, or a function that builds it. */
  body?: ResponseConfig | ResponseFormatter
}

/** See {@link HitLimitOptions.queue}. */
export interface QueueOptions {
  /** Longest a request may wait. Default `'5s'`. */
  maxWait?: string | number
  /** Most requests waiting at once for one key. Default `100`. */
  maxQueue?: number
}

/** See {@link HitLimitOptions.algorithm}. */
export type Algorithm = 'fixed-window' | 'sliding-window' | 'token-bucket' | 'leaky-bucket'

/** See {@link HitLimitOptions.cost}. */
export type CostFunction<TRequest = any> = (req: TRequest) => number | Promise<number>

/** One rule of {@link HitLimitOptions.limits}. */
export interface LimitRule<TRequest = any> {
  limit: number | LimitFunction<TRequest>
  window: string | number
  /** Names the rule in `info.policy` and the `'draft-8'` headers. Default: the window as written (`'1s'`). */
  name?: string
}

/** A {@link LimitRule} with its window in milliseconds and its name filled in. */
export interface ResolvedLimitRule {
  limit: number
  /** The rule's `limit` when it is a function (`limit` is then filled in per request). */
  limitFn?: LimitFunction
  windowMs: number
  name: string
}

/** See {@link HitLimitOptions.trustProxy}. */
export type TrustProxy = boolean | number | 'cloudflare' | 'vercel' | 'fly' | 'aws'

export interface TierConfig<TRequest = any> {
  limit: number | LimitFunction<TRequest>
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
  /** What this request cost, when the `cost` option is set */
  cost?: number
  /** With `limits`: the name of the rule these numbers describe (the one with the least left, or the one that blocked) */
  policy?: string
  /** With the `fallback` option: `true` when this was decided while counting on the fallback store */
  fallback?: true
}

export interface HitLimitResult {
  allowed: boolean
  /** The HTTP status for a denied request: 429, or the `blockResponse` status (403) for one on `blockList`. Not set when allowed, or when the store failed and `onStoreError` denied. */
  status?: number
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
   * hitlimit throws a `ConfigError` at start-up when `algorithm` is `'token-bucket'` or `'leaky-bucket'`
   * and the store has no `hitBucket`.
   */
  hitBucket?(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> | BucketResult
  /**
   * Sliding window, natively: count `cost` against `key` with the weighted two-window
   * counter in one atomic step. Optional: without it, `algorithm: 'sliding-window'` is
   * built from `hit` and `peek` (which then need `supportsCost`).
   *
   * The window index is `w = floor(now / windowMs)`. The store keeps, per key, the count
   * of window `w` (`current`) and of window `w - 1` (`previous`); when time moves on, the
   * current count becomes the previous one (or both drop to 0 after a gap of two windows
   * or more, or when `windowMs` changes). The estimate is
   * `floor(previous * (1 - elapsedMs / windowMs) + (current + cost))`, where `elapsedMs = now - w * windowMs`.
   *
   * - `cost > 0`: allowed when the estimate is `<= limit`; then `cost` is added to the
   *   current window. A denied request counts nothing.
   * - `cost === 0` reads: `allowed` says whether the estimate is `<= limit`. Never creates or changes anything.
   * - `cost < 0` (a refund) subtracts `-cost`, never below 0, from window `window` (default:
   *   the current one): the current count when that is still the current window, the previous
   *   count when time has moved one window on since, and nothing otherwise. Always allowed.
   *
   * Returns the counts after the call, the window index and `elapsedMs`, so the caller can
   * compute the estimate and the time to wait itself. Network stores may use the server's
   * clock: `elapsedMs` is then measured on that clock, which keeps the answer correct when the
   * app's clock differs. Sliding state is kept apart from the fixed-window counters, and
   * `reset(key)` clears it.
   */
  hitSliding?(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> | SlidingResult
  reset(key: string): Promise<void> | void
  shutdown?(): Promise<void> | void
  /** Check if a key is currently banned. Returns false if ban is not supported. */
  isBanned?(key: string): Promise<boolean> | boolean
  /**
   * When the ban on `key` ends (ms since the epoch, on this process's clock), or `null`
   * when the key is not banned. Optional: with it, a request that arrives while the key is
   * banned reports the time actually left as `Retry-After` (and `limiter.get()` reports the
   * exact `banExpiresAt`); without it, hitlimit falls back to `isBanned()` and reports the
   * full ban duration. Used instead of `isBanned()`, never in addition, so it should cost
   * no more than `isBanned()` (one read).
   */
  banExpiresAt?(key: string): Promise<number | null> | number | null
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

/** Result of `HitLimitStore.hitSliding`. */
export interface SlidingResult {
  /** True when the request fit and its cost was counted (for `cost <= 0`: see `hitSliding`). */
  allowed: boolean
  /** The current window's count after the call (a denied request added nothing). */
  current: number
  /** The previous window's count. */
  previous: number
  /** Index of the current window, `floor(now / windowMs)`: the window a counted request went into. Pass it back to refund that request. */
  window: number
  /** Time since the current window started, in ms (`now - window * windowMs`). */
  elapsedMs: number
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
   *   (the policy is named after the tier with `tiers`, or after the rule with `limits`).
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
  /** Set when the default key is in use and groups IPv6 addresses: the prefix length. `get` and `reset` group an address string the same way. */
  ipv6Prefix?: number
  tiers?: Record<string, TierConfig>
  tier?: TierResolver<TRequest>
  response: ResponseConfig | ResponseFormatter
  headers: Required<HeadersConfig>
  store: HitLimitStore
  onStoreError: StoreErrorHandler<TRequest>
  skip?: SkipFunction<TRequest>
  logger?: HitLimitLogger
  /** With `backoff`: also how many steps lead up to `maxDurationMs`. */
  ban: { threshold: number; durationMs: number; backoff?: number; maxDurationMs?: number; levels?: number } | null
  onBan?: BanHook<TRequest> | null
  group: string | GroupIdResolver<TRequest> | null
  /** Request cost: a whole number ≥ 1 or a function. Missing means `1`. */
  cost?: number | CostFunction<TRequest>
  /** Missing means `'fixed-window'`. */
  algorithm?: Algorithm
  /** The `limits` rules, or null/missing when `limit` and `window` (or `tiers`) are used. */
  limits?: ResolvedLimitRule[] | null
  /**
   * From `skipSuccessfulRequests` / `skipFailedRequests` / `isFailure`: returns true when a
   * response with this status should give back what its request counted. Missing or null
   * when neither option is set.
   */
  refundWhen?: ((status: number) => boolean) | null
  /** `algorithm: 'leaky-bucket'`, which counts as `'token-bucket'` and spaces queued requests evenly */
  leaky?: boolean
  /** From `queue`: how long a request may wait and how many may wait per key. Missing or null: no queue. */
  queue?: { maxWaitMs: number; maxQueue: number } | null
  /** With `fallback`: the store wrapper's state (`store` is then that wrapper). Missing or null: no fallback. */
  fallback?: { readonly usingFallback: boolean } | null
  /** Put before the key (and after the group prefix): NestJS per-route counters. */
  keyPrefix?: string
  /** Set when `limit` is a function (`limit` is then `Infinity`), with `burst` when it is used. */
  limitFn?: { fn: LimitFunction<TRequest>; burst?: number } | null
  /** From `blockCache`. Missing or null: off. */
  blockCache?: {
    find(key: string, limit: number, windowMs: number, cost: number): { until: number; resetAt: number; limit: number; windowMs: number; banned: boolean } | undefined
    ask(key: string): (entry?: { until: number; resetAt: number; limit: number; windowMs: number; banned: boolean }) => void
    delete(key: string): void
  } | null
  /** From `allowList` / `blockList`. Missing or null: no lists. */
  lists?: {
    match(req: TRequest, key: string): 'allow' | 'block' | null | Promise<'allow' | 'block' | null>
    matchKey(key: string): 'allow' | 'block' | null
    status: number
    body: ResponseConfig | ResponseFormatter
  } | null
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
