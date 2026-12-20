import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server, type Socket, type AddressInfo } from 'node:net'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { upstashStore, upstashKeyBase, UPSTASH_SCRIPTS } from '../../src/stores/upstash'
import { HIT_SCRIPT, HIT_COST_SCRIPT, PEEK_SCRIPT, BUCKET_SCRIPT, SLIDING_SCRIPT, HIT_WITH_BAN_SCRIPT, redisKeyBase } from '../../src/stores/redis'
import { describeTokenBucket } from './bucket.suite'
import { describeCostAndPeek } from './cost-peek.suite'
import { describeStore } from './store.suite'

// A real Upstash-compatible REST front (serverless-redis-http) in front of the redis
// service: `docker compose --profile test up -d upstash-http`. Skipped when it is not running.
const UPSTASH_URL = process.env.UPSTASH_URL || 'http://localhost:8079'
const UPSTASH_TOKEN = process.env.UPSTASH_TOKEN || 'hitlimit-test-token'

const t = { describe, it, expect, beforeAll, afterAll }
const unique = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

async function reachable(): Promise<void> {
  const response = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
    body: '["PING"]',
    signal: AbortSignal.timeout(1500)
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
}

// When a key expires (ms since epoch), read with PTTL through the REST front; null when it has no TTL.
async function expiresAt(redisKey: string): Promise<number | null> {
  const response = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['PTTL', redisKey])
  })
  const { result } = await response.json() as { result: number }
  return result < 0 ? null : Date.now() + result
}

describe('upstashStore: scripts', () => {
  it('uses the Redis store scripts byte for byte', () => {
    expect(UPSTASH_SCRIPTS.hit.lua).toBe(HIT_SCRIPT)
    expect(UPSTASH_SCRIPTS.hitCost.lua).toBe(HIT_COST_SCRIPT)
    expect(UPSTASH_SCRIPTS.peek.lua).toBe(PEEK_SCRIPT)
    expect(UPSTASH_SCRIPTS.bucket.lua).toBe(BUCKET_SCRIPT)
    expect(UPSTASH_SCRIPTS.hitWithBan.lua).toBe(HIT_WITH_BAN_SCRIPT)
    expect(UPSTASH_SCRIPTS.sliding.lua).toBe(SLIDING_SCRIPT)
  })

  it('has the right SHA-1 for every script', () => {
    for (const script of Object.values(UPSTASH_SCRIPTS)) {
      expect(script.sha).toBe(createHash('sha1').update(script.lua).digest('hex'))
    }
  })

  it('builds no key names inside Lua (every key comes in KEYS, so scripts are cluster-legal)', () => {
    for (const script of Object.values(UPSTASH_SCRIPTS)) {
      expect(script.lua).not.toContain('..')
      const keyArgs = [...script.lua.matchAll(/redis\.call\('(?!TIME)\w+', ([^,)]+)/g)].map(m => m[1])
      expect(keyArgs.length).toBeGreaterThan(0)
      for (const arg of keyArgs) expect(arg).toMatch(/^(KEYS\[\d\]|key|hitKey|banKey|violationKey)$/)
    }
  })

  it('uses the Redis store key layout', () => {
    for (const key of ['a', '1.2.3.4', 'user:42', '', '{', '}', '{}', '{a}', 'a{b}c', '}x{', 'x~y', '\u00e9\u{1F600}']) {
      expect(upstashKeyBase('hitlimit:', key)).toBe(redisKeyBase('hitlimit:', key))
    }
    expect(upstashKeyBase('hitlimit:', '1.2.3.4')).toBe('hitlimit:{1.2.3.4}')
  })

  it('imports nothing but the types package (no ioredis, no Node built-ins)', () => {
    const source = readFileSync(new URL('../../src/stores/upstash.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map(m => m[1])
    expect(new Set(imports)).toEqual(new Set(['@joint-ops/hitlimit-types']))
  })
})

describe('upstashStore: configuration', () => {
  const saved = { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN }
  afterAll(() => {
    process.env.UPSTASH_REDIS_REST_URL = saved.url
    process.env.UPSTASH_REDIS_REST_TOKEN = saved.token
    if (saved.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL
    if (saved.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN
  })

  it('throws a ConfigError naming what is missing', () => {
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    expect(() => upstashStore()).toThrow(ConfigError)
    expect(() => upstashStore()).toThrow(/url is missing.*UPSTASH_REDIS_REST_URL/)
    expect(() => upstashStore({ url: 'https://example.upstash.io' })).toThrow(/token is missing.*UPSTASH_REDIS_REST_TOKEN/)
  })

  it('reads UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN', () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io'
    process.env.UPSTASH_REDIS_REST_TOKEN = 'secret'
    expect(() => upstashStore()).not.toThrow()
  })

  it('rejects a redis:// connection string with a pointer to the REST URL', () => {
    expect(() => upstashStore({ url: 'rediss://default:pw@example.upstash.io:6379', token: 'x' })).toThrow(/REST URL/)
  })

  it('rejects a URL that does not parse or is not http(s)', () => {
    expect(() => upstashStore({ url: 'example.upstash.io', token: 'x' })).toThrow(ConfigError)
    expect(() => upstashStore({ url: 'ftp://example.upstash.io', token: 'x' })).toThrow(/https:\/\//)
  })

  it('rejects a keyPrefix with a brace', () => {
    for (const keyPrefix of ['{app}:', 'app{', 'app}']) {
      expect(() => upstashStore({ url: 'https://example.upstash.io', token: 'x', keyPrefix })).toThrow(/keyPrefix must be a string without \{ or \}/)
    }
  })

  it('rejects an invalid timeout', () => {
    for (const timeout of [-1, NaN, Infinity]) {
      expect(() => upstashStore({ url: 'https://example.upstash.io', token: 'x', timeout })).toThrow(/timeout/)
    }
  })

  it('shutdown is a no-op', async () => {
    await upstashStore({ url: 'https://example.upstash.io', token: 'x' }).shutdown?.()
  })
})

describe('upstashStore: errors', () => {
  const sockets = new Set<Socket>()
  let silent: Server
  let silentUrl = ''
  let closedUrl = ''

  beforeAll(async () => {
    silent = createServer(socket => { sockets.add(socket); socket.on('error', () => {}) })
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    closedUrl = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`
    await new Promise<void>(resolve => probe.close(() => resolve()))
  })

  afterAll(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => silent.close(() => resolve()))
  })

  it('fails within the timeout when the server never answers', async () => {
    const store = upstashStore({ url: silentUrl, token: 'x', timeout: 300 })
    const start = Date.now()
    await expect(store.hit('k', 60_000, 10)).rejects.toThrow(/no response from .* within 300 ms/)
    expect(Date.now() - start).toBeLessThan(1000)
  })

  it('says it could not reach the URL when nothing listens', async () => {
    const store = upstashStore({ url: closedUrl, token: 'x' })
    await expect(store.hit('k', 60_000, 10)).rejects.toThrow(/could not reach http:\/\/127\.0\.0\.1:\d+ .*url option/)
  })

  it('says the token was rejected on 401', async () => {
    try { await reachable() } catch { return }
    const store = upstashStore({ url: UPSTASH_URL, token: 'wrong-token' })
    await expect(store.hit('k', 60_000, 10)).rejects.toThrow(/rejected the token \(HTTP 401\).*REST token/)
  })
})

describeStore(t, {
  name: 'UpstashStore',
  setup: reachable,
  create: () => upstashStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, keyPrefix: `hitlimit:up:${unique()}:` })
})

describe('upstashStore: key layout', () => {
  it('stores hits, ban and violations under one hash tag, and keys with braces do not collide', async () => {
    try { await reachable() } catch { return }
    const prefix = `hitlimit:kl:${unique()}:`
    const store = upstashStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, keyPrefix: prefix })
    const call = async (args: unknown[]) => {
      const response = await fetch(UPSTASH_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args)
      })
      return (await response.json() as { result: unknown }).result
    }
    await store.hitWithBan!('1.2.3.4', 60_000, 0, 1, 60_000)
    expect(await call(['EXISTS', `${prefix}{1.2.3.4}:hits`, `${prefix}{1.2.3.4}:ban`, `${prefix}{1.2.3.4}:violations`])).toBe(3)
    const keys = ['a', '{a}', 'a}', '{a', '', '{}', '}']
    for (const [i, key] of keys.entries()) {
      for (let n = 0; n <= i; n++) await store.hit(key, 60_000, 100)
    }
    for (const [i, key] of keys.entries()) expect((await store.peek!(key))!.count).toBe(i + 1)
    for (const key of [...keys, '1.2.3.4']) await store.reset(key)
  })
})

describe('upstashStore: script cache', () => {
  it('falls back to EVAL when the server has not cached the script (NOSCRIPT)', async () => {
    try { await reachable() } catch { return }
    const store = upstashStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, keyPrefix: `hitlimit:ns:${unique()}:` })
    const flush = () => fetch(UPSTASH_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
      body: '["SCRIPT","FLUSH"]'
    })
    await flush()
    expect((await store.hit('k', 60_000, 10)).count).toBe(1)
    await flush()
    expect((await store.hit('k', 60_000, 10, 2)).count).toBe(3)
    await flush()
    expect((await store.peek!('k'))!.count).toBe(3)
    await flush()
    expect((await store.hitWithBan!('k', 60_000, 10, 3, 60_000)).count).toBe(4)
    await flush()
    expect((await store.hitBucket!('k', 10, 0.001, 3)).allowed).toBe(true)
    // and EVALSHA works again once EVAL has cached it
    expect((await store.hit('k', 60_000, 10)).count).toBe(5)
    await store.reset('k')
  })
})

describeCostAndPeek(t, {
  name: 'UpstashStore',
  setup: reachable,
  create: () => upstashStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, keyPrefix: `hitlimit:${unique()}:` }),
  // resetAt is now + TTL, computed after an HTTP round trip
  resetAtTolerance: 50
})

{
  let prefix = ''
  describeTokenBucket(t, {
    name: 'UpstashStore',
    setup: reachable,
    create: () => upstashStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, keyPrefix: (prefix = `hitlimit:tb:${unique()}:`) }),
    bucketExpiresAt: (_store, key) => expiresAt(upstashKeyBase(prefix, key) + ':bucket'),
    expiresActively: true
  })
}
