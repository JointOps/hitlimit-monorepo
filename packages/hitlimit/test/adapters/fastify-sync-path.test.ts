import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { hitlimit } from '../../src/fastify.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'

// Registers the plugin on a stub instance and returns the onRequest hook it adds,
// so the hook can be called directly and its synchronous behaviour observed.
async function captureHook(options: HitLimitOptions<any>) {
  const hooks: Function[] = []
  const fake: any = {
    addHook: (name: string, fn: Function) => { if (name === 'onRequest') hooks.push(fn) },
    hasDecorator: () => false,
    decorate: () => {}
  }
  await (hitlimit as any)(fake, options)
  expect(hooks).toHaveLength(1)
  return hooks[0] as (req: any, reply: any, done: (err?: unknown) => void) => unknown
}

function mockReply() {
  const reply: any = {
    headers: {} as Record<string, unknown>,
    statusCode: 200,
    body: undefined as unknown,
    header(k: string, v: unknown) { reply.headers[k] = v; return reply },
    status(code: number) { reply.statusCode = code; return reply },
    send(body: unknown) { reply.body = body; return reply }
  }
  return reply
}

const req = (extra: Record<string, unknown> = {}) => ({ ip: '1.2.3.4', url: '/', headers: {}, ...extra })

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

describe('Fastify: synchronous hook', () => {
  it('calls done() before returning with a sync custom key and a sync store', async () => {
    const hook = await captureHook({ limit: 2, store: memoryStore(), key: (r: any) => r.headers['x-api-key'] })
    const done = vi.fn()
    const ret = hook(req({ headers: { 'x-api-key': 'a' } }), mockReply(), done)
    expect(done).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledWith()
    expect(ret).toBeUndefined()
  })

  it('counts per custom key and replies 429 without calling done', async () => {
    const hook = await captureHook({ limit: 1, store: memoryStore(), key: (r: any) => r.headers['x-api-key'] })
    const done = vi.fn()
    hook(req({ headers: { 'x-api-key': 'a' } }), mockReply(), done)
    const reply = mockReply()
    hook(req({ headers: { 'x-api-key': 'a' } }), reply, done)
    expect(done).toHaveBeenCalledTimes(1)
    expect(reply.statusCode).toBe(429)
    expect(reply.body).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
    expect(reply.headers['Retry-After']).toBeGreaterThan(0)
    hook(req({ headers: { 'x-api-key': 'b' } }), mockReply(), done)
    expect(done).toHaveBeenCalledTimes(2)
  })

  it('calls done() synchronously with a sync skip function', async () => {
    const hook = await captureHook({ limit: 1, store: memoryStore(), skip: (r: any) => r.url === '/health' })
    const done = vi.fn()
    expect(hook(req({ url: '/health' }), mockReply(), done)).toBeUndefined()
    expect(hook(req({ url: '/health' }), mockReply(), done)).toBeUndefined()
    expect(done).toHaveBeenCalledTimes(2)

    expect(hook(req(), mockReply(), done)).toBeUndefined()
    expect(done).toHaveBeenCalledTimes(3)
    const reply = mockReply()
    hook(req(), reply, done)
    expect(done).toHaveBeenCalledTimes(3)
    expect(reply.statusCode).toBe(429)
  })

  it('never returns a promise (a callback hook that also returns one would continue twice)', async () => {
    const hook = await captureHook({ limit: 5, store: memoryStore(), key: async () => 'k', skip: async () => false })
    const done = vi.fn()
    expect(hook(req(), mockReply(), done)).toBeUndefined()
    await new Promise(r => setTimeout(r, 0))
    expect(done).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledWith()
  })

  it('keeps the default key synchronous', async () => {
    const hook = await captureHook({ limit: 1, store: memoryStore() })
    const done = vi.fn()
    expect(hook(req(), mockReply(), done)).toBeUndefined()
    expect(done).toHaveBeenCalledTimes(1)
  })
})

describe('Fastify: async key/skip and errors', () => {
  let app: FastifyInstance
  afterEach(async () => { await app.close() })

  const build = async (options: HitLimitOptions<any>) => {
    app = Fastify()
    await app.register(hitlimit, options)
    app.get('/', () => 'OK')
    app.get('/health', () => 'OK')
    return app
  }

  it('still supports an async key function', async () => {
    await build({ limit: 1, store: memoryStore(), key: async (r: any) => r.headers['x-api-key'] })
    expect((await app.inject({ url: '/', headers: { 'x-api-key': 'a' } })).statusCode).toBe(200)
    expect((await app.inject({ url: '/', headers: { 'x-api-key': 'a' } })).statusCode).toBe(429)
    expect((await app.inject({ url: '/', headers: { 'x-api-key': 'b' } })).statusCode).toBe(200)
  })

  it('still supports an async skip function', async () => {
    await build({ limit: 1, store: memoryStore(), skip: async (r: any) => r.url === '/health' })
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200)
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200)
    expect((await app.inject({ url: '/' })).statusCode).toBe(200)
    expect((await app.inject({ url: '/' })).statusCode).toBe(429)
  })

  it('routes a throwing key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    await build({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError })
    const res = await app.inject({ url: '/' })
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(429)
    expect(res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('routes a rejecting async key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    await build({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError })
    expect((await app.inject({ url: '/' })).statusCode).toBe(200)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('allows the request by default when a sync store throws', async () => {
    await build({ store: failingSyncStore() })
    const res = await app.inject({ url: '/' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('OK')
  })

  it('denies when onStoreError returns deny for a sync store error', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    await build({ store: failingSyncStore(), onStoreError })
    const res = await app.inject({ url: '/' })
    expect(res.statusCode).toBe(429)
    expect(res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
    expect(onStoreError.mock.calls[0][0]).toBeInstanceOf(Error)
  })

  it('supports an async onStoreError for a sync store error', async () => {
    await build({ store: failingSyncStore(), onStoreError: async () => 'deny' })
    expect((await app.inject({ url: '/' })).statusCode).toBe(429)
  })

  it('supports an async onStoreError that allows', async () => {
    await build({ store: failingSyncStore(), onStoreError: async () => 'allow' })
    expect((await app.inject({ url: '/' })).statusCode).toBe(200)
  })

  it('fails the request with 500 when onStoreError itself throws (sync and async store)', async () => {
    await build({ store: failingSyncStore(), onStoreError: () => { throw new Error('handler broke') } })
    expect((await app.inject({ url: '/' })).statusCode).toBe(500)
    await app.close()
    const rejecting: HitLimitStore = { hit: async () => { throw new Error('down') }, reset: async () => {} }
    await build({ store: rejecting, onStoreError: () => { throw new Error('handler broke') } })
    expect((await app.inject({ url: '/' })).statusCode).toBe(500)
  })

  it('works with an async store', async () => {
    const inner = memoryStore()
    const asyncStore: HitLimitStore = {
      hit: async (k, w, l) => inner.hit(k, w, l),
      reset: async (k) => inner.reset(k)
    }
    await build({ limit: 1, store: asyncStore })
    const first = await app.inject({ url: '/' })
    expect(first.statusCode).toBe(200)
    expect(first.headers['ratelimit-remaining']).toBe('0')
    expect((await app.inject({ url: '/' })).statusCode).toBe(429)
  })

  it('lets errors thrown by skip propagate instead of calling onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    await build({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError })
    expect((await app.inject({ url: '/' })).statusCode).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
  })

  it('lets a rejecting async skip propagate', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    await build({ store: memoryStore(), skip: async () => { throw new Error('skip broke') }, onStoreError })
    expect((await app.inject({ url: '/' })).statusCode).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
  })

  it('does not send route handler errors to onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    app = Fastify()
    await app.register(hitlimit, { store: memoryStore(), key: () => 'k', onStoreError })
    app.get('/', () => { throw new Error('handler broke') })
    expect((await app.inject({ url: '/' })).statusCode).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
  })
})
