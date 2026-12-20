import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { connect, createServer, type AddressInfo } from 'node:net'
import { Cluster } from 'ioredis'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { redisStore, redisKeyBase } from '../../src/stores/redis.js'
import { describeStore } from './store.suite.js'
import { describeBanExpiry, describeSliding } from './sliding.suite.js'
import { describeCostAndPeek } from './cost-peek.suite.js'
import { describeTokenBucket } from './bucket.suite.js'

// A real 3-master Redis Cluster: `docker compose --profile cluster up -d redis-cluster`.
// Skipped when nothing listens on the first node.
const NODES = (process.env.REDIS_CLUSTER_NODES || '127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002')
  .split(',')
  .map(node => {
    const [host, port] = node.trim().split(':')
    return { host, port: Number(port) }
  })

const t = { describe, it, expect, beforeAll, afterAll }
const unique = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const listening = () => new Promise<void>((resolve, reject) => {
  const socket = connect(NODES[0].port, NODES[0].host, () => { socket.end(); resolve() })
  socket.on('error', reject)
})
const clusterStore = (keyPrefix: string) => redisStore({ cluster: { nodes: NODES }, keyPrefix, timeout: 1500 })

describeStore(t, { name: 'RedisStore (cluster)', setup: listening, create: () => clusterStore(`hitlimit:cl:${unique()}:`) })
describeSliding(t, { name: 'RedisStore (cluster)', setup: listening, create: () => clusterStore(`hitlimit:cl:${unique()}:`) })
describeBanExpiry(t, { name: 'RedisStore (cluster)', setup: listening, create: () => clusterStore(`hitlimit:cl:${unique()}:`) })

describeCostAndPeek(t, {
  name: 'RedisStore (cluster)',
  setup: listening,
  create: () => clusterStore(`hitlimit:cl:${unique()}:`),
  resetAtTolerance: 25
})

{
  let prefix = ''
  describeTokenBucket(t, {
    name: 'RedisStore (cluster)',
    setup: listening,
    create: () => clusterStore((prefix = `hitlimit:cl:${unique()}:`)),
    bucketExpiresAt: async (store, key) => {
      const ttl = await (store as any).redis.pttl(redisKeyBase(prefix, key) + ':bucket')
      return ttl < 0 ? null : Date.now() + ttl
    },
    expiresActively: true
  })
}

describe('RedisStore (cluster): slots', () => {
  let available = false
  let admin: Cluster
  let store: HitLimitStore
  const prefix = `hitlimit:cl:${unique()}:`
  const slotOf = async (name: string) => Number(await admin.cluster('KEYSLOT', name))
  // The master serving a slot, from CLUSTER SLOTS: [[start, end, [host, port, id], ...], ...]
  let ranges: Array<[number, number, string]> = []
  const ownerOf = (slot: number) => ranges.find(([start, end]) => slot >= start && slot <= end)![2]

  beforeAll(async () => {
    try {
      await listening()
      admin = new Cluster(NODES, { redisOptions: { connectTimeout: 1500 } })
      const slots = await admin.cluster('SLOTS') as Array<[number, number, [string, number, string]]>
      ranges = slots.map(([start, end, master]) => [start, end, master[2]])
      store = clusterStore(prefix)
      available = true
    } catch {
      available = false
      admin?.disconnect()
    }
  }, 10_000)

  afterAll(async () => {
    await store?.shutdown?.()
    await admin?.quit().catch(() => admin.disconnect())
  })

  it('runs against at least 3 masters', () => {
    if (!available) return
    expect(new Set(ranges.map(r => r[2])).size).toBeGreaterThanOrEqual(3)
  })

  it('keeps counts exact for keys on every master, under concurrency', async () => {
    if (!available) return
    // Pick keys until every master owns at least two of them
    const byMaster = new Map<string, string[]>()
    for (let i = 0; byMaster.size < 3 || [...byMaster.values()].some(k => k.length < 2); i++) {
      const key = `ip-${i}`
      const master = ownerOf(await slotOf(redisKeyBase(prefix, key) + ':hits'))
      const list = byMaster.get(master) ?? []
      if (list.length < 2) byMaster.set(master, [...list, key])
    }
    const keys = [...byMaster.values()].flat()
    const per = 30
    const results = await Promise.all(keys.flatMap(key => Array.from({ length: per }, () => store.hit(key, 60_000, 1000).then(r => [key, r.count] as const))))
    for (const key of keys) {
      const counts = results.filter(([k]) => k === key).map(([, c]) => c).sort((a, b) => a - b)
      expect(counts).toEqual(Array.from({ length: per }, (_, i) => i + 1))
      expect((await store.peek!(key))!.count).toBe(per)
    }
  }, 20_000)

  it('puts the hits, ban, violations and bucket keys of one key in one slot', async () => {
    if (!available) return
    for (const key of ['1.2.3.4', 'user:42', '', '{', '}', '{}', '{a}', 'a{b}c', '}x{', 'x~y']) {
      const base = redisKeyBase(prefix, key)
      const slots = await Promise.all([':hits', ':ban', ':violations', ':bucket'].map(s => slotOf(base + s)))
      expect(new Set(slots).size).toBe(1)
    }
  })

  it('hitWithBan bans and reports the ban on keys in different slots', async () => {
    if (!available) return
    for (const key of ['ban-a', 'ban-b', 'ban-c', 'ban-d']) {
      expect((await store.hitWithBan!(key, 60_000, 1, 2, 60_000)).banned).toBe(false)
      expect(await store.hitWithBan!(key, 60_000, 1, 2, 60_000)).toMatchObject({ count: 2, violations: 1, banned: false })
      expect(await store.hitWithBan!(key, 60_000, 1, 2, 60_000)).toMatchObject({ count: 3, violations: 2, banned: true })
      expect(await store.hitWithBan!(key, 60_000, 1, 2, 60_000)).toMatchObject({ count: 0, banned: true })
      expect(await store.isBanned!(key)).toBe(true)
      await store.reset(key)
      expect(await store.isBanned!(key)).toBe(false)
    }
  })

  it('stores the documented key names', async () => {
    if (!available) return
    await store.hitWithBan!('10.0.0.1', 60_000, 0, 1, 60_000)
    const base = `${prefix}{10.0.0.1}`
    expect(await admin.exists(`${base}:hits`)).toBe(1)
    expect(await admin.exists(`${base}:violations`)).toBe(1)
    expect(await admin.exists(`${base}:ban`)).toBe(1)
    await store.hitBucket!('10.0.0.1', 5, 0.001, 1)
    expect(await admin.exists(`${base}:bucket`)).toBe(1)
    await store.reset('10.0.0.1')
    expect(await admin.exists(`${base}:hits`)).toBe(0)
  })

  it('keys with braces work everywhere and never share a counter', async () => {
    if (!available) return
    const keys = ['a', '{a}', 'a}', '{a', '}a', '', '{}', '}', '{', 'a{b}c', 'a{b}d', '_', '}~a']
    for (const [i, key] of keys.entries()) {
      for (let n = 0; n <= i; n++) await store.hit(key, 60_000, 100)
    }
    for (const [i, key] of keys.entries()) {
      expect((await store.peek!(key))!.count).toBe(i + 1)
      const r = await store.hitWithBan!(key, 60_000, 1, 1, 60_000)
      expect(r).toMatchObject({ count: i + 2, banned: true })
      expect((await store.hitBucket!(key, 3, 0.001, 1)).allowed).toBe(true)
      await store.reset(key)
      expect(await store.peek!(key)).toBeNull()
      expect(await store.isBanned!(key)).toBe(false)
    }
  })

  it('uses an ioredis Cluster passed as client and leaves it open', async () => {
    if (!available) return
    const client = new Cluster(NODES)
    const shared = redisStore({ client, keyPrefix: `hitlimit:cl:${unique()}:` })
    expect((await shared.hit('a', 60_000, 10)).count).toBe(1)
    expect((await shared.hitWithBan!('a', 60_000, 10, 2, 60_000)).count).toBe(2)
    await shared.reset('a')
    await shared.shutdown?.()
    expect(await client.ping()).toBe('PONG')
    await client.quit()
  })

  it('applies timeout and redisOptions to every node connection', async () => {
    if (!available) return
    const s = redisStore({ cluster: { nodes: NODES }, keyPrefix: `hitlimit:cl:${unique()}:`, timeout: 1234, redisOptions: { connectionName: 'hitlimit-cl' } })
    await s.hit('a', 60_000, 10)
    const cluster = (s as any).redis as Cluster
    for (const node of cluster.nodes('master')) {
      expect(node.options.commandTimeout).toBe(1234)
      expect(node.options.connectTimeout).toBe(1234)
      expect(node.options.connectionName).toBe('hitlimit-cl')
    }
    await s.reset('a')
    await s.shutdown?.()
  })
})

describe('RedisStore (cluster): configuration and outages', () => {
  let closedPort = 0

  beforeAll(async () => {
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    closedPort = (probe.address() as AddressInfo).port
    await new Promise<void>(resolve => probe.close(() => resolve()))
  })

  it('throws a ConfigError for an empty node list, or cluster together with url or client', () => {
    expect(() => redisStore({ cluster: { nodes: [] } })).toThrow(ConfigError)
    expect(() => redisStore({ cluster: { nodes: [] } })).toThrow(/cluster.nodes must list at least one node/)
    expect(() => redisStore({ cluster: { nodes: NODES }, url: 'redis://localhost:6379' })).toThrow(/either url or cluster/)
    const client = new Cluster(NODES, { lazyConnect: true })
    expect(() => redisStore({ cluster: { nodes: NODES }, client })).toThrow(/either client or cluster/)
    client.disconnect()
  })

  it('throws a ConfigError for a keyPrefix with a brace', () => {
    for (const keyPrefix of ['{app}:', 'app{', 'app}']) {
      expect(() => redisStore({ keyPrefix, redisOptions: { lazyConnect: true } })).toThrow(/keyPrefix must be a string without \{ or \}/)
    }
  })

  it('a hit fails within the timeout when no node is reachable, and shutdown resolves', async () => {
    const s = redisStore({
      cluster: { nodes: [{ host: '127.0.0.1', port: closedPort }], options: { clusterRetryStrategy: () => 100 } },
      timeout: 300
    })
    ;(s as any).redis.on('error', () => {})
    for (let i = 0; i < 3; i++) {
      const start = Date.now()
      await expect(s.hit('k', 60_000, 10)).rejects.toThrow()
      expect(Date.now() - start).toBeLessThan(800)
    }
    // nothing piles up while the cluster is down
    expect((s as any).readyWaiters.size).toBe(0)
    expect((s as any).redis.offlineQueue.length).toBe(0)
    const start = Date.now()
    await s.shutdown?.()
    expect(Date.now() - start).toBeLessThan(800)
  })

  it('timeout: 0 leaves the ioredis cluster defaults alone', () => {
    const s = redisStore({ cluster: { nodes: NODES, options: { lazyConnect: true } }, timeout: 0 })
    const cluster = (s as any).redis as Cluster
    expect(cluster.options.enableOfflineQueue).toBe(true)
    expect(cluster.options.redisOptions?.commandTimeout).toBeUndefined()
    expect((s as any).readyTimeout).toBe(0)
    cluster.disconnect()
  })
})
