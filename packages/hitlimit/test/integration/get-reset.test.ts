// limiter.get(keyOrReq) / limiter.reset(keyOrReq) / limiter.consume(key) through every Node
// adapter: reading does not count, unknown keys are null, reset clears, a request resolves the
// same key the middleware used (default key, group prefix included), and consume shares the
// middleware's count.
import 'reflect-metadata'
import { describe, it, expect, afterEach } from 'vitest'
import http from 'http'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import Koa from 'koa'
import { H3 } from 'h3'
import request from 'supertest'
import { Reflector } from '@nestjs/core'
import { hitlimit as expressLimit } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { createHitLimit as createWebLimit } from '../../src/web.js'
import { HitLimitGuard, HitLimitService, HitLimit } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitInfo, HitLimitStore } from '@joint-ops/hitlimit-types'

interface Controls {
  get(keyOrReq: any): Promise<HitLimitInfo | null>
  reset(keyOrReq: any): Promise<void> | void
  consume(key: string, options?: { cost?: number }): Promise<{ allowed: boolean; info: HitLimitInfo | null }>
}
interface Started {
  /** One request; resolves to the status */
  send: () => Promise<number>
  controls: Controls
  /** The request object (in this adapter's shape) the handler saw last */
  lastRequest: () => unknown
  close?: () => Promise<void>
}
type Driver = (options: any) => Promise<Started>

const drivers: Record<string, Driver> = {
  Express: async (options) => {
    let last: unknown
    const limiter = expressLimit(options)
    const app = express()
    app.use(limiter)
    app.get('/', (req, res) => { last = req; res.send('ok') })
    return { send: async () => (await request(app).get('/')).status, controls: limiter, lastRequest: () => last }
  },
  Fastify: async (options) => {
    let last: unknown
    const app = Fastify()
    await app.register(fastifyLimit, options)
    app.get('/', (req) => { last = req; return 'ok' })
    await app.ready()
    return {
      send: async () => (await app.inject({ method: 'GET', url: '/' })).statusCode,
      controls: app.hitlimit,
      lastRequest: () => last,
      close: () => app.close()
    }
  },
  Hono: async (options) => {
    let last: unknown
    const limiter = honoLimit({ trustProxy: 1, ...options })
    const app = new Hono()
    app.use(limiter)
    app.get('/', (c) => { last = c; return c.text('ok') })
    return {
      send: async () => (await app.request('http://localhost/', { headers: { 'x-forwarded-for': '7.7.7.7' } })).status,
      controls: limiter,
      lastRequest: () => last
    }
  },
  Koa: async (options) => {
    let last: unknown
    const limiter = koaLimit(options)
    const app = new Koa()
    app.use(limiter)
    app.use((ctx) => { last = ctx; ctx.body = 'ok' })
    const server = app.callback()
    return { send: async () => (await request(server).get('/')).status, controls: limiter, lastRequest: () => last }
  },
  h3: async (options) => {
    let last: unknown
    const limiter = h3Limit({ trustProxy: 1, ...options })
    const app = new H3({ silent: true } as any)
    app.use(limiter)
    app.get('/', (event) => { last = event; return 'ok' })
    return {
      send: async () => (await Promise.resolve(app.request('/', { headers: { 'x-forwarded-for': '7.7.7.7' } }))).status,
      controls: limiter,
      lastRequest: () => last
    }
  },
  'Node createHitLimit': async (options) => {
    const limiter = createNodeLimit(options)
    const req = { socket: { remoteAddress: '1.2.3.4' }, headers: {} } as unknown as http.IncomingMessage
    return { send: async () => ((await limiter.check(req)).allowed ? 200 : 429), controls: limiter, lastRequest: () => req }
  },
  'Web createHitLimit': async (options) => {
    const limiter = createWebLimit({ trustProxy: 1, ...options })
    const req = () => new Request('http://localhost/', { headers: { 'x-forwarded-for': '7.7.7.7' } })
    return { send: async () => ((await limiter.check(req())) ? 429 : 200), controls: limiter, lastRequest: req }
  },
  'Nest (HitLimitService)': async (options) => {
    const guard = new HitLimitGuard(options, new Reflector())
    const service = new HitLimitService(options)
    const req = { ip: '1.2.3.4', headers: {} }
    const send = async () => {
      let status = 200
      const res: any = { setHeader() {}, status(code: number) { status = code; return res }, json() { return res } }
      const context: any = {
        getHandler: () => function route() {},
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => res })
      }
      return (await guard.canActivate(context)) ? 200 : status
    }
    return { send, controls: service, lastRequest: () => req }
  }
}

describe.each(Object.entries(drivers))('get / reset: %s', (_name, driver) => {
  let close: (() => Promise<void>) | undefined
  const start = async (options: any) => {
    const started = await driver({ store: memoryStore(), ...options })
    close = started.close
    return started
  }
  afterEach(async () => { await close?.(); close = undefined })

  it('get(key) reads without counting; unknown keys are null', async () => {
    const { send, controls } = await start({ limit: 3, window: '1m', key: () => 'client' })
    await send()
    await send()
    expect(await controls.get('client')).toMatchObject({ limit: 3, remaining: 1, key: 'client' })
    expect(await controls.get('client')).toMatchObject({ remaining: 1 })
    expect(await controls.get('someone-else')).toBeNull()
    expect(await send()).toBe(200)
    expect(await send()).toBe(429)
  })

  it('reset(key) clears the client; get is null and the next request passes', async () => {
    const { send, controls } = await start({ limit: 1, key: () => 'client' })
    await send()
    expect(await send()).toBe(429)
    await controls.reset('client')
    expect(await controls.get('client')).toBeNull()
    expect(await send()).toBe(200)
  })

  it('a request resolves the same key the middleware used (default key, static group)', async () => {
    const store = memoryStore()
    const { send, controls, lastRequest } = await start({ limit: 2, group: 'api', store })
    expect(await send()).toBe(200)
    const info = await controls.get(lastRequest())
    expect(info).toMatchObject({ limit: 2, remaining: 1, group: 'api' })
    expect(info!.key.startsWith('group:api:')).toBe(true)
    expect(store.peek!(info!.key)).toMatchObject({ count: 1 })
    // the string form is the key without the group prefix
    expect(await controls.get(info!.key.slice('group:api:'.length))).toMatchObject({ key: info!.key })
    await send()
    expect(await send()).toBe(429)
    await controls.reset(lastRequest())
    expect(store.peek!(info!.key)).toBeNull()
    expect(await send()).toBe(200)
  })

  it('works with sliding window, token bucket and limits', async () => {
    for (const options of [
      { limit: 2, window: '1m', algorithm: 'sliding-window' },
      { limit: 2, window: '1h', algorithm: 'token-bucket' },
      { limits: [{ limit: 2, window: '1m' }, { limit: 5, window: '1h' }] }
    ]) {
      await close?.()
      const { send, controls } = await start({ ...options, key: () => 'client' })
      await send()
      expect(await controls.get('client')).toMatchObject({ limit: 2, remaining: 1 })
      await send()
      expect(await send()).toBe(429)
      await controls.reset('client')
      expect(await controls.get('client')).toBeNull()
      expect(await send()).toBe(200)
    }
  })

  it('consume(key) counts in the same count as the requests', async () => {
    const { send, controls } = await start({ limit: 3, window: '1m', group: 'api', key: () => 'client' })
    await send()
    expect(await controls.consume('client')).toMatchObject({ allowed: true, info: { limit: 3, remaining: 1, key: 'group:api:client' } })
    expect(await controls.consume('client')).toMatchObject({ allowed: true, info: { remaining: 0 } })
    expect(await send()).toBe(429)
    expect(await controls.consume('client')).toMatchObject({ allowed: false, info: { remaining: 0 } })
    expect(await controls.get('client')).toMatchObject({ remaining: 0 })
    await controls.reset('client')
    expect(await controls.consume('client', { cost: 2 })).toMatchObject({ allowed: true, info: { remaining: 1 } })
  })

  it('get on a store without peek throws a ConfigError when called', async () => {
    const inner = memoryStore()
    const store: HitLimitStore = { hit: (k, w, l) => inner.hit(k, w, l), reset: (k) => inner.reset(k) }
    const { send, controls } = await start({ limit: 2, key: () => 'client', store })
    expect(await send()).toBe(200)
    await expect(controls.get('client')).rejects.toThrow('get() needs a store that supports reading a key without consuming it')
  })
})

describe('Express: properties on the middleware', () => {
  it('hitlimit() returns a function with get and reset', () => {
    const limiter = expressLimit()
    expect(typeof limiter).toBe('function')
    expect(typeof limiter.get).toBe('function')
    expect(typeof limiter.reset).toBe('function')
  })

  it('reset with a memory store and a string key is done when the call returns', async () => {
    const limiter = expressLimit({ limit: 1, key: () => 'k' })
    const app = express()
    app.use(limiter)
    app.get('/', (_req, res) => { res.send('ok') })
    await request(app).get('/')
    limiter.reset('k')
    expect((await request(app).get('/')).status).toBe(200)
  })
})

describe('Fastify: two limiters in one scope', () => {
  it('fastify.hitlimit belongs to the first; registering a second does not throw', async () => {
    const app = Fastify()
    await app.register(fastifyLimit, { limit: 5, key: () => 'a' })
    await app.register(fastifyLimit, { limit: 1, key: () => 'b' })
    app.get('/', () => 'ok')
    await app.inject('/')
    expect(await app.hitlimit.get('a')).toMatchObject({ limit: 5, remaining: 4 })
    await app.close()
  })
})

describe('Nest: per-route counters', () => {
  it('route reads a handler\'s own counter; reset clears every counter for the key', async () => {
    class LoginController { login() {} list() {} }
    HitLimit({ limit: 2 })(LoginController.prototype, 'login', Object.getOwnPropertyDescriptor(LoginController.prototype, 'login')!)
    const options = { limit: 10, key: () => 'client', store: memoryStore() }
    const guard = new HitLimitGuard(options, new Reflector())
    const service = new HitLimitService(options)
    const call = async (handler: string) => {
      let status = 200
      const res: any = { setHeader() {}, status(code: number) { status = code; return res }, json() { return res } }
      const context: any = {
        getHandler: () => (LoginController.prototype as any)[handler],
        getClass: () => LoginController,
        switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
      }
      return (await guard.canActivate(context)) ? 200 : status
    }
    await call('login')
    await call('list')
    expect(await service.get('client')).toMatchObject({ limit: 10, remaining: 9 })
    expect(await service.get('client', 'LoginController.login')).toMatchObject({ limit: 2, remaining: 1, key: 'LoginController.login:client' })
    expect(await service.get('client', 'NoSuch.route')).toBeNull()
    await call('login')
    expect(await call('login')).toBe(429)
    await service.reset('client')
    expect(await service.get('client')).toBeNull()
    expect(await service.get('client', 'LoginController.login')).toBeNull()
    expect(await call('login')).toBe(200)
  })

  it('consume counts the module counter, or a route\'s with route; an unknown route is a ConfigError', async () => {
    class SignupController { signup() {} }
    HitLimit({ limit: 2 })(SignupController.prototype, 'signup', Object.getOwnPropertyDescriptor(SignupController.prototype, 'signup')!)
    const options = { limit: 10, key: () => 'client', store: memoryStore() }
    const guard = new HitLimitGuard(options, new Reflector())
    const service = new HitLimitService(options)
    const res: any = { setHeader() {}, status() { return res }, json() { return res } }
    await guard.canActivate({
      getHandler: () => SignupController.prototype.signup,
      getClass: () => SignupController,
      switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
    } as any)
    expect(await service.consume('client')).toMatchObject({ allowed: true, info: { limit: 10, remaining: 9 } })
    expect(await service.consume('client', {}, 'SignupController.signup')).toMatchObject({ allowed: true, info: { limit: 2, remaining: 0, key: 'SignupController.signup:client' } })
    expect(await guard.consume('client', {}, 'SignupController.signup')).toMatchObject({ allowed: false })
    await expect(service.consume('client', {}, 'NoSuch.route')).rejects.toThrow("consume(): no limiter for route 'NoSuch.route'")
  })
})
