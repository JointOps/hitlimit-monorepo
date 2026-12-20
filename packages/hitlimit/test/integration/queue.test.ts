// `queue` through every Node adapter, end to end with real timers: a request over the limit
// waits and then succeeds; one whose wait would exceed maxWait gets a 429 straight away;
// check()-style APIs refuse the option at start-up. Plus `fallback` through the adapters.
import 'reflect-metadata'
import { describe, it, expect } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import { EventEmitter } from 'events'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import Koa from 'koa'
import { H3 } from 'h3'
import { createApp, eventHandler, toNodeListener } from 'h3-v1'
import request from 'supertest'
import { Reflector } from '@nestjs/core'
import { hitlimit as expressLimit } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { createHitLimit as createWebLimit, withHitLimit } from '../../src/web.js'
import { HitLimitGuard } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

interface Reply { status: number; retryAfter: string | null }
type Send = () => Promise<Reply>
interface Driver {
  start: (options: any) => Promise<{ send: Send; close?: () => Promise<void> }>
}

const key = () => 'client'

const drivers: Record<string, Driver> = {
  Express: {
    start: async (options) => {
      const app = express()
      app.use(expressLimit({ key, ...options }))
      app.get('/', (_req, res) => { res.send('ok') })
      return {
        send: async () => {
          const res = await request(app).get('/')
          return { status: res.status, retryAfter: res.headers['retry-after'] ?? null }
        }
      }
    }
  },
  Fastify: {
    start: async (options) => {
      const app = Fastify()
      await app.register(fastifyLimit, { key, ...options })
      app.get('/', (_req, reply) => { reply.send('ok') })
      return {
        send: async () => {
          const res = await app.inject({ method: 'GET', url: '/' })
          return { status: res.statusCode, retryAfter: (res.headers['retry-after'] as string | undefined) ?? null }
        },
        close: () => app.close()
      }
    }
  },
  Hono: {
    start: async (options) => {
      const app = new Hono()
      app.use(honoLimit({ key, ...options }))
      app.get('/', (c) => c.text('ok'))
      return {
        send: async () => {
          const res = await app.request('http://localhost/')
          return { status: res.status, retryAfter: res.headers.get('retry-after') }
        }
      }
    }
  },
  Koa: {
    start: async (options) => {
      const app = new Koa()
      app.use(koaLimit({ key, ...options }))
      app.use((ctx) => { ctx.body = 'ok' })
      const server = app.callback()
      return {
        send: async () => {
          const res = await request(server).get('/')
          return { status: res.status, retryAfter: res.headers['retry-after'] ?? null }
        }
      }
    }
  },
  'h3 v2': {
    start: async (options) => {
      const app = new H3({ silent: true } as any)
      app.use(h3Limit({ key, ...options }))
      app.get('/', () => 'ok')
      return {
        send: async () => {
          const res = await Promise.resolve(app.request('/'))
          return { status: res.status, retryAfter: res.headers.get('retry-after') }
        }
      }
    }
  },
  'h3 v1 (Node server)': {
    start: async (options) => {
      const app = createApp()
      app.use(h3Limit({ key, ...options }) as any)
      app.use('/', eventHandler(() => 'ok'))
      const server = http.createServer(toNodeListener(app))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as AddressInfo).port
      return {
        send: async () => {
          const res = await fetch(`http://127.0.0.1:${port}/`)
          await res.text()
          return { status: res.status, retryAfter: res.headers.get('retry-after') }
        },
        close: () => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())) }
      }
    }
  },
  'Web withHitLimit': {
    start: async (options) => {
      const handler = withHitLimit({ key, ...options }, () => new Response('ok'))
      return {
        send: async () => {
          const res = await handler(new Request('http://localhost/'))
          return { status: res.status, retryAfter: res.headers.get('retry-after') }
        }
      }
    }
  },
  Nest: {
    start: async (options) => {
      const guard = new HitLimitGuard({ key, ...options }, new Reflector())
      const handler = function routeHandler() {}
      return {
        send: async () => {
          let status = 200
          const headers: Record<string, string> = {}
          const res: any = Object.assign(new EventEmitter(), {
            statusCode: 200,
            setHeader(name: string, value: unknown) { headers[name.toLowerCase()] = String(value) },
            status(code: number) { status = code; return res },
            json() { return res }
          })
          const context: any = {
            getHandler: () => handler,
            getClass: () => Object,
            switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
          }
          const allowed = await guard.canActivate(context)
          return { status: allowed ? 200 : status, retryAfter: headers['retry-after'] ?? null }
        }
      }
    }
  }
}

describe('queue through every adapter', () => {
  for (const [name, driver] of Object.entries(drivers)) {
    describe(name, () => {
      it('a request over the limit waits for the next window, then succeeds', async () => {
        const { send, close } = await driver.start({ limit: 1, window: 300, queue: true })
        try {
          expect((await send()).status).toBe(200)
          const started = Date.now()
          const second = await send()
          const waited = Date.now() - started
          expect(second.status).toBe(200)
          expect(waited).toBeGreaterThanOrEqual(150)
          expect(waited).toBeLessThan(2000)
        } finally {
          await close?.()
        }
      })

      it('a request whose wait would exceed maxWait gets the 429 straight away', async () => {
        const { send, close } = await driver.start({ limit: 1, window: '1m', queue: { maxWait: '1s' } })
        try {
          await send()
          const started = Date.now()
          const second = await send()
          expect(second.status).toBe(429)
          expect(second.retryAfter).toBe('60')
          expect(Date.now() - started).toBeLessThan(500)
        } finally {
          await close?.()
        }
      })
    })
  }

  it('Express: a client that disconnects while waiting leaves the queue', async () => {
    let served = 0
    const app = express()
    const limiter = expressLimit({ key, limit: 1, window: 500, queue: true })
    app.use(limiter)
    app.get('/', (_req, res) => { served++; res.send('ok') })
    const server = http.createServer(app)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      await fetch(`http://127.0.0.1:${port}/`).then(r => r.text())
      const controller = new AbortController()
      const gone = fetch(`http://127.0.0.1:${port}/`, { signal: controller.signal }).catch(() => 'aborted')
      await new Promise(resolve => setTimeout(resolve, 100))
      controller.abort()
      expect(await gone).toBe('aborted')
      await new Promise(resolve => setTimeout(resolve, 600))
      // The aborted request never reached the handler and left its place to the next one
      expect(served).toBe(1)
      const next = await fetch(`http://127.0.0.1:${port}/`)
      expect(next.status).toBe(200)
      expect(served).toBe(2)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('check()-style APIs refuse queue at start-up, naming the alternative', () => {
    expect(() => createNodeLimit({ queue: true })).toThrow(ConfigError)
    expect(() => createNodeLimit({ queue: true })).toThrow('queue is not available on createHitLimit().check()')
    expect(() => createWebLimit({ key, queue: true })).toThrow(ConfigError)
    expect(() => createWebLimit({ key, queue: true })).toThrow('withHitLimit(options, handler)')
    // without queue they are unchanged
    expect(() => createNodeLimit({ queue: false })).not.toThrow()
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

describe('fallback through the adapters', () => {
  for (const name of ['Express', 'Fastify', 'Hono', 'Koa', 'h3 v2', 'Web withHitLimit', 'Nest']) {
    it(`${name}: requests are limited on the fallback while the store is down`, async () => {
      const { store, state } = outage()
      const { send, close } = await drivers[name].start({ limit: 2, window: '1m', store, fallback: true })
      try {
        expect((await send()).status).toBe(200)
        state.down = true
        // Counted on the in-process fallback, which starts from zero
        expect((await send()).status).toBe(200)
        expect((await send()).status).toBe(200)
        expect((await send()).status).toBe(429)
        // The circuit is open: the dead store is not called again until fallbackRetry
        expect(state.calls).toBe(2)
      } finally {
        await close?.()
      }
    })
  }

  it('without fallback the same outage goes to onStoreError (default: allow)', async () => {
    const { store, state } = outage()
    const { send } = await drivers.Express.start({ limit: 1, window: '1m', store })
    state.down = true
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(200)
  })
})
