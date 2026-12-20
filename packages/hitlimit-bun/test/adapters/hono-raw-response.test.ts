// A Hono handler may return a Response it built itself (`new Response(...)`, `Response.redirect`,
// a proxied `fetch()`), which does not carry the headers set through `c.header()`. The
// rate limit headers must still be on the allowed response.
import { describe, it, expect } from 'bun:test'
import { Hono } from 'hono'
import { hitlimit } from '../../src/hono'
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'

const scenarios: Record<string, { options: HitLimitOptions<any>; header: string; expected: string }> = {
  'simple path, standard headers': { options: {}, header: 'ratelimit-remaining', expected: '4' },
  'simple path, draft-7': { options: { headers: { standard: 'draft-7' } }, header: 'ratelimit', expected: 'limit=5, remaining=4, reset=60' },
  'simple path, legacy only': { options: { headers: { standard: false, legacy: true } }, header: 'x-ratelimit-remaining', expected: '4' },
  'simple path, sliding window counter': { options: { algorithm: 'sliding-window' }, header: 'ratelimit-remaining', expected: '4' },
  'full path (tiers)': { options: { tiers: { free: { limit: 5 } }, tier: () => 'free' }, header: 'ratelimit-remaining', expected: '4' },
  'full path (skipFailedRequests)': { options: { skipFailedRequests: true }, header: 'ratelimit-remaining', expected: '4' }
}

const handlers: Record<string, () => Response> = {
  'new Response()': () => new Response('raw', { headers: { 'x-own': 'kept' } }),
  'Response.redirect() (immutable headers)': () => Response.redirect('http://localhost/elsewhere', 302),
  'Response.json()': () => Response.json({ ok: true }, { headers: { 'x-own': 'kept' } })
}

for (const [name, { options, header, expected }] of Object.entries(scenarios)) {
  describe(`Hono, raw Response: ${name}`, () => {
    for (const [handlerName, make] of Object.entries(handlers)) {
      it(`${handlerName} keeps the rate limit headers`, async () => {
        const app = new Hono()
        app.use(hitlimit({ limit: 5, window: '1m', key: () => 'k', ...options }))
        app.get('/', () => make())
        const res = await app.request('http://localhost/')
        expect(res.status).toBeLessThan(400)
        const value = res.headers.get(header)
        expect(value === null ? null : value.replace(/reset=\d+/, 'reset=60')).toBe(expected)
        if (res.status === 200) expect(res.headers.get('x-own')).toBe('kept')
      })
    }

    it('c.text(): the header appears once', async () => {
      const app = new Hono()
      app.use(hitlimit({ limit: 5, window: '1m', key: () => 'k', ...options }))
      app.get('/', (c) => c.text('ok'))
      const res = await app.request('http://localhost/')
      expect(res.headers.get(header)!.replace(/reset=\d+/, 'reset=60')).toBe(expected)
    })
  })
}

describe('Hono, raw Response: the handler wins', () => {
  it('a header the handler set itself is not overwritten', async () => {
    const app = new Hono()
    app.use(hitlimit({ limit: 5, window: '1m', key: () => 'k' }))
    app.get('/', () => new Response('raw', { headers: { 'RateLimit-Remaining': 'mine' } }))
    const res = await app.request('http://localhost/')
    expect(res.headers.get('ratelimit-remaining')).toBe('mine')
  })

  it('on a real Bun.serve server', async () => {
    const app = new Hono()
    app.use(hitlimit({ limit: 5, window: '1m' }))
    app.get('/', () => new Response('raw'))
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    try {
      const res = await fetch(`http://localhost:${server.port}/`)
      expect(await res.text()).toBe('raw')
      expect(res.headers.get('ratelimit-remaining')).toBe('4')
    } finally {
      server.stop(true)
    }
  })
})
