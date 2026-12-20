import type { Variant } from './runner.js'

/**
 * The three hitlimit algorithms, called on a store directly (no framework), with the
 * same limit and window as every other benchmark: 1,000,000 per minute, so nothing is
 * blocked on the allowed path. `blocked` uses a separate store and a limit of 1.
 *
 * Each variant gets its own store instance, so one algorithm's keys never sit in
 * another's maps or Redis keys.
 *
 * - fixed-window:   store.hit(key, 60000, 1e6), the call the default limiter makes
 * - sliding-window: store.hitSliding(key, 60000, 1e6, 1), the weighted two-window
 *                   counter, in one atomic store call
 * - token-bucket:   store.hitBucket(key, 1e6, 1e6 / 60000, 1), a bucket of 1e6 tokens
 *                   refilled at 1e6 per minute (what algorithm: 'token-bucket' does with
 *                   limit 1e6, window '1m')
 */
export const LIMIT = 1_000_000
export const WINDOW_MS = 60_000

export const ALGORITHM_LABELS = {
  'fixed-window': 'Fixed window',
  'sliding-window': 'Sliding window',
  'token-bucket': 'Token bucket'
} as const

type AnyStore = {
  hit: (key: string, windowMs: number, limit: number, cost?: number) => any
  hitSliding?: (key: string, windowMs: number, limit: number, cost: number) => any
  hitBucket?: (key: string, capacity: number, refillPerMs: number, cost: number) => any
  shutdown?: () => any
}

const then = (r: any, f: (v: any) => boolean): boolean | Promise<boolean> =>
  r && typeof r.then === 'function' ? r.then(f) : f(r)

export function storeAlgorithmVariants(makeStore: (tag: string) => AnyStore, opts: { blocked: boolean }): Variant[] {
  const fixed = makeStore('fw')
  const sliding = makeStore('sw')
  const bucket = makeStore('tb')
  const blockedFixed = opts.blocked ? makeStore('fw-blocked') : undefined
  const blockedSliding = opts.blocked ? makeStore('sw-blocked') : undefined
  const blockedBucket = opts.blocked ? makeStore('tb-blocked') : undefined

  return [
    {
      id: 'fixed-window',
      label: ALGORITHM_LABELS['fixed-window'],
      setup: 'store.hit(key, 60000, 1000000)',
      fn: (key) => fixed.hit(key, WINDOW_MS, LIMIT),
      blocked: blockedFixed && { fn: (key) => then(blockedFixed.hit(key, WINDOW_MS, 1), (r) => r.count > 1) },
      cleanup: async () => { await fixed.shutdown?.(); await blockedFixed?.shutdown?.() }
    },
    {
      id: 'sliding-window',
      label: ALGORITHM_LABELS['sliding-window'],
      setup: 'store.hitSliding(key, 60000, 1000000, 1)',
      fn: (key) => sliding.hitSliding!(key, WINDOW_MS, LIMIT, 1),
      blocked: blockedSliding && { fn: (key) => then(blockedSliding.hitSliding!(key, WINDOW_MS, 1, 1), (r) => r.allowed === false) },
      cleanup: async () => { await sliding.shutdown?.(); await blockedSliding?.shutdown?.() }
    },
    {
      id: 'token-bucket',
      label: ALGORITHM_LABELS['token-bucket'],
      setup: 'store.hitBucket(key, 1000000, 1000000 / 60000, 1)',
      fn: (key) => bucket.hitBucket!(key, LIMIT, LIMIT / WINDOW_MS, 1),
      blocked: blockedBucket && { fn: (key) => then(blockedBucket.hitBucket!(key, 1, 1 / WINDOW_MS, 1), (r) => r.allowed === false) },
      cleanup: async () => { await bucket.shutdown?.(); await blockedBucket?.shutdown?.() }
    }
  ]
}

/** Redis-protocol server check used by the network files: exits 0 with a message when it is down */
export async function requireRedis(Redis: any, opts: { host?: string; port: number; label: string }): Promise<void> {
  const c = new Redis({ host: opts.host ?? 'localhost', port: opts.port, maxRetriesPerRequest: 1, lazyConnect: true, retryStrategy: () => null })
  try {
    await c.connect()
    await c.ping()
  } catch {
    console.log(`${opts.label} not available, skipping`)
    process.exit(0)
  }
  await c.quit()
}

/** Deletes every key under a prefix on a single Redis server */
export async function deletePrefix(Redis: any, port: number, prefix: string): Promise<void> {
  const c = new Redis({ host: 'localhost', port })
  const keys: string[] = await c.keys(`${prefix}*`)
  for (let i = 0; i < keys.length; i += 1000) await c.del(...keys.slice(i, i + 1000))
  await c.quit()
}

/** The local Redis Cluster (docker compose service `redis-cluster`, profile `cluster`) */
export const CLUSTER_NODES = [7000, 7001, 7002].map((port) => ({ host: '127.0.0.1', port }))

/** Exits 0 with a message unless every node answers and the cluster reports state ok */
export async function requireCluster(Redis: any): Promise<void> {
  for (const { host, port } of CLUSTER_NODES) {
    const c = new Redis({ host, port, maxRetriesPerRequest: 1, lazyConnect: true, retryStrategy: () => null })
    try {
      await c.connect()
      const info: string = await c.cluster('INFO')
      if (!info.includes('cluster_state:ok')) throw new Error('cluster not ok')
      await c.quit()
    } catch {
      c.disconnect()
      console.log(`Redis Cluster (127.0.0.1:${port}) not available, skipping`)
      process.exit(0)
    }
  }
}

/** Deletes every key under a prefix on every cluster node */
export async function deletePrefixCluster(Redis: any, prefix: string): Promise<void> {
  for (const { port } of CLUSTER_NODES) {
    const c = new Redis({ host: '127.0.0.1', port })
    const keys: string[] = await c.keys(`${prefix}*`)
    // One DEL per key: keys on one node can still be in different slots
    for (const k of keys) await c.del(k)
    await c.quit()
  }
}
