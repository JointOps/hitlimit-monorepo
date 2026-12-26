import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

// Upstash Redis over its REST API: `fetch` only, no dependencies and no Node built-ins,
// so it runs in Cloudflare Workers, Deno, Vercel Edge, Bun and Node 18+.

export interface UpstashStoreOptions {
  /**
   * The REST URL from the Upstash console (`https://...upstash.io`).
   * Default: the `UPSTASH_REDIS_REST_URL` environment variable, where the runtime has `process.env`.
   */
  url?: string
  /**
   * The REST token from the Upstash console (not the Redis password).
   * Default: the `UPSTASH_REDIS_REST_TOKEN` environment variable, where the runtime has `process.env`.
   */
  token?: string
  /** Key prefix for all rate limit keys. Default: 'hitlimit:'. Must not contain `{` or `}`. */
  keyPrefix?: string
  /**
   * How long, in ms, one REST call may take before it fails. A failed call goes to
   * `onStoreError` (default: allow the request). Default: 2000. `0` disables.
   */
  timeout?: number
}

// The Lua scripts are the Redis store's, byte for byte (a test checks it). They are
// copied rather than imported so this module does not pull ioredis into edge bundles.

// Lua script: atomic hit (no ban) — INCR + PEXPIRE + PTTL in 1 call
const HIT_SCRIPT = `
local key = KEYS[1]
local windowMs = tonumber(ARGV[1])
local count = redis.call('INCR', key)
local ttl = redis.call('PTTL', key)
if ttl < 0 then
  redis.call('PEXPIRE', key, windowMs)
  ttl = windowMs
end
return {count, ttl}
`

// Lua script: hit with a cost other than 1 (HIT_SCRIPT stays the default-cost path).
// cost > 0 adds it, starting a window on an unknown key. cost 0 reads and cost < 0
// refunds a live window (never below 0, TTL kept); neither creates a key.
const HIT_COST_SCRIPT = `
local key = KEYS[1]
local windowMs = tonumber(ARGV[1])
local cost = tonumber(ARGV[2])
if cost > 0 then
  local count = redis.call('INCRBY', key, cost)
  local ttl = redis.call('PTTL', key)
  if ttl < 0 then
    redis.call('PEXPIRE', key, windowMs)
    ttl = windowMs
  end
  return {count, ttl}
end
local ttl = redis.call('PTTL', key)
if ttl < 0 then
  return {0, windowMs}
end
local count
if cost == 0 then
  count = tonumber(redis.call('GET', key))
else
  count = redis.call('INCRBY', key, cost)
  if count < 0 then
    redis.call('INCRBY', key, -count)
    count = 0
  end
end
return {count, ttl}
`

// Lua script: read a live window without changing it. nil when there is none.
const PEEK_SCRIPT = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  return nil
end
return {tonumber(redis.call('GET', KEYS[1])), ttl}
`

// Lua script: token bucket, in one call. The bucket is a hash { tokens, ts } (ts in ms
// from the server's TIME, so every app server shares one clock). A missing key is a full
// bucket, so the key is given a TTL of the time to refill fully and deleted when full.
// Numbers go back as strings: Redis would truncate a Lua number to an integer.
// Returns {allowed (1/0), tokens}.
const BUCKET_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + tonumber(time[2]) / 1000
local tokens = capacity
local state = redis.call('HMGET', key, 'tokens', 'ts')
if state[1] then
  tokens = tonumber(state[1]) + math.max(0, now - tonumber(state[2])) * rate
  if tokens > capacity then tokens = capacity end
end
if tokens < cost then
  return {0, string.format('%.17g', tokens)}
end
if cost == 0 then
  return {1, string.format('%.17g', tokens)}
end
tokens = tokens - cost
if tokens >= capacity then
  redis.call('DEL', key)
  return {1, string.format('%.17g', capacity)}
end
redis.call('HSET', key, 'tokens', string.format('%.17g', tokens), 'ts', string.format('%.3f', now))
redis.call('PEXPIRE', key, math.ceil((capacity - tokens) / rate))
return {1, string.format('%.17g', tokens)}
`

// Lua script: sliding window (weighted two-window counter), in one call. The state is a
// hash { w, ms, c, p }: the current window's index and length, its count and the previous
// window's count. The window index comes from the server's TIME, so every app server
// agrees on where a window starts; elapsed time goes back to the app, which works out
// Retry-After on its own clock. Expires once both windows are over.
// Returns {allowed (1/0), current, previous, window, elapsed}.
const SLIDING_SCRIPT = `
local key = KEYS[1]
local windowMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local w = math.floor(now / windowMs)
local elapsed = now - w * windowMs
local state = redis.call('HMGET', key, 'w', 'ms', 'c', 'p')
local sw = tonumber(state[1])
local known = sw ~= nil and tonumber(state[2]) == windowMs
local current = 0
local previous = 0
if known then
  if sw == w then
    current = tonumber(state[3])
    previous = tonumber(state[4])
  elseif sw == w - 1 then
    previous = tonumber(state[3])
  end
end
if cost < 0 then
  if known then
    local target = tonumber(ARGV[4]) or w
    local c = tonumber(state[3])
    local p = tonumber(state[4])
    if target == sw then
      c = math.max(0, c + cost)
      redis.call('HSET', key, 'c', c)
    elseif target == sw - 1 then
      p = math.max(0, p + cost)
      redis.call('HSET', key, 'p', p)
    end
    if sw == w then
      current = c
      previous = p
    elseif sw == w - 1 then
      previous = c
    end
  end
  return {1, current, previous, w, elapsed}
end
if math.floor(previous * (1 - elapsed / windowMs) + (current + cost)) > limit then
  return {0, current, previous, w, elapsed}
end
if cost > 0 then
  current = current + cost
  redis.call('HSET', key, 'w', string.format('%.0f', w), 'ms', windowMs, 'c', current, 'p', previous)
  redis.call('PEXPIRE', key, (w + 2) * windowMs - now)
end
return {1, current, previous, w, elapsed}
`

// Lua script: atomic hit + ban check + violation tracking in 1 call
const HIT_WITH_BAN_SCRIPT = `
local hitKey = KEYS[1]
local banKey = KEYS[2]
local violationKey = KEYS[3]
local windowMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local banThreshold = tonumber(ARGV[3])
local banDurationMs = tonumber(ARGV[4])

-- Check ban first
local banTTL = redis.call('PTTL', banKey)
if banTTL > 0 then
  return {-1, banTTL, 1, 0}
end

-- Hit counter
local count = redis.call('INCR', hitKey)
local ttl = redis.call('PTTL', hitKey)
if ttl < 0 then
  redis.call('PEXPIRE', hitKey, windowMs)
  ttl = windowMs
end

-- Track violations if over limit
local banned = 0
local violations = 0
if count > limit then
  violations = redis.call('INCR', violationKey)
  local vTTL = redis.call('PTTL', violationKey)
  if vTTL < 0 then
    redis.call('PEXPIRE', violationKey, banDurationMs)
  end
  if violations >= banThreshold then
    redis.call('SET', banKey, '1', 'PX', banDurationMs)
    banned = 1
  end
end
return {count, ttl, banned, violations}
`

interface Script { lua: string; sha: string }

// Key layout: the Redis store's (a test checks it), so both stores can share a database.
// Every key for one rate-limit key carries the same hash tag:
//   <prefix>{<key>}:hits   <prefix>{<key>}:ban   <prefix>{<key>}:violations   <prefix>{<key>}:bucket
//   <prefix>{<key>}:sliding
// and a key that is empty or contains a brace is stored as <prefix>{<tag>}~<key>:hits.
const BRACES = /[{}]/g

/** The name shared by every key for one rate-limit key (same as the Redis store's). */
export function upstashKeyBase(prefix: string, key: string): string {
  return key.length !== 0 && key.indexOf('{') === -1 && key.indexOf('}') === -1
    ? prefix + '{' + key + '}'
    : prefix + '{' + (key.replace(BRACES, '') || '_') + '}~' + key
}

// SHA-1 of each script (what EVALSHA takes), precomputed so no crypto API is needed at runtime.
export const UPSTASH_SCRIPTS = {
  hit: { lua: HIT_SCRIPT, sha: '7bd71a007b0c45143999fda4a1d96e2bd32f6924' },
  hitCost: { lua: HIT_COST_SCRIPT, sha: 'a40e7dfc7b0c3420b0abb58814d2b5acf31ae27d' },
  peek: { lua: PEEK_SCRIPT, sha: 'ef3980019f6bc569a0cc311f701c13bceef02a43' },
  bucket: { lua: BUCKET_SCRIPT, sha: '24ac567dc150a874f151d3e394878438deef0508' },
  sliding: { lua: SLIDING_SCRIPT, sha: '4e5896cdbcfe1a1d748b7af4351fbd4bb8dff2b9' },
  hitWithBan: { lua: HIT_WITH_BAN_SCRIPT, sha: 'b680d33a96ff1488e7b85744373e78ea90873456' }
} satisfies Record<string, Script>

type Arg = string | number
interface Reply { result?: unknown; error?: string }
interface Queued { args: Arg[]; resolve: (reply: Reply) => void; reject: (error: unknown) => void }

// The most commands one HTTP request carries. The server works through a pipeline one
// command at a time and answers when all are done, while separate requests run side by
// side: measured with 16 and 64 calls in flight on Node and Bun, a few small requests are
// faster than one large one and than one request per command.
const MAX_BATCH = 4

function env(name: string): string | undefined {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name]
  return value === '' ? undefined : value
}

export class UpstashStore implements HitLimitStore {
  readonly supportsCost = true
  private endpoint: string
  private origin: string
  private headers: Record<string, string>
  private timeout: number
  private prefix: string
  private queue: Queued[] = []

  constructor(options: UpstashStoreOptions = {}) {
    const url = options.url ?? env('UPSTASH_REDIS_REST_URL')
    const token = options.token ?? env('UPSTASH_REDIS_REST_TOKEN')
    if (!url) {
      throw new ConfigError('upstashStore: url is missing. Pass the REST URL from the Upstash console (upstashStore({ url, token })) or set UPSTASH_REDIS_REST_URL.')
    }
    if (!token) {
      throw new ConfigError('upstashStore: token is missing. Pass the REST token from the Upstash console (upstashStore({ url, token })) or set UPSTASH_REDIS_REST_TOKEN.')
    }
    if (/^rediss?:\/\//i.test(url)) {
      throw new ConfigError('upstashStore: url is a Redis connection string. Use the REST URL (https://...upstash.io) from the Upstash console, or use redisStore() for redis:// URLs.')
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ConfigError(`upstashStore: url "${url}" is not a valid URL. Use the REST URL from the Upstash console, e.g. https://your-db.upstash.io`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ConfigError(`upstashStore: url must start with https:// (got "${parsed.protocol}"). Use the REST URL from the Upstash console.`)
    }
    const timeout = options.timeout ?? 2000
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
      throw new ConfigError('upstashStore: timeout must be a non-negative finite number of milliseconds (0 disables)')
    }

    this.endpoint = url.replace(/\/+$/, '')
    this.origin = parsed.origin
    this.headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    this.timeout = timeout
    const prefix = options.keyPrefix ?? 'hitlimit:'
    if (typeof prefix !== 'string' || prefix.includes('{') || prefix.includes('}')) {
      throw new ConfigError('upstashStore: keyPrefix must be a string without { or } (the store adds its own hash tag)')
    }
    this.prefix = prefix
  }

  /**
   * Queue one command. Commands issued in the same turn leave together as one HTTP request.
   * The wait is a microtask, never a timer: it adds no delay, and on Cloudflare Workers a
   * batch can only hold commands of the request that is running, which may not share I/O
   * with another one.
   */
  private send(args: Arg[]): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.queue.push({ args, resolve, reject }) === 1) queueMicrotask(() => this.flush())
    })
  }

  private flush(): void {
    const queue = this.queue
    this.queue = []
    for (let i = 0; i < queue.length; i += MAX_BATCH) void this.sendBatch(queue.slice(i, i + MAX_BATCH))
  }

  /** One command is a plain request; more are a pipeline, answered with one reply each, in order. */
  private async sendBatch(batch: Queued[]): Promise<void> {
    try {
      if (batch.length === 1) {
        batch[0].resolve(await this.post(this.endpoint, batch[0].args) as Reply)
        return
      }
      const replies = await this.post(this.endpoint + '/pipeline', batch.map(queued => queued.args))
      if (Array.isArray(replies) && replies.length === batch.length) {
        for (let i = 0; i < batch.length; i++) batch[i].resolve(replies[i])
        return
      }
      const error = (replies as Reply | null)?.error
      throw new Error(`upstashStore: ${error ?? `${this.origin} answered ${batch.length} commands with something other than ${batch.length} replies. Check that the url option is the Upstash REST URL.`}`)
    } catch (error) {
      for (const queued of batch) queued.reject(error)
    }
  }

  /** POST a body and return the parsed JSON answer. */
  private async post(url: string, body: unknown): Promise<unknown> {
    const controller = this.timeout > 0 ? new AbortController() : undefined
    const timer = controller ? setTimeout(() => controller.abort(), this.timeout) : undefined
    try {
      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: this.headers,
          body: JSON.stringify(body),
          signal: controller?.signal
        })
      } catch (error) {
        if (controller?.signal.aborted) {
          throw new Error(`upstashStore: no response from ${this.origin} within ${this.timeout} ms. Check that the Upstash database is reachable, or raise the timeout option.`)
        }
        const reason = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error)
        throw new Error(`upstashStore: could not reach ${this.origin} (${reason}). Check the url option (UPSTASH_REDIS_REST_URL).`)
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(`upstashStore: ${this.origin} rejected the token (HTTP ${response.status}). Use the REST token from the Upstash console (UPSTASH_REDIS_REST_TOKEN), not the Redis password or the read-only token.`)
      }
      let json: unknown
      try {
        json = await response.json()
      } catch {
        if (controller?.signal.aborted) {
          throw new Error(`upstashStore: no response from ${this.origin} within ${this.timeout} ms. Check that the Upstash database is reachable, or raise the timeout option.`)
        }
        throw new Error(`upstashStore: ${this.origin} answered HTTP ${response.status} without a JSON body. Check that the url option is the Upstash REST URL.`)
      }
      if (!response.ok && !(json && typeof json === 'object' && 'error' in json)) {
        throw new Error(`upstashStore: ${this.origin} answered HTTP ${response.status}. Check that the url option is the Upstash REST URL.`)
      }
      return json
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async command<T>(args: Arg[]): Promise<T> {
    const json = await this.send(args)
    if (json.error !== undefined) throw new Error(`upstashStore: ${json.error}`)
    return json.result as T
  }

  /** EVALSHA, and EVAL when the server does not have the script cached yet (NOSCRIPT). */
  private async script<T>(script: Script, keys: string[], args: Arg[]): Promise<T> {
    const json = await this.send(['EVALSHA', script.sha, keys.length, ...keys, ...args])
    if (json.error === undefined) return json.result as T
    if (!json.error.includes('NOSCRIPT')) throw new Error(`upstashStore: ${json.error}`)
    return this.command<T>(['EVAL', script.lua, keys.length, ...keys, ...args])
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    const redisKey = upstashKeyBase(this.prefix, key) + ':hits'
    // The default cost keeps the original script and arguments.
    const result = cost === undefined || cost === 1
      ? await this.script<[number, number]>(UPSTASH_SCRIPTS.hit, [redisKey], [windowMs])
      : await this.script<[number, number]>(UPSTASH_SCRIPTS.hitCost, [redisKey], [windowMs, cost])
    return { count: result[0], resetAt: Date.now() + result[1] }
  }

  async peek(key: string): Promise<StoreResult | null> {
    const result = await this.script<[number, number] | null>(UPSTASH_SCRIPTS.peek, [upstashKeyBase(this.prefix, key) + ':hits'], [])
    if (result === null) return null
    return { count: result[0], resetAt: Date.now() + result[1] }
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    const result = await this.script<[number, string]>(UPSTASH_SCRIPTS.bucket, [upstashKeyBase(this.prefix, key) + ':bucket'], [capacity, refillPerMs, cost])
    const tokens = Number(result[1])
    if (result[0] === 1) return { allowed: true, tokens, retryAfterMs: 0 }
    // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { allowed: false, tokens, retryAfterMs }
  }

  async hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    const r = await this.script<[number, number, number, number, number]>(
      UPSTASH_SCRIPTS.sliding, [upstashKeyBase(this.prefix, key) + ':sliding'], [windowMs, limit, cost, window ?? '']
    )
    return { allowed: r[0] === 1, current: r[1], previous: r[2], window: r[3], elapsedMs: r[4] }
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    const base = upstashKeyBase(this.prefix, key)
    const result = await this.script<[number, number, number, number]>(
      UPSTASH_SCRIPTS.hitWithBan,
      [base + ':hits', base + ':ban', base + ':violations'],
      [windowMs, limit, banThreshold, banDurationMs]
    )
    const [count, ttl, banned, violations] = result
    const now = Date.now()
    if (count === -1) {
      return { count: 0, resetAt: now + ttl, banned: true, violations: 0, banExpiresAt: now + ttl }
    }
    return {
      count,
      resetAt: now + ttl,
      banned: banned === 1,
      violations,
      banExpiresAt: banned === 1 ? now + banDurationMs : 0
    }
  }

  async isBanned(key: string): Promise<boolean> {
    return (await this.command<number>(['EXISTS', upstashKeyBase(this.prefix, key) + ':ban'])) === 1
  }

  async banExpiresAt(key: string): Promise<number | null> {
    const ttl = await this.command<number>(['PTTL', upstashKeyBase(this.prefix, key) + ':ban'])
    return ttl > 0 ? Date.now() + ttl : null
  }

  async ban(key: string, durationMs: number): Promise<void> {
    await this.command(['SET', upstashKeyBase(this.prefix, key) + ':ban', '1', 'PX', durationMs])
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    // One script, the hit one (INCR, then PEXPIRE while the key has no expiry): the count
    // and its expiry are set together, so a failed second round trip can never leave a
    // counter that never expires.
    const result = await this.script<[number, number]>(UPSTASH_SCRIPTS.hit, [upstashKeyBase(this.prefix, key) + ':violations'], [windowMs])
    return result[0]
  }

  async reset(key: string): Promise<void> {
    const base = upstashKeyBase(this.prefix, key)
    await this.command(['DEL', base + ':hits', base + ':ban', base + ':violations', base + ':bucket', base + ':sliding'])
  }

  shutdown(): void {
    // Nothing to close: every call is a self-contained HTTP request.
  }
}

/**
 * Rate limit store for Upstash Redis over its REST API. Works where only `fetch` is
 * available: Cloudflare Workers, Deno, Vercel Edge, Bun and Node 18+.
 *
 * @example
 * ```ts
 * import { upstashStore } from '@joint-ops/hitlimit/stores/upstash'
 *
 * const store = upstashStore({
 *   url: process.env.UPSTASH_REDIS_REST_URL,
 *   token: process.env.UPSTASH_REDIS_REST_TOKEN
 * })
 * ```
 */
export function upstashStore(options?: UpstashStoreOptions): HitLimitStore {
  return new UpstashStore(options)
}
