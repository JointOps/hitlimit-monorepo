import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import { hitlimit } from '../../src/hono.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'

// Minimal Context stand-in so the middleware can be called directly and the
// moment next() runs can be observed.
function mockContext(reqHeaders: Record<string, string> = {}, path = '/') {
  const headers: Record<string, string> = {}
  const c: any = {
    headers,
    req: { path, header: (name: string) => reqHeaders[name.toLowerCase()] },
    header: (k: string, v: string) => { headers[k] = v },
    json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status })
  }
  return c
}

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

describe('Hono: next() runs without waiting when everything is synchronous', () => {
  it('calls next() before the first await with a sync custom key and a sync store', async () => {
    const mw = hitlimit({ limit: 2, store: memoryStore(), key: (c) => c.req.header('x-api-key') || 'anon' })
    const next = vi.fn(async () => {})
    const pending = mw(mockContext({ 'x-api-key': 'a' }), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(await pending).toBeUndefined()
  })

  it('counts per custom key and returns the 429 Response', async () => {
    const mw = hitlimit({ limit: 1, store: memoryStore(), key: (c) => c.req.header('x-api-key') || 'anon' })
    const next = vi.fn(async () => {})
    await mw(mockContext({ 'x-api-key': 'a' }), next)
    const c = mockContext({ 'x-api-key': 'a' })
    const res = await mw(c, next) as Response
    expect(next).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
    expect(Number(c.headers['Retry-After'])).toBeGreaterThan(0)
    await mw(mockContext({ 'x-api-key': 'b' }), next)
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('calls next() before the first await with a sync skip function', async () => {
    const mw = hitlimit({ limit: 1, store: memoryStore(), skip: (c) => c.req.path === '/health' })
    const next = vi.fn(async () => {})
    const a = mw(mockContext({}, '/health'), next)
    expect(next).toHaveBeenCalledTimes(1)
    await a
    const b = mw(mockContext({}, '/api'), next)
    expect(next).toHaveBeenCalledTimes(2)
    await b
    const res = await mw(mockContext({}, '/api'), next) as Response
    expect(res.status).toBe(429)
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('waits for next() before resolving', async () => {
    const mw = hitlimit({ limit: 5, store: memoryStore(), key: () => 'k' })
    let finished = false
    await mw(mockContext(), async () => { await new Promise(r => setTimeout(r, 5)); finished = true })
    expect(finished).toBe(true)
  })
})

describe('Hono: async key/skip and errors', () => {
  const build = (options: HitLimitOptions<any>) => {
    const app = new Hono()
    app.use(hitlimit(options))
    app.get('/', (c) => c.text('OK'))
    app.get('/health', (c) => c.text('OK'))
    return app
  }
  const get = (app: Hono, path = '/', headers: Record<string, string> = {}) =>
    app.request(`http://localhost${path}`, { headers })

  it('still supports an async key function', async () => {
    const app = build({ limit: 1, store: memoryStore(), key: async (c) => c.req.header('x-api-key') || 'anon' })
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(429)
    expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
  })

  it('still supports an async skip function', async () => {
    const app = build({ limit: 1, store: memoryStore(), skip: async (c) => c.req.path === '/health' })
    expect((await get(app, '/health')).status).toBe(200)
    expect((await get(app, '/health')).status).toBe(200)
    expect((await get(app, '/')).status).toBe(200)
    expect((await get(app, '/')).status).toBe(429)
  })

  it('routes a throwing key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    const app = build({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError })
    const res = await get(app)
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('routes a rejecting async key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const app = build({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError })
    expect((await get(app)).status).toBe(200)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('allows the request by default when a sync store throws', async () => {
    const res = await get(build({ store: failingSyncStore() }))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OK')
  })

  it('denies when onStoreError returns deny for a sync store error', async () => {
    const res = await get(build({ store: failingSyncStore(), onStoreError: () => 'deny' }))
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('supports an async onStoreError for a sync store error', async () => {
    expect((await get(build({ store: failingSyncStore(), onStoreError: async () => 'deny' }))).status).toBe(429)
    expect((await get(build({ store: failingSyncStore(), onStoreError: async () => 'allow' }))).status).toBe(200)
  })

  it('works with an async store', async () => {
    const inner = memoryStore()
    const asyncStore: HitLimitStore = {
      hit: async (k, w, l) => inner.hit(k, w, l),
      reset: async (k) => inner.reset(k)
    }
    const app = build({ limit: 1, store: asyncStore })
    const first = await get(app)
    expect(first.status).toBe(200)
    expect(first.headers.get('ratelimit-remaining')).toBe('0')
    expect((await get(app)).status).toBe(429)
  })

  it('lets errors thrown by skip propagate instead of calling onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const app = build({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError })
    expect((await get(app)).status).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
  })

  it('does not send downstream errors to onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const app = new Hono()
    app.use(hitlimit({ store: memoryStore(), key: () => 'k', onStoreError }))
    app.get('/', () => { throw new Error('handler broke') })
    expect((await get(app)).status).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
  })
})
