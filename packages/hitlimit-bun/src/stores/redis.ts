import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { createHash } from 'node:crypto'
import Redis, { Cluster, Command } from 'ioredis'
import type { ClusterNode, ClusterOptions, RedisOptions } from 'ioredis'

export interface RedisStoreOptions {
  /** Connection URL. Default: 'redis://localhost:6379'. Ignored when `client` is given. */
  url?: string
  /** Key prefix for all rate limit keys. Default: 'hitlimit:'. Must not contain `{` or `}`. */
  keyPrefix?: string
  /**
   * Extra ioredis options for the connection the store creates (TLS, timeouts,
   * retry strategy, ...). With `cluster`, they apply to every node connection.
   * Ignored when `client` is given.
   */
  redisOptions?: RedisOptions
  /**
   * How long, in ms, a Redis command or connection attempt may take before it fails.
   * A failed command goes to `onStoreError` (default: allow the request), so a Redis
   * outage delays requests by at most about this long instead of hanging them.
   * Applies to the connection the store creates: it sets ioredis `connectTimeout`, and
   * commands are timed by the store (one shared timer, checked every `timeout / 4` ms and
   * at most every 250 ms, so a command fails up to that much later than `timeout`).
   * `redisOptions.commandTimeout` and `redisOptions.connectTimeout` take precedence.
   * With `cluster`, it sets ioredis `commandTimeout` on every node connection and also
   * bounds how long a command waits for the cluster to be ready (instead of queueing it
   * without limit). Ignored when `client` is given.
   * Default: 2000. `0` disables (ioredis defaults: no command timeout, 10 s connect).
   */
  timeout?: number
  /**
   * An existing ioredis client to use instead of creating one: a `Redis` or a `Cluster`.
   * The store does not close a client it did not create: `shutdown()` leaves it connected.
   */
  client?: Redis | Cluster
  /**
   * Connect to a Redis Cluster: the seed nodes (any reachable subset of the cluster) and
   * optional ioredis `ClusterOptions` (e.g. `natMap` when the nodes announce addresses
   * your app cannot reach). Use instead of `url`.
   */
  cluster?: { nodes: ClusterNode[]; options?: ClusterOptions }
}

// Key layout. Every Redis key for one rate-limit key carries the same hash tag, so on a
// Redis Cluster they live in one slot and the scripts that touch several of them are legal:
//   <prefix>{<key>}:hits   <prefix>{<key>}:ban   <prefix>{<key>}:violations   <prefix>{<key>}:bucket
//   <prefix>{<key>}:sliding
// A key that is empty or contains a brace would give an empty or different tag, so it gets
// a brace-free tag and is kept whole after a '~' marker: <prefix>{<tag>}~<key>:hits. A plain
// key is always followed by '}:', so the two forms never produce the same name.
const BRACES = /[{}]/g

/**
 * The name shared by every Redis key for one rate-limit key; the store appends
 * `:hits`, `:ban`, `:violations`, `:bucket` or `:sliding`.
 */
export function redisKeyBase(prefix: string, key: string): string {
  return key.length !== 0 && key.indexOf('{') === -1 && key.indexOf('}') === -1
    ? prefix + '{' + key + '}'
    : prefix + '{' + (key.replace(BRACES, '') || '_') + '}~' + key
}

function checkPrefix(store: string, prefix: string): string {
  if (typeof prefix !== 'string' || prefix.includes('{') || prefix.includes('}')) {
    throw new ConfigError(`${store}: keyPrefix must be a string without { or } (the store adds its own hash tag for Redis Cluster)`)
  }
  return prefix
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

// Lua script: sliding window (weighted two-window counter), in one call. The state is a
// hash { w, ms, c, p }: the current window's index and length, its count and the previous
// window's count. The window index comes from the server's TIME, so every app server
// agrees on where a window starts; elapsed time goes back to the app, which works out
// Retry-After on its own clock. Expires once both windows are over.
// Returns {allowed (1/0), current, previous, window, elapsed}.
export const SLIDING_SCRIPT = `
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

interface Script { sha: string; lua: string }
const script = (lua: string): Script => ({ lua, sha: createHash('sha1').update(lua).digest('hex') })
const HIT = script(HIT_SCRIPT)
const HIT_COST = script(HIT_COST_SCRIPT)
const PEEK = script(PEEK_SCRIPT)
const BUCKET = script(BUCKET_SCRIPT)
const SLIDING = script(SLIDING_SCRIPT)
const HIT_WITH_BAN = script(HIT_WITH_BAN_SCRIPT)

type Arg = string | number

/**
 * Most commands one socket write carries. Commands sent in the same turn of the event
 * loop are written together, and a long run of them is flushed every BATCH commands so
 * the server starts on the first ones while the rest are still being built. Measured
 * against a local Redis: 16 to 32 is the fastest range at 64 and 256 requests in flight.
 */
const BATCH = 32

const toStoreResult = (reply: [number, number]): StoreResult => ({ count: reply[0], resetAt: Date.now() + reply[1] })

/**
 * Fails commands the server has not answered within `timeout` ms, with one shared timer
 * instead of ioredis' timer per command (which costs a few percent of throughput).
 * Commands are kept in the order they were sent, which is the order a connection answers
 * them in, so a check only looks at the oldest ones.
 */
class Watchdog {
  private commands: Command[] = []
  private sentAt: number[] = []
  private head = 0
  private timer: ReturnType<typeof setInterval>

  constructor(private timeout: number) {
    this.timer = setInterval(() => this.check(Date.now()), Math.max(1, Math.min(250, Math.floor(timeout / 4))))
    // Never keeps the process alive
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  watch(command: Command): void {
    const now = Date.now()
    this.commands.push(command)
    this.sentAt.push(now)
    // Under load, drop answered commands without waiting for the timer
    if ((this.commands.length & 255) === 0) this.check(now)
  }

  private check(now: number): void {
    const commands = this.commands
    const sentAt = this.sentAt
    let head = this.head
    while (head < commands.length) {
      const command = commands[head]
      if (!command.isResolved) {
        if (now - sentAt[head] < this.timeout) break
        // Same error as ioredis' commandTimeout. No effect on a command that already failed.
        command.reject(new Error('Command timed out'))
      }
      head++
    }
    if (head === commands.length) {
      commands.length = 0
      sentAt.length = 0
      head = 0
    } else if (head >= 1024 && head * 2 >= commands.length) {
      commands.splice(0, head)
      sentAt.splice(0, head)
      head = 0
    }
    this.head = head
  }

  stop(): void {
    clearInterval(this.timer)
    this.check(Infinity)
  }
}

export class RedisStore implements HitLimitStore {
  readonly supportsCost = true
  private redis: Redis | Cluster
  private ownsClient: boolean
  private prefix: string
  /**
   * Cluster the store created, with a timeout: commands wait at most `timeout` ms for it
   * to be ready instead of sitting in an unbounded offline queue. 0 otherwise.
   */
  private readyTimeout = 0
  private readyWaiters = new Set<() => void>()
  /**
   * True on a single-node connection the store created: commands are built here and handed
   * to ioredis' `sendCommand`, which skips the per-call work of its script wrapper and
   * generated methods. A `client` passed in and a Cluster use ioredis' own methods.
   */
  private direct = false
  private commandOptions: { replyEncoding: 'utf8'; keyPrefix?: string } = { replyEncoding: 'utf8' }
  private watchdog: Watchdog | null = null

  constructor(options: RedisStoreOptions = {}) {
    this.prefix = checkPrefix('redisStore', options.keyPrefix ?? 'hitlimit:')
    if (options.cluster !== undefined) {
      if (options.client) throw new ConfigError('redisStore: pass either client or cluster, not both')
      if (options.url !== undefined) throw new ConfigError('redisStore: pass either url or cluster, not both')
      if (!options.cluster || !Array.isArray(options.cluster.nodes) || options.cluster.nodes.length === 0) {
        throw new ConfigError("redisStore: cluster.nodes must list at least one node, e.g. cluster: { nodes: [{ host: '10.0.0.1', port: 6379 }] }")
      }
    }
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
      // Auto-pipelining and friendly error stacks live in ioredis' generated methods
      this.direct = !options.cluster && !options.redisOptions?.enableAutoPipelining && !options.redisOptions?.showFriendlyErrorStack
      // The direct path times commands itself, unless redisOptions asks ioredis to
      const watched = this.direct && timeout > 0 && options.redisOptions?.commandTimeout === undefined
      const redisOptions: RedisOptions | undefined = timeout > 0
        ? (watched
            ? { connectTimeout: timeout, ...options.redisOptions }
            : { commandTimeout: timeout, connectTimeout: timeout, ...options.redisOptions })
        : options.redisOptions
      if (watched) this.watchdog = new Watchdog(timeout)
      if (this.direct && typeof options.redisOptions?.keyPrefix === 'string') {
        this.commandOptions.keyPrefix = options.redisOptions.keyPrefix
      }
      if (options.cluster) {
        const clusterOptions = options.cluster.options
        const cluster = new Cluster(options.cluster.nodes, {
          // A cluster's offline queue has no timeout: while no node answers, commands
          // would queue without limit. Instead they wait (bounded) for 'ready' below.
          ...(timeout > 0 ? { enableOfflineQueue: false } : {}),
          ...clusterOptions,
          redisOptions: { ...redisOptions, ...clusterOptions?.redisOptions }
        })
        if (timeout > 0) {
          this.readyTimeout = timeout
          cluster.on('ready', () => {
            for (const wake of this.readyWaiters) wake()
            this.readyWaiters.clear()
          })
        }
        this.redis = cluster
      } else {
        this.redis = redisOptions
          ? new Redis(options.url ?? 'redis://localhost:6379', redisOptions)
          : new Redis(options.url ?? 'redis://localhost:6379')
      }
      // Connection errors reach callers as rejected commands (and from there onStoreError
      // or the fallback). Without a listener ioredis also prints "Unhandled error event"
      // on every reconnect attempt, which floods the console during an outage.
      this.redis.on('error', () => {})
      this.ownsClient = true
    }

    if (this.direct) return

    // Register Lua scripts as custom commands — ioredis handles SHA caching + NOSCRIPT
    // recovery, and on a Cluster sends each to the node that owns its first key's slot.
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
    this.redis.defineCommand('hitlimitSliding', {
      numberOfKeys: 1,
      lua: SLIDING_SCRIPT
    })
    this.redis.defineCommand('hitlimitHitWithBan', {
      numberOfKeys: 3,
      lua: HIT_WITH_BAN_SCRIPT
    })
  }

  /** Resolves when the cluster is ready; rejects after `timeout` ms. */
  private clusterReady(): Promise<void> {
    const status = this.redis.status
    // ended (after shutdown): let the command fail with ioredis' own error
    if (status === 'ready' || status === 'end') return Promise.resolve()
    if (status === 'wait') this.redis.connect().catch(() => {})
    return new Promise((resolve, reject) => {
      const wake = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        this.readyWaiters.delete(wake)
        reject(new Error(`redisStore: Redis Cluster not ready within ${this.readyTimeout} ms (no node reachable, or the cluster is down)`))
      }, this.readyTimeout)
      this.readyWaiters.add(wake)
    })
  }

  /** One command on the direct path: built here, timed by the watchdog, sent as is. */
  private send(name: string, args: Arg[]): Promise<any> {
    const command = new Command(name, args, this.commandOptions)
    if (this.watchdog !== null) this.watchdog.watch(command)
    if (this.corked === null && this.redis.status === 'ready') {
      // Commands sent in the same turn of the event loop leave in one socket write (see
      // BATCH): the socket is corked until the turn's promise callbacks have run.
      const stream = (this.redis as any).stream
      if (stream && typeof stream.cork === 'function' && typeof stream.uncork === 'function') {
        stream.cork()
        this.corked = stream
        this.batched = 0
        process.nextTick(this.uncork)
      }
    }
    const reply = (this.redis as Redis).sendCommand(command) as Promise<any>
    if (this.corked !== null && ++this.batched >= BATCH) {
      this.batched = 0
      this.corked.uncork()
      this.corked.cork()
    }
    return reply
  }

  /** The socket held back until the end of this turn, and how many commands it holds. */
  private corked: { cork(): void; uncork(): void } | null = null
  private batched = 0
  private uncork = (): void => {
    const stream = this.corked
    this.corked = null
    stream?.uncork()
  }

  /**
   * For a failed EVALSHA on the direct path: when the server does not have the script
   * (first use, restart, SCRIPT FLUSH), sends it with EVAL, which also loads it.
   * Any other error is thrown again. `args` is the EVALSHA's, sha first.
   */
  private load(script: Script, args: Arg[], error: unknown): Promise<any> {
    if (!(error instanceof Error) || error.message.indexOf('NOSCRIPT') === -1) throw error
    const again = args.slice()
    again[0] = script.lua
    return this.send('eval', again)
  }

  /** Runs a script on the direct path. `args` is EVALSHA's: sha, number of keys, keys, arguments. */
  private run(script: Script, args: Arg[]): Promise<any> {
    return this.send('evalsha', args).then(undefined, (error) => this.load(script, args, error))
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (this.direct) {
      // The hot path: one command and one promise on top of ioredis' own
      const redisKey = redisKeyBase(this.prefix, key) + ':hits'
      const script = cost === undefined || cost === 1 ? HIT : HIT_COST
      const args: Arg[] = script === HIT ? [HIT.sha, 1, redisKey, windowMs] : [HIT_COST.sha, 1, redisKey, windowMs, cost as number]
      return this.send('evalsha', args).then(toStoreResult, (error) => this.load(script, args, error).then(toStoreResult))
    }
    return this.hitDefined(key, windowMs, cost)
  }

  private async hitDefined(key: string, windowMs: number, cost?: number): Promise<StoreResult> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':hits'
    // The default cost keeps the original script and arguments.
    const result = cost === undefined || cost === 1
      ? await (this.redis as any).hitlimitHit(redisKey, windowMs)
      : await (this.redis as any).hitlimitHitCost(redisKey, windowMs, cost)

    return toStoreResult(result)
  }

  async peek(key: string): Promise<StoreResult | null> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':hits'
    const result = this.direct
      ? await this.run(PEEK, [PEEK.sha, 1, redisKey])
      : await (this.redis as any).hitlimitPeek(redisKey)
    if (result === null) return null
    return { count: result[0] as number, resetAt: Date.now() + (result[1] as number) }
  }

  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':bucket'
    const result = this.direct
      ? await this.run(BUCKET, [BUCKET.sha, 1, redisKey, capacity, refillPerMs, cost])
      : await (this.redis as any).hitlimitBucket(redisKey, capacity, refillPerMs, cost)
    const tokens = Number(result[1])
    if (result[0] === 1) return { allowed: true, tokens, retryAfterMs: 0 }
    // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { allowed: false, tokens, retryAfterMs }
  }

  async hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':sliding'
    const r = this.direct
      ? await this.run(SLIDING, [SLIDING.sha, 1, redisKey, windowMs, limit, cost, window ?? ''])
      : await (this.redis as any).hitlimitSliding(redisKey, windowMs, limit, cost, window ?? '')
    return { allowed: r[0] === 1, current: r[1], previous: r[2], window: r[3], elapsedMs: r[4] }
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const base = redisKeyBase(this.prefix, key)

    const result = this.direct
      ? await this.run(HIT_WITH_BAN, [
          HIT_WITH_BAN.sha, 3, base + ':hits', base + ':ban', base + ':violations',
          windowMs, limit, banThreshold, banDurationMs
        ])
      : await (this.redis as any).hitlimitHitWithBan(
          base + ':hits', base + ':ban', base + ':violations',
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
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':ban'
    const result = this.direct ? await this.send('exists', [redisKey]) : await this.redis.exists(redisKey)
    return result === 1
  }

  async banExpiresAt(key: string): Promise<number | null> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':ban'
    const ttl: number = this.direct ? await this.send('pttl', [redisKey]) : await this.redis.pttl(redisKey)
    return ttl > 0 ? Date.now() + ttl : null
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    const redisKey = redisKeyBase(this.prefix, key) + ':ban'
    if (this.direct) await this.send('set', [redisKey, '1', 'PX', durationMs])
    else await this.redis.set(redisKey, '1', 'PX', durationMs)
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    // One script, the hit one (INCR, then PEXPIRE while the key has no expiry): the count
    // and its expiry are set together, so a failed second round trip can never leave a
    // counter that never expires.
    const redisKey = redisKeyBase(this.prefix, key) + ':violations'
    const result = this.direct
      ? await this.run(HIT, [HIT.sha, 1, redisKey, windowMs])
      : await (this.redis as any).hitlimitHit(redisKey, windowMs)
    return result[0] as number
  }

  async reset(key: string): Promise<void> {
    if (this.readyTimeout !== 0 && this.redis.status !== 'ready') await this.clusterReady()
    // One DEL: the keys share a hash tag, so this is legal on a cluster too.
    const base = redisKeyBase(this.prefix, key)
    const keys = [base + ':hits', base + ':ban', base + ':violations', base + ':bucket', base + ':sliding']
    if (this.direct) await this.send('del', keys)
    else await this.redis.del(...keys)
  }

  async shutdown(): Promise<void> {
    if (!this.ownsClient) return
    try {
      if (this.direct) await this.send('quit', [])
      else await this.redis.quit()
    } catch {
      // Redis unreachable (QUIT timed out): close the socket instead of failing shutdown
      this.redis.disconnect()
    }
    // Fails whatever is still unanswered, so nothing is left pending after shutdown
    this.watchdog?.stop()
  }
}

export function redisStore(options?: RedisStoreOptions): HitLimitStore {
  return new RedisStore(options)
}
