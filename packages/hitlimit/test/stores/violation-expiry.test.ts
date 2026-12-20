import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { connect } from 'node:net'
import { Redis, Cluster } from 'ioredis'
import { describeViolationExpiry } from './violation-expiry.suite.js'
import { redisStore, redisKeyBase } from '../../src/stores/redis.js'
import { upstashStore, upstashKeyBase } from '../../src/stores/upstash.js'

// recordViolation on every Redis-protocol store: Redis, Valkey, Dragonfly, KiviDB, Redis
// Cluster and Upstash (REST).

const t = { describe, it, expect, beforeAll, afterAll }
const unique = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const listening = (host: string, port: number) => new Promise<void>((resolve, reject) => {
  const socket = connect(port, host, () => { socket.end(); resolve() })
  socket.on('error', reject)
})

/** Counts the commands an ioredis client sends (a script call is one EVALSHA). */
function counted<T extends Redis | Cluster>(client: T): { client: T; calls: () => number } {
  let n = 0
  const send = client.sendCommand.bind(client)
  ;(client as any).sendCommand = (...args: any[]) => { n++; return (send as any)(...args) }
  return { client, calls: () => n }
}

const servers = [
  ['Redis', process.env.REDIS_URL || 'redis://localhost:6379'],
  ['Valkey', process.env.VALKEY_URL || 'redis://localhost:6381'],
  ['Dragonfly', process.env.DRAGONFLY_URL || 'redis://localhost:6382'],
  ['KiviDB', process.env.KIVIDB_URL || 'redis://localhost:6383']
] as const

for (const [name, url] of servers) {
  let raw: Redis | undefined
  let storeClient: { client: Redis; calls: () => number } | undefined
  const prefix = `hitlimit:ve:${unique()}:`
  describeViolationExpiry(t, {
    name: `RedisStore (${name})`,
    setup: async () => {
      const { hostname, port } = new URL(url)
      await listening(hostname, Number(port))
      raw = new Redis(url, { maxRetriesPerRequest: 1 })
      storeClient = counted(new Redis(url, { maxRetriesPerRequest: 1 }))
    },
    teardown: async () => {
      raw?.disconnect()
      storeClient?.client.disconnect()
    },
    create: () => redisStore({ client: storeClient!.client, keyPrefix: prefix }),
    violationsKey: key => redisKeyBase(prefix, key) + ':violations',
    raw: {
      set: async (k, v) => { await raw!.set(k, v) },
      pttl: k => raw!.pttl(k),
      del: async k => { await raw!.del(k) }
    },
    calls: () => storeClient!.calls()
  })
}

{
  const nodes = (process.env.REDIS_CLUSTER_NODES || '127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002')
    .split(',').map(hostPort => { const [host, port] = hostPort.split(':'); return { host, port: Number(port) } })
  let raw: Cluster | undefined
  let storeClient: { client: Cluster; calls: () => number } | undefined
  const prefix = `hitlimit:ve:cl:${unique()}:`
  describeViolationExpiry(t, {
    name: 'RedisStore (cluster)',
    setup: async () => {
      await listening(nodes[0].host, nodes[0].port)
      raw = new Cluster(nodes)
      storeClient = counted(new Cluster(nodes))
    },
    teardown: async () => {
      raw?.disconnect()
      storeClient?.client.disconnect()
    },
    create: () => redisStore({ client: storeClient!.client, keyPrefix: prefix }),
    violationsKey: key => redisKeyBase(prefix, key) + ':violations',
    raw: {
      set: async (k, v) => { await raw!.set(k, v) },
      pttl: k => raw!.pttl(k),
      del: async k => { await raw!.del(k) }
    },
    calls: () => storeClient!.calls()
  })
}

{
  const url = process.env.UPSTASH_URL || 'http://localhost:8079'
  const token = process.env.UPSTASH_TOKEN || 'hitlimit-test-token'
  const prefix = `hitlimit:ve:up:${unique()}:`
  const realFetch = globalThis.fetch
  let calls = 0
  const command = async (cmd: (string | number)[]): Promise<any> => {
    const res = await realFetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) })
    return ((await res.json()) as { result: unknown }).result
  }
  describeViolationExpiry(t, {
    name: 'UpstashStore',
    setup: async () => {
      const { hostname, port } = new URL(url)
      await listening(hostname, Number(port))
      globalThis.fetch = ((...args: Parameters<typeof fetch>) => { calls++; return realFetch(...args) }) as typeof fetch
    },
    teardown: () => { globalThis.fetch = realFetch },
    create: () => upstashStore({ url, token, keyPrefix: prefix }),
    violationsKey: key => upstashKeyBase(prefix, key) + ':violations',
    raw: {
      set: async (k, v) => { await command(['SET', k, v]) },
      pttl: async k => Number(await command(['PTTL', k])),
      del: async k => { await command(['DEL', k]) }
    },
    calls: () => calls
  })
}
