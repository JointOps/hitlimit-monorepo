import 'reflect-metadata'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { Controller, Get, HttpException, Module, UseGuards } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { HitLimitModule, HitLimitGuard, HitLimit, type HitLimitModuleOptions } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'

// A real Nest app on @nestjs/platform-fastify: the guard receives a FastifyReply, which has
// header()/code()/send() and no setHeader()/status().json().

let handled = 0

@Controller()
class FastifyController {
  @Get('/limited')
  @UseGuards(HitLimitGuard)
  limited() {
    handled++
    return { ok: true }
  }

  @Get('/route')
  @UseGuards(HitLimitGuard)
  @HitLimit({ limit: 1, window: '1m' })
  route() {
    handled++
    return { ok: true }
  }

  @Get('/fail')
  @UseGuards(HitLimitGuard)
  fail() {
    handled++
    throw new HttpException('broken', 500)
  }
}

async function start(options: HitLimitModuleOptions): Promise<NestFastifyApplication> {
  @Module({ imports: [HitLimitModule.register(options)], controllers: [FastifyController] })
  class AppModule {}
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false })
  await app.init()
  await app.getHttpAdapter().getInstance().ready()
  return app
}

describe('Nest on @nestjs/platform-fastify', () => {
  let app: NestFastifyApplication | undefined

  afterEach(async () => {
    handled = 0
    await app?.close()
    app = undefined
  })

  const inject = (url: string) => app!.getHttpAdapter().getInstance().inject({ method: 'GET', url })

  it('simple path: writes the headers and blocks with a 429 (it was silently allowing every request)', async () => {
    app = await start({ limit: 2, window: '1m', key: () => 'k', store: memoryStore() })
    const statuses: number[] = []
    let last: any
    for (let i = 0; i < 3; i++) {
      last = await inject('/limited')
      statuses.push(last.statusCode)
    }
    expect(statuses).toEqual([200, 200, 429])
    expect(handled).toBe(2)
    expect(last.headers['ratelimit-limit']).toBe('2')
    expect(last.headers['ratelimit-remaining']).toBe('0')
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0)
    expect(JSON.parse(last.body)).toMatchObject({ hitlimit: true, limit: 2, remaining: 0 })
  })

  it('allowed responses carry the headers', async () => {
    app = await start({ limit: 5, window: '1m', key: () => 'k', store: memoryStore() })
    const res = await inject('/limited')
    expect(res.statusCode).toBe(200)
    expect(res.headers['ratelimit-remaining']).toBe('4')
    expect(res.headers['retry-after']).toBeUndefined()
  })

  it('full path (tiers): blocks with a 429 and the headers', async () => {
    app = await start({ key: () => 'k', tiers: { free: { limit: 1, window: '1m' } }, tier: () => 'free', store: memoryStore() })
    expect((await inject('/limited')).statusCode).toBe(200)
    const blocked = await inject('/limited')
    expect(blocked.statusCode).toBe(429)
    expect(blocked.headers['ratelimit-remaining']).toBe('0')
    expect(JSON.parse(blocked.body).hitlimit).toBe(true)
    expect(handled).toBe(1)
  })

  it('per-route @HitLimit counter works on Fastify', async () => {
    app = await start({ limit: 100, key: () => 'k', store: memoryStore() })
    expect((await inject('/route')).statusCode).toBe(200)
    expect((await inject('/route')).statusCode).toBe(429)
    expect((await inject('/limited')).statusCode).toBe(200)
  })

  it('skipFailedRequests refunds from the raw response once it is sent', async () => {
    app = await start({ limit: 2, window: '1m', key: () => 'k', skipFailedRequests: true, store: memoryStore() })
    for (let i = 0; i < 4; i++) expect((await inject('/fail')).statusCode).toBe(500)
    expect(handled).toBe(4)
    // the failures were refunded, so two successful requests still fit
    expect((await inject('/limited')).statusCode).toBe(200)
    expect((await inject('/limited')).statusCode).toBe(200)
    expect((await inject('/limited')).statusCode).toBe(429)
  })

  it("onStoreError 'deny' answers 429 through the FastifyReply", async () => {
    const store = memoryStore()
    store.hit = () => { throw new Error('store down') }
    app = await start({ limit: 2, key: () => 'k', store, onStoreError: () => 'deny' })
    const res = await inject('/limited')
    expect(res.statusCode).toBe(429)
    expect(JSON.parse(res.body)).toEqual({ hitlimit: true, message: 'Rate limit error' })
    expect(handled).toBe(0)
  })

  it('queue: a waiting request is admitted when the window resets, on the raw response', async () => {
    app = await start({ limit: 1, window: '1s', key: () => 'k', queue: { maxWait: '3s' }, store: memoryStore() })
    expect((await inject('/limited')).statusCode).toBe(200)
    const started = Date.now()
    const second = await inject('/limited')
    expect(second.statusCode).toBe(200)
    expect(Date.now() - started).toBeGreaterThan(200)
    expect(handled).toBe(2)
  })

  it('queue: a client that disconnects while waiting leaves the queue (Fastify raw response close)', async () => {
    app = await start({ limit: 1, window: '1s', key: () => 'k', queue: { maxWait: '5s' }, store: memoryStore() })
    await app.listen(0, '127.0.0.1')
    const base = await app.getUrl()
    expect((await fetch(base + '/limited')).status).toBe(200)
    const ac = new AbortController()
    const waiting = fetch(base + '/limited', { signal: ac.signal }).then(r => r.status, () => 'aborted')
    setTimeout(() => ac.abort(), 150)
    expect(await waiting).toBe('aborted')
    await new Promise(r => setTimeout(r, 1300))
    // the aborted request never reached the handler and did not take the new window's slot
    expect(handled).toBe(1)
    expect((await fetch(base + '/limited')).status).toBe(200)
  })
})

describe('Nest: an error while writing the response is not a store error', () => {
  const contextWith = (res: unknown): any => ({
    getHandler: () => function routeHandler() {},
    getClass: () => Object,
    switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
  })

  it('simple path: a response the guard cannot write to fails the request instead of allowing it', async () => {
    const { HitLimitGuard: Guard } = await import('../../src/nest.js')
    const onStoreError = vi.fn(() => 'allow' as const)
    const guard = new Guard({ limit: 1, key: () => 'k', onStoreError })
    await expect(async () => guard.canActivate(contextWith({}))).rejects.toThrow(TypeError)
    expect(onStoreError).not.toHaveBeenCalled()
  })

  it('full path: same', async () => {
    const { HitLimitGuard: Guard } = await import('../../src/nest.js')
    const onStoreError = vi.fn(() => 'allow' as const)
    const guard = new Guard({ key: () => 'k', tiers: { a: { limit: 1 } }, tier: () => 'a', onStoreError })
    await expect(async () => guard.canActivate(contextWith({}))).rejects.toThrow(TypeError)
    expect(onStoreError).not.toHaveBeenCalled()
  })
})
