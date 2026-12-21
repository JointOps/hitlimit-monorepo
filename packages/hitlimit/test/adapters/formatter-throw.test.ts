// A `response` formatter that throws goes to onStoreError (default 'allow'). The request
// that was going to be blocked then continues to the handler, and nothing of the 429 may
// stay on that allowed response: not the 429 status, not Retry-After.
import { describe, it, expect } from 'vitest'
import http from 'http'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import Koa from 'koa'
import { H3 } from 'h3'
import { createApp, createRouter, eventHandler, toWebHandler } from 'h3-v1'
import request from 'supertest'
import { Reflector } from '@nestjs/core'
import { hitlimit as expressLimit } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { withHitLimit } from '../../src/web.js'
import { HitLimitGuard } from '../../src/nest.js'
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'

type Reply = { status: number; headers: Record<string, string>; body?: string }
type Driver = (options: HitLimitOptions<any>, count: number) => Promise<Reply[]>

const lower = (entries: Iterable<[string, unknown]>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of entries) out[name.toLowerCase()] = String(value)
  return out
}

async function sequential(count: number, one: () => Promise<Reply>): Promise<Reply[]> {
  const replies: Reply[] = []
  for (let i = 0; i < count; i++) replies.push(await one())
  return replies
}

const fromSupertest = (res: request.Response): Reply => ({ status: res.status, headers: lower(Object.entries(res.headers)), body: res.text })
const fromResponse = async (res: Response): Promise<Reply> => ({ status: res.status, headers: lower(res.headers), body: await res.text() })

// Nest's guard with a fake response of either platform; the handler "runs" when the guard allows
function nestDriver(platform: 'express' | 'fastify'): Driver {
  return async (options, count) => {
    const guard = new HitLimitGuard(options, new Reflector())
    const handler = function routeHandler() {}
    return sequential(count, async () => {
      let status = 200
      let body: string | undefined
      const headers: Record<string, string> = {}
      const res: any = platform === 'express'
        ? {
            setHeader: (name: string, value: unknown) => { headers[name.toLowerCase()] = String(value) },
            status(code: number) { status = code; return res },
            json(value: unknown) { body = JSON.stringify(value); return res }
          }
        : {
            header: (name: string, value: unknown) => { headers[name.toLowerCase()] = String(value); return res },
            code(code: number) { status = code; return res },
            send(value: unknown) { body = JSON.stringify(value); return res }
          }
      const context: any = {
        getHandler: () => handler,
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
      }
      const allowed = await guard.canActivate(context)
      if (allowed) body = 'OK'
      return { status, headers, body }
    })
  }
}

const drivers: Record<string, Driver> = {
  Express: async (options, count) => {
    const app = express()
    app.use(expressLimit(options))
    app.get('/', (_req, res) => { res.send('OK') })
    return sequential(count, async () => fromSupertest(await request(app).get('/')))
  },
  Fastify: async (options, count) => {
    const app = Fastify()
    await app.register(fastifyLimit, options)
    app.get('/', () => 'OK')
    try {
      return await sequential(count, async () => {
        const res = await app.inject({ method: 'GET', url: '/' })
        return { status: res.statusCode, headers: lower(Object.entries(res.headers)), body: res.body }
      })
    } finally {
      await app.close()
    }
  },
  Hono: async (options, count) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    return sequential(count, async () => fromResponse(await app.request('http://localhost/')))
  },
  Koa: async (options, count) => {
    const app = new Koa()
    app.use(koaLimit(options))
    app.use((ctx) => { ctx.body = 'OK' })
    const server = app.callback()
    return sequential(count, async () => fromSupertest(await request(server).get('/')))
  },
  'h3 v2': async (options, count) => {
    const app = new H3({ silent: true } as any)
    app.use(h3Limit(options))
    app.get('/', () => 'OK')
    return sequential(count, async () => fromResponse(await Promise.resolve(app.request('/'))))
  },
  'h3 v1': async (options, count) => {
    const app = createApp()
    app.use(h3Limit(options) as any)
    const router = createRouter()
    router.get('/', eventHandler(() => 'OK'))
    app.use(router)
    const web = toWebHandler(app)
    return sequential(count, async () => fromResponse(await web(new Request('http://localhost/'))))
  },
  Node: async (options, count) => {
    const limiter = createNodeLimit(options)
    const req = { socket: { remoteAddress: '1.2.3.4' }, headers: {} } as unknown as http.IncomingMessage
    return sequential(count, async () => {
      const result = await limiter.check(req)
      return { status: result.allowed ? 200 : 429, headers: lower(Object.entries(result.headers)), body: result.allowed ? 'OK' : '' }
    })
  },
  Web: async (options, count) => {
    const handler = withHitLimit(options as any, () => new Response('OK'))
    return sequential(count, async () => fromResponse(await handler(new Request('http://localhost/'))))
  },
  'Nest (Express)': nestDriver('express'),
  'Nest (Fastify)': nestDriver('fastify')
}

const formatterThrows = () => { throw new Error('formatter boom') }

// Each way a request reaches the formatter: the simple path (store result, counter, async
// key, async store) and the full path (core builds the body)
const scenarios: Record<string, HitLimitOptions<any>> = {
  'simple path': {},
  'simple path, sliding window counter': { algorithm: 'sliding-window' },
  'simple path, async key': { key: async () => 'k' },
  'full path (tiers)': { tiers: { free: { limit: 1 } }, tier: () => 'free' }
}

describe.each(Object.entries(drivers))('a throwing response formatter: %s', (_name, run) => {
  it.each(Object.entries(scenarios))('%s: the allowed request carries no 429 status and no Retry-After', async (_scenario, extra) => {
    const replies = await run({ limit: 1, window: '1m', key: () => 'k', ...extra, response: formatterThrows }, 2)
    expect(replies[0].status).toBe(200)
    const second = replies[1]
    expect(second.status).toBe(200)
    expect(second.body).toBe('OK')
    expect(second.headers['retry-after']).toBeUndefined()
  })
})
