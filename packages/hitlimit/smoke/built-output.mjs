// Smoke test of the built package (dist/), run with Node's own test runner:
//
//   node --test smoke/built-output.mjs
//
// The full suite runs under vitest, which no longer starts on Node 18. CI runs
// the full suite on Node 20 and 22 and this file on Node 18, so the oldest
// supported Node still executes the code that ships. It needs `pnpm build` first.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import { hitlimit, memoryStore, ConfigError } from '../dist/index.js'
import { WebSocket, WebSocketServer } from 'ws'
import { createHitLimit } from '../dist/node.js'
import { limitMessages } from '../dist/ws.js'
import { sqliteStore } from '../dist/stores/sqlite.js'
import { redisStore } from '../dist/stores/redis.js'

async function serve(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/`
  return { url, close: () => new Promise((resolve) => server.close(resolve)) }
}

function expressApp(options) {
  const app = express()
  app.use(hitlimit(options))
  app.get('/', (_req, res) => res.send('ok'))
  return serve(app)
}

async function statuses(url, n) {
  const out = []
  for (let i = 0; i < n; i++) out.push((await fetch(url)).status)
  return out
}

for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket', 'leaky-bucket']) {
  test(`express, memory store, ${algorithm}: allows the limit, then answers 429`, async () => {
    const s = await expressApp({ limit: 3, window: '1m', algorithm })
    try {
      assert.deepEqual(await statuses(s.url, 5), [200, 200, 200, 429, 429])
    } finally {
      await s.close()
    }
  })
}

test('express: rate limit headers and a JSON 429 body', async () => {
  const s = await expressApp({ limit: 1, window: '1m' })
  try {
    const ok = await fetch(s.url)
    assert.equal(ok.headers.get('ratelimit-limit'), '1')
    assert.equal(ok.headers.get('ratelimit-remaining'), '0')
    const blocked = await fetch(s.url)
    assert.equal(blocked.status, 429)
    assert.ok(Number(blocked.headers.get('retry-after')) > 0)
    assert.equal(typeof (await blocked.json()), 'object')
  } finally {
    await s.close()
  }
})

test('express: a custom key gives each client its own count', async () => {
  const s = await expressApp({ limit: 1, window: '1m', key: (req) => String(req.headers['x-api-key']) })
  try {
    const get = (k) => fetch(s.url, { headers: { 'x-api-key': k } }).then((r) => r.status)
    assert.deepEqual([await get('a'), await get('b'), await get('a'), await get('b')], [200, 200, 429, 429])
  } finally {
    await s.close()
  }
})

test('express: tiers pick the limit per request', async () => {
  const s = await expressApp({
    window: '1m',
    tiers: { free: { limit: 1 }, pro: { limit: 3 } },
    tier: (req) => (req.headers['x-plan'] === 'pro' ? 'pro' : 'free'),
    key: (req) => String(req.headers['x-plan'] ?? 'free'),
  })
  try {
    const get = (plan) => fetch(s.url, { headers: { 'x-plan': plan } }).then((r) => r.status)
    assert.deepEqual([await get('free'), await get('free')], [200, 429])
    assert.deepEqual([await get('pro'), await get('pro'), await get('pro'), await get('pro')], [200, 200, 200, 429])
  } finally {
    await s.close()
  }
})

test('node http adapter: check() allows the limit, then blocks', async () => {
  const limiter = createHitLimit({ limit: 2, window: '1m' })
  const s = await serve(async (req, res) => {
    const result = await limiter.check(req)
    res.statusCode = result.allowed ? 200 : 429
    res.end()
  })
  try {
    assert.deepEqual(await statuses(s.url, 3), [200, 200, 429])
  } finally {
    await s.close()
  }
})

test('invalid options throw ConfigError', () => {
  assert.throws(() => hitlimit({ limit: -1 }), ConfigError)
})

test('memory store counts hits', async () => {
  const store = memoryStore()
  try {
    assert.equal((await store.hit('k', 60_000, 10)).count, 1)
    assert.equal((await store.hit('k', 60_000, 10)).count, 2)
  } finally {
    await store.shutdown?.()
  }
})

test('sqlite store counts hits', async () => {
  const store = sqliteStore({ path: ':memory:' })
  try {
    assert.equal((await store.hit('k', 60_000, 10)).count, 1)
    assert.equal((await store.hit('k', 60_000, 10)).count, 2)
  } finally {
    await store.shutdown?.()
  }
})

test('redis store counts hits', { skip: !process.env.REDIS_URL && 'REDIS_URL is not set' }, async () => {
  const store = redisStore({ url: process.env.REDIS_URL, keyPrefix: `smoke:${process.pid}:${Date.now()}:` })
  try {
    assert.equal((await store.hit('k', 60_000, 10)).count, 1)
    assert.equal((await store.hit('k', 60_000, 10)).count, 2)
  } finally {
    await store.shutdown?.()
  }
})

// The ORM stores import their peer package only if the application has it. Each entry either
// loads, or fails with an error that names the peer package.
async function loadStore(file, peer) {
  try {
    return await import(file)
  } catch (err) {
    assert.equal(err.code, 'ERR_MODULE_NOT_FOUND', String(err))
    assert.ok(err.message.includes(`'${peer}`), `expected the error to name ${peer}: ${err.message}`)
    return null
  }
}

test('drizzle store entry loads, or fails naming drizzle-orm', async (t) => {
  const mod = await loadStore('../dist/stores/drizzle.js', 'drizzle-orm')
  if (mod === null) return t.skip('drizzle-orm is not installed')
  assert.equal(typeof mod.drizzleStore, 'function')
})

test('prisma store entry loads, or fails naming @prisma/client', async (t) => {
  const mod = await loadStore('../dist/stores/prisma.js', '@prisma/client')
  if (mod === null) return t.skip('@prisma/client is not installed')
  assert.equal(typeof mod.prismaStore, 'function')
  assert.throws(() => mod.prismaStore({}), ConfigError)
})

test('drizzle store counts hits (better-sqlite3)', async (t) => {
  const mod = await loadStore('../dist/stores/drizzle.js', 'drizzle-orm')
  if (mod === null) return t.skip('drizzle-orm is not installed')
  // The native binding is loaded by the constructor, so opening the database belongs in the try.
  let drizzle, sqlite
  try {
    ;({ drizzle } = await import('drizzle-orm/better-sqlite3'))
    const Database = (await import('better-sqlite3')).default
    sqlite = new Database(':memory:')
  } catch (err) {
    return t.skip(`the SQLite driver could not be loaded: ${String(err.message).split('\n')[0]}`)
  }
  const store = mod.drizzleStore({ db: drizzle(sqlite) })
  try {
    assert.equal((await store.hit('k', 60_000, 10)).count, 1)
    assert.equal((await store.hit('k', 60_000, 10)).count, 2)
  } finally {
    await store.shutdown?.()
    sqlite.close()
  }
})

test('2.1 options: limit function, lists and blockResponse', async () => {
  const s = await expressApp({
    limit: (req) => Number(req.headers['x-limit'] ?? 1),
    key: (req) => String(req.headers['x-key'] ?? 'a'),
    allowList: ['friend'],
    blockList: ['foe'],
    blockResponse: { status: 451, body: { error: 'no' } }
  })
  try {
    const get = (key, limit = 1) => fetch(s.url, { headers: { 'x-key': key, 'x-limit': String(limit) } }).then((r) => r.status)
    assert.deepEqual([await get('a'), await get('a'), await get('b', 2), await get('b', 2), await get('b', 2)], [200, 429, 200, 200, 429])
    assert.deepEqual([await get('friend', 0), await get('foe')], [200, 451])
  } finally {
    await s.close()
  }
})

test('2.1 options: penalty, reward, blockCache, ban backoff and onBan', async () => {
  const bans = []
  const limiter = createHitLimit({
    limit: 3, window: '1m', key: () => 'a', blockCache: true,
    ban: { threshold: 1, duration: '1m', backoff: 2, maxDuration: '1h' },
    onBan: (info) => bans.push(info.duration)
  })
  await limiter.penalty('a', 3)
  assert.equal((await limiter.get('a')).remaining, 0)
  await limiter.reward('a', 1)
  const allowed = []
  for (let i = 0; i < 3; i++) allowed.push((await limiter.check({ headers: {} })).allowed)
  assert.deepEqual(allowed, [true, false, false])
  assert.deepEqual(bans, [60_000])
})

test('2.1 controls: block refuses a key until reset', async () => {
  const limiter = createHitLimit({ limit: 3, key: () => 'a', ban: { threshold: 3, duration: '1m' } })
  await limiter.block('a', '1h')
  assert.equal((await limiter.check({ headers: {} })).allowed, false)
  await limiter.reset('a')
  assert.equal((await limiter.check({ headers: {} })).allowed, true)
})

test('ws: limitMessages drops the messages over the limit', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  limitMessages(wss, { limit: 2, window: '1m' })
  wss.on('connection', (socket) => socket.on('message', (data) => socket.send(String(data))))
  await new Promise((resolve) => wss.once('listening', resolve))
  const client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`)
  const got = []
  client.on('message', (data) => got.push(String(data)))
  await new Promise((resolve) => client.once('open', resolve))
  for (const m of ['1', '2', '3']) client.send(m)
  await new Promise((resolve) => setTimeout(resolve, 200))
  client.terminate()
  await new Promise((resolve) => wss.close(resolve))
  assert.deepEqual(got, ['1', '2'])
})
