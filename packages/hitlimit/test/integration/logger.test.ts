import 'reflect-metadata'
import { describe, it, expect, vi } from 'vitest'
import http from 'http'
import express from 'express'
import request from 'supertest'
import Fastify from 'fastify'
import Koa from 'koa'
import { Hono } from 'hono'
import { H3 } from 'h3'
import { Reflector } from '@nestjs/core'
import { hitlimit as expressLimit } from '../../src/index.js'
import { hitlimit as fastifyLimit } from '../../src/fastify.js'
import { hitlimit as honoLimit } from '../../src/hono.js'
import { hitlimit as koaLimit } from '../../src/koa.js'
import { hitlimit as h3Limit } from '../../src/h3.js'
import { HitLimitGuard } from '../../src/nest.js'
import { createHitLimit as createNodeLimit } from '../../src/node.js'
import { createHitLimit as createWebLimit } from '../../src/web.js'
import { memoryStore } from '../../src/stores/memory.js'
import { consoleLogger } from '../../src/loggers/console.js'
import type { HitLimitLogger, HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'

interface LogCall { level: string; message: string; meta?: Record<string, any> }

function recordingLogger() {
  const calls: LogCall[] = []
  const logger: HitLimitLogger = {
    debug: (message, meta) => { calls.push({ level: 'debug', message, meta }) },
    info: (message, meta) => { calls.push({ level: 'info', message, meta }) },
    warn: (message, meta) => { calls.push({ level: 'warn', message, meta }) },
    error: (message, meta) => { calls.push({ level: 'error', message, meta }) }
  }
  const find = (message: string) => calls.filter(c => c.message === message)
  return { calls, logger, find }
}

const throwingLogger: HitLimitLogger = {
  debug: () => { throw new Error('logger broken') },
  info: () => { throw new Error('logger broken') },
  warn: () => { throw new Error('logger broken') },
  error: () => { throw new Error('logger broken') }
}

const rejectingLogger: HitLimitLogger = {
  debug: (() => Promise.reject(new Error('logger broken'))) as any,
  info: (() => Promise.reject(new Error('logger broken'))) as any,
  warn: (() => Promise.reject(new Error('logger broken'))) as any,
  error: (() => Promise.reject(new Error('logger broken'))) as any
}

const failingStore = (): HitLimitStore => ({
  isSync: true,
  hit: () => { throw new Error('store down') },
  reset: () => {}
} as unknown as HitLimitStore)

// Sends `count` requests through one limiter built from `options` and returns the statuses.
type Driver = (options: HitLimitOptions<any>, count: number) => Promise<number[]>

async function sequential(count: number, one: () => Promise<number>): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < count; i++) statuses.push(await one())
  return statuses
}

const drivers: Record<string, Driver> = {
  Express: async (options, count) => {
    const app = express()
    app.use(expressLimit(options))
    app.get('/', (_req, res) => { res.send('OK') })
    return sequential(count, async () => (await request(app).get('/')).status)
  },
  Fastify: async (options, count) => {
    const app = Fastify()
    await app.register(fastifyLimit, options)
    app.get('/', () => 'OK')
    try {
      return await sequential(count, async () => (await app.inject({ method: 'GET', url: '/' })).statusCode)
    } finally {
      await app.close()
    }
  },
  Hono: async (options, count) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    // The env @hono/node-server passes, so the default key has a client address
    const env = { incoming: { socket: { remoteAddress: '1.2.3.4' } } }
    return sequential(count, async () => (await app.request('http://localhost/', {}, env)).status)
  },
  Nest: async (options, count) => {
    const guard = new HitLimitGuard(options, new Reflector())
    const handler = function routeHandler() {}
    return sequential(count, async () => {
      let status = 200
      const res: any = {
        setHeader: () => {},
        status(code: number) { status = code; return res },
        json() { return res }
      }
      const context: any = {
        getHandler: () => handler,
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => ({ ip: '1.2.3.4', headers: {} }), getResponse: () => res })
      }
      const allowed = await guard.canActivate(context)
      return allowed ? 200 : status
    })
  },
  Node: async (options, count) => {
    const limiter = createNodeLimit(options)
    const req = { socket: { remoteAddress: '1.2.3.4' }, headers: {} } as unknown as http.IncomingMessage
    return sequential(count, async () => (await limiter.check(req)).allowed ? 200 : 429)
  },
  Web: async (options, count) => {
    // trustProxy set, so the untrusted-default-key warning is not part of these counts
    const limiter = createWebLimit({ trustProxy: 1, ...options })
    return sequential(count, async () => {
      const response = await limiter.check(new Request('http://localhost/', { headers: { 'x-forwarded-for': '1.2.3.4' } }))
      return response ? response.status : 200
    })
  },
  Koa: async (options, count) => {
    const app = new Koa()
    app.use(koaLimit(options))
    app.use((ctx) => { ctx.body = 'OK' })
    const server = app.callback()
    return sequential(count, async () => (await request(server).get('/')).status)
  },
  h3: async (options, count) => {
    const app = new H3({ silent: true } as any)
    app.use(h3Limit(options))
    app.get('/', () => 'OK')
    return sequential(count, async () => (await Promise.resolve(app.request('/'))).status)
  }
}

describe.each(Object.entries(drivers))('logger: %s', (_name, run) => {
  it('logs "limit exceeded" on a 429 (simple path)', async () => {
    const { logger, calls, find } = recordingLogger()
    const statuses = await run({ limit: 1, window: '1m', store: memoryStore(), logger }, 3)
    expect(statuses).toEqual([200, 429, 429])
    const exceeded = find('hitlimit: limit exceeded')
    expect(exceeded).toHaveLength(2)
    expect(exceeded[0].level).toBe('info')
    expect(exceeded[0].meta).toEqual({ key: expect.any(String), limit: 1, resetIn: expect.any(Number) })
    expect(exceeded[0].meta!.key.length).toBeGreaterThan(0)
    expect(exceeded[0].meta!.resetIn).toBeGreaterThan(0)
    expect(calls).toHaveLength(2)
  })

  it('logs "limit exceeded" on a 429 (full path)', async () => {
    const { logger, find } = recordingLogger()
    const statuses = await run({ limit: 1, window: '1m', group: 'g', store: memoryStore(), logger }, 2)
    expect(statuses).toEqual([200, 429])
    const exceeded = find('hitlimit: limit exceeded')
    expect(exceeded).toHaveLength(1)
    expect(exceeded[0].level).toBe('info')
    expect(exceeded[0].meta).toEqual({ key: expect.stringMatching(/^group:g:/), limit: 1, resetIn: expect.any(Number) })
  })

  it('logs nothing for allowed requests', async () => {
    const { logger, calls } = recordingLogger()
    await run({ limit: 5, window: '1m', store: memoryStore(), logger }, 3)
    await run({ limit: 5, window: '1m', group: 'g', store: memoryStore(), logger }, 3)
    expect(calls).toEqual([])
  })

  it('logs "store error" with the action taken (simple path)', async () => {
    const { logger, find } = recordingLogger()
    expect(await run({ store: failingStore(), logger }, 1)).toEqual([200])
    expect(await run({ store: failingStore(), logger, onStoreError: async () => 'deny' }, 1)).toEqual([429])
    const errors = find('hitlimit: store error')
    expect(errors.map(e => e.level)).toEqual(['warn', 'warn'])
    expect(errors[0].meta!.error).toBeInstanceOf(Error)
    expect(errors[0].meta!.error.message).toBe('store down')
    expect(errors[0].meta!.action).toBe('allow')
    expect(errors[1].meta!.action).toBe('deny')
  })

  it('logs "store error" with the action taken (full path)', async () => {
    const { logger, find } = recordingLogger()
    expect(await run({ group: 'g', store: failingStore(), logger }, 1)).toEqual([200])
    expect(await run({ group: 'g', store: failingStore(), logger, onStoreError: () => 'deny' }, 1)).toEqual([429])
    const errors = find('hitlimit: store error')
    expect(errors).toHaveLength(2)
    expect(errors[0].meta).toEqual({ error: expect.any(Error), action: 'allow' })
    expect(errors[1].meta).toEqual({ error: expect.any(Error), action: 'deny' })
  })

  it('logs "banned" once, when the ban is applied', async () => {
    const { logger, find } = recordingLogger()
    const before = Date.now()
    const statuses = await run({ limit: 1, window: '1m', ban: { threshold: 1, duration: '10m' }, store: memoryStore(), logger }, 3)
    expect(statuses).toEqual([200, 429, 429])
    const banned = find('hitlimit: banned')
    expect(banned).toHaveLength(1)
    expect(banned[0].level).toBe('warn')
    expect(banned[0].meta).toEqual({ key: expect.any(String), banExpiresAt: expect.any(Number) })
    expect(banned[0].meta!.banExpiresAt).toBeGreaterThanOrEqual(before + 10 * 60_000 - 1000)
    // Both blocked requests (the one that caused the ban and the one rejected by it) are 429s
    expect(find('hitlimit: limit exceeded')).toHaveLength(2)
  })

  it('a logger that throws does not break the request', async () => {
    expect(await run({ limit: 1, window: '1m', store: memoryStore(), logger: throwingLogger }, 2)).toEqual([200, 429])
    expect(await run({ limit: 1, window: '1m', group: 'g', store: memoryStore(), logger: throwingLogger }, 2)).toEqual([200, 429])
    expect(await run({ store: failingStore(), logger: throwingLogger }, 1)).toEqual([200])
    expect(await run({ group: 'g', store: failingStore(), logger: throwingLogger, onStoreError: () => 'deny' }, 1)).toEqual([429])
    expect(await run({ limit: 1, window: '1m', ban: { threshold: 1, duration: '1m' }, store: memoryStore(), logger: throwingLogger }, 3)).toEqual([200, 429, 429])
  })

  it('a logger that returns a rejected promise does not break the request', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      expect(await run({ limit: 1, window: '1m', store: memoryStore(), logger: rejectingLogger }, 2)).toEqual([200, 429])
      expect(await run({ store: failingStore(), logger: rejectingLogger }, 1)).toEqual([200])
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})

describe('logger: ban through a store without hitWithBan', () => {
  it('logs "banned" from the recordViolation/ban fallback', async () => {
    const inner = memoryStore() as any
    const store: HitLimitStore = {
      hit: (k, w, l) => inner.hit(k, w, l),
      reset: (k) => inner.reset(k),
      isBanned: (k) => inner.isBanned(k),
      ban: (k, d) => inner.ban(k, d),
      recordViolation: (k, w) => inner.recordViolation(k, w)
    }
    const { logger, find } = recordingLogger()
    const statuses = await drivers.Express({ limit: 1, ban: { threshold: 1, duration: '1m' }, store, logger }, 3)
    expect(statuses).toEqual([200, 429, 429])
    expect(find('hitlimit: banned')).toHaveLength(1)
    expect(find('hitlimit: limit exceeded')).toHaveLength(2)
  })
})

describe('logger: consoleLogger', () => {
  it('writes the events through console', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await drivers.Express({ limit: 1, logger: consoleLogger() }, 2)
      expect(info).toHaveBeenCalledWith('[hitlimit] hitlimit: limit exceeded', expect.objectContaining({ limit: 1 }))
    } finally {
      info.mockRestore()
    }
  })
})
