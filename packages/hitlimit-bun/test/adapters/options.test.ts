// The 2.1 options through each Bun adapter over real connections: the status, body and
// headers a client sees.
import { describe, it, expect, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'

let stop: (() => void) | undefined
/** `penalty`, `reward` and `block` of the limiter the last adapter started, with string keys. */
let points: Record<'penalty' | 'reward', (key: string, n?: number) => Promise<void>> & { block: (key: string, duration?: string | number) => Promise<void> }
const keep = <T>(limiter: T): T => { points = limiter as any; return limiter }
afterEach(() => { stop?.(); stop = undefined })

const serve = (fetch: any) => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
  stop = () => server.stop(true)
  return `http://127.0.0.1:${server.port}/`
}

const adapters: Array<[string, (options: any) => string]> = [
  ['Bun.serve', (o) => serve(keep(hitlimit(o, () => new Response('ok'))))],
  ['createHitLimit', (o) => {
    const limiter = keep(createHitLimit(o))
    return serve(async (req: Request, server: any) => (await limiter.check(req, server)) ?? new Response('ok'))
  }],
  ['Elysia', (o) => {
    const plugin = elysiaLimit(o)
    keep(plugin.hitlimit)
    const app = new Elysia().use(plugin).get('/', () => 'ok').listen({ port: 0, hostname: '127.0.0.1' })
    stop = () => { app.stop() }
    return `http://127.0.0.1:${app.server!.port}/`
  }],
  ['Hono', (o) => {
    const app = new Hono()
    app.use(keep(honoLimit(o)))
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
