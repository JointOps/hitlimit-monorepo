// skipSuccessfulRequests / skipFailedRequests through every Bun adapter, end to end: the
// response status decides the refund; aborted requests are not refunded; refund errors go
// to logger.warn, never to the client.
import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitLogger, HitLimitStore } from '@joint-ops/hitlimit-types'

/** Sends one request whose handler answers `status`; resolves to the status the client got. */
type Send = (status: number) => Promise<number>

const server = { requestIP: () => ({ address: '9.9.9.9', family: 'IPv4', port: 1 }) }
const req = (status: number, init: RequestInit = {}) =>
  new Request('http://localhost/', { ...init, headers: { 'x-status': String(status) } })
const statusOf = (request: Request) => Number(request.headers.get('x-status'))

const drivers: Record<string, (options: any) => Send> = {
  'Bun.serve': (options) => {
    const fetch = hitlimit(options, (request) => new Response('x', { status: statusOf(request) }))
    return async (status) => (await fetch(req(status), server)).status
  },
  'createHitLimit + refund(req, status)': (options) => {
    const limiter = createHitLimit(options)
    return async (status) => {
      const request = req(status)
      const blocked = await limiter.check(request, server)
      if (blocked) return blocked.status
      if (options.skipSuccessfulRequests || options.skipFailedRequests) await limiter.refund(request, status)
      return status
    }
  },
  Elysia: (options) => {
    const app = new Elysia().use(elysiaLimit(options)).get('/', ({ request, set }) => { set.status = statusOf(request); return 'x' })
    return async (status) => (await app.handle(req(status))).status
  },
  'Elysia (Response from the handler)': (options) => {
    const app = new Elysia().use(elysiaLimit(options)).get('/', ({ request }) => new Response('x', { status: statusOf(request) }))
    return async (status) => (await app.handle(req(status))).status
  },
  Hono: (options) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('x', statusOf(c.req.raw) as any))
    return async (status) => (await app.request(req(status))).status
  }
}

const times = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value)

async function run(send: Send, statuses: number[]): Promise<number[]> {
  const out: number[] = []
  for (const status of statuses) {
    out.push(await send(status))
    // Elysia refunds in onAfterResponse, which runs after the response is returned
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  return out
}

function refundFailingStore(): HitLimitStore {
  const inner = memoryStore()
  return {
    supportsCost: true,
    peek: (k) => inner.peek!(k),
    hit: (k, w, l, c = 1) => { if (c < 0) throw new Error('refund down'); return inner.hit(k, w, l, c) },
    reset: (k) => inner.reset(k)
  }
}

for (const [name, driver] of Object.entries(drivers)) {
  describe(`skip by response status: ${name}`, () => {
    const start = (options: any) => driver({ key: () => 'client', store: memoryStore(), ...options })

    it('skipFailedRequests: five 500s then a 200 leaves the count at 1', async () => {
      const send = start({ limit: 2, window: '1m', skipFailedRequests: true })
      expect(await run(send, [...times(5, 500), 200, 200, 200])).toEqual([...times(5, 500), 200, 200, 429])
    })

    it('skipSuccessfulRequests (login): five 401s with limit 5 then blocked; 200s never count', async () => {
      const send = start({ limit: 5, window: '15m', skipSuccessfulRequests: true })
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
        const send = start({ ...options, skipFailedRequests: true })
        expect(await run(send, [500, 500, 500, 200, 200, 200])).toEqual([500, 500, 500, 200, 200, 429])
      }
    })

    it('refund errors go to logger.warn, never to the client', async () => {
      const warns: string[] = []
      const logger: HitLimitLogger = { debug() {}, info() {}, error() {}, warn(message) { warns.push(message) } }
      const send = start({ limit: 5, skipFailedRequests: true, store: refundFailingStore(), logger })
      expect(await run(send, [500, 200])).toEqual([500, 200])
      expect(warns).toContain('hitlimit: refund failed')
    })

    it('without the options nothing is refunded', async () => {
      const send = start({ limit: 2 })
      expect(await run(send, [500, 500, 500])).toEqual([500, 500, 429])
    })
  })
}

describe('aborted requests are not refunded', () => {
  const options = { limit: 1, key: () => 'k', skipFailedRequests: true }

  it('Bun.serve', async () => {
    const controller = new AbortController()
    const fetch = hitlimit(options, () => { controller.abort(); return new Response('x', { status: 500 }) })
    await fetch(new Request('http://localhost/', { signal: controller.signal }), server)
    expect((await fetch(new Request('http://localhost/'), server)).status).toBe(429)
  })

  it('Elysia', async () => {
    const controller = new AbortController()
    const app = new Elysia().use(elysiaLimit(options)).get('/', ({ set }) => { controller.abort(); set.status = 500; return 'x' })
    await app.handle(new Request('http://localhost/', { signal: controller.signal })).catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await app.handle(new Request('http://localhost/'))).status).toBe(429)
  })

  it('Hono', async () => {
    const controller = new AbortController()
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => { controller.abort(); return c.text('x', 500) })
    await app.request(new Request('http://localhost/', { signal: controller.signal })).catch(() => undefined)
    expect((await app.request('http://localhost/')).status).toBe(429)
  })

  it('a real Bun.serve request whose client disconnects', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const handler = hitlimit(options, async () => { await gate; return new Response('x', { status: 500 }) })
    const srv = Bun.serve({ port: 0, fetch: handler as any })
    try {
      const controller = new AbortController()
      const pending = fetch(`http://localhost:${srv.port}/`, { signal: controller.signal }).catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 50))
      controller.abort()
      await pending
      await new Promise(resolve => setTimeout(resolve, 50))
      release()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect((await fetch(`http://localhost:${srv.port}/`)).status).toBe(429)
    } finally {
      srv.stop(true)
    }
  })
})

describe('handlers that throw count as failures', () => {
  it('Bun.serve: refunded with skipFailedRequests, the error propagates', async () => {
    let fail = true
    const fetch = hitlimit({ limit: 1, key: () => 'k', skipFailedRequests: true }, () => {
      if (fail) throw new Error('boom')
      return new Response('ok')
    })
    await expect(Promise.resolve(fetch(new Request('http://localhost/'), server))).rejects.toThrow('boom')
    fail = false
    expect((await fetch(new Request('http://localhost/'), server)).status).toBe(200)
    expect((await fetch(new Request('http://localhost/'), server)).status).toBe(429)
  })

  it('Elysia: a thrown error (500) is refunded with skipFailedRequests', async () => {
    let fail = true
    const app = new Elysia().use(elysiaLimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
      .get('/', () => { if (fail) throw new Error('boom'); return 'ok' })
    expect((await app.handle(new Request('http://localhost/'))).status).toBe(500)
    await new Promise(resolve => setTimeout(resolve, 0))
    fail = false
    expect((await app.handle(new Request('http://localhost/'))).status).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await app.handle(new Request('http://localhost/'))).status).toBe(429)
  })
})

describe('createHitLimit().refund(req)', () => {
  it('refunds unconditionally without a status, once', async () => {
    const limiter = createHitLimit({ limit: 1, key: () => 'k', skipFailedRequests: true })
    const request = new Request('http://localhost/')
    expect(await limiter.check(request, server)).toBeNull()
    await limiter.refund(request)
    await limiter.refund(request)
    expect(await limiter.check(new Request('http://localhost/'), server)).toBeNull()
    expect((await limiter.check(new Request('http://localhost/'), server))?.status).toBe(429)
  })

  it('throws a ConfigError without the options', () => {
    expect(() => createHitLimit({ limit: 1 }).refund(new Request('http://localhost/'))).toThrow(ConfigError)
  })

  it('a start-up ConfigError for both options together', () => {
    expect(() => hitlimit({ skipFailedRequests: true, skipSuccessfulRequests: true }, () => new Response())).toThrow('cannot both be true')
    expect(() => elysiaLimit({ skipFailedRequests: true, skipSuccessfulRequests: true })).toThrow(ConfigError)
  })
})
