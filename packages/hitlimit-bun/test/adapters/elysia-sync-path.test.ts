import { describe, it, expect, afterEach, mock } from 'bun:test'
import { Elysia } from 'elysia'
import net from 'node:net'
import { hitlimit } from '../../src/elysia'
import { memoryStore } from '../../src/stores/memory'
import type { HitLimitInfo, HitLimitStore } from '@joint-ops/hitlimit-types'

// GET over a socket bound to a chosen loopback source address, so the server sees
// different client IPs (127.0.0.1, 127.0.0.2, ...).
function getFrom(localAddress: string, port: number, path = '/'): Promise<{ status: number, headers: string, body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, localAddress }, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
    })
    let raw = ''
    socket.on('data', d => { raw += d })
    socket.on('end', () => {
      const [head, ...rest] = raw.split('\r\n\r\n')
      resolve({ status: Number(head.split(' ')[1]), headers: head, body: rest.join('\r\n\r\n') })
    })
    socket.on('error', reject)
  })
}

const failingSyncStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('disk full') },
  reset: () => {}
} as unknown as HitLimitStore)

describe('Elysia: default key is the client IP', () => {
  let app: Elysia | undefined
  afterEach(() => { app?.stop(); app = undefined })

  const listen = (plugin: any) => {
    app = new Elysia().use(plugin).get('/', () => 'OK').listen({ port: 0, hostname: '127.0.0.1' })
    return app.server!.port
  }

  it('passes the client IP, not "unknown", as the key', async () => {
    const keys: string[] = []
    const port = listen(hitlimit({ limit: 1, store: memoryStore(), response: (info: HitLimitInfo) => { keys.push(info.key); return { blocked: true } } }))
    await fetch(`http://127.0.0.1:${port}/`)
    const res = await fetch(`http://127.0.0.1:${port}/`)
    expect(res.status).toBe(429)
    expect(keys).toEqual(['127.0.0.1'])
  })

  it('gives two clients separate counters with the default key', async () => {
    const port = listen(hitlimit({ limit: 1, store: memoryStore() }))
    expect((await getFrom('127.0.0.1', port)).status).toBe(200)
    expect((await getFrom('127.0.0.1', port)).status).toBe(429)
    const other = await getFrom('127.0.0.2', port)
    expect(other.status).toBe(200)
    expect(other.headers.toLowerCase()).toContain('ratelimit-remaining: 0')
    expect((await getFrom('127.0.0.2', port)).status).toBe(429)
  })

  it('uses the client IP when a skip function is set', async () => {
    const port = listen(hitlimit({ limit: 1, store: memoryStore(), skip: () => false }))
    expect((await getFrom('127.0.0.1', port)).status).toBe(200)
    expect((await getFrom('127.0.0.1', port)).status).toBe(429)
    expect((await getFrom('127.0.0.2', port)).status).toBe(200)
  })

  it('uses the client IP on the full path (tiers)', async () => {
    const port = listen(hitlimit({ store: memoryStore(), tier: () => 'free', tiers: { free: { limit: 1 } } }))
    expect((await getFrom('127.0.0.1', port)).status).toBe(200)
    expect((await getFrom('127.0.0.1', port)).status).toBe(429)
    expect((await getFrom('127.0.0.2', port)).status).toBe(200)
  })

  it('gives two custom keys separate counters on a listening app', async () => {
    const port = listen(hitlimit({ limit: 1, store: memoryStore(), key: ({ request }) => request.headers.get('x-user') || 'anon' }))
    const get = (user: string) => fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-user': user } })
    expect((await get('a')).status).toBe(200)
    expect((await get('a')).status).toBe(429)
    expect((await get('b')).status).toBe(200)
  })

  it('falls back to "unknown" when no address is available (app.handle without a server)', async () => {
    const keys: string[] = []
    const local = new Elysia()
      .use(hitlimit({ limit: 1, store: memoryStore(), response: (info: HitLimitInfo) => { keys.push(info.key); return {} } }))
      .get('/', () => 'OK')
    await local.handle(new Request('http://localhost/'))
    expect((await local.handle(new Request('http://localhost/'))).status).toBe(429)
    expect(keys).toEqual(['unknown'])
  })
})

describe('Elysia: simple path with a custom key or skip', () => {
  const build = (options: any) => new Elysia()
    .use(hitlimit({ store: memoryStore(), ...options }))
    .get('/', () => 'OK')
    .get('/health', () => 'OK')
  const get = (app: Elysia, path = '/', headers: Record<string, string> = {}) =>
    app.handle(new Request(`http://localhost${path}`, { headers }))

  it('keeps the default-key memory path compiled synchronously by Elysia', () => {
    const app = build({ limit: 1 })
    const ret = app.fetch(new Request('http://localhost/'))
    expect(ret).toBeInstanceOf(Response)
    expect((ret as Response).status).toBe(200)
    expect((ret as Response).headers.get('RateLimit-Remaining')).toBe('0')
    const blocked = app.fetch(new Request('http://localhost/'))
    expect(blocked).toBeInstanceOf(Response)
    expect((blocked as Response).status).toBe(429)
  })

  it('awaits the hook when onStoreError is set, so an async onStoreError can allow the request', async () => {
    const res = await get(build({ store: failingSyncStore(), onStoreError: async () => 'allow' }))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OK')
  })

  it('passes a context with request (and server) to the key function', async () => {
    const seen: any[] = []
    const app = build({ key: (ctx: any) => { seen.push(ctx); return 'k' } })
    await get(app)
    expect(seen[0].request).toBeInstanceOf(Request)
    expect('server' in seen[0]).toBe(true)
  })

  it('counts per sync custom key', async () => {
    const app = build({ limit: 1, key: ({ request }: any) => request.headers.get('x-api-key') || 'anon' })
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
    const blocked = await get(app, '/', { 'x-api-key': 'a' })
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toMatchObject({ hitlimit: true, limit: 1, remaining: 0 })
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
  })

  it('supports an async key function', async () => {
    const app = build({ limit: 1, key: async ({ request }: any) => request.headers.get('x-api-key') || 'anon' })
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(200)
    expect((await get(app, '/', { 'x-api-key': 'a' })).status).toBe(429)
    expect((await get(app, '/', { 'x-api-key': 'b' })).status).toBe(200)
  })

  it('supports sync and async skip functions and does not count skipped requests', async () => {
    for (const skip of [
      ({ request }: any) => new URL(request.url).pathname === '/health',
      async ({ request }: any) => new URL(request.url).pathname === '/health'
    ]) {
      const app = build({ limit: 1, skip })
      const health = await get(app, '/health')
      expect(health.status).toBe(200)
      expect(health.headers.get('RateLimit-Limit')).toBeNull()
      expect((await get(app, '/health')).status).toBe(200)
      expect((await get(app)).status).toBe(200)
      expect((await get(app)).status).toBe(429)
    }
  })

  it('supports an async store', async () => {
    const inner = memoryStore()
    const store: HitLimitStore = { hit: async (k, w, l) => ({ ...(inner.hit(k, w, l) as any) }), reset: async (k) => inner.reset(k) }
    const app = build({ limit: 1, store })
    const first = await get(app)
    expect(first.status).toBe(200)
    expect(first.headers.get('RateLimit-Remaining')).toBe('0')
    expect((await get(app)).status).toBe(429)
  })

  it('routes a throwing key function through onStoreError', async () => {
    const onStoreError = mock(() => 'deny' as const)
    const res = await get(build({ key: () => { throw new Error('bad key') }, onStoreError }))
    expect(onStoreError).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
  })

  it('routes a rejecting async key function through onStoreError', async () => {
    const onStoreError = mock(() => 'allow' as const)
    expect((await get(build({ key: async () => { throw new Error('bad key') }, onStoreError }))).status).toBe(200)
    expect(onStoreError).toHaveBeenCalledTimes(1)
  })

  it('handles a throwing sync store through onStoreError (default key and custom key)', async () => {
    for (const extra of [{}, { key: () => 'k' }]) {
      const allow = await get(build({ ...extra, store: failingSyncStore() }))
      expect(allow.status).toBe(200)
      expect(await allow.text()).toBe('OK')
      const deny = await get(build({ ...extra, store: failingSyncStore(), onStoreError: () => 'deny' }))
      expect(deny.status).toBe(429)
      expect(await deny.json()).toEqual({ hitlimit: true, message: 'Rate limit error' })
      expect((await get(build({ ...extra, store: failingSyncStore(), onStoreError: async () => 'deny' }))).status).toBe(429)
    }
  })

  it('lets errors thrown by skip propagate instead of calling onStoreError', async () => {
    const onStoreError = mock(() => 'allow' as const)
    const res = await get(build({ skip: () => { throw new Error('skip broke') }, onStoreError }))
    expect(res.status).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
  })

  it('does not send route handler errors to onStoreError and runs the handler once', async () => {
    const onStoreError = mock(() => 'allow' as const)
    let calls = 0
    const app = new Elysia()
      .use(hitlimit({ store: memoryStore(), key: () => 'k', onStoreError }))
      .get('/', () => { calls++; throw new Error('handler broke') })
    expect((await get(app)).status).toBe(500)
    expect(onStoreError).not.toHaveBeenCalled()
    expect(calls).toBe(1)
  })

  it('keeps scoped behaviour: the plugin only limits routes of the instance that uses it', async () => {
    const limited = new Elysia().use(hitlimit({ limit: 1, store: memoryStore(), key: () => 'k' })).get('/a', () => 'a')
    const app = new Elysia().use(limited).get('/b', () => 'b')
    expect((await get(app, '/a')).status).toBe(200)
    expect((await get(app, '/a')).status).toBe(429)
    expect((await get(app, '/b')).status).toBe(200)
    expect((await get(app, '/b')).status).toBe(200)
  })
})
