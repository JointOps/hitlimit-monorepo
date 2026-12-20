// `queue`, `skipSuccessfulRequests`, `skipFailedRequests`, `cost` and `limits` hand back what a
// request counted, so they need a store whose hit() honours its 4th argument (`supportsCost`).
// With a custom store that lacks it, every adapter must refuse the option when the limiter is
// created, naming the option and what the store is missing, instead of miscounting later.
// With a custom store that has it, the options work.
import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { hitlimit as expressLimit } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { createHitLimit as createWebLimit, withHitLimit } from '../../src/web.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

// A store written for 1.x: hit() ignores a 4th argument, no supportsCost, no peek.
function legacyStore(): HitLimitStore & { counts: Map<string, StoreResult> } {
  const counts = new Map<string, StoreResult>()
  return {
    counts,
    hit(key: string, windowMs: number) {
      const now = Date.now()
      let entry = counts.get(key)
      if (entry === undefined || entry.resetAt <= now) counts.set(key, entry = { count: 0, resetAt: now + windowMs })
      entry.count++
      return { count: entry.count, resetAt: entry.resetAt }
    },
    reset(key: string) { counts.delete(key) }
  }
}

// The same store brought up to 2.0: hit() adds `cost` as the store contract describes
// (0 reads, a negative cost gives back, neither creates a window), and says so.
function costStore(): HitLimitStore & { counts: Map<string, StoreResult>; costs: number[] } {
  const counts = new Map<string, StoreResult>()
  const costs: number[] = []
  return {
    counts,
    costs,
    supportsCost: true,
    hit(key: string, windowMs: number, _limit: number, cost = 1) {
      costs.push(cost)
      const now = Date.now()
      let entry = counts.get(key)
      if (entry !== undefined && entry.resetAt <= now) { counts.delete(key); entry = undefined }
      if (entry === undefined) {
        if (cost <= 0) return { count: 0, resetAt: now + windowMs }
        counts.set(key, entry = { count: 0, resetAt: now + windowMs })
      }
      entry.count = Math.max(0, entry.count + cost)
      return { count: entry.count, resetAt: entry.resetAt }
    },
    reset(key: string) { counts.delete(key) }
  }
}

const key = () => 'client'
const web = { key, trustProxy: 1 as const }

function thrownBy(fn: () => unknown): unknown {
  try { fn() } catch (error) { return error }
  return undefined
}

const OPTIONS: Array<[string, Record<string, unknown>]> = [
  ['queue', { queue: true }],
  ['skipSuccessfulRequests', { skipSuccessfulRequests: true }],
  ['skipFailedRequests', { skipFailedRequests: true }],
  ['cost', { cost: 2 }],
  ['limits', { limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] }]
]

// Adapters that handle the request (so `queue` is available on them)
const ADAPTERS: Array<[string, (options: any) => unknown]> = [
  ['Express', (options) => expressLimit({ key, ...options })],
  ['Hono', (options) => honoLimit({ key, ...options })],
  ['Koa', (options) => koaLimit({ key, ...options })],
  ['h3', (options) => h3Limit({ key, ...options })],
  ['Web withHitLimit', (options) => withHitLimit({ ...web, ...options }, () => new Response('ok'))]
]

describe('options that need supportsCost, on a custom store without it', () => {
  for (const [adapter, create] of ADAPTERS) {
    for (const [option, options] of OPTIONS) {
      it(`${adapter}: ${option} throws a ConfigError at set-up that names the option and supportsCost`, () => {
        const store = legacyStore()
        const error = thrownBy(() => create({ ...options, store }))
        expect(error).toBeInstanceOf(ConfigError)
        const message = (error as ConfigError).message
        expect(message.startsWith(`${option} needs a store that supports `)).toBe(true)
        expect(message).toContain('the cost argument on hit()')
        expect(message).toContain('`supportsCost: true`')
        // Nothing was counted: the error comes before any request
        expect(store.counts.size).toBe(0)
      })
    }
  }

  it('Fastify: the plugin fails to register', async () => {
    for (const [option, options] of OPTIONS) {
      const app = Fastify()
      let error: unknown
      try {
        await app.register(fastifyLimit, { key, ...options, store: legacyStore() } as any)
        await app.ready()
      } catch (thrown) {
        error = thrown
      }
      await app.close()
      expect(error).toBeInstanceOf(ConfigError)
      expect((error as ConfigError).message).toContain(`${option} needs a store that supports the cost argument on hit()`)
    }
  })

  it('check()-style APIs refuse the refund options and cost the same way', () => {
    for (const [option, options] of OPTIONS) {
      if (option === 'queue') continue // refused on check() for another reason, below
      for (const create of [
        () => createNodeLimit({ key, ...options, store: legacyStore() } as any),
        () => createWebLimit({ ...web, ...options, store: legacyStore() } as any)
      ]) {
        const error = thrownBy(create)
        expect(error).toBeInstanceOf(ConfigError)
        expect((error as ConfigError).message).toContain(`${option} needs a store that supports the cost argument on hit()`)
      }
    }
  })

  it('supportsCost must be exactly true', () => {
    for (const supportsCost of [false, undefined, 'yes', 1]) {
      const store = { ...legacyStore(), supportsCost } as unknown as HitLimitStore
      expect(() => expressLimit({ key, queue: true, store })).toThrow(/^queue needs a store that supports the cost argument on hit\(\)/)
    }
  })

  it('the fallback store is checked too, and the message says which store', () => {
    const error = thrownBy(() => expressLimit({ key, queue: true, store: costStore(), fallback: legacyStore() }))
    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).message).toContain('queue (on the fallback store) needs a store that supports the cost argument on hit()')
  })

  it('the default configuration still accepts a 1.x store', async () => {
    const store = legacyStore()
    const limited = withHitLimit({ ...web, limit: 1, window: '1m', store }, () => new Response('ok'))
    const send = () => limited(new Request('http://localhost/', { headers: { 'x-forwarded-for': '203.0.113.9' } }))
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(429)
  })
})

describe('options that need supportsCost, on a custom store that has it', () => {
  const request = () => new Request('http://localhost/')

  it('queue: a request over the limit waits for the next window instead of getting a 429', async () => {
    const store = costStore()
    const limited = withHitLimit({ ...web, key, limit: 1, window: 300, queue: { maxWait: '2s' }, store }, () => new Response('ok'))
    const started = Date.now()
    expect((await limited(request())).status).toBe(200)
    const second = await limited(request())
    expect(second.status).toBe(200)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    // The blocked check gave back what it counted (a negative cost reached the store)
    expect(store.costs.some(cost => cost < 0)).toBe(true)
    // and each request was counted once in its own window
    expect(store.counts.get('client')!.count).toBe(1)
  })

  it('queue: a wait longer than maxWait is a 429 straight away, and counts nothing', async () => {
    const store = costStore()
    const limited = withHitLimit({ ...web, key, limit: 1, window: '1m', queue: { maxWait: 50 }, store }, () => new Response('ok'))
    expect((await limited(request())).status).toBe(200)
    const started = Date.now()
    const second = await limited(request())
    expect(second.status).toBe(429)
    expect(Date.now() - started).toBeLessThan(40)
    expect(store.counts.get('client')!.count).toBe(1)
  })

  it('skipSuccessfulRequests: successful responses are refunded, failures count', async () => {
    const store = costStore()
    let status = 200
    const limited = withHitLimit({ ...web, key, limit: 2, window: '1m', skipSuccessfulRequests: true, store }, () => new Response('x', { status }))
    for (let i = 0; i < 5; i++) expect((await limited(request())).status).toBe(200)
    await Promise.resolve()
    expect(store.counts.get('client')!.count).toBe(0)
    status = 401
    expect((await limited(request())).status).toBe(401)
    expect((await limited(request())).status).toBe(401)
    expect((await limited(request())).status).toBe(429)
    // 2 failures and the blocked request (the plain fixed window counts those too, as in 1.x)
    expect(store.counts.get('client')!.count).toBe(3)
  })

  it('skipFailedRequests: failed responses are refunded, successes count', async () => {
    const store = costStore()
    let status = 500
    const limited = withHitLimit({ ...web, key, limit: 2, window: '1m', skipFailedRequests: true, store }, () => new Response('x', { status }))
    for (let i = 0; i < 5; i++) expect((await limited(request())).status).toBe(500)
    await Promise.resolve()
    expect(store.counts.get('client')!.count).toBe(0)
    status = 200
    expect((await limited(request())).status).toBe(200)
    expect((await limited(request())).status).toBe(200)
    expect((await limited(request())).status).toBe(429)
  })

  it('cost: every request counts that much, and a blocked one counts nothing', async () => {
    const store = costStore()
    const limited = withHitLimit({ ...web, key, limit: 5, window: '1m', cost: 2, store }, () => new Response('ok'))
    expect((await limited(request())).status).toBe(200)
    expect((await limited(request())).status).toBe(200)
    expect((await limited(request())).status).toBe(429)
    expect(store.counts.get('client')!.count).toBe(4)
  })

  it("queue with algorithm: 'token-bucket' needs hitBucket, not supportsCost", () => {
    const error = thrownBy(() => expressLimit({ key, queue: true, algorithm: 'token-bucket', store: legacyStore() }))
    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).message).toContain("algorithm: 'token-bucket' needs a store that supports token buckets")
    expect((error as ConfigError).message).not.toContain('supportsCost')
  })
})
