// The 2.1 options through each Bun adapter over real connections: the status, body and
// headers a client sees.
import { describe, it, expect, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'

let stop: (() => void) | undefined
afterEach(() => { stop?.(); stop = undefined })

const serve = (fetch: any) => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
  stop = () => server.stop(true)
  return `http://127.0.0.1:${server.port}/`
}

const adapters: Array<[string, (options: any) => string]> = [
  ['Bun.serve', (o) => serve(hitlimit(o, () => new Response('ok')))],
  ['createHitLimit', (o) => {
    const limiter = createHitLimit(o)
    return serve(async (req: Request, server: any) => (await limiter.check(req, server)) ?? new Response('ok'))
  }],
  ['Elysia', (o) => {
    const app = new Elysia().use(elysiaLimit(o)).get('/', () => 'ok').listen({ port: 0, hostname: '127.0.0.1' })
    stop = () => { app.stop() }
    return `http://127.0.0.1:${app.server!.port}/`
  }],
  ['Hono', (o) => {
    const app = new Hono()
    app.use(honoLimit(o))
    app.get('/', (c) => c.text('ok'))
    return serve(app.fetch)
  }]
]
const headerOf = (name: string) => (r: any): string | undefined =>
  (r.request ?? r.req?.raw ?? r).headers.get(name) ?? undefined
const plan = headerOf('x-plan')

for (const [name, start] of adapters) {
  describe(`${name}: 2.1 options`, () => {
    it('limit as a function decides per request', async () => {
      const url = start({ limit: (r: any) => Number(plan(r)), key: (r: any) => plan(r)! })
      const status = async (p: string) => (await fetch(url, { headers: { 'x-plan': p } })).status
      expect([await status('1'), await status('1'), await status('2'), await status('2'), await status('2')]).toEqual([200, 429, 200, 200, 429])
    })

    it('a limit function that answers nonsense goes to onStoreError', async () => {
      const url = start({ limit: () => NaN, onStoreError: () => 'deny' })
      expect((await fetch(url)).status).toBe(429)
    })

    it('blockList answers 403 for the client address, whatever the key', async () => {
      const url = start({ blockList: ['127.0.0.0/8', '::1'], key: () => 'shared' })
      const res = await fetch(url)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ hitlimit: true, message: 'Forbidden' })
      expect(res.headers.get('ratelimit-limit')).toBeNull()
    })

    it('blockResponse changes the answer; allowList is never limited and has no headers', async () => {
      const blocked = await fetch(start({ blockList: ['127.0.0.1'], blockResponse: { status: 451, body: { error: 'no' } } }))
      expect([blocked.status, await blocked.json()]).toEqual([451, { error: 'no' }])
      stop!()
      const url = start({ limit: 0, allowList: ['127.0.0.1'] })
      const res = await fetch(url)
      expect([res.status, res.headers.get('ratelimit-limit')]).toEqual([200, null])
    })
  })
}
