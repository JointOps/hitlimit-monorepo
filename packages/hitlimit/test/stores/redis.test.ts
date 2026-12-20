import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { redisStore } from '../../src/stores/redis.js'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379'

describe('RedisStore', () => {
  let store: HitLimitStore
  let isRedisAvailable = false

  beforeAll(async () => {
    try {
      const testStore = redisStore({ url: REDIS_URL })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 2000)
      )
      await Promise.race([
        testStore.hit('test', 1000, 1),
        timeout
      ])
      await testStore.reset('test')
      await testStore.shutdown?.()
      isRedisAvailable = true
    } catch {
      isRedisAvailable = false
    }
  }, 5000)

  beforeEach(() => {
    if (!isRedisAvailable) return
    store = redisStore({ url: REDIS_URL, keyPrefix: `hitlimit:test:${Date.now()}-${Math.random().toString(36).slice(2, 8)}:` })
  })

  afterEach(async () => {
    if (!isRedisAvailable) return
    await store.shutdown?.()
  })

  it('increments count on hit', async () => {
    if (!isRedisAvailable) return

    const result1 = await store.hit('key1', 60000, 100)
    expect(result1.count).toBe(1)

    const result2 = await store.hit('key1', 60000, 100)
    expect(result2.count).toBe(2)
  })

  it('handles multiple keys independently', async () => {
    if (!isRedisAvailable) return

    await store.hit('key1', 60000, 100)
    await store.hit('key1', 60000, 100)
    await store.hit('key2', 60000, 100)

    const result1 = await store.hit('key1', 60000, 100)
    const result2 = await store.hit('key2', 60000, 100)

    expect(result1.count).toBe(3)
    expect(result2.count).toBe(2)
  })

  it('resets specific key', async () => {
    if (!isRedisAvailable) return

    await store.hit('key1', 60000, 100)
    await store.hit('key1', 60000, 100)
    await store.reset('key1')

    const result = await store.hit('key1', 60000, 100)
    expect(result.count).toBe(1)
  })

  it('returns resetAt in the future', async () => {
    if (!isRedisAvailable) return

    const before = Date.now()
    const result = await store.hit('key1', 60000, 100)
    const after = Date.now()

    expect(result.resetAt).toBeGreaterThanOrEqual(before)
    expect(result.resetAt).toBeLessThanOrEqual(after + 60000)
  })

  it('sets TTL on new keys', async () => {
    if (!isRedisAvailable) return

    const result1 = await store.hit('key1', 5000, 100)
    const result2 = await store.hit('key1', 5000, 100)

    expect(result2.resetAt).toBeLessThanOrEqual(result1.resetAt + 100)
  })
})

describe('RedisStore Lua Scripts', () => {
  let store: HitLimitStore
  let isRedisAvailable = false

  beforeAll(async () => {
    try {
      const testStore = redisStore({ url: REDIS_URL })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 2000)
      )
      await Promise.race([
        testStore.hit('test', 1000, 1),
        timeout
      ])
      await testStore.reset('test')
      await testStore.shutdown?.()
      isRedisAvailable = true
    } catch {
      isRedisAvailable = false
    }
  }, 5000)

  beforeEach(() => {
    if (!isRedisAvailable) return
    store = redisStore({ url: REDIS_URL, keyPrefix: `hitlimit:lua:${Date.now()}-${Math.random().toString(36).slice(2, 8)}:` })
  })

  afterEach(async () => {
    if (!isRedisAvailable) return
    await store.shutdown?.()
  })

  describe('hitWithBan', () => {
    it('counts hits atomically', async () => {
      if (!isRedisAvailable) return

      const r1 = await store.hitWithBan!('k1', 60000, 10, 3, 60000)
      expect(r1.count).toBe(1)
      expect(r1.banned).toBe(false)
      expect(r1.violations).toBe(0)

      const r2 = await store.hitWithBan!('k1', 60000, 10, 3, 60000)
      expect(r2.count).toBe(2)
      expect(r2.banned).toBe(false)
    })

    it('tracks violations when over limit', async () => {
      if (!isRedisAvailable) return

      // Fill to limit
      for (let i = 0; i < 5; i++) {
        await store.hitWithBan!('k1', 60000, 5, 3, 60000)
      }

      // First violation
      const r = await store.hitWithBan!('k1', 60000, 5, 3, 60000)
      expect(r.count).toBe(6)
      expect(r.violations).toBe(1)
      expect(r.banned).toBe(false)
    })

    it('bans after reaching threshold', async () => {
      if (!isRedisAvailable) return

      // Fill to limit (2 hits, limit=2)
      await store.hitWithBan!('k1', 60000, 2, 3, 60000)
      await store.hitWithBan!('k1', 60000, 2, 3, 60000)

      // 3 violations to trigger ban (threshold=3)
      await store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 1
      await store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 2
      const r = await store.hitWithBan!('k1', 60000, 2, 3, 60000) // violation 3 → banned

      expect(r.violations).toBe(3)
      expect(r.banned).toBe(true)
      expect(r.banExpiresAt).toBeGreaterThan(Date.now())
    })

    it('returns banned status for already-banned keys', async () => {
      if (!isRedisAvailable) return

      // Fill + trigger ban
      await store.hitWithBan!('k1', 60000, 1, 1, 60000)
      await store.hitWithBan!('k1', 60000, 1, 1, 60000) // over limit + 1 violation → banned

      // Subsequent request should detect ban
      const r = await store.hitWithBan!('k1', 60000, 1, 1, 60000)
      expect(r.count).toBe(0) // count=0 signals "already banned"
      expect(r.banned).toBe(true)
      expect(r.banExpiresAt).toBeGreaterThan(Date.now())
    })

    it('independent keys do not share ban state', async () => {
      if (!isRedisAvailable) return

      // Ban key1
      await store.hitWithBan!('k1', 60000, 1, 1, 60000)
      await store.hitWithBan!('k1', 60000, 1, 1, 60000)

      // key2 should be unaffected
      const r = await store.hitWithBan!('k2', 60000, 1, 1, 60000)
      expect(r.count).toBe(1)
      expect(r.banned).toBe(false)
    })

    it('returns correct resetAt from TTL', async () => {
      if (!isRedisAvailable) return

      const before = Date.now()
      const r = await store.hitWithBan!('k1', 10000, 10, 3, 60000)
      const after = Date.now()

      expect(r.resetAt).toBeGreaterThanOrEqual(before)
      expect(r.resetAt).toBeLessThanOrEqual(after + 10000)
    })
  })

  describe('isBanned / ban / recordViolation', () => {
    it('isBanned returns false for non-banned keys', async () => {
      if (!isRedisAvailable) return

      const result = await store.isBanned!('k1')
      expect(result).toBe(false)
    })

    it('ban + isBanned round-trip', async () => {
      if (!isRedisAvailable) return

      await store.ban!('k1', 60000)
      const result = await store.isBanned!('k1')
      expect(result).toBe(true)
    })

    it('recordViolation increments', async () => {
      if (!isRedisAvailable) return

      const v1 = await store.recordViolation!('k1', 60000)
      expect(v1).toBe(1)

      const v2 = await store.recordViolation!('k1', 60000)
      expect(v2).toBe(2)
    })

    it('reset clears hit, ban, and violation keys', async () => {
      if (!isRedisAvailable) return

      await store.hit('k1', 60000, 10)
      await store.ban!('k1', 60000)
      await store.recordViolation!('k1', 60000)

      await store.reset('k1')

      const hit = await store.hit('k1', 60000, 10)
      expect(hit.count).toBe(1) // fresh start

      const banned = await store.isBanned!('k1')
      expect(banned).toBe(false)
    })
  })

  describe('concurrent atomicity', () => {
    it('concurrent hits produce sequential counts', async () => {
      if (!isRedisAvailable) return

      const promises = Array.from({ length: 20 }, () =>
        store.hit('concurrent', 60000, 100)
      )
      const results = await Promise.all(promises)
      const counts = results.map(r => r.count).sort((a, b) => a - b)

      // All 20 counts should be unique and sequential (1..20)
      expect(counts).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    })

    it('concurrent hitWithBan produces correct violation count', async () => {
      if (!isRedisAvailable) return

      // limit=1, so after first hit, all others are violations
      // Fire 10 concurrent requests
      const promises = Array.from({ length: 10 }, () =>
        store.hitWithBan!('conc-ban', 60000, 1, 100, 60000)
      )
      const results = await Promise.all(promises)
      const counts = results.map(r => r.count).sort((a, b) => a - b)

      // Counts should be 1..10
      expect(counts).toEqual(Array.from({ length: 10 }, (_, i) => i + 1))

      // Exactly 9 should be over limit (counts 2-10)
      const overLimit = results.filter(r => r.count > 1)
      expect(overLimit.length).toBe(9)
    })
  })
  describe('connection options', () => {
    it('uses an existing ioredis client and leaves it open on shutdown', async () => {
      if (!isRedisAvailable) return
      const { default: Redis } = await import('ioredis')
      const client = new Redis(REDIS_URL)
      const shared = redisStore({ client, keyPrefix: `hitlimit:test:client:${Date.now()}-${Math.random().toString(36).slice(2, 8)}:` })

      expect((await shared.hit('a', 60000, 10)).count).toBe(1)
      expect((await shared.hit('a', 60000, 10)).count).toBe(2)
      await shared.reset('a')
      await shared.shutdown?.()

      // still usable after the store shut down
      expect(await client.ping()).toBe('PONG')
      await client.quit()
    })

    it('passes redisOptions to the connection it creates', async () => {
      if (!isRedisAvailable) return
      const custom = redisStore({
        url: REDIS_URL,
        keyPrefix: `hitlimit:test:opts:${Date.now()}-${Math.random().toString(36).slice(2, 8)}:`,
        redisOptions: { enableAutoPipelining: false, connectionName: 'hitlimit-test' }
      })
      expect((await custom.hit('a', 60000, 10)).count).toBe(1)
      const redis = (custom as any).redis
      expect(redis.options.enableAutoPipelining).toBe(false)
      expect(redis.options.connectionName).toBe('hitlimit-test')
      await custom.reset('a')
      await custom.shutdown?.()
    })

    it('keeps counts exact with auto-pipelining turned on through redisOptions', async () => {
      if (!isRedisAvailable) return
      const piped = redisStore({
        url: REDIS_URL,
        keyPrefix: `hitlimit:test:piped:${Date.now()}-${Math.random().toString(36).slice(2, 8)}:`,
        redisOptions: { enableAutoPipelining: true }
      })
      const results = await Promise.all(Array.from({ length: 200 }, () => piped.hit('pipelined', 60000, 1000)))
      const counts = results.map(r => r.count).sort((a, b) => a - b)
      expect(counts).toEqual(Array.from({ length: 200 }, (_, i) => i + 1))
      await piped.reset('pipelined')
      await piped.shutdown?.()
    })
  })
})

// Redis outages: a server that accepts connections and never replies, and a port
// where nothing listens. With the store's default `timeout`, a hit must settle within
// roughly `timeout` ms so the default onStoreError ('allow') lets the request through.
describe('RedisStore timeout', () => {
  const net = require('node:net') as typeof import('node:net')
  const sockets = new Set<import('node:net').Socket>()
  let silent: import('node:net').Server
  let silentUrl = ''
  let closedUrl = ''
  const stores: HitLimitStore[] = []

  beforeAll(async () => {
    silent = net.createServer(socket => { sockets.add(socket); socket.on('error', () => {}) })
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    silentUrl = `redis://127.0.0.1:${(silent.address() as import('node:net').AddressInfo).port}`

    const probe = net.createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as import('node:net').AddressInfo).port
    await new Promise<void>(resolve => probe.close(() => resolve()))
    closedUrl = `redis://127.0.0.1:${port}`
  })

  afterEach(() => {
    for (const s of stores.splice(0)) (s as any).redis.disconnect()
  })

  afterAll(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => silent.close(() => resolve()))
  })

  const make = (options: Parameters<typeof redisStore>[0]) => {
    const s = redisStore(options)
    ;(s as any).redis.on('error', () => {})
    stores.push(s)
    return s
  }

  // Resolves with how long the hit took to settle, or 'pending' after `waitMs`
  const settle = async (s: HitLimitStore, waitMs: number): Promise<number | 'pending'> => {
    const start = Date.now()
    const hit = Promise.resolve(s.hit('k', 60000, 10)).then(() => Date.now() - start, () => Date.now() - start)
    hit.catch(() => {})
    return Promise.race([hit, new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), waitMs))])
  }

  it('rejects within timeout when the server accepts but never replies', async () => {
    const s = make({ url: silentUrl, timeout: 300 })
    const start = Date.now()
    await expect(s.hit('k', 60000, 10)).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(800)
  })

  it('rejects within timeout when nothing is listening', async () => {
    const s = make({ url: closedUrl, timeout: 300 })
    const start = Date.now()
    await expect(s.hit('k', 60000, 10)).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(800)
  })

  it('defaults to a 2000 ms timeout', async () => {
    const s = make({ url: silentUrl })
    const took = await settle(s, 2500)
    expect(took).not.toBe('pending')
    expect(took).toBeGreaterThanOrEqual(1900)
    const redis = (s as any).redis
    // Commands are timed by the store's own timer, not ioredis' timer per command
    expect(redis.options.commandTimeout).toBeUndefined()
    expect(redis.options.connectTimeout).toBe(2000)
    expect(took as number).toBeLessThan(2400)
  })

  it('timeout: 0 leaves ioredis defaults alone', () => {
    const s = make({ url: closedUrl, timeout: 0, redisOptions: { lazyConnect: true } })
    const redis = (s as any).redis
    expect(redis.options.commandTimeout).toBeUndefined()
    expect(redis.options.connectTimeout).toBe(10000)
  })

  it('redisOptions.commandTimeout and connectTimeout win over timeout', async () => {
    const shorter = make({ url: silentUrl, timeout: 5000, redisOptions: { commandTimeout: 200 } })
    const took = await settle(shorter, 700)
    expect(took).not.toBe('pending')

    const longer = make({ url: silentUrl, timeout: 200, redisOptions: { commandTimeout: 3000, connectTimeout: 4000 } })
    expect(await settle(longer, 700)).toBe('pending')
    expect((longer as any).redis.options.commandTimeout).toBe(3000)
    expect((longer as any).redis.options.connectTimeout).toBe(4000)
  })

  it('does not modify a client passed in', async () => {
    const { default: Redis } = await import('ioredis')
    const client = new Redis(closedUrl, { lazyConnect: true })
    const before = { commandTimeout: client.options.commandTimeout, connectTimeout: client.options.connectTimeout }
    const s = redisStore({ client, timeout: 100 })
    expect((s as any).redis).toBe(client)
    expect(client.options.commandTimeout).toBe(before.commandTimeout)
    expect(client.options.connectTimeout).toBe(before.connectTimeout)
    client.disconnect()
  })

  it('rejects a negative, NaN or infinite timeout at start-up', () => {
    for (const timeout of [-1, NaN, Infinity]) {
      expect(() => redisStore({ url: closedUrl, timeout, redisOptions: { lazyConnect: true } }))
        .toThrow('redisStore: timeout must be a non-negative finite number of milliseconds (0 disables)')
    }
  })

  it('shutdown() resolves and closes the connection when Redis is unreachable', async () => {
    for (const url of [silentUrl, closedUrl]) {
      const s = make({ url, timeout: 200 })
      await s.hit('k', 60000, 10).catch(() => {})
      const start = Date.now()
      await expect(s.shutdown!()).resolves.toBeUndefined()
      expect(Date.now() - start).toBeLessThan(700)
      // no socket left open and no reconnect scheduled
      const redis = (s as any).redis
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(!redis.stream || redis.stream.destroyed || redis.stream.writableEnded).toBe(true)
      expect(redis.reconnectTimeout ?? null).toBeNull()
    }
  })

  for (const outage of ['never replies', 'is not listening'] as const) {
    it(`Express with the default onStoreError allows the request within the default timeout when Redis ${outage}`, async () => {
      const { default: express } = await import('express')
      const { default: request } = await import('supertest')
      const { hitlimit } = await import('../../src/index.js')
      const s = make({ url: outage === 'never replies' ? silentUrl : closedUrl })
      const app = express()
      app.use(hitlimit({ limit: 5, window: '1m', store: s }))
      app.get('/', (_req, res) => res.send('OK'))

      const start = Date.now()
      const res = await request(app).get('/')
      expect(res.status).toBe(200)
      expect(Date.now() - start).toBeLessThan(2500)
    }, 15000)
  }
})

// A single-node connection the store creates sends its commands itself (EVALSHA with an
// EVAL fallback, one shared timeout timer) instead of through ioredis' script wrapper.
describe('RedisStore direct command path', () => {
  let available = false
  const stores: HitLimitStore[] = []
  const prefix = () => `hitlimit:direct:${Date.now()}:${Math.random().toString(36).slice(2)}:`

  beforeAll(async () => {
    const probe = redisStore({ url: REDIS_URL, timeout: 1000 })
    try {
      await probe.hit('probe', 1000, 1)
      await probe.reset('probe')
      available = true
    } catch {
      available = false
    }
    await probe.shutdown?.()
  }, 5000)

  afterEach(async () => {
    for (const s of stores.splice(0)) await s.shutdown?.()
  })

  const make = (options: Parameters<typeof redisStore>[0] = {}) => {
    const s = redisStore({ url: REDIS_URL, keyPrefix: prefix(), ...options })
    stores.push(s)
    return s
  }

  it('keeps counting after the server forgets its scripts (SCRIPT FLUSH)', async () => {
    if (!available) return
    const s = make()
    expect((await s.hit('k', 60000, 10)).count).toBe(1)
    const { default: Redis } = await import('ioredis')
    const admin = new Redis(REDIS_URL)
    await admin.script('FLUSH')
    await admin.quit()
    expect((await s.hit('k', 60000, 10)).count).toBe(2)
    expect((await s.hit('k', 60000, 10, 3)).count).toBe(5)
    expect((await s.peek!('k'))!.count).toBe(5)
    const bucket = await (s as any).hitBucket('b', 5, 0.001, 1)
    expect(bucket.allowed).toBe(true)
    expect(bucket.tokens).toBeCloseTo(4, 1)
    expect((await (s as any).hitSliding('s', 60000, 10, 1)).current).toBe(1)
    expect((await (s as any).hitWithBan('w', 60000, 10, 3, 1000)).count).toBe(1)
  })

  it('rejects with the script error, not a retry, when a command fails for another reason', async () => {
    if (!available) return
    const s = make()
    const { default: Redis } = await import('ioredis')
    const admin = new Redis(REDIS_URL)
    // A list where the counter should be: INCR fails with WRONGTYPE
    const key = (s as any).prefix + '{bad}:hits'
    await admin.rpush(key, 'x')
    await expect(s.hit('bad', 60000, 10)).rejects.toThrow(/WRONGTYPE/)
    await admin.del(key)
    await admin.quit()
  })

  it('does not time out commands that were answered', async () => {
    if (!available) return
    const s = make({ timeout: 200 })
    const results = await Promise.all(Array.from({ length: 2000 }, () => s.hit('many', 60000, 10000)))
    expect(Math.max(...results.map(r => r.count))).toBe(2000)
    // Longer than the timeout: the timer runs several times with nothing pending
    await new Promise(resolve => setTimeout(resolve, 500))
    expect((await s.hit('many', 60000, 10000)).count).toBe(2001)
    // One hit can be two commands (EVALSHA, then EVAL when another test file has flushed the
    // script cache), so count after the timer has run again: nothing answered is kept
    await new Promise(resolve => setTimeout(resolve, 200))
    expect((s as any).watchdog.commands.length).toBe(0)
    // and the socket is no longer held back once the turn is over
    expect((s as any).corked).toBeNull()
  })

  it('applies redisOptions.keyPrefix to every key, like ioredis does', async () => {
    if (!available) return
    const outer = prefix()
    const s = make({ keyPrefix: 'inner:', redisOptions: { keyPrefix: outer } })
    await s.hit('k', 60000, 10)
    await (s as any).ban('k', 5000)
    const { default: Redis } = await import('ioredis')
    const admin = new Redis(REDIS_URL)
    expect(await admin.get(outer + 'inner:{k}:hits')).toBe('1')
    expect(await admin.exists(outer + 'inner:{k}:ban')).toBe(1)
    expect(await (s as any).isBanned('k')).toBe(true)
    await s.reset('k')
    expect(await admin.exists(outer + 'inner:{k}:hits', outer + 'inner:{k}:ban')).toBe(0)
    await admin.quit()
  })

  it('uses ioredis own methods with auto-pipelining, a client passed in, or redisOptions.commandTimeout', async () => {
    if (!available) return
    const piped = make({ redisOptions: { enableAutoPipelining: true } })
    expect((piped as any).direct).toBe(false)
    expect((await piped.hit('k', 60000, 10)).count).toBe(1)

    const { default: Redis } = await import('ioredis')
    const client = new Redis(REDIS_URL)
    const shared = redisStore({ client, keyPrefix: prefix() })
    expect((shared as any).direct).toBe(false)
    expect((shared as any).watchdog).toBeNull()
    expect((await shared.hit('k', 60000, 10)).count).toBe(1)
    await client.quit()

    const own = make({ redisOptions: { commandTimeout: 1500 } })
    expect((own as any).direct).toBe(true)
    expect((own as any).watchdog).toBeNull()
    expect((own as any).redis.options.commandTimeout).toBe(1500)
    expect((await own.hit('k', 60000, 10)).count).toBe(1)
  })
})
