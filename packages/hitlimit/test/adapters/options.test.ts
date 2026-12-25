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
import { HitLimit, HitLimitGuard, HitLimitModule, HitLimitService } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'

let stop: (() => unknown) | undefined
/** `penalty`, `reward` and `block` of the limiter the last adapter started, with string keys. */
let points: Record<'penalty' | 'reward', (key: string, n?: number) => Promise<void>> & { block: (key: string, duration?: string | number) => Promise<void> }
const keep = <T>(limiter: T): T => { points = limiter as any; return limiter }
afterEach(async () => { await stop?.(); stop = undefined })

async function listen(handler: any): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  stop = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
}

const adapters: Array<[string, (options: any) => Promise<string>]> = [
  ['Express', (o) => { const app = express(); app.use(keep(hitlimit(o))); app.get('/', (_q, r) => { r.send('ok') }); return listen(app) }],
  ['Node http', (o) => {
    const limiter = keep(nodeLimit(o))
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
    keep((app as any).hitlimit)
    stop = () => app.close()
    return url + '/'
  }],
  ['Koa', (o) => { const app = new Koa(); app.use(keep(koaLimit(o))); app.use((ctx) => { ctx.body = 'ok' }); return listen(app.callback()) }],
  ['Hono', async (o) => {
    const app = new Hono()
    app.use(keep(honoLimit(o)))
    app.get('/', (c) => c.text('ok'))
    const server = honoServe({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as http.Server
    await new Promise<void>(resolve => { if (server.listening) resolve(); else server.once('listening', resolve) })
    stop = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  }],
  ['h3 v2', (o) => { const app = new H3(); app.use(keep(h3Limit(o))); app.get('/', () => 'ok'); return listen(toNodeHandler(app)) }],
  ['h3 v1', (o) => { const app = createApp(); app.use(keep(h3Limit(o)) as any); app.use(eventHandler(() => 'ok')); return listen(toNodeListener(app)) }],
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
    const service = app.get(HitLimitService)
    points = {
      penalty: (key, n) => service.penalty(key, n, { route: 'Root.index' }),
      reward: (key, n) => service.reward(key, n, { route: 'Root.index' }),
      block: (key, duration) => service.block(key, duration, { route: 'Root.index' })
    }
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

    it('penalty and reward move the count requests see', async () => {
      const url = await start({ limit: 5, key: () => 'user:1' })
      const status = async () => (await fetch(url)).status
      expect(await status()).toBe(200)
      await points.penalty('user:1', 3)
      expect([await status(), await status()]).toEqual([200, 429])
      await points.reward('user:1', 4)
      expect(await status()).toBe(200)
    })

    it('block refuses a client by key', async () => {
      const url = await start({ limit: 5, key: () => 'user:1', ban: { threshold: 3, duration: '1m' } })
      const status = async () => (await fetch(url)).status
      expect(await status()).toBe(200)
      await points.block('user:1', '1h')
      const refused = await fetch(url)
      expect([refused.status, Number(refused.headers.get('retry-after')) > 3500]).toEqual([429, true])
    })

    it('blockCache answers a blocked client without asking the store again', async () => {
      const store = memoryStore()
      let hits = 0
      const counting = Object.assign(Object.create(store), { hit: (...a: any) => { hits++; return (store.hit as any)(...a) } })
      const url = await start({ limit: 1, key: () => 'a', store: counting, blockCache: true })
      const seen = []
      for (let i = 0; i < 5; i++) {
        const res = await fetch(url)
        seen.push([res.status, Number(res.headers.get('retry-after')) > 0])
        await res.text()
      }
      expect(seen).toEqual([[200, false], [429, true], [429, true], [429, true], [429, true]])
      expect(hits).toBe(2)
    })

    it('onBan runs once per ban, and backoff doubles the next one', async () => {
      const bans: any[] = []
      const url = await start({
        limit: 1, window: '1h', key: () => 'a',
        ban: { threshold: 1, duration: '1s', backoff: 2, maxDuration: '1h' },
        onBan: (info: any) => { bans.push(info) }
      })
      const status = async () => (await fetch(url)).status
      expect([await status(), await status(), await status()]).toEqual([200, 429, 429])
      expect(bans.map(b => [b.key, b.duration])).toEqual([[expect.stringMatching(/a$/), 1000]])
      await new Promise(resolve => setTimeout(resolve, 1100))
      expect(await status()).toBe(429)
      expect(bans.map(b => b.duration)).toEqual([1000, 2000])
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

  it('penalty, reward and onBan get the request and the context', async () => {
    type C = { user: string }
    const bans: unknown[] = []
    const limiter = webLimit<C>({ limit: 3, key: (_r, c) => c.user, ban: { threshold: 1, duration: '1m' }, onBan: (info, request, context) => { bans.push([info.key, request, context]) } })
    const request = from('1.1.1.1')
    await limiter.penalty(request, 3, { context: { user: 'a' } })
    expect((await limiter.get('a'))!.remaining).toBe(0)
    await limiter.reward(request, 1, { context: { user: 'a' } })
    expect((await limiter.get('a'))!.remaining).toBe(1)
    await limiter.check(request, { user: 'a' })
    expect(bans).toEqual([])
    expect((await limiter.check(request, { user: 'a' }))!.status).toBe(429)
    expect(bans).toEqual([['a', request, { user: 'a' }]])
    await limiter.penalty('b', 3)
    await limiter.consume('b')
    expect(bans[1]).toEqual(['b', undefined, undefined])
  })

  it('block takes the request and the context', async () => {
    type C = { user: string }
    const limiter = webLimit<C>({ limit: 3, key: (_r, c) => c.user, ban: { threshold: 3, duration: '1m' } })
    await limiter.block(from('1.1.1.1'), '1h', { context: { user: 'a' } })
    expect((await limiter.check(from('1.1.1.1'), { user: 'a' }))!.status).toBe(429)
    expect(await limiter.check(from('1.1.1.1'), { user: 'b' })).toBeNull()
  })

  it('addresses in a list use trustProxy, and are refused without it (the header can be forged)', async () => {
    const handler = withHitLimit({ blockList: ['9.9.9.9'], trustProxy: 1 }, () => new Response('ok'))
    expect((await handler(from('9.9.9.9'))).status).toBe(403)
    expect((await handler(from('9.9.9.9, 1.2.3.4'))).status).toBe(200)
    expect(() => webLimit({ allowList: ['10.0.0.0/8'], key: () => 'a' })).toThrow('trustProxy')
    expect(() => webLimit({ allowList: ['user:1'], key: () => 'a' })).not.toThrow()
  })
})

describe('NestJS: penalty and reward', () => {
  it('use the module counter, or a route; an unknown route is a ConfigError', async () => {
    const module = await Test.createTestingModule({ imports: [HitLimitModule.register({ tiers: { free: { limit: 5 }, pro: { limit: 9 } }, tier: () => 'free', key: () => 'a' })] }).compile()
    stop = () => module.close()
    const service = module.get(HitLimitService)
    await service.penalty('a', 2, { tier: 'free' })
    const request = { headers: {} } as any
    expect((await service.get(request))!.remaining).toBe(3)
    await service.reward(request, 1)
    expect((await service.get(request))!.remaining).toBe(4)
    await expect(service.block('a', '1m', { route: 'No.such' })).rejects.toThrow("block(): no limiter for route 'No.such'")
    await expect(service.penalty('a', 1, { route: 'No.such' })).rejects.toThrow("penalty(): no limiter for route 'No.such'")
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
  hitlimit({ blockCache: true, onBan: (info, req) => { void [info.duration + info.expiresAt, info.key, req?.ip] }, ban: { threshold: 1, duration: '1m', backoff: 2, maxDuration: '1h' } })
  hitlimit({ blockCache: { maxKeys: 5 } })
  // @ts-expect-error blockCache is a boolean or an object
  hitlimit({ blockCache: 'yes' })
  // @ts-expect-error the request can be missing: consume(key) has none
  hitlimit({ onBan: (_info, req) => { void req.ip } })
  // @ts-expect-error points is a number
  void hitlimit().penalty('a', '1')
}
