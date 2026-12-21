// skipSuccessfulRequests / skipFailedRequests through every Node adapter, end to end:
// the response status decides the refund; aborted responses are not refunded and leave
// no listener behind; refund errors go to logger.warn, never to the client.
import 'reflect-metadata'
import { describe, it, expect, afterEach } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import { EventEmitter } from 'events'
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
import { createHitLimit as createWebLimit, withHitLimit } from '../../src/web.js'
import { HitLimitGuard } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitLogger, HitLimitStore } from '@joint-ops/hitlimit-types'

/** Sends one request whose handler answers `status`; resolves to the status the client got. */
type Send = (status: number) => Promise<number>
interface Driver {
  start: (options: any) => Promise<{ send: Send; close?: () => Promise<void> }>
}

const statusHeader = (status: number) => ({ 'x-status': String(status) })

const drivers: Record<string, Driver> = {
  Express: {
    start: async (options) => {
      const app = express()
      app.use(expressLimit(options))
      app.get('/', (req, res) => { res.status(Number(req.headers['x-status'])).send('x') })
      return { send: async (status) => (await request(app).get('/').set(statusHeader(status))).status }
    }
  },
  Fastify: {
    start: async (options) => {
      const app = Fastify()
      await app.register(fastifyLimit, options)
      app.get('/', (req, reply) => { reply.status(Number(req.headers['x-status'])).send('x') })
      return {
        send: async (status) => (await app.inject({ method: 'GET', url: '/', headers: statusHeader(status) })).statusCode,
        close: () => app.close()
      }
    }
  },
  Hono: {
    start: async (options) => {
      const app = new Hono()
      app.use(honoLimit(options))
      app.get('/', (c) => c.text('x', Number(c.req.header('x-status')) as any))
      return { send: async (status) => (await app.request('http://localhost/', { headers: statusHeader(status) })).status }
    }
  },
  Koa: {
    start: async (options) => {
      const app = new Koa()
      app.use(koaLimit(options))
      app.use((ctx) => { ctx.status = Number(ctx.get('x-status')); ctx.body = 'x' })
      const server = app.callback()
      return { send: async (status) => (await request(server).get('/').set(statusHeader(status))).status }
    }
  },
  h3: {
    start: async (options) => {
      const app = new H3({ silent: true } as any)
      app.use(h3Limit(options))
      app.get('/', (event) => { event.res.status = Number(event.req.headers.get('x-status')); return 'x' })
      return { send: async (status) => (await Promise.resolve(app.request('/', { headers: statusHeader(status) }))).status }
    }
  },
  'Node createHitLimit + refund(req, status)': {
    start: async (options) => {
      const limiter = createNodeLimit(options)
      return {
        send: async (status) => {
          const req = { socket: { remoteAddress: '1.2.3.4' }, headers: {} } as unknown as http.IncomingMessage
          const result = await limiter.check(req)
          if (!result.allowed) return 429
          if (options.skipSuccessfulRequests || options.skipFailedRequests) await limiter.refund(req, status)
          return status
        }
      }
    }
  },
  'Web createHitLimit + refund(request, status)': {
    start: async (options) => {
      const limiter = createWebLimit(options)
      return {
        send: async (status) => {
          const req = new Request('http://localhost/')
          const blocked = await limiter.check(req)
          if (blocked) return blocked.status
          if (options.skipSuccessfulRequests || options.skipFailedRequests) await limiter.refund(req, status)
          return status
        }
      }
    }
  },
  'Web withHitLimit': {
    start: async (options) => {
      const handler = withHitLimit(options, (req: Request) => new Response('x', { status: Number(req.headers.get('x-status')) }))
      return { send: async (status) => (await handler(new Request('http://localhost/', { headers: statusHeader(status) }))).status }
    }
  },
  Nest: {
    start: async (options) => {
      const guard = new HitLimitGuard(options, new Reflector())
      const handler = function routeHandler() {}
      return {
        send: async (status) => {
          let sent = 200
          const res: any = Object.assign(new EventEmitter(), {
            statusCode: 200,
            setHeader() {},
            status(code: number) { sent = code; return res },
            json() { return res }
          })
          const context: any = {
            getHandler: () => handler,
            getClass: () => Object,
            switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
          }
          const allowed = await guard.canActivate(context)
          if (!allowed) return sent
          res.statusCode = status
          res.emit('finish')
          res.emit('close')
          return status
        }
      }
    }
  }
}

const times = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value)

function recordingLogger() {
  const warns: string[] = []
  const logger: HitLimitLogger = { debug() {}, info() {}, error() {}, warn(message) { warns.push(message) } }
  return { logger, warns }
}

// Refunds fail; counting works
function refundFailingStore(): HitLimitStore {
  const inner = memoryStore()
  return {
    supportsCost: true,
    peek: (k) => inner.peek!(k),
    hit: (k, w, l, c = 1) => { if (c < 0) throw new Error('refund down'); return inner.hit(k, w, l, c) },
    reset: (k) => inner.reset(k)
  }
}

describe.each(Object.entries(drivers))('skip by response status: %s', (_name, driver) => {
  let close: (() => Promise<void>) | undefined
  const start = async (options: any) => {
    const started = await driver.start({ key: () => 'client', store: memoryStore(), ...options })
    close = started.close
    return started.send
  }
  afterEach(async () => { await close?.(); close = undefined })

  const run = async (send: Send, statuses: number[]) => {
    const out: number[] = []
    for (const status of statuses) out.push(await send(status))
    return out
  }

  it('skipFailedRequests: five 500s then a 200 leaves the count at 1', async () => {
    const send = await start({ limit: 2, window: '1m', skipFailedRequests: true })
    expect(await run(send, [...times(5, 500), 200, 200, 200])).toEqual([...times(5, 500), 200, 200, 429])
  })

  it('skipSuccessfulRequests (login): five 401s with limit 5 then blocked; 200s never count', async () => {
    const send = await start({ limit: 5, window: '15m', skipSuccessfulRequests: true })
    expect(await run(send, times(10, 200))).toEqual(times(10, 200))
    expect(await run(send, times(5, 401))).toEqual(times(5, 401))
    expect(await run(send, [200, 401])).toEqual([429, 429])
  })

  it('works with limits, sliding window and token bucket', async () => {
    for (const options of [
      { limits: [{ limit: 2, window: '1m' }, { limit: 10, window: '1h' }] },
      { limit: 2, window: '1m', algorithm: 'sliding-window' },
      { limit: 2, window: '1h', algorithm: 'token-bucket' }
    ]) {
      await close?.()
      const send = await start({ ...options, skipFailedRequests: true })
      expect(await run(send, [500, 500, 500, 200, 200, 200])).toEqual([500, 500, 500, 200, 200, 429])
    }
  })

  it('refund errors go to logger.warn, never to the client', async () => {
    const { logger, warns } = recordingLogger()
    const send = await start({ limit: 5, skipFailedRequests: true, store: refundFailingStore(), logger })
    expect(await run(send, [500, 200])).toEqual([500, 200])
    expect(warns).toContain('hitlimit: refund failed')
  })

  it('without the options the request takes the same path as before', async () => {
    const send = await start({ limit: 2 })
    expect(await run(send, [500, 500, 500])).toEqual([500, 500, 429])
  })
})

describe('refund(req) on check()-style limiters', () => {
  it('refunds unconditionally without a status, once', async () => {
    const limiter = createNodeLimit({ limit: 1, key: () => 'k', skipFailedRequests: true })
    const req = { socket: {}, headers: {} } as unknown as http.IncomingMessage
    expect((await limiter.check(req)).allowed).toBe(true)
    await limiter.refund(req)
    await limiter.refund(req) // a second refund gives nothing back
    expect((await limiter.check(req)).allowed).toBe(true)
    expect((await limiter.check(req)).allowed).toBe(false)
  })

  it('throws a ConfigError without skipSuccessfulRequests / skipFailedRequests', () => {
    const limiter = createNodeLimit({ limit: 1 })
    const req = { socket: {}, headers: {} } as unknown as http.IncomingMessage
    expect(() => limiter.refund(req)).toThrow(ConfigError)
    expect(() => createWebLimit({ trustProxy: 1 }).refund(new Request('http://localhost/'))).toThrow('refund() needs skipSuccessfulRequests or skipFailedRequests')
  })
})

// A real server: the client disconnects while the handler is still working.
async function listen(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })
  }
}

function abortedRequest(port: number): Promise<void> {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', headers: { 'x-status': '500' } })
    req.on('error', () => resolve())
    setTimeout(() => { req.destroy(); resolve() }, 50)
  })
}

function get(port: number, status: number): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/', headers: { 'x-status': String(status) } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode!))
    }).on('error', reject)
  })
}

interface Watched { res: http.ServerResponse; baseline: { finish: number; close: number } }

/** The route handler waits for the client to go away, then answers anyway. */
function abortingRoute(seen: Watched[]) {
  return (res: http.ServerResponse) => new Promise<void>(resolve => {
    if (res.req.headers['x-status'] !== '500') { resolve(); return }
    res.once('close', () => setTimeout(resolve, 10))
  })
}

const baselineOf = (res: http.ServerResponse) => ({ finish: res.listenerCount('finish'), close: res.listenerCount('close') })

describe('an aborted response is not refunded and leaves no listener (Review Focus 3)', () => {
  const servers: Array<() => Promise<void>> = []
  afterEach(async () => { while (servers.length) await servers.pop()!() })

  const check = async (port: number, seen: Watched[]) => {
    await abortedRequest(port)
    await new Promise(r => setTimeout(r, 100))
    // limit 1: the aborted request still counts, so the next one is blocked
    expect(await get(port, 200)).toBe(429)
    // seen[0] is the aborted request
    const { res, baseline } = seen[0]
    expect(res.listenerCount('finish')).toBeLessThanOrEqual(baseline.finish)
    expect(res.listenerCount('close')).toBeLessThanOrEqual(baseline.close)
  }

  it('Express', async () => {
    const seen: Watched[] = []
    const wait = abortingRoute(seen)
    const app = express()
    app.use((_req, res, next) => { seen.push({ res, baseline: baselineOf(res) }); next() })
    app.use(expressLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
    app.get('/', async (req, res) => { await wait(res); res.status(Number(req.headers['x-status'])).send('x') })
    const { port, close } = await listen(app)
    servers.push(close)
    await check(port, seen)
  })

  it('Koa', async () => {
    const seen: Watched[] = []
    const wait = abortingRoute(seen)
    const app = new Koa()
    app.use((ctx, next) => { seen.push({ res: ctx.res, baseline: baselineOf(ctx.res) }); return next() })
    app.use(koaLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
    app.use(async (ctx) => { await wait(ctx.res); ctx.status = Number(ctx.get('x-status')); ctx.body = 'x' })
    const { port, close } = await listen(app.callback())
    servers.push(close)
    await check(port, seen)
  })

  it('Fastify', async () => {
    const seen: Watched[] = []
    const wait = abortingRoute(seen)
    const app = Fastify()
    app.addHook('onRequest', (_req, reply, done) => { seen.push({ res: reply.raw, baseline: baselineOf(reply.raw) }); done() })
    await app.register(fastifyLimit, { limit: 1, key: () => 'k', skipFailedRequests: true })
    app.get('/', async (req, reply) => { await wait(reply.raw); reply.status(Number(req.headers['x-status'])).send('x') })
    await app.listen({ port: 0, host: '127.0.0.1' })
    servers.push(() => app.close())
    await check((app.server.address() as AddressInfo).port, seen)
  })

  it('Nest (the guard on an Express response)', async () => {
    const guard = new HitLimitGuard({ limit: 1, key: () => 'k', skipFailedRequests: true }, new Reflector())
    const res: any = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, status() { return res }, json() { return res } })
    const context: any = {
      getHandler: () => function route() {},
      getClass: () => Object,
      switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
    }
    expect(await guard.canActivate(context)).toBe(true)
    expect(res.listenerCount('finish')).toBe(1)
    res.statusCode = 500
    res.emit('close') // the client went away before the response finished
    expect(res.listenerCount('finish')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
    const res2: any = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, status() { return res2 }, json() { return res2 } })
    const context2 = { ...context, switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res2 }) }
    expect(await guard.canActivate(context2)).toBe(false)
  })

  it('Hono (request signal aborted)', async () => {
    const app = new Hono()
    app.use(honoLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
    const controller = new AbortController()
    app.get('/', (c) => { controller.abort(); return c.text('x', 500) })
    await app.request('http://localhost/', { signal: controller.signal }).catch(() => undefined)
    expect((await app.request('http://localhost/')).status).toBe(429)
  })

  it('Web withHitLimit (request signal aborted)', async () => {
    const controller = new AbortController()
    const handler = withHitLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }, () => { controller.abort(); return new Response('x', { status: 500 }) })
    await handler(new Request('http://localhost/', { signal: controller.signal }))
    expect((await handler(new Request('http://localhost/'))).status).toBe(429)
  })
})

describe('a handler that throws counts as a failure', () => {
  it('Web withHitLimit: refunded with skipFailedRequests, error propagates', async () => {
    let fail = true
    const handler = withHitLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }, () => {
      if (fail) throw new Error('boom')
      return new Response('ok')
    })
    await expect(handler(new Request('http://localhost/'))).rejects.toThrow('boom')
    fail = false
    expect((await handler(new Request('http://localhost/'))).status).toBe(200)
    expect((await handler(new Request('http://localhost/'))).status).toBe(429)
  })

  it('Express: the error handler answers 500, which is refunded', async () => {
    const app = express()
    app.use(expressLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
    let fail = true
    app.get('/', (_req, res) => { if (fail) throw new Error('boom'); res.send('ok') })
    app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).send('err') })
    expect((await request(app).get('/')).status).toBe(500)
    fail = false
    expect((await request(app).get('/')).status).toBe(200)
    expect((await request(app).get('/')).status).toBe(429)
  })
})
