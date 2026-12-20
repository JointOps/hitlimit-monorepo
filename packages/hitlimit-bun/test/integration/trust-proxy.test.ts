import { describe, it, expect, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitLogger, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

// A sync memory store that records the key of every hit
function recordingStore(): { store: HitLimitStore; keys: string[] } {
  const inner = memoryStore()
  const keys: string[] = []
  const store: HitLimitStore = {
    isSync: true,
    hit(key, windowMs, limit) {
      keys.push(key)
      return inner.hit(key, windowMs, limit) as StoreResult
    },
    reset: (key) => inner.reset(key)
  }
  return { store, keys }
}

function recordingLogger() {
  const warnings: string[] = []
  const logger: HitLimitLogger = { debug: () => {}, info: () => {}, warn: (message) => { warnings.push(message) }, error: () => {} }
  return { logger, warnings }
}

const serverAt = (address: string) => ({ requestIP: () => ({ address, family: 'IPv6', port: 1 }) })
const FORGED = '6.6.6.6, 203.0.113.7'
const req = (headers: Record<string, string> = {}) => new Request('http://localhost/', { headers })

describe('trustProxy: Bun.serve', () => {
  const run = async (options: Record<string, unknown>, headers: Record<string, string>, address = '::ffff:10.0.0.1') => {
    const { store, keys } = recordingStore()
    const fetch = hitlimit({ store, ...options }, () => new Response('OK'))
    await fetch(req(headers), serverAt(address))
    return keys[0]
  }

  it('unset: server.requestIP(), headers ignored, address kept as is', async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toBe('::ffff:10.0.0.1')
  })

  it('1: right-most entry, forged left-most ignored', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })

  it('2: too short falls back to the normalised connection address', async () => {
    expect(await run({ trustProxy: 2 }, { 'x-forwarded-for': '203.0.113.7' })).toBe('10.0.0.1')
  })

  it('cloudflare: CF-Connecting-IP', async () => {
    expect(await run({ trustProxy: 'cloudflare', ipv6Subnet: false }, { 'cf-connecting-ip': '2001:DB8::1' })).toBe('2001:db8::1')
    // By default an IPv6 client is counted by its /56 network (see ipv6-subnet.test.ts)
    expect(await run({ trustProxy: 'cloudflare' }, { 'cf-connecting-ip': '2001:DB8::1' })).toBe('2001:db8::/56')
  })

  it('full path (group) uses the same default key', async () => {
    expect(await run({ trustProxy: 1, group: 'g' }, { 'x-forwarded-for': FORGED })).toBe('group:g:203.0.113.7')
  })

  it('a custom key wins', async () => {
    expect(await run({ trustProxy: 1, key: () => 'mine' }, { 'x-forwarded-for': FORGED })).toBe('mine')
  })

  it('an invalid value throws a ConfigError at start-up', () => {
    expect(() => hitlimit({ trustProxy: 'heroku' as any }, () => new Response('OK'))).toThrow(ConfigError)
    expect(() => createHitLimit({ trustProxy: 1.5 })).toThrow(/trustProxy must be/)
  })
})

describe('trustProxy: createHitLimit', () => {
  it('unset and 1', async () => {
    for (const [trustProxy, expected] of [[undefined, '10.0.0.5'], [1, '203.0.113.7']] as const) {
      const { store, keys } = recordingStore()
      await createHitLimit({ store, trustProxy }).check(req({ 'x-forwarded-for': FORGED }), serverAt('10.0.0.5'))
      expect(keys[0]).toBe(expected)
    }
  })
})

describe('trustProxy: Elysia', () => {
  const run = async (options: Record<string, unknown>, headers: Record<string, string>) => {
    const { store, keys } = recordingStore()
    const app = new Elysia().use(elysiaLimit({ store, ...options })).get('/', () => 'OK')
    await app.handle(req(headers))
    return keys[0]
  }

  it("unset: X-Forwarded-For ignored ('unknown' without a server)", async () => {
    expect(await run({}, { 'x-forwarded-for': FORGED })).toBe('unknown')
  })

  it('1: right-most entry (sync hook)', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })

  it('1: right-most entry (general hook)', async () => {
    expect(await run({ trustProxy: 1, skip: () => false }, { 'x-forwarded-for': FORGED })).toBe('203.0.113.7')
  })

  it('fly: Fly-Client-IP, through a listening server', async () => {
    const { store, keys } = recordingStore()
    const app = new Elysia().use(elysiaLimit({ store, trustProxy: 'fly' })).get('/', () => 'OK').listen(0)
    try {
      await fetch(`http://localhost:${app.server!.port}/`, { headers: { 'fly-client-ip': '203.0.113.9' } })
      await fetch(`http://localhost:${app.server!.port}/`)
    } finally {
      app.stop()
    }
    expect(keys[0]).toBe('203.0.113.9')
    // No header: the real connection address, normalised
    expect(keys[1]).toMatch(/^(127\.0\.0\.1|::1)$/)
  })
})

describe('trustProxy: Hono (behaviour change: X-Forwarded-For is no longer trusted by default)', () => {
  const run = async (options: Record<string, unknown>, headers: Record<string, string>, env?: unknown) => {
    const { store, keys } = recordingStore()
    const app = new Hono()
    app.use(honoLimit({ store, ...options }))
    app.get('/', (c) => c.text('OK'))
    await app.request('http://localhost/', { headers }, env as any)
    return keys[0]
  }

  it('unset: the connection address from getConnInfo (hono/bun), X-Forwarded-For ignored', async () => {
    expect(await run({}, { 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '7.7.7.7' }, serverAt('::ffff:10.0.0.1'))).toBe('10.0.0.1')
  })

  it('unset: through a real Bun.serve', async () => {
    const { store, keys } = recordingStore()
    const app = new Hono()
    app.use(honoLimit({ store }))
    app.get('/', (c) => c.text('OK'))
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    try {
      await fetch(`http://localhost:${server.port}/`, { headers: { 'x-forwarded-for': '6.6.6.6' } })
    } finally {
      server.stop(true)
    }
    expect(keys[0]).toMatch(/^(127\.0\.0\.1|::1)$/)
  })

  it("unset and no address: 'unknown' with a one-time warning to the logger", async () => {
    const { logger, warnings } = recordingLogger()
    const { store, keys } = recordingStore()
    const app = new Hono()
    app.use(honoLimit({ store, logger }))
    app.get('/', (c) => c.text('OK'))
    await app.request('http://localhost/', { headers: { 'x-forwarded-for': '6.6.6.6' } })
    await app.request('http://localhost/')
    expect(keys).toEqual(['unknown', 'unknown'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('trustProxy')
    expect(warnings[0]).toContain('key:')
  })

  it('without a logger the warning goes to console.warn, at most once per process', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await run({}, {})
      await run({}, {})
      expect(warn.mock.calls.length).toBeLessThanOrEqual(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('1: right-most entry', async () => {
    expect(await run({ trustProxy: 1 }, { 'x-forwarded-for': FORGED }, serverAt('10.0.0.1'))).toBe('203.0.113.7')
  })

  it('a custom key wins and never warns', async () => {
    const { logger, warnings } = recordingLogger()
    expect(await run({ key: () => 'mine', logger }, { 'x-forwarded-for': '6.6.6.6' })).toBe('mine')
    expect(warnings).toEqual([])
  })
})
