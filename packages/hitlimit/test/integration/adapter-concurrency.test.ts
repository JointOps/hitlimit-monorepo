// The memory store answers hit() with one shared result object. An adapter that holds that
// object across an await and reads it afterwards can read another request's count, and let a
// blocked client through. Many concurrent requests whose async key or tier all resolve in the
// same timer callback (a DataLoader-style batched lookup) make that interleaving happen.
import { describe, it, expect, afterAll } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import Koa from 'koa'
import { H3 } from 'h3'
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

type Reply = { status: number; remaining: string | undefined }
type Send = (user: string) => Promise<Reply>
type Driver = (options: HitLimitOptions<any>, userOf: (req: any) => string) => Promise<Send>

// Every pending lookup resolves in one timer callback
function batched<T>(value: (arg: any) => T): (arg: any) => Promise<T> {
  let pending: Array<() => void> = []
  return (arg) => new Promise<T>((resolve) => {
    pending.push(() => resolve(value(arg)))
    if (pending.length === 1) {
      setTimeout(() => {
        const run = pending
        pending = []
        for (const fn of run) fn()
      }, 2)
    }
  })
}

const servers: http.Server[] = []
afterAll(() => { for (const server of servers) { server.close(); server.closeAllConnections() } })

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const fromResponse = (res: Response): Reply => ({ status: res.status, remaining: res.headers.get('ratelimit-remaining') ?? undefined })
const url = (base: string, user: string) => `${base}/?u=${user}`
const userParam = (raw: string | undefined) => new URL(raw ?? '/', 'http://x').searchParams.get('u') ?? 'none'

const drivers: Record<string, Driver> = {
  Express: async (options) => {
    const app = express()
    app.use(expressLimit(options))
    app.get('/', (_req, res) => { res.send('OK') })
    const base = await listen(app)
    return async (user) => fromResponse(await fetch(url(base, user)))
  },
  Fastify: async (options) => {
    const app = Fastify()
    await app.register(fastifyLimit, options)
    app.get('/', async () => 'OK')
    await app.ready()
    return async (user) => {
      const res = await app.inject({ method: 'GET', url: `/?u=${user}` })
      return { status: res.statusCode, remaining: res.headers['ratelimit-remaining'] as string | undefined }
    }
  },
  Hono: async (options) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    return async (user) => fromResponse(await app.request(`http://localhost/?u=${user}`))
  },
  Koa: async (options) => {
    const app = new Koa()
    app.use(koaLimit(options))
    app.use((ctx) => { ctx.body = 'OK' })
    const base = await listen(app.callback())
    return async (user) => fromResponse(await fetch(url(base, user)))
  },
  h3: async (options) => {
    const app = new H3({ silent: true } as any)
    app.use(h3Limit(options))
    app.get('/', () => 'OK')
    return async (user) => fromResponse(await Promise.resolve(app.request(`/?u=${user}`)))
  },
  Node: async (options) => {
    const limiter = createNodeLimit(options)
    return async (user) => {
      const result = await limiter.check({ url: `/?u=${user}`, headers: {}, socket: {} } as any)
      return { status: result.allowed ? 200 : 429, remaining: result.headers['RateLimit-Remaining'] }
    }
  },
  Web: async (options) => {
    const handler = withHitLimit(options as any, () => new Response('OK'))
    return async (user) => fromResponse(await handler(new Request(`http://localhost/?u=${user}`)))
  },
  Nest: async (options) => {
    const guard = new HitLimitGuard(options, new Reflector())
    const handler = function routeHandler() {}
    return async (user) => {
      let status = 200
      const headers: Record<string, string> = {}
      const res: any = {
        setHeader: (name: string, value: unknown) => { headers[name.toLowerCase()] = String(value) },
        status(code: number) { status = code; return res },
        json() { return res }
      }
      const context: any = {
        getHandler: () => handler,
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => ({ url: `/?u=${user}`, originalUrl: `/?u=${user}`, headers: {} }), getResponse: () => res })
      }
      const allowed = await guard.canActivate(context)
      return { status: allowed ? 200 : status, remaining: headers['ratelimit-remaining'] }
    }
  }
}

// What each framework hands `key` / `tier`, reduced to the `u` query parameter
function userOf(req: any): string {
  if (typeof req?.req?.url === 'string') return userParam(req.req.url) // Hono (c.req.url), h3 v2 (event.req.url)
  if (typeof req?.url === 'string') return userParam(req.url) // Express, Fastify, Node, Web Request, Nest
  if (typeof req?.request?.url === 'string') return userParam(req.request.url) // Koa
  return 'none'
}

const scenarios: Record<string, () => HitLimitOptions<any>> = {
  'simple path, async key': () => ({ limit: 2, key: batched(userOf) }),
  'simple path, async key, sliding window': () => ({ limit: 2, key: batched(userOf), algorithm: 'sliding-window' }),
  'simple path, async key, token bucket': () => ({ limit: 2, key: batched(userOf), algorithm: 'token-bucket' }),
  'full path, async tier': () => ({ key: userOf, tier: batched(() => 'free'), tiers: { free: { limit: 2 } } }),
  'full path, async key and tier': () => ({ key: batched(userOf), tier: batched(() => 'free'), tiers: { free: { limit: 2 } } })
}

describe.each(Object.entries(drivers))('concurrency on a blocked key: %s', (_name, driver) => {
  it.each(Object.entries(scenarios))('%s: zero blocked requests admitted, every client sees its own count', async (_scenario, options) => {
    // The limits use the default one-minute window. Do not start close to its edge: a rollover
    // between the requests below starts a new count and the third request would be let through.
    const msLeft = 60_000 - (Date.now() % 60_000)
    if (msLeft < 2_500) await new Promise(resolve => setTimeout(resolve, msLeft + 50))
    const send = await driver(options(), userOf)
    // the attacker uses up its limit of 2
    await send('attacker')
    await send('attacker')
    expect((await send('attacker')).status).toBe(429)

    const replies = await Promise.all(Array.from({ length: 100 }, (_, i) => {
      const user = i % 2 ? 'attacker' : `victim${i}`
      return send(user).then(reply => ({ user, ...reply }))
    }))
    const attacker = replies.filter(r => r.user === 'attacker')
    const victims = replies.filter(r => r.user !== 'attacker')
    expect(attacker.filter(r => r.status !== 429)).toEqual([])
    expect(victims.filter(r => r.status !== 200)).toEqual([])
    // each victim's first request: one of two left
    expect(victims.filter(r => r.remaining !== '1')).toEqual([])
    expect(attacker.filter(r => r.remaining !== '0')).toEqual([])
  })
})
