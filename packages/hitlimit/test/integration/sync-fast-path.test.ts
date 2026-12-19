import { describe, it, expect, vi } from 'vitest'
import { hitlimit } from '../../src/index'
import { memoryStore } from '../../src/stores/memory'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

function mockRes() {
  const headers: Record<string, unknown> = {}
  const res: any = {
    headers,
    statusCode: 200,
    body: undefined as unknown,
    setHeader: (k: string, v: unknown) => { headers[k] = v },
    status(code: number) { res.statusCode = code; return res },
    json(body: unknown) { res.body = body; return res }
  }
  return res
}

const req = (extra: Record<string, unknown> = {}) => ({ ip: '1.2.3.4', headers: {}, ...extra }) as any

describe('Express: synchronous path with a custom key', () => {
  it('runs synchronously when the key function and the store are synchronous', () => {
    const mw = hitlimit({ limit: 2, key: (r: any) => r.headers['x-api-key'] })
    const next = vi.fn()
    const ret = mw(req({ headers: { 'x-api-key': 'a' } }), mockRes(), next)

    // next() has already run, and no promise was created
    expect(next).toHaveBeenCalledTimes(1)
    expect(ret).toBeUndefined()
  })

  it('counts per custom key and blocks over the limit', () => {
    const mw = hitlimit({ limit: 2, key: (r: any) => r.headers['x-api-key'] })
    const hit = (k: string) => {
      const res = mockRes(); const next = vi.fn()
      mw(req({ headers: { 'x-api-key': k } }), res, next)
      return { res, next }
    }
    expect(hit('a').next).toHaveBeenCalled()
    expect(hit('a').next).toHaveBeenCalled()
    const third = hit('a')
    expect(third.next).not.toHaveBeenCalled()
    expect(third.res.statusCode).toBe(429)
    expect(third.res.body).toMatchObject({ hitlimit: true, limit: 2, remaining: 0 })
    expect(third.res.headers['Retry-After']).toBeGreaterThan(0)
    // a different key is unaffected
    expect(hit('b').next).toHaveBeenCalled()
  })

  it('runs synchronously with a synchronous skip function', () => {
    const mw = hitlimit({ limit: 1, skip: (r: any) => r.path === '/health' })
    const skipped = vi.fn()
    expect(mw(req({ path: '/health' }), mockRes(), skipped)).toBeUndefined()
    expect(mw(req({ path: '/health' }), mockRes(), skipped)).toBeUndefined()
    expect(skipped).toHaveBeenCalledTimes(2)

    const next = vi.fn()
    mw(req({ path: '/api' }), mockRes(), next)
    const res = mockRes()
    mw(req({ path: '/api' }), res, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(429)
  })

  it('still supports an async key function', async () => {
    const mw = hitlimit({ limit: 1, key: async (r: any) => r.headers['x-api-key'] })
    const next = vi.fn()
    await mw(req({ headers: { 'x-api-key': 'a' } }), mockRes(), next)
    const res = mockRes()
    await mw(req({ headers: { 'x-api-key': 'a' } }), res, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(429)
  })

  it('still supports an async skip function', async () => {
    const mw = hitlimit({ limit: 1, skip: async (r: any) => r.path === '/health' })
    const next = vi.fn()
    await mw(req({ path: '/health' }), mockRes(), next)
    await mw(req({ path: '/health' }), mockRes(), next)
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('routes a throwing key function through onStoreError', () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    const mw = hitlimit({ key: () => { throw new Error('bad key') }, onStoreError })
    const res = mockRes(); const next = vi.fn()
    mw(req(), res, next)
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(429)
    expect(res.body).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })
})

describe('Express: onStoreError with a synchronous store', () => {
  const failing = (): HitLimitStore => ({
    isSync: true,
    hit: () => { throw new Error('disk full') },
    reset: () => {}
  } as unknown as HitLimitStore)

  it('allows the request by default when a sync store throws', () => {
    const mw = hitlimit({ store: failing() })
    const next = vi.fn()
    mw(req(), mockRes(), next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('denies when onStoreError returns deny', () => {
    const mw = hitlimit({ store: failing(), onStoreError: () => 'deny' })
    const res = mockRes(); const next = vi.fn()
    mw(req(), res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(429)
  })

  it('supports an async onStoreError', async () => {
    const mw = hitlimit({ store: failing(), onStoreError: async () => 'deny' })
    const res = mockRes(); const next = vi.fn()
    await mw(req(), res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(429)
  })
})

describe('Express: default path is unchanged', () => {
  it('stays synchronous with the default key', () => {
    const mw = hitlimit({ limit: 1, store: memoryStore() })
    const next = vi.fn()
    expect(mw(req(), mockRes(), next)).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    const res = mockRes()
    mw(req(), res, next)
    expect(res.statusCode).toBe(429)
  })
})
