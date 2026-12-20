import type { Variant } from './runner.js'
import { ALGORITHM_LABELS, LIMIT, WINDOW_MS } from './algorithms.js'

/**
 * hitlimit's upstashStore against @upstash/ratelimit, both over the Upstash REST API.
 *
 * Locally both talk to serverless-redis-http (docker compose service `upstash-http`,
 * http://localhost:8079, token hitlimit-test-token), an Upstash-compatible REST front for
 * the `redis` service. @upstash/ratelimit supports it explicitly (it drops Upstash-only
 * script flags for hosts that are not *.upstash.io). Against real Upstash every call is
 * an HTTPS round-trip to a region, so absolute numbers there are far lower; what these
 * show is the client-side cost and the REST round-trip on one machine.
 *
 * Same work on both sides: one call per request that decides allowed / blocked for one
 * key, same limit (1,000,000) and window (1 minute), the decision read from the result.
 *
 * hitlimit (defaults: timeout 2000 ms, one REST request per call, EVALSHA):
 *   fixed-window   store.hit(key, 60000, 1e6), allowed when count <= 1e6
 *   sliding-window store.hitSliding(key, 60000, 1e6, 1).allowed
 *   token-bucket   store.hitBucket(key, 1e6, 1e6 / 60000, 1).allowed
 * @upstash/ratelimit (defaults, as its README sets it up: ephemeral cache on, timeout
 * 5000 ms, analytics off; @upstash/redis client defaults, which include auto-pipelining):
 *   fixed-window   Ratelimit.fixedWindow(1e6, '60000 ms'), limit(key).success
 *   sliding-window Ratelimit.slidingWindow(1e6, '60000 ms'), limit(key).success
 *   token-bucket   Ratelimit.tokenBucket(1e6, '60000 ms', 1e6), limit(key).success
 *
 * Both sliding windows are the same weighted two-window estimate, and both token buckets
 * refill 1e6 tokens per minute into a bucket of 1e6. Known difference kept on purpose
 * (it is each library's default): @upstash/redis auto-pipelines, so with many calls in
 * flight it batches several commands into one HTTP request; hitlimit sends one request
 * per call. One call at a time there is nothing to batch.
 */
export const UPSTASH_URL = process.env.UPSTASH_URL || 'http://localhost:8079'
export const UPSTASH_TOKEN = process.env.UPSTASH_TOKEN || 'hitlimit-test-token'

/** Exits 0 with a message when the REST front does not answer */
export async function requireUpstash(): Promise<void> {
  try {
    const r = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
      body: '["PING"]',
      signal: AbortSignal.timeout(1500)
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
  } catch {
    console.log(`Upstash REST front (${UPSTASH_URL}) not available, skipping`)
    process.exit(0)
  }
}

// Slow per call (an HTTP round-trip), so fewer calls per run than the other files
export const UPSTASH_ITERATIONS = 10_000

export function hitlimitUpstashVariants(upstashStore: (o: any) => any, prefix: string): Variant[] {
  const make = (tag: string) => upstashStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, keyPrefix: `${prefix}${tag}:` })
  const fw = make('fw')
  const sw = make('sw')
  const tb = make('tb')
  return [
    {
      id: 'fixed-window',
      label: ALGORITHM_LABELS['fixed-window'],
      setup: 'upstashStore().hit(key, 60000, 1000000), allowed = count <= 1000000',
      fn: (key) => fw.hit(key, WINDOW_MS, LIMIT).then((r: any) => r.count <= LIMIT)
    },
    {
      id: 'sliding-window',
      label: ALGORITHM_LABELS['sliding-window'],
      setup: 'upstashStore().hitSliding(key, 60000, 1000000, 1).allowed',
      fn: (key) => sw.hitSliding(key, WINDOW_MS, LIMIT, 1).then((r: any) => r.allowed)
    },
    {
      id: 'token-bucket',
      label: ALGORITHM_LABELS['token-bucket'],
      setup: 'upstashStore().hitBucket(key, 1000000, 1000000 / 60000, 1).allowed',
      fn: (key) => tb.hitBucket(key, LIMIT, LIMIT / WINDOW_MS, 1).then((r: any) => r.allowed)
    }
  ]
}

export function upstashRatelimitVariants(Ratelimit: any, UpstashRedis: any, prefix: string): Variant[] {
  const make = (tag: string, limiter: any) =>
    new Ratelimit({ redis: new UpstashRedis({ url: UPSTASH_URL, token: UPSTASH_TOKEN }), limiter, prefix: `${prefix}${tag}` })
  const fw = make('fw', Ratelimit.fixedWindow(LIMIT, `${WINDOW_MS} ms`))
  const sw = make('sw', Ratelimit.slidingWindow(LIMIT, `${WINDOW_MS} ms`))
  const tb = make('tb', Ratelimit.tokenBucket(LIMIT, `${WINDOW_MS} ms`, LIMIT))
  return [
    {
      id: 'fixed-window',
      label: ALGORITHM_LABELS['fixed-window'],
      setup: "new Ratelimit({ redis, limiter: Ratelimit.fixedWindow(1000000, '60000 ms') }).limit(key).success",
      fn: (key) => fw.limit(key).then((r: any) => r.success)
    },
    {
      id: 'sliding-window',
      label: ALGORITHM_LABELS['sliding-window'],
      setup: "new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(1000000, '60000 ms') }).limit(key).success",
      fn: (key) => sw.limit(key).then((r: any) => r.success)
    },
    {
      id: 'token-bucket',
      label: ALGORITHM_LABELS['token-bucket'],
      setup: "new Ratelimit({ redis, limiter: Ratelimit.tokenBucket(1000000, '60000 ms', 1000000) }).limit(key).success",
      fn: (key) => tb.limit(key).then((r: any) => r.success)
    }
  ]
}
