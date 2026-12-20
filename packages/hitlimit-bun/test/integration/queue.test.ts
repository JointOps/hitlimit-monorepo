// `queue` through every Bun adapter, end to end with real timers: a request over the limit
// waits and then succeeds; one whose wait would exceed maxWait gets a 429 straight away;
// an aborted request leaves the queue; createHitLimit().check() refuses the option.
// Plus `fallback` through the adapters.
import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

const server = { requestIP: () => ({ address: '9.9.9.9', family: 'IPv4', port: 1 }) }
const key = () => 'client'

type Send = (init?: RequestInit) => Promise<Response>

const drivers: Record<string, (options: any, onServe?: () => void) => Send> = {
  'Bun.serve': (options, onServe) => {
    const fetch = hitlimit({ key, ...options }, () => { onServe?.(); return new Response('ok') })
    return async (init) => fetch(new Request('http://localhost/', init), server)
  },
  Elysia: (options, onServe) => {
    const app = new Elysia().use(elysiaLimit({ key, ...options })).get('/', () => { onServe?.(); return 'ok' })
    return async (init) => app.handle(new Request('http://localhost/', init))
  },
  Hono: (options, onServe) => {
    const app = new Hono()
    app.use(honoLimit({ key, ...options }))
    app.get('/', (c) => { onServe?.(); return c.text('ok') })
    return async (init) => app.request('http://localhost/', init)
  }
}

describe('queue through every Bun adapter', () => {
  for (const [name, start] of Object.entries(drivers)) {
    describe(name, () => {
      it('a request over the limit waits for the next window, then succeeds', async () => {
        const send = start({ limit: 1, window: 300, queue: true })
        expect((await send()).status).toBe(200)
        const started = Date.now()
        const second = await send()
        const waited = Date.now() - started
        expect(second.status).toBe(200)
        expect(waited).toBeGreaterThanOrEqual(150)
        expect(waited).toBeLessThan(2000)
      })

      it('token bucket: the wait is the time one token takes', async () => {
        const send = start({ limit: 10, window: '1s', algorithm: 'token-bucket', queue: true })
        for (let i = 0; i < 10; i++) await send()
        const started = Date.now()
        expect((await send()).status).toBe(200)
        const waited = Date.now() - started
        expect(waited).toBeGreaterThanOrEqual(50)
        expect(waited).toBeLessThan(600)
      })

      it('a request whose wait would exceed maxWait gets the 429 straight away', async () => {
        const send = start({ limit: 1, window: '1m', queue: { maxWait: '1s' } })
        await send()
        const started = Date.now()
        const second = await send()
        expect(second.status).toBe(429)
        expect(second.headers.get('retry-after')).toBe('60')
        expect(Date.now() - started).toBeLessThan(500)
      })

      it('an aborted request leaves the queue and never reaches the handler', async () => {
        let served = 0
        const send = start({ limit: 1, window: 400, queue: true }, () => { served++ })
        await send()
        const controller = new AbortController()
        const gone = send({ signal: controller.signal })
        await new Promise(resolve => setTimeout(resolve, 50))
        controller.abort()
        await gone.catch(() => undefined)
        await new Promise(resolve => setTimeout(resolve, 500))
        expect(served).toBe(1)
        expect((await send()).status).toBe(200)
        expect(served).toBe(2)
      })
    })
  }

  it('createHitLimit().check() refuses queue at start-up, naming hitlimit(options, handler)', () => {
    expect(() => createHitLimit({ queue: true })).toThrow(ConfigError)
    expect(() => createHitLimit({ queue: true })).toThrow('Use hitlimit(options, handler)')
    expect(() => createHitLimit({ queue: false })).not.toThrow()
  })
})

/** A store that fails while `down` is set (every call rejects, like a Redis timeout). */
function outage(base: HitLimitStore = memoryStore()) {
  const state = { down: false, calls: 0 }
  const store: HitLimitStore = {
    supportsCost: true,
    hit(...args) {
      state.calls++
      return state.down ? Promise.reject(new Error('connection lost')) : Promise.resolve(base.hit(...args))
    },
    peek(k) { return state.down ? Promise.reject(new Error('connection lost')) : Promise.resolve(base.peek!(k)) },
    reset(k) { return state.down ? Promise.reject(new Error('connection lost')) : Promise.resolve(base.reset(k)) }
  }
  return { store, state }
}

describe('fallback through the Bun adapters', () => {
  for (const [name, start] of Object.entries(drivers)) {
    it(`${name}: requests are limited on the fallback while the store is down`, async () => {
      const { store, state } = outage()
      const send = start({ limit: 2, window: '1m', store, fallback: true })
      expect((await send()).status).toBe(200)
      state.down = true
      expect((await send()).status).toBe(200)
      expect((await send()).status).toBe(200)
      expect((await send()).status).toBe(429)
      expect(state.calls).toBe(2)
    })
  }

  it('createHitLimit: a sync primary and the memory fallback keep check() synchronous', () => {
    const base = memoryStore()
    let down = false
    const store: HitLimitStore = {
      isSync: true,
      supportsCost: true,
      hit: (...args) => { if (down) throw new Error('disk full'); return base.hit(...args) },
      peek: (k) => base.peek!(k),
      reset: (k) => base.reset(k)
    }
    const limiter = createHitLimit({ key, limit: 1, store, fallback: true })
    const req = new Request('http://localhost/')
    expect(limiter.check(req, server)).toBeNull()
    down = true
    expect(limiter.check(req, server)).toBeNull() // the fallback starts from zero
    const blocked = limiter.check(req, server)
    expect(blocked).toBeInstanceOf(Response)
    expect((blocked as Response).status).toBe(429)
  })
})
