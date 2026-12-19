import { describe, it, expect, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { Hono } from 'hono'
import { hitlimit, createHitLimit } from '../../src/index'
import { hitlimit as elysiaLimit } from '../../src/elysia'
import { hitlimit as honoLimit } from '../../src/hono'
import { memoryStore } from '../../src/stores/memory'
import { consoleLogger } from '../../src/loggers/console'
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

const fakeServer = { requestIP: () => ({ address: '1.2.3.4' }) }

const drivers: Record<string, Driver> = {
  'Bun.serve': async (options, count) => {
    const server = Bun.serve({ port: 0, fetch: hitlimit(options, () => new Response('OK')) })
    try {
      return await sequential(count, async () => (await fetch(`http://localhost:${server.port}/`)).status)
    } finally {
      server.stop(true)
    }
  },
  createHitLimit: async (options, count) => {
    const limiter = createHitLimit(options)
    return sequential(count, async () => {
      const blocked = await limiter.check(new Request('http://localhost/'), fakeServer)
      return blocked ? blocked.status : 200
    })
  },
  Elysia: async (options, count) => {
    const app = new Elysia().use(elysiaLimit(options)).get('/', () => 'OK')
    return sequential(count, async () => (await app.handle(new Request('http://localhost/'))).status)
  },
  Hono: async (options, count) => {
    const app = new Hono()
    app.use(honoLimit(options))
    app.get('/', (c) => c.text('OK'))
    // A stand-in for the Bun.serve server, so the default key has a client address
    const server = { requestIP: () => ({ address: '1.2.3.4', family: 'IPv4', port: 1 }) }
    return sequential(count, async () => (await app.request('http://localhost/', {}, server)).status)
  }
}

for (const [name, run] of Object.entries(drivers)) {
  describe(`logger: ${name}`, () => {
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
      let unhandled = 0
      const onUnhandled = () => { unhandled++ }
      process.on('unhandledRejection', onUnhandled)
      try {
        expect(await run({ limit: 1, window: '1m', store: memoryStore(), logger: rejectingLogger }, 2)).toEqual([200, 429])
        expect(await run({ store: failingStore(), logger: rejectingLogger }, 1)).toEqual([200])
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(unhandled).toBe(0)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  })
}

describe('logger: consoleLogger', () => {
  it('writes the events through console', async () => {
    const info = spyOn(console, 'info').mockImplementation(() => {})
    try {
      await drivers.createHitLimit({ limit: 1, logger: consoleLogger() }, 2)
      expect(info).toHaveBeenCalledWith('[hitlimit] hitlimit: limit exceeded', expect.objectContaining({ limit: 1 }))
    } finally {
      info.mockRestore()
    }
  })

  it('is exported as @joint-ops/hitlimit-bun/loggers/console and built', async () => {
    const pkg = await Bun.file(new URL('../../package.json', import.meta.url)).json()
    expect(pkg.exports['./loggers/console']).toEqual({
      types: './dist/loggers/console.d.ts',
      bun: './dist/loggers/console.js',
      import: './dist/loggers/console.js'
    })
    expect(pkg.scripts.build).toContain('./src/loggers/console.ts')
  })
})
