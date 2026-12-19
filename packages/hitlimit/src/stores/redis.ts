import type { BucketResult, HitLimitStore, HitWithBanResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import Redis from 'ioredis'
import type { RedisOptions } from 'ioredis'

export interface RedisStoreOptions {
  /** Connection URL. Default: 'redis://localhost:6379'. Ignored when `client` is given. */
  url?: string
  /** Key prefix for all rate limit keys. Default: 'hitlimit:' */
  keyPrefix?: string
  /**
   * Extra ioredis options for the connection the store creates (TLS, timeouts,
   * retry strategy, ...). Ignored when `client` is given.
   */
  redisOptions?: RedisOptions
  /**
   * How long, in ms, a Redis command or connection attempt may take before it fails.
   * A failed command goes to `onStoreError` (default: allow the request), so a Redis
   * outage delays requests by at most about this long instead of hanging them.
   * Sets ioredis `commandTimeout` and `connectTimeout` on the connection the store
   * creates, unless `redisOptions` sets them. Ignored when `client` is given.
   * Default: 2000. `0` disables (ioredis defaults: no command timeout, 10 s connect).
   */
  timeout?: number
  /**
   * An existing ioredis client to use instead of creating one. The store does
   * not close a client it did not create: `shutdown()` leaves it connected.
   */
  client?: Redis
}

// Lua script: atomic hit (no ban) — INCR + PEXPIRE + PTTL in 1 call
export const HIT_SCRIPT = `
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
export const HIT_COST_SCRIPT = `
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
export const PEEK_SCRIPT = `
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
export const BUCKET_SCRIPT = `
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

// Lua script: atomic hit + ban check + violation tracking in 1 call
export const HIT_WITH_BAN_SCRIPT = `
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

export class RedisStore implements HitLimitStore {
  readonly supportsCost = true
  private redis: Redis
  private ownsClient: boolean
  private prefix: string
  private banPrefix: string
  private violationPrefix: string
  private bucketPrefix: string

  constructor(options: RedisStoreOptions = {}) {
    if (options.client) {
      this.redis = options.client
      this.ownsClient = false
    } else {
      // ioredis auto-pipelining is deliberately left off: measured against a local
      // Redis it was slower at every concurrency level (1, 16, 64 and 256 in flight).
      // Callers who want it can pass redisOptions: { enableAutoPipelining: true }.
      // The timeout also covers commands queued while ioredis is (re)connecting: ioredis
      // starts a command's timer before putting it in the offline queue.
      const timeout = options.timeout ?? 2000
      if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
        throw new ConfigError('redisStore: timeout must be a non-negative finite number of milliseconds (0 disables)')
      }
      const redisOptions: RedisOptions | undefined = timeout > 0
        ? { commandTimeout: timeout, connectTimeout: timeout, ...options.redisOptions }
        : options.redisOptions
      this.redis = redisOptions
        ? new Redis(options.url ?? 'redis://localhost:6379', redisOptions)
        : new Redis(options.url ?? 'redis://localhost:6379')
      this.ownsClient = true
    }
    this.prefix = options.keyPrefix ?? 'hitlimit:'
    this.banPrefix = (options.keyPrefix ?? 'hitlimit:') + 'ban:'
    this.violationPrefix = (options.keyPrefix ?? 'hitlimit:') + 'violations:'
    this.bucketPrefix = (options.keyPrefix ?? 'hitlimit:') + 'bucket:'

    // Register Lua scripts as custom commands — ioredis handles SHA caching + NOSCRIPT recovery
    this.redis.defineCommand('hitlimitHit', {
      numberOfKeys: 1,
      lua: HIT_SCRIPT
    })
    this.redis.defineCommand('hitlimitHitCost', {
      numberOfKeys: 1,
      lua: HIT_COST_SCRIPT
    })
    this.redis.defineCommand('hitlimitPeek', {
      numberOfKeys: 1,
      lua: PEEK_SCRIPT
    })
    this.redis.defineCommand('hitlimitBucket', {
      numberOfKeys: 1,
      lua: BUCKET_SCRIPT
    })
    this.redis.defineCommand('hitlimitHitWithBan', {
      numberOfKeys: 3,
      lua: HIT_WITH_BAN_SCRIPT
    })
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    const redisKey = this.prefix + key
    // The default cost keeps the original script and arguments.
    const result = cost === undefined || cost === 1
      ? await (this.redis as any).hitlimitHit(redisKey, windowMs)
      : await (this.redis as any).hitlimitHitCost(redisKey, windowMs, cost)

    const count = result[0] as number
    const ttl = result[1] as number
    return { count, resetAt: Date.now() + ttl }
  }

  async peek(key: string): Promise<StoreResult | null> {
    const result = await (this.redis as any).hitlimitPeek(this.prefix + key)
    if (result === null) return null
    return { count: result[0] as number, resetAt: Date.now() + (result[1] as number) }
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    const result = await (this.redis as any).hitlimitBucket(this.bucketPrefix + key, capacity, refillPerMs, cost)
    const tokens = Number(result[1])
    if (result[0] === 1) return { allowed: true, tokens, retryAfterMs: 0 }
    // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { allowed: false, tokens, retryAfterMs }
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    const hitKey = this.prefix + key
    const banKey = this.banPrefix + key
    const violationKey = this.violationPrefix + key

    const result = await (this.redis as any).hitlimitHitWithBan(
      hitKey, banKey, violationKey,
      windowMs, limit, banThreshold, banDurationMs
    )

    const count = result[0] as number
    const ttl = result[1] as number
    const banned = result[2] === 1
    const violations = result[3] as number

    if (count === -1) {
      return { count: 0, resetAt: Date.now() + ttl, banned: true, violations: 0, banExpiresAt: Date.now() + ttl }
    }

    return {
      count,
      resetAt: Date.now() + ttl,
      banned,
      violations,
      banExpiresAt: banned ? Date.now() + banDurationMs : 0
    }
  }

  async isBanned(key: string): Promise<boolean> {
    const result = await this.redis.exists(this.banPrefix + key)
    return result === 1
  }

  async ban(key: string, durationMs: number): Promise<void> {
    await this.redis.set(this.banPrefix + key, '1', 'PX', durationMs)
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    const redisKey = this.violationPrefix + key
    const count = await this.redis.incr(redisKey)
    if (count === 1) {
      await this.redis.pexpire(redisKey, windowMs)
    }
    return count
  }

  async reset(key: string): Promise<void> {
    await this.redis.del(
      this.prefix + key,
      this.banPrefix + key,
      this.violationPrefix + key,
      this.bucketPrefix + key
    )
  }

  async shutdown(): Promise<void> {
    if (!this.ownsClient) return
    try {
      await this.redis.quit()
    } catch {
      // Redis unreachable (QUIT timed out): close the socket instead of failing shutdown
      this.redis.disconnect()
    }
  }
}

export function redisStore(options?: RedisStoreOptions): HitLimitStore {
  return new RedisStore(options)
}
