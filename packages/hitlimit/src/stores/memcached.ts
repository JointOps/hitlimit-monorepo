import type { MemcacheClient } from 'memcache-client'
import type { HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { CasStore, KINDS, checkTimeout, expiresAt, hashKey, type Kind, type State, type Stored } from './cas.js'

export interface MemcachedStoreOptions {
  /**
   * A `MemcacheClient` from the `memcache-client` package, connected to one server. With
   * several servers it picks one at random for each command, so counts would be split:
   * that is a `ConfigError`.
   */
  client: MemcacheClient
  /** Key prefix, at most 100 printable ASCII characters without spaces. Default: 'hitlimit:' */
  keyPrefix?: string
  /** How long a call may take, in ms, before it fails with a `StoreError`. Default: 2000 */
  timeout?: number
}

// Fixed window: one number holds both the count (the low 24 bits) and when the window ends
// (ms since EPOCH, above them), so counting is a single atomic `incr` and no request can see
// a count without its window. `incr` starts nothing: the first request of a window adds the
// item. Everything else is JSON, written with `gets` and `cas`.
const COUNT_BITS = 24n
const COUNT_MASK = (1n << COUNT_BITS) - 1n
const EPOCH = 1_704_067_200_000 // 2024-01-01; 40 bits from there reach the year 2058
/** Counts are packed up to here. Half of what fits, so requests that race past it cannot spill into the time. */
const MAX_PACKED = 2 ** 23
const MAX_TIME = 2 ** 40

const pack = (count: number, resetAt: number): string => String((BigInt(Math.ceil(resetAt) - EPOCH) << COUNT_BITS) | BigInt(count))
const unpack = (value: string): State => {
  const n = BigInt(value)
  return [Number(n & COUNT_MASK), Number(n >> COUNT_BITS) + EPOCH]
}
const fits = (n: number, resetAt: number): boolean => n <= MAX_PACKED && resetAt - EPOCH < MAX_TIME

const THIRTY_DAYS = 30 * 86_400

/** The server's expiry, in its whole seconds. Never before the state's own: above 30 days it is a date. */
function lifetime(until: number): number {
  const now = Date.now()
  const seconds = Math.max(1, Math.ceil((until - now) / 1000) + 1)
  return seconds > THIRTY_DAYS ? Math.ceil(now / 1000) + seconds + 60 : seconds
}

/** The server's one-word answer the client throws as an error, or rethrows anything else. */
async function answer(sent: Promise<unknown>, ...refusals: string[]): Promise<boolean> {
  try {
    await sent
    return true
  } catch (err) {
    if (refusals.includes((err as Error)?.message)) return false
    throw err
  }
}

class MemcachedStore extends CasStore {
  constructor(private readonly client: MemcacheClient, private readonly prefix: string, timeout: number) {
    super('memcachedStore', timeout)
  }

  // At most 250 bytes, no spaces or control characters. '#' marks a hash, so a key that
  // starts with it is hashed too and never meets another key's.
  private id(kind: Kind, key: string): string {
    const plain = /^[\x21-\x7e]*$/.test(key) && !key.startsWith('#') && key.length <= 140
    return `${this.prefix}${kind}:${plain ? key : `#${hashKey(key)}`}`
  }

  protected async read(kind: Kind, key: string): Promise<Stored | null> {
    const item = await this.client.gets(this.id(kind, key)) as unknown as { value: string, casUniq: string } | undefined
    if (item === undefined) return null
    const value = String(item.value)
    return { state: /^\d+$/.test(value) ? unpack(value) : JSON.parse(value) as State, token: item.casUniq }
  }

  protected write(kind: Kind, key: string, state: State, token: unknown): Promise<boolean> {
    const id = this.id(kind, key)
    const value = kind === 'h' && fits(state[0], state[1]) ? pack(state[0], state[1]) : JSON.stringify(state)
    const options = { lifetime: lifetime(expiresAt(state)) }
    return token === null
      ? answer(this.client.add(id, value, options), 'NOT_STORED')
      : answer(this.client.cas(id, value, { ...options, casUniq: token as string }), 'EXISTS', 'NOT_FOUND')
  }

  protected remove(key: string): Promise<unknown> {
    return Promise.all(KINDS.map(kind => answer(this.client.delete(this.id(kind, key)), 'NOT_FOUND')))
  }

  override hit(key: string, windowMs: number, limit: number, cost = 1): Promise<StoreResult> {
    if (cost <= 0 || !fits(limit + cost, Date.now() + windowMs)) return super.hit(key, windowMs, limit, cost)
    return this.call(async () => this.incr(key, limit, cost)).then(r => r ?? super.hit(key, windowMs, limit, cost))
  }

  /** The count after `incr`, or null when there is no live packed window to count in. */
  private async incr(key: string, limit: number, cost: number): Promise<StoreResult | null> {
    let value: unknown
    try {
      value = await this.client.incr(this.id('h', key), cost)
    } catch (err) {
      // No window yet, or one stored as JSON because its count or its end is too large to pack
      const message = (err as Error)?.message ?? ''
      if (message === 'NOT_FOUND' || message.includes('non-numeric')) return null
      throw err
    }
    const [count, resetAt] = unpack(String(value))
    if (resetAt <= Date.now()) return null
    if (count > MAX_PACKED) {
      // A client blocked long ago that keeps sending: take the count back to just over the
      // limit before it could fill its bits. Another request doing the same is as good.
      const stored = await this.read('h', key)
      if (stored !== null && stored.state[1] === resetAt && stored.state[0] > MAX_PACKED) {
        await this.write('h', key, [limit + 1, resetAt], stored.token)
      }
    }
    return { count, resetAt }
  }
}

/**
 * Counts in Memcached. Fixed-window requests are one atomic `incr`; sliding window, token
 * bucket, bans and refunds read and compare-and-swap. Window ends follow this process's
 * clock. Memcached drops items when it runs out of memory, and everything when it restarts.
 */
export function memcachedStore(options: MemcachedStoreOptions): HitLimitStore {
  const client = options?.client
  if (client == null || typeof client.gets !== 'function' || typeof client.cas !== 'function' || typeof client.incr !== 'function') {
    throw new ConfigError('memcachedStore: client must be a MemcacheClient from the memcache-client package')
  }
  const server = (client as any).options?.server
  const servers = server?.servers ?? server?.server?.servers
  if (Array.isArray(servers) && servers.length > 1) {
    throw new ConfigError('memcachedStore: this client has several servers and picks one at random for each command, so counts would be split between them. Give it one server.')
  }
  const { keyPrefix = 'hitlimit:' } = options
  if (typeof keyPrefix !== 'string' || !/^[\x21-\x7e]{0,100}$/.test(keyPrefix)) {
    throw new ConfigError('memcachedStore: keyPrefix must be at most 100 printable ASCII characters, without spaces')
  }
  return new MemcachedStore(client, keyPrefix, checkTimeout('memcachedStore', options.timeout))
}
