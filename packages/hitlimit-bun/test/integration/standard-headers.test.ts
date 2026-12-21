import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { StandardHeadersMode } from '@joint-ops/hitlimit-types'

type Reply = { status: number; headers: Record<string, string> }
type Driver = {
  run: (options: any, count: number, before?: (i: number) => void) => Promise<Reply[]>
  /** false when allowed requests carry no headers (createHitLimit().check returns null) */
  allowedHeaders: boolean
}

const server = { requestIP: () => ({ address: '9.9.9.9', family: 'IPv4', port: 1 }) }
const fromResponse = (res: Response): Reply => ({ status: res.status, headers: Object.fromEntries(res.headers.entries()) })

async function sequential(count: number, one: () => Promise<Reply>, before?: (i: number) => void): Promise<Reply[]> {
  const replies: Reply[] = []
  for (let i = 0; i < count; i++) {
    before?.(i)
    replies.push(await one())
  }
  return replies
}

const drivers: Record<string, Driver> = {
  'Bun.serve': {
    allowedHeaders: true,
    run: (options, count, before) => {
      const fetch = hitlimit(options, () => new Response('OK'))
      return sequential(count, async () => fromResponse(await fetch(new Request('http://localhost/'), server)), before)
    }
  },
  'Bun.serve (default key)': {
    allowedHeaders: true,
    run: (options, count, before) => {
      const { key: _key, ...rest } = options
      const fetch = hitlimit(rest, () => new Response('OK'))
      return sequential(count, async () => fromResponse(await fetch(new Request('http://localhost/'), server)), before)
    }
  },
  createHitLimit: {
    allowedHeaders: false,
    run: (options, count, before) => {
      const limiter = createHitLimit(options)
      return sequential(count, async () => {
        const res = await limiter.check(new Request('http://localhost/'), server)
        return res ? fromResponse(res) : { status: 200, headers: {} }
      }, before)
    }
  },
  Elysia: {
    allowedHeaders: true,
    run: (options, count, before) => {
      const app = new Elysia().use(elysiaLimit(options)).get('/', () => 'OK')
      return sequential(count, async () => fromResponse(await app.handle(new Request('http://localhost/'))), before)
    }
  },
  // No key, skip or onStoreError and a sync store: the hook Elysia compiles as synchronous
  'Elysia (sync hook)': {
    allowedHeaders: true,
    run: (options, count, before) => {
      const { key: _key, ...rest } = options
      const app = new Elysia().use(elysiaLimit(rest)).get('/', () => 'OK')
      return sequential(count, async () => fromResponse(await app.handle(new Request('http://localhost/'))), before)
    }
  },
  Hono: {
    allowedHeaders: true,
    run: (options, count, before) => {
      const app = new Hono()
      app.use(honoLimit(options))
      app.get('/', (c) => c.text('OK'))
      return sequential(count, async () => fromResponse(await app.request('http://localhost/', {}, server)), before)
    }
  }
}

const NOW = new Date('2026-01-01T00:00:00Z').getTime()
const unix = (ms: number) => String(Math.ceil(ms / 1000))

const standardOf = (reply: Reply) =>
  Object.fromEntries(Object.entries(reply.headers).filter(([name]) => name === 'ratelimit' || name.startsWith('ratelimit-')))

function expected(mode: StandardHeadersMode, limit: number, remaining: number, resetMs: number, windowS: number, policy = 'default') {
  const seconds = String(resetMs / 1000)
  switch (mode) {
    case true:
      return { 'ratelimit-limit': String(limit), 'ratelimit-remaining': String(remaining), 'ratelimit-reset': unix(NOW + resetMs) }
    case 'draft-6':
      return { 'ratelimit-limit': String(limit), 'ratelimit-remaining': String(remaining), 'ratelimit-reset': seconds }
    case 'draft-7':
      return { 'ratelimit': `limit=${limit}, remaining=${remaining}, reset=${seconds}`, 'ratelimit-policy': `${limit};w=${windowS}` }
    case 'draft-8':
      return { 'ratelimit': `"${policy}";r=${remaining};t=${seconds}`, 'ratelimit-policy': `"${policy}";q=${limit};w=${windowS}` }
    default:
      return {}
  }
}

const modes: StandardHeadersMode[] = [true, 'draft-6', 'draft-7', 'draft-8', false]

for (const [name, driver] of Object.entries(drivers)) {
  describe(`standard headers: ${name}`, () => {
    beforeEach(() => { setSystemTime(NOW) })
    afterEach(() => { setSystemTime() })

    for (const mode of modes) {
      describe(`standard: ${String(mode)}`, () => {
        it('plain fixed window: allowed and blocked', async () => {
          const [first, , blocked] = await driver.run({ limit: 2, window: '1m', key: () => 'client', store: memoryStore(), headers: { standard: mode } }, 3)
          expect(first.status).toBe(200)
          if (driver.allowedHeaders) expect(standardOf(first)).toEqual(expected(mode, 2, 1, 60_000, 60))
          expect(blocked.status).toBe(429)
          expect(standardOf(blocked)).toEqual(expected(mode, 2, 0, 60_000, 60))
          expect(blocked.headers['retry-after']).toBe('60')
          expect(blocked.headers['x-ratelimit-limit']).toBe('2')
          expect(blocked.headers['content-type']).toBe('application/json')
        })

        it('the pre-built 429 stays correct across blocked requests', async () => {
          // Same limiter, blocked at 0 s and again at 15 s: the shared 429 headers are updated
          const [, early, late] = await driver.run(
            { limit: 1, window: '1m', key: () => 'client', store: memoryStore(), headers: { standard: mode } },
            3,
            (i) => { if (i === 2) setSystemTime(NOW + 15_000) }
          )
          expect(standardOf(early)).toEqual(expected(mode, 1, 0, 60_000, 60))
          const lateExpected: Record<string, string> = expected(mode, 1, 0, 45_000, 60)
          if (mode === true) lateExpected['ratelimit-reset'] = unix(NOW + 60_000)
          expect(standardOf(late)).toEqual(lateExpected)
          expect(late.headers['retry-after']).toBe('45')
        })

        it('tiers: limit, window and policy name come from the tier', async () => {
          const [first, , , blocked] = await driver.run({
            key: () => 'client',
            tiers: { pro: { limit: 3, window: '1h' } },
            tier: () => 'pro',
            store: memoryStore(),
            headers: { standard: mode }
          }, 4)
          if (driver.allowedHeaders) expect(standardOf(first)).toEqual(expected(mode, 3, 2, 3_600_000, 3600, 'pro'))
          expect(blocked.status).toBe(429)
          expect(standardOf(blocked)).toEqual(expected(mode, 3, 0, 3_600_000, 3600, 'pro'))
        })

        it('bans: reset is the end of the ban', async () => {
          const [first, banning, banned] = await driver.run({
            limit: 1,
            window: '1m',
            key: () => 'client',
            ban: { threshold: 1, duration: '10m' },
            store: memoryStore(),
            headers: { standard: mode }
          }, 3)
          if (driver.allowedHeaders) expect(standardOf(first)).toEqual(expected(mode, 1, 0, 60_000, 60))
          expect(banning.status).toBe(429)
          expect(standardOf(banning)).toEqual(expected(mode, 1, 0, 600_000, 60))
          expect(banned.status).toBe(429)
          expect(standardOf(banned)).toEqual(expected(mode, 1, 0, 600_000, 60))
          expect(banned.headers['x-ratelimit-ban']).toBe('true')
        })
      })
    }
  })
}

describe('headers.standard validation', () => {
  const bad = { headers: { standard: 'draft-9' as any } }
  const message = "headers.standard must be true, false, 'draft-6', 'draft-7' or 'draft-8' (got 'draft-9')"

  it('every adapter throws a ConfigError at start-up for an unknown mode', () => {
    for (const make of [
      () => hitlimit(bad, () => new Response('OK')),
      () => createHitLimit(bad),
      () => elysiaLimit(bad),
      () => honoLimit(bad)
    ]) {
      expect(make).toThrow(ConfigError)
      expect(make).toThrow(message)
    }
  })
})
