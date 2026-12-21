import { describe, it, expect, vi } from 'vitest'
import type { IncomingMessage } from 'http'
import { createHitLimit, memoryStore } from '../../src/node.js'
import type { HitLimitStore, HitLimitResult } from '@joint-ops/hitlimit-types'

const req = (headers: Record<string, string> = {}, url = '/') =>
  ({ url, headers, socket: { remoteAddress: '1.2.3.4' } }) as unknown as IncomingMessage

const isThenable = (x: unknown) => !!x && typeof (x as any).then === 'function'

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

const ERROR_DENY: HitLimitResult = {
  allowed: false,
  info: { limit: 100, remaining: 0, resetIn: 0, resetAt: 0, key: '' },
  headers: {},
  body: { hitlimit: true, message: 'Rate limit error' }
}
const ERROR_ALLOW: HitLimitResult = {
  allowed: true,
  info: { limit: 100, remaining: 100, resetIn: 0, resetAt: 0, key: '' },
  headers: {},
  body: {}
}

describe('Node: check() returns a plain result when everything is synchronous', () => {
  it('with a sync custom key and a sync store', () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), key: (r) => r.headers['x-api-key'] as string })
    const first = limiter.check(req({ 'x-api-key': 'a' }))
    expect(isThenable(first)).toBe(false)
    expect(first).toMatchObject({ allowed: true, info: { key: 'a', limit: 1, remaining: 0 }, body: {} })
    expect((first as HitLimitResult).headers['RateLimit-Limit']).toBe('1')

    const second = limiter.check(req({ 'x-api-key': 'a' })) as HitLimitResult
    expect(isThenable(second)).toBe(false)
    expect(second.allowed).toBe(false)
    expect(second.body).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
    expect(Number(second.headers['Retry-After'])).toBeGreaterThan(0)

    expect((limiter.check(req({ 'x-api-key': 'b' })) as HitLimitResult).allowed).toBe(true)
  })

  it('with a sync skip function', () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), skip: (r) => r.url === '/health' })
    const skipped = limiter.check(req({}, '/health'))
    expect(isThenable(skipped)).toBe(false)
    expect(skipped).toEqual({
      allowed: true,
      info: { limit: 1, remaining: 1, resetIn: 0, resetAt: 0, key: '' },
      headers: {},
      body: {}
    })
    const a = limiter.check(req({}, '/api'))
    expect(isThenable(a)).toBe(false)
    expect((a as HitLimitResult).allowed).toBe(true)
    expect((limiter.check(req({}, '/api')) as HitLimitResult).allowed).toBe(false)
  })

  it('keeps the default key synchronous', () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore() })
    const r = limiter.check(req())
    expect(isThenable(r)).toBe(false)
    expect((r as HitLimitResult).info.key).toBe('1.2.3.4')
  })
})

describe('Node: async key/skip and errors', () => {
  it('still supports an async key function', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), key: async (r) => r.headers['x-api-key'] as string })
    const first = limiter.check(req({ 'x-api-key': 'a' }))
    expect(isThenable(first)).toBe(true)
    expect((await first).allowed).toBe(true)
    expect((await limiter.check(req({ 'x-api-key': 'a' }))).allowed).toBe(false)
    expect((await limiter.check(req({ 'x-api-key': 'b' }))).allowed).toBe(true)
  })

  it('still supports an async skip function', async () => {
    const limiter = createHitLimit({ limit: 1, store: memoryStore(), skip: async (r) => r.url === '/health' })
    expect((await limiter.check(req({}, '/health'))).info.key).toBe('')
    expect((await limiter.check(req({}, '/api'))).allowed).toBe(true)
    expect((await limiter.check(req({}, '/api'))).allowed).toBe(false)
  })

  it('routes a throwing key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    const limiter = createHitLimit({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError })
    expect(await limiter.check(req())).toEqual(ERROR_DENY)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('routes a rejecting async key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const limiter = createHitLimit({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError })
    expect(await limiter.check(req())).toEqual(ERROR_ALLOW)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('allows by default when a sync store throws', async () => {
    const limiter = createHitLimit({ store: failingSyncStore() })
    expect(await limiter.check(req())).toEqual(ERROR_ALLOW)
  })

  it('denies when onStoreError returns deny for a sync store error', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    const limiter = createHitLimit({ store: failingSyncStore(), onStoreError })
    expect(await limiter.check(req())).toEqual(ERROR_DENY)
    expect(onStoreError.mock.calls[0][0]).toBeInstanceOf(Error)
  })

  it('supports an async onStoreError for a sync store error', async () => {
    const limiter = createHitLimit({ store: failingSyncStore(), onStoreError: async () => 'deny' })
    expect(await limiter.check(req())).toEqual(ERROR_DENY)
  })

  it('works with an async store', async () => {
    const inner = memoryStore()
    const asyncStore: HitLimitStore = {
      hit: async (k, w, l) => inner.hit(k, w, l),
      reset: async (k) => inner.reset(k)
    }
    const limiter = createHitLimit({ limit: 1, store: asyncStore })
    const first = await limiter.check(req())
    expect(first).toMatchObject({ allowed: true, info: { key: '1.2.3.4', remaining: 0 }, body: {} })
    expect(first.headers['RateLimit-Remaining']).toBe('0')
    const second = await limiter.check(req())
    expect(second.allowed).toBe(false)
    expect(second.body).toMatchObject({ hitlimit: true })
  })

  it('lets errors thrown by skip propagate instead of calling onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const limiter = createHitLimit({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError })
    await expect(async () => limiter.check(req())).rejects.toThrow('skip broke')
    expect(onStoreError).not.toHaveBeenCalled()
  })
})
