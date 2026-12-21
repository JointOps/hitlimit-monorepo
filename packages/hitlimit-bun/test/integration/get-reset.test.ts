// limiter.get(keyOrReq) / limiter.reset(keyOrReq) / limiter.consume(key) through every Bun adapter.
import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import type { HitLimitInfo, HitLimitStore } from '@joint-ops/hitlimit-types'

const server = { requestIP: () => ({ address: '9.9.9.9', family: 'IPv4', port: 1 }) }

interface Controls {
  get(keyOrReq: any, server?: any): Promise<HitLimitInfo | null>
  reset(keyOrReq: any, server?: any): Promise<void> | void
  consume(key: string, options?: { cost?: number }): Promise<{ allowed: boolean; info: HitLimitInfo | null }>
}
interface Started {
  send: () => Promise<number>
  controls: Controls
  /** get/reset with whatever this adapter's request argument is */
  getReq: () => Promise<HitLimitInfo | null>
  resetReq: () => Promise<void> | void
}

const drivers: Record<string, (options: any) => Started> = {
  'Bun.serve': (options) => {
    const fetch = hitlimit(options, () => new Response('ok'))
    const req = new Request('http://localhost/')
    return {
      send: async () => (await fetch(new Request('http://localhost/'), server)).status,
      controls: fetch,
      getReq: () => fetch.get(req, server),
      resetReq: () => fetch.reset(req, server)
    }
  },
  createHitLimit: (options) => {
    const limiter = createHitLimit(options)
    const req = new Request('http://localhost/')
    return {
      send: async () => ((await limiter.check(new Request('http://localhost/'), server)) ? 429 : 200),
      controls: limiter,
      getReq: () => limiter.get(req, server),
      resetReq: () => limiter.reset(req, server)
    }
  },
  Elysia: (options) => {
    // app.handle() has no server, so the client address comes from X-Forwarded-For
    const plugin = elysiaLimit({ trustProxy: 1, ...options })
    let lastCtx: any
    const app = new Elysia().use(plugin)
      .get('/', (ctx) => { lastCtx = ctx; return 'ok' })
    return {
      send: async () => (await app.handle(new Request('http://localhost/', { headers: { 'x-forwarded-for': '7.7.7.7' } }))).status,
      controls: plugin.hitlimit,
      getReq: () => plugin.hitlimit.get(lastCtx),
      resetReq: () => plugin.hitlimit.reset(lastCtx)
    }
  },
  Hono: (options) => {
    const limiter = honoLimit({ trustProxy: 1, ...options })
    let last: any
    const app = new Hono()
    app.use(limiter)
    app.get('/', (c) => { last = c; return c.text('ok') })
    return {
      send: async () => (await app.request('http://localhost/', { headers: { 'x-forwarded-for': '7.7.7.7' } })).status,
      controls: limiter,
      getReq: () => limiter.get(last),
      resetReq: () => limiter.reset(last)
    }
  }
}

for (const [name, driver] of Object.entries(drivers)) {
  describe(`get / reset: ${name}`, () => {
    const start = (options: any) => driver({ store: memoryStore(), ...options })

    it('get(key) reads without counting; unknown keys are null', async () => {
      const { send, controls } = start({ limit: 3, window: '1m', key: () => 'client' })
      await send()
      await send()
      expect(await controls.get('client')).toMatchObject({ limit: 3, remaining: 1, key: 'client' })
      expect(await controls.get('client')).toMatchObject({ remaining: 1 })
      expect(await controls.get('nobody')).toBeNull()
      expect(await send()).toBe(200)
      expect(await send()).toBe(429)
    })

    it('reset(key) clears the client', async () => {
      const { send, controls } = start({ limit: 1, key: () => 'client' })
      await send()
      expect(await send()).toBe(429)
      await controls.reset('client')
      expect(await controls.get('client')).toBeNull()
      expect(await send()).toBe(200)
    })

    it('a request resolves the same key the middleware used (default key, static group)', async () => {
      const store = memoryStore()
      const started = start({ limit: 2, group: 'api', store })
      expect(await started.send()).toBe(200)
      const info = await started.getReq()
      expect(info).toMatchObject({ limit: 2, remaining: 1, group: 'api' })
      expect(info!.key.startsWith('group:api:')).toBe(true)
      expect(info!.key).not.toBe('group:api:unknown')
      expect(store.peek!(info!.key)).toMatchObject({ count: 1 })
      await started.send()
      expect(await started.send()).toBe(429)
      await started.resetReq()
      expect(store.peek!(info!.key)).toBeNull()
      expect(await started.send()).toBe(200)
    })

    it('works with sliding window, token bucket and limits', async () => {
      for (const options of [
        { limit: 2, window: '1m', algorithm: 'sliding-window' },
        { limit: 2, window: '1h', algorithm: 'token-bucket' },
        { limits: [{ limit: 2, window: '1m' }, { limit: 5, window: '1h' }] }
      ]) {
        const { send, controls } = start({ ...options, key: () => 'client' })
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
      const { send, controls } = start({ limit: 3, window: '1m', group: 'api', key: () => 'client' })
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
      const { send, controls } = start({ limit: 2, key: () => 'client', store })
      expect(await send()).toBe(200)
      await expect(controls.get('client')).rejects.toThrow('get() needs a store that supports reading a key without consuming it')
    })
  })
}

describe('Elysia: hitlimit in the handler context', () => {
  it('handlers can read and reset', async () => {
    const app = new Elysia()
      .use(elysiaLimit({ limit: 3, key: () => 'client' }))
      .get('/', () => 'ok')
      .get('/info', async ({ hitlimit: controls }) => (await controls.get('client'))?.remaining ?? -1)
      .post('/unlock', async ({ hitlimit: controls }) => { await controls.reset('client'); return 'done' })
    await app.handle(new Request('http://localhost/'))
    // /info itself is limited too: it counts before the handler reads
    expect(await (await app.handle(new Request('http://localhost/info'))).text()).toBe('1')
    await app.handle(new Request('http://localhost/unlock', { method: 'POST' }))
    expect((await app.handle(new Request('http://localhost/'))).headers.get('ratelimit-remaining')).toBe('2')
  })

  it('the synchronous fast path (default key, memory store) also has get/reset', async () => {
    const plugin = elysiaLimit({ limit: 1 })
    const app = new Elysia().use(plugin).get('/', () => 'ok')
    await app.handle(new Request('http://localhost/'))
    expect(await plugin.hitlimit.get('unknown')).toMatchObject({ remaining: 0 })
    plugin.hitlimit.reset('unknown')
    expect((await app.handle(new Request('http://localhost/'))).status).toBe(200)
  })
})
