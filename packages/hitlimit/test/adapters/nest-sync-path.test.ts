import 'reflect-metadata'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Test } from '@nestjs/testing'
import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import request from 'supertest'
import { HitLimitModule, HitLimitGuard, HitLimit, HITLIMIT_ROUTE_OPTIONS, type HitLimitModuleOptions } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'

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

const req = (extra: Record<string, unknown> = {}) => ({ ip: '1.2.3.4', url: '/', headers: {}, ...extra }) as any

// A route handler, optionally carrying @HitLimit() route options
function handler(routeOptions?: HitLimitOptions<any>) {
  const fn = function routeHandler() {}
  if (routeOptions) Reflect.defineMetadata(HITLIMIT_ROUTE_OPTIONS, routeOptions, fn)
  return fn
}

function ctx(h: Function, request: any, response: any): any {
  return {
    getHandler: () => h,
    getClass: () => Object,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response })
  }
}

const guard = (options: HitLimitModuleOptions, reflector = new Reflector()) => new HitLimitGuard(options, reflector)

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

describe('Nest: guard returns a boolean when everything is synchronous', () => {
  it('honours a module-level key with a sync store (and stays synchronous)', () => {
    const g = guard({ limit: 1, store: memoryStore(), key: (r) => r.headers['x-api-key'] as string })
    const h = handler()
    const a = g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), mockRes()))
    expect(a).toBe(true)
    // a different key is a different counter
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'b' } }), mockRes()))).toBe(true)
    const res = mockRes()
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), res))).toBe(false)
    expect(res.statusCode).toBe(429)
    expect(res.body).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
  })

  it('honours a module-level key on a route with @HitLimit options that do not set a key', () => {
    const g = guard({ store: memoryStore(), key: (r) => r.headers['x-api-key'] as string })
    const h = handler({ limit: 1 })
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), mockRes()))).toBe(true)
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'b' } }), mockRes()))).toBe(true)
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), mockRes()))).toBe(false)
  })

  it('returns a boolean with a sync route-level key', () => {
    const g = guard({ store: memoryStore() })
    const h = handler({ limit: 1, key: (r: any) => r.headers['x-api-key'] })
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), mockRes()))).toBe(true)
    const res = mockRes()
    expect(g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), res))).toBe(false)
    expect(res.statusCode).toBe(429)
    expect(res.headers['Retry-After']).toBeGreaterThan(0)
  })

  it('returns a boolean with a sync skip function', () => {
    const g = guard({ limit: 1, store: memoryStore(), skip: (r) => r.url === '/health' })
    const h = handler()
    expect(g.canActivate(ctx(h, req({ url: '/health' }), mockRes()))).toBe(true)
    expect(g.canActivate(ctx(h, req({ url: '/health' }), mockRes()))).toBe(true)
    expect(g.canActivate(ctx(h, req(), mockRes()))).toBe(true)
    expect(g.canActivate(ctx(h, req(), mockRes()))).toBe(false)
  })

  it('keeps the default key synchronous', () => {
    const g = guard({ limit: 1, store: memoryStore() })
    const h = handler()
    expect(g.canActivate(ctx(h, req(), mockRes()))).toBe(true)
    expect(g.canActivate(ctx(h, req(), mockRes()))).toBe(false)
  })
})

describe('Nest: async key/skip and errors', () => {
  it('still supports an async key function', async () => {
    const g = guard({ limit: 1, store: memoryStore(), key: async (r) => r.headers['x-api-key'] as string })
    const h = handler()
    const first = g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), mockRes()))
    expect(first).toBeInstanceOf(Promise)
    expect(await first).toBe(true)
    const res = mockRes()
    expect(await g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'a' } }), res))).toBe(false)
    expect(res.statusCode).toBe(429)
    expect(await g.canActivate(ctx(h, req({ headers: { 'x-api-key': 'b' } }), mockRes()))).toBe(true)
  })

  it('still supports an async skip function', async () => {
    const g = guard({ limit: 1, store: memoryStore(), skip: async (r) => r.url === '/health' })
    const h = handler()
    expect(await g.canActivate(ctx(h, req({ url: '/health' }), mockRes()))).toBe(true)
    expect(await g.canActivate(ctx(h, req({ url: '/health' }), mockRes()))).toBe(true)
    expect(await g.canActivate(ctx(h, req(), mockRes()))).toBe(true)
    expect(await g.canActivate(ctx(h, req(), mockRes()))).toBe(false)
  })

  it('routes a throwing key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    const g = guard({ store: memoryStore(), key: () => { throw new Error('bad key') }, onStoreError })
    const res = mockRes()
    expect(await g.canActivate(ctx(handler(), req(), res))).toBe(false)
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(429)
    expect(res.body).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('routes a rejecting async key function through onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const g = guard({ store: memoryStore(), key: async () => { throw new Error('bad key') }, onStoreError })
    expect(await g.canActivate(ctx(handler(), req(), mockRes()))).toBe(true)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('allows by default when a sync store throws', async () => {
    const g = guard({ store: failingSyncStore() })
    expect(await g.canActivate(ctx(handler(), req(), mockRes()))).toBe(true)
  })

  it('denies when onStoreError returns deny for a sync store error', async () => {
    const onStoreError = vi.fn(() => 'deny' as const)
    const g = guard({ store: failingSyncStore(), onStoreError })
    const res = mockRes()
    expect(await g.canActivate(ctx(handler(), req(), res))).toBe(false)
    expect(res.statusCode).toBe(429)
    expect(res.body).toEqual({ hitlimit: true, message: 'Rate limit error' })
    expect(onStoreError.mock.calls[0][0]).toBeInstanceOf(Error)
  })

  it('supports an async onStoreError for a sync store error', async () => {
    const g = guard({ store: failingSyncStore(), onStoreError: async () => 'deny' })
    const res = mockRes()
    expect(await g.canActivate(ctx(handler(), req(), res))).toBe(false)
    expect(res.statusCode).toBe(429)
  })

  it('works with an async store', async () => {
    const inner = memoryStore()
    const asyncStore: HitLimitStore = {
      hit: async (k, w, l) => inner.hit(k, w, l),
      reset: async (k) => inner.reset(k)
    }
    const g = guard({ limit: 1, store: asyncStore })
    const h = handler()
    const res = mockRes()
    expect(await g.canActivate(ctx(h, req(), res))).toBe(true)
    expect(String(res.headers['RateLimit-Remaining'])).toBe('0')
    expect(await g.canActivate(ctx(h, req(), mockRes()))).toBe(false)
  })

  it('lets errors thrown by skip propagate instead of calling onStoreError', async () => {
    const onStoreError = vi.fn(() => 'allow' as const)
    const g = guard({ store: memoryStore(), skip: () => { throw new Error('skip broke') }, onStoreError })
    await expect(async () => g.canActivate(ctx(handler(), req(), mockRes()))).rejects.toThrow('skip broke')
    expect(onStoreError).not.toHaveBeenCalled()
  })
})

describe('Nest: per-route options are resolved once per handler', () => {
  it('reads route metadata once per handler and keeps per-route behaviour', () => {
    const reflector = new Reflector()
    const get = vi.spyOn(reflector, 'get')
    const g = guard({ limit: 100, store: memoryStore() }, reflector)
    const strict = handler({ limit: 1, store: memoryStore() })
    const loose = handler({ limit: 3, store: memoryStore(), headers: { legacy: false } })
    const plain = handler()

    const results = (h: Function, n: number) => {
      const out: { ok: unknown, res: any }[] = []
      for (let i = 0; i < n; i++) {
        const res = mockRes()
        out.push({ ok: g.canActivate(ctx(h, req(), res)), res })
      }
      return out
    }

    const s = results(strict, 2)
    expect(s.map(r => r.ok)).toEqual([true, false])
    expect(s[0].res.headers['RateLimit-Limit']).toBe(1)
    expect(s[0].res.headers['X-RateLimit-Limit']).toBe(1)

    const l = results(loose, 4)
    expect(l.map(r => r.ok)).toEqual([true, true, true, false])
    expect(l[0].res.headers['RateLimit-Limit']).toBe(3)
    expect(l[0].res.headers['X-RateLimit-Limit']).toBeUndefined()

    const p = results(plain, 2)
    expect(p.map(r => r.ok)).toEqual([true, true])
    expect(p[0].res.headers['RateLimit-Limit']).toBe(100)

    // strict is still blocked after the other routes ran
    expect(results(strict, 1)[0].ok).toBe(false)

    const handlersRead = get.mock.calls.map(c => c[1])
    expect(handlersRead.filter(h => h === strict)).toHaveLength(1)
    expect(handlersRead.filter(h => h === loose)).toHaveLength(1)
    expect(handlersRead.filter(h => h === plain)).toHaveLength(1)
  })
})

describe('Nest: module-level key end to end', () => {
  let app: INestApplication
  afterEach(async () => { if (app) await app.close() })

  it('uses the key from HitLimitModule.register with a sync store', async () => {
    @Controller()
    class KeyController {
      @Get('/')
      @UseGuards(HitLimitGuard)
      index() { return { message: 'OK' } }

      @Get('/route')
      @HitLimit({ limit: 1 })
      @UseGuards(HitLimitGuard)
      route() { return { message: 'OK' } }
    }

    const module = await Test.createTestingModule({
      imports: [HitLimitModule.register({
        limit: 1,
        store: memoryStore(),
        key: (r) => (r.headers['x-user-id'] as string) || 'anonymous'
      })],
      controllers: [KeyController]
    }).compile()
    app = module.createNestApplication()
    await app.init()

    const server = app.getHttpServer()
    expect((await request(server).get('/').set('X-User-Id', 'u1')).status).toBe(200)
    expect((await request(server).get('/').set('X-User-Id', 'u2')).status).toBe(200)
    const blocked = await request(server).get('/').set('X-User-Id', 'u1')
    expect(blocked.status).toBe(429)
    expect(blocked.body.hitlimit).toBe(true)
  })
})
