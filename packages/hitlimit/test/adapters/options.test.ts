// The 2.1 options through each Node adapter over real connections: the status, body and
// headers a client sees.
import 'reflect-metadata'
import { describe, it, expect, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import Fastify from 'fastify'
import Koa from 'koa'
import { Hono } from 'hono'
import { serve as honoServe } from '@hono/node-server'
import { H3, toNodeHandler } from 'h3'
import { createApp, eventHandler, toNodeListener } from 'h3-v1'
import { Test } from '@nestjs/testing'
import { Controller, Get, UseGuards } from '@nestjs/common'
import { hitlimit } from '../../src/index.js'
import { createHitLimit as nodeLimit } from '../../src/node.js'
import { createHitLimit as webLimit, withHitLimit } from '../../src/web.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { HitLimit, HitLimitGuard, HitLimitModule } from '../../src/nest.js'

let stop: (() => unknown) | undefined
afterEach(async () => { await stop?.(); stop = undefined })

async function listen(handler: any): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  stop = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
}

const adapters: Array<[string, (options: any) => Promise<string>]> = [
  ['Express', (o) => { const app = express(); app.use(hitlimit(o)); app.get('/', (_q, r) => { r.send('ok') }); return listen(app) }],
  ['Node http', (o) => {
    const limiter = nodeLimit(o)
    return listen(async (req: http.IncomingMessage, res: http.ServerResponse) => {
      const r = await limiter.check(req)
      for (const name in r.headers) res.setHeader(name, r.headers[name])
      if (r.allowed) return res.end('ok')
      res.statusCode = r.status ?? 429
      res.end(JSON.stringify(r.body))
    })
  }],
  ['Fastify', async (o) => {
    const app = Fastify()
    await app.register(fastifyLimit, o)
    app.get('/', async () => 'ok')
    const url = await app.listen({ port: 0, host: '127.0.0.1' })
    stop = () => app.close()
    return url + '/'
  }],
  ['Koa', (o) => { const app = new Koa(); app.use(koaLimit(o)); app.use((ctx) => { ctx.body = 'ok' }); return listen(app.callback()) }],
  ['Hono', async (o) => {
    const app = new Hono()
    app.use(honoLimit(o))
    app.get('/', (c) => c.text('ok'))
    const server = honoServe({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as http.Server
    await new Promise<void>(resolve => { if (server.listening) resolve(); else server.once('listening', resolve) })
    stop = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  }],
  ['h3 v2', (o) => { const app = new H3(); app.use(h3Limit(o)); app.get('/', () => 'ok'); return listen(toNodeHandler(app)) }],
  ['h3 v1', (o) => { const app = createApp(); app.use(h3Limit(o) as any); app.use(eventHandler(() => 'ok')); return listen(toNodeListener(app)) }],
  ['NestJS @HitLimit', async (o) => {
    class Root { index() { return 'ok' } }
    const d = Object.getOwnPropertyDescriptor(Root.prototype, 'index')!
    Get('/')(Root.prototype, 'index', d)
    HitLimit(o)(Root.prototype, 'index', d)
    UseGuards(HitLimitGuard)(Root.prototype, 'index', d)
    Controller()(Root)
    const module = await Test.createTestingModule({ imports: [HitLimitModule.register({ limit: 100 })], controllers: [Root] }).compile()
    const app = module.createNestApplication()
    await app.listen(0, '127.0.0.1')
    stop = () => app.close()
    return `http://127.0.0.1:${app.getHttpServer().address().port}/`
  }]
]

const plan = (r: any): string => String(r.headers?.['x-plan'] ?? r.node?.req.headers['x-plan'] ?? (r.req?.raw ?? r.req)?.headers.get?.('x-plan') ?? r.req?.headers['x-plan'])

for (const [name, start] of adapters) {
  describe(`${name}: 2.1 options`, () => {
    it('limit as a function decides per request', async () => {
      const url = await start({ limit: (r: any) => Number(plan(r)), key: plan })
      const status = async (p: string) => (await fetch(url, { headers: { 'x-plan': p } })).status
      expect([await status('1'), await status('1'), await status('2'), await status('2'), await status('2')]).toEqual([200, 429, 200, 200, 429])
    })

    it('a limit function that answers nonsense goes to onStoreError', async () => {
      expect((await fetch(await start({ limit: () => NaN, onStoreError: () => 'deny' }))).status).toBe(429)
    })

    it('blockList answers 403 for the client address, whatever the key', async () => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      const res = await fetch(await start({ blockList: ['127.0.0.0/8'], key: () => 'shared', logger }))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ hitlimit: true, message: 'Forbidden' })
      expect(res.headers.get('ratelimit-limit')).toBeNull()
      expect(logger.info.mock.calls.map(c => c[0])).toEqual(['hitlimit: refused by blockList'])
    })

    it('string entries match the key the key function returned', async () => {
      const res = await fetch(await start({ blockList: ['user:1'], key: () => 'user:1' }))
      expect(res.status).toBe(403)
    })

    it('blockResponse changes the answer; allowList is never limited and has no headers', async () => {
      const blocked = await fetch(await start({ blockList: ['127.0.0.1'], blockResponse: { status: 451, body: { error: 'no' } } }))
      expect([blocked.status, await blocked.json()]).toEqual([451, { error: 'no' }])
      await stop!()
      const res = await fetch(await start({ limit: 0, allowList: ['127.0.0.1'] }))
      expect([res.status, res.headers.get('ratelimit-limit')]).toEqual([200, null])
    })
  })
}

describe('Web: 2.1 options', () => {
  const from = (ip: string) => new Request('http://x/', { headers: { 'x-forwarded-for': ip } })

  it('limit, tiers, limits and list functions get the request and the context', async () => {
    const ctx = { plan: 1, blocked: false }
    type C = typeof ctx
    const status = (l: { check(r: Request, c: C): any }, c: C) => Promise.resolve(l.check(from('1.1.1.1'), c)).then((r: Response | null) => r?.status ?? 200)
    const top = webLimit<C>({ limit: (_r, c) => c.plan, key: () => 'a' })
    expect([await status(top, ctx), await status(top, ctx)]).toEqual([200, 429])
    const tier = webLimit<C>({ tiers: { t: { limit: (_r, c) => c.plan } }, tier: () => 't', key: () => 'a' })
    expect([await status(tier, ctx), await status(tier, ctx)]).toEqual([200, 429])
    const rules = webLimit<C>({ limits: [{ limit: (_r, c) => c.plan, window: '1m' }], key: () => 'a' })
    expect([await status(rules, ctx), await status(rules, ctx)]).toEqual([200, 429])
    const lists = webLimit<C>({ blockList: (_r, key, c) => key === 'a' && c.blocked, key: () => 'a' })
    expect([await status(lists, ctx), await status(lists, { plan: 1, blocked: true })]).toEqual([200, 403])
  })

  it('addresses in a list use trustProxy, and are refused without it (the header can be forged)', async () => {
    const handler = withHitLimit({ blockList: ['9.9.9.9'], trustProxy: 1 }, () => new Response('ok'))
    expect((await handler(from('9.9.9.9'))).status).toBe(403)
    expect((await handler(from('9.9.9.9, 1.2.3.4'))).status).toBe(200)
    expect(() => webLimit({ allowList: ['10.0.0.0/8'], key: () => 'a' })).toThrow('trustProxy')
    expect(() => webLimit({ allowList: ['user:1'], key: () => 'a' })).not.toThrow()
  })
})

// Compile-time checks, run by `tsc -p test/types`
export const types = () => {
  hitlimit({ limit: (req) => (req.ip ? 5 : 10) })
  hitlimit({ limit: async () => 5, allowList: ['a'], blockList: (req, key) => key === req.ip })
  // @ts-expect-error a limit function returns a number
  hitlimit({ limit: () => '5' })
  // @ts-expect-error entries are strings
  hitlimit({ blockList: [5] })
  // @ts-expect-error a list function returns a boolean
  hitlimit({ allowList: () => 'yes' })
}
