import { describe, it, expect } from 'bun:test'
import { hitlimit, createHitLimit } from '../../src/index'
import type { HitLimitStore, HitLimitInfo } from '@joint-ops/hitlimit-types'

// Pins the exact bytes of the 429 response on the Bun.serve simple path so that
// changes to how it is built cannot change what is sent.

const server = { requestIP: () => ({ address: '9.9.9.9' }) }
const req = () => new Request('http://localhost/')

// Always over the limit, with a reset 30.5s from the call, so resetIn is 31.
function overLimitStore() {
  const seen: number[] = []
  const store = {
    isSync: true,
    hit: (_k: string, _w: number, limit: number) => {
      const resetAt = Date.now() + 30_500
      seen.push(resetAt)
      return { count: limit + 1, resetAt }
    },
    reset: () => {}
  } as unknown as HitLimitStore
  return { store, lastResetAt: () => seen[seen.length - 1] }
}

const allHeaders = (res: Response) => Object.fromEntries(res.headers.entries())

const expectedHeaders = (limit: number, resetAt: number) => ({
  'content-type': 'application/json',
  'ratelimit-limit': String(limit),
  'ratelimit-remaining': '0',
  'ratelimit-reset': String(Math.ceil(resetAt / 1000)),
  'x-ratelimit-limit': String(limit),
  'x-ratelimit-remaining': '0',
  'x-ratelimit-reset': String(Math.ceil(resetAt / 1000)),
  'retry-after': '31'
})

type Variant = { name: string, make: (opts: any) => (r: Request) => Response | null | Promise<Response | null> }

const variants: Variant[] = [
  { name: 'hitlimit, default key', make: (o) => { const h = hitlimit(o, () => new Response('ok')); return (r) => h(r, server) } },
  { name: 'hitlimit, custom key', make: (o) => { const h = hitlimit({ ...o, key: () => 'k' }, () => new Response('ok')); return (r) => h(r, server) } },
  { name: 'hitlimit, skip', make: (o) => { const h = hitlimit({ ...o, skip: () => false }, () => new Response('ok')); return (r) => h(r, server) } },
  { name: 'createHitLimit.check', make: (o) => { const l = createHitLimit(o); return (r) => l.check(r, server) } }
]

describe('Bun.serve 429 response bytes', () => {
  for (const v of variants) {
    it(`default object response (${v.name})`, async () => {
      const { store, lastResetAt } = overLimitStore()
      const res = (await v.make({ limit: 7, store })(req()))!
      expect(res.status).toBe(429)
      expect(await res.text()).toBe('{"hitlimit":true,"message":"Whoa there! Rate limit exceeded.","limit":7,"remaining":0,"resetIn":31}')
      expect(allHeaders(res)).toEqual(expectedHeaders(7, lastResetAt()))
    })

    it(`custom object response, keys kept in order (${v.name})`, async () => {
      const { store } = overLimitStore()
      const response = { error: 'slow down', code: 42, nested: { a: [1, 'two'] }, skipped: undefined }
      const res = (await v.make({ limit: 3, store, response })(req()))!
      expect(await res.text()).toBe('{"error":"slow down","code":42,"nested":{"a":[1,"two"]},"limit":3,"remaining":0,"resetIn":31}')
    })

    it(`object response that already has limit/remaining/resetIn keys (${v.name})`, async () => {
      const { store } = overLimitStore()
      const response = { resetIn: 'x', message: 'm', limit: 'y', remaining: 'z' }
      const res = (await v.make({ limit: 3, store, response })(req()))!
      expect(await res.text()).toBe('{"resetIn":31,"message":"m","limit":3,"remaining":0}')
    })

    it(`formatter function response (${v.name})`, async () => {
      const { store, lastResetAt } = overLimitStore()
      const calls: HitLimitInfo[] = []
      const response = (info: HitLimitInfo) => { calls.push(info); return { custom: true, info } }
      const res = (await v.make({ limit: 5, store, response })(req()))!
      const info = calls[0]
      expect(calls.length).toBe(1)
      expect(info).toEqual({ limit: 5, remaining: 0, resetIn: 31, resetAt: lastResetAt(), key: info.key })
      expect(await res.text()).toBe(JSON.stringify({ custom: true, info }))
      expect(allHeaders(res)).toEqual(expectedHeaders(5, lastResetAt()))
    })

    it(`headers turned off (${v.name})`, async () => {
      const { store } = overLimitStore()
      const res = (await v.make({ limit: 2, store, headers: { standard: false, legacy: false, retryAfter: false } })(req()))!
      expect(allHeaders(res)).toEqual({ 'content-type': 'application/json' })
      expect(await res.text()).toBe('{"hitlimit":true,"message":"Whoa there! Rate limit exceeded.","limit":2,"remaining":0,"resetIn":31}')
    })

    it(`only legacy headers and Retry-After (${v.name})`, async () => {
      const { store, lastResetAt } = overLimitStore()
      const res = (await v.make({ limit: 2, store, headers: { standard: false } })(req()))!
      const { 'ratelimit-limit': _a, 'ratelimit-remaining': _b, 'ratelimit-reset': _c, ...rest } = expectedHeaders(2, lastResetAt())
      expect(allHeaders(res)).toEqual(rest)
    })
  }

  it('passes the key to the formatter', async () => {
    const { store } = overLimitStore()
    const keys: string[] = []
    const response = (info: HitLimitInfo) => { keys.push(info.key); return {} }
    await hitlimit({ store, response }, () => new Response('ok'))(req(), server)
    await hitlimit({ store, response, key: () => 'custom' }, () => new Response('ok'))(req(), server)
    await createHitLimit({ store, response }).check(req(), server)
    expect(keys).toEqual(['9.9.9.9', 'custom', '9.9.9.9'])
  })

  it('a formatter is called for every blocked request (its result is not cached)', async () => {
    const { store } = overLimitStore()
    let n = 0
    const h = hitlimit({ store, response: () => ({ n: ++n }) }, () => new Response('ok'))
    expect(await (await h(req(), server)).text()).toBe('{"n":1}')
    expect(await (await h(req(), server)).text()).toBe('{"n":2}')
  })

  it('sends the same bytes on the wire, headers in the same order', async () => {
    const { store } = overLimitStore()
    const fixedStore = { ...store, hit: (_k: string, _w: number, l: number) => ({ count: l + 1, resetAt: 4_102_444_800_000 }) } as unknown as HitLimitStore
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: hitlimit({ limit: 4, store: fixedStore }, () => new Response('ok')) })
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        let buf = ''
        Bun.connect({
          hostname: '127.0.0.1', port: srv.port, socket: {
            open(s) { s.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n') },
            data(_s, d) { buf += new TextDecoder().decode(d) },
            close() { resolve(buf) },
            error(_s, e) { reject(e) }
          }
        })
      })
      const lines = raw.split('\r\n').filter(l => !/^(Date|Retry-After|Connection):/.test(l))
      const resetIn = /Retry-After: (-?\d+)/.exec(raw)![1]
      const body = `{"hitlimit":true,"message":"Whoa there! Rate limit exceeded.","limit":4,"remaining":0,"resetIn":${resetIn}}`
      expect(lines).toEqual([
        'HTTP/1.1 429 Too Many Requests',
        'Content-Type: application/json',
        'RateLimit-Limit: 4',
        'RateLimit-Remaining: 0',
        'RateLimit-Reset: 4102444800',
        'X-RateLimit-Limit: 4',
        'X-RateLimit-Remaining: 0',
        'X-RateLimit-Reset: 4102444800',
        `Content-Length: ${body.length}`,
        '',
        body
      ])
      // Retry-After comes last among our headers
      expect(raw.indexOf('Retry-After:')).toBeGreaterThan(raw.indexOf('X-RateLimit-Reset:'))
      expect(raw.indexOf('Retry-After:')).toBeLessThan(raw.indexOf('Content-Length:'))
    } finally {
      srv.stop(true)
    }
  })
})
