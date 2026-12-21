// A `response` formatter that throws goes to onStoreError (default 'allow'). The request
// that was going to be blocked then continues to the handler, and nothing of the 429 may
// stay on that allowed response: not the 429 status, not Retry-After.
import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'

type Reply = { status: number; retryAfter: string | null; body: string }
type Driver = (options: HitLimitOptions<any>, count: number) => Promise<Reply[]>

const server = { requestIP: () => ({ address: '1.2.3.4' }) }

async function sequential(count: number, one: () => Promise<Response>): Promise<Reply[]> {
  const replies: Reply[] = []
  for (let i = 0; i < count; i++) {
    const res = await one()
    replies.push({ status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.text() })
  }
  return replies
}

const drivers: Record<string, Driver> = {
  'Bun.serve': async (options, count) => {
    const fetch = hitlimit(options, () => new Response('OK'))
    return sequential(count, async () => fetch(new Request('http://localhost/'), server))
  },
  Elysia: async (options, count) => {
    const app = new Elysia().use(elysiaLimit(options)).get('/', () => 'OK')
    return sequential(count, async () => app.handle(new Request('http://localhost/')))
  },
  Hono: async (options, count) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    return sequential(count, async () => app.request('http://localhost/'))
  }
}

const formatterThrows = () => { throw new Error('formatter boom') }

const scenarios: Record<string, HitLimitOptions<any>> = {
  'simple path': {},
  'simple path, sliding window counter': { algorithm: 'sliding-window' },
  'simple path, async key': { key: async () => 'k' },
  'simple path, custom onStoreError': { onStoreError: () => 'allow' },
  'full path (tiers)': { tiers: { free: { limit: 1 } }, tier: () => 'free' }
}

for (const [name, run] of Object.entries(drivers)) {
  describe(`a throwing response formatter: ${name}`, () => {
    for (const [scenario, extra] of Object.entries(scenarios)) {
      it(`${scenario}: the allowed request carries no 429 status and no Retry-After`, async () => {
        const replies = await run({ limit: 1, window: '1m', key: () => 'k', ...extra, response: formatterThrows }, 2)
        expect(replies[0].status).toBe(200)
        expect(replies[1].status).toBe(200)
        expect(replies[1].body).toBe('OK')
        expect(replies[1].retryAfter).toBeNull()
      })
    }
  })
}
