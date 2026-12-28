// The memory store answers hit() with one shared result object. An adapter that holds that
// object across an await and reads it afterwards can read another request's count, and let a
// blocked client through. Many concurrent requests whose async key or tier all resolve in the
// same timer callback (a DataLoader-style batched lookup) make that interleaving happen.
import { describe, it, expect, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'

type Reply = { status: number; remaining: string | null }
type Send = (user: string) => Promise<Reply>
type Driver = (options: HitLimitOptions<any>) => Promise<Send>

// Every pending lookup resolves in one timer callback
function batched<T>(value: (arg: any) => T): (arg: any) => Promise<T> {
  let pending: Array<() => void> = []
  return (arg) => new Promise<T>((resolve) => {
    pending.push(() => resolve(value(arg)))
    if (pending.length === 1) {
      setTimeout(() => {
        const run = pending
        pending = []
        for (const fn of run) fn()
      }, 2)
    }
  })
}

const stops: Array<() => void> = []
afterAll(() => { for (const stop of stops) stop() })

const fromResponse = (res: Response): Reply => ({ status: res.status, remaining: res.headers.get('ratelimit-remaining') })

// What each adapter hands `key` / `tier`, reduced to the `u` query parameter
function userOf(arg: any): string {
  const url = arg instanceof Request ? arg.url : arg?.request?.url ?? arg?.req?.url
  return typeof url === 'string' ? new URL(url).searchParams.get('u') ?? 'none' : 'none'
}

const drivers: Record<string, Driver> = {
  'Bun.serve (real server)': async (options) => {
    const server = Bun.serve({ port: 0, fetch: hitlimit(options, () => new Response('OK')) })
    stops.push(() => server.stop(true))
    return async (user) => {
      const res = await fetch(`http://localhost:${server.port}/?u=${user}`)
      await res.text()
      return fromResponse(res)
    }
  },
  'createHitLimit().check()': async (options) => {
    const limiter = createHitLimit(options)
    const server = { requestIP: () => ({ address: '1.2.3.4' }) }
    return async (user) => {
      const blocked = await limiter.check(new Request(`http://localhost/?u=${user}`), server)
      return { status: blocked ? blocked.status : 200, remaining: blocked ? blocked.headers.get('ratelimit-remaining') : '1' }
    }
  },
  Elysia: async (options) => {
    const app = new Elysia().use(elysiaLimit(options)).get('/', () => 'OK')
    return async (user) => fromResponse(await app.handle(new Request(`http://localhost/?u=${user}`)))
  },
  Hono: async (options) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    return async (user) => fromResponse(await app.request(`http://localhost/?u=${user}`))
  }
}

const scenarios: Record<string, () => HitLimitOptions<any>> = {
  'simple path, async key': () => ({ limit: 2, key: batched(userOf) }),
  'simple path, async key, sliding window': () => ({ limit: 2, key: batched(userOf), algorithm: 'sliding-window' }),
  'simple path, async key, token bucket': () => ({ limit: 2, key: batched(userOf), algorithm: 'token-bucket' }),
  'full path, async tier': () => ({ key: userOf, tier: batched(() => 'free'), tiers: { free: { limit: 2 } } }),
  'full path, async key and tier': () => ({ key: batched(userOf), tier: batched(() => 'free'), tiers: { free: { limit: 2 } } })
}

for (const [name, driver] of Object.entries(drivers)) {
  describe(`concurrency on a blocked key: ${name}`, () => {
    for (const [scenario, options] of Object.entries(scenarios)) {
      it(`${scenario}: zero blocked requests admitted, every client sees its own count`, async () => {
        // The limits use the default one-minute window. Do not start close to its edge: a rollover
        // between the requests below starts a new count and the third request would be let through.
        const msLeft = 60_000 - (Date.now() % 60_000)
        if (msLeft < 2_500) await new Promise(resolve => setTimeout(resolve, msLeft + 50))
        const send = await driver(options())
        await send('attacker')
        await send('attacker')
        expect((await send('attacker')).status).toBe(429)

        const replies = await Promise.all(Array.from({ length: 100 }, (_, i) => {
          const user = i % 2 ? 'attacker' : `victim${i}`
          return send(user).then(reply => ({ user, ...reply }))
        }))
        const attacker = replies.filter(r => r.user === 'attacker')
        const victims = replies.filter(r => r.user !== 'attacker')
        expect(attacker.filter(r => r.status !== 429)).toEqual([])
        expect(victims.filter(r => r.status !== 200)).toEqual([])
        expect(victims.filter(r => r.remaining !== '1')).toEqual([])
        expect(attacker.filter(r => r.remaining !== '0')).toEqual([])
      })
    }
  })
}
