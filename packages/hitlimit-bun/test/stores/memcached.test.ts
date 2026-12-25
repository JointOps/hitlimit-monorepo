import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import { MemcacheClient } from 'memcache-client'
import { ConfigError, type HitLimitStore } from '@joint-ops/hitlimit-types'
import { memcachedStore } from '../../src/stores/memcached.js'
import { describeKvStore, reachable, type KvConnection } from './kv.suite.js'

const [host, port] = (process.env.MEMCACHED_URL || '127.0.0.1:11211').split(':')
const open = async (h: string, p: number): Promise<KvConnection> => {
  const client = new MemcacheClient({ server: `${h}:${p}`, cmdTimeout: 5000 })
  return {
    store: options => memcachedStore({ client, ...options }),
    raw: async (prefix, kind, key) => {
      const item = await client.get(`${prefix}${kind}:${key}`) as { value: string } | undefined
      if (item === undefined) return null
      return /^\d+$/.test(item.value)
        ? [Number(BigInt(item.value) & 0xffffffn), Number(BigInt(item.value) >> 24n) + 1_704_067_200_000]
        : JSON.parse(item.value)
    },
    ping: () => client.version(),
    close: () => client.shutdown()
  }
}

describeKvStore({ describe, it, expect, beforeAll, afterAll }, {
  name: 'memcachedStore', host, port: Number(port), required: process.env.MEMCACHED_URL !== undefined, open
})

describe('memcachedStore', () => {
  let connection: KvConnection | undefined
  let store: HitLimitStore
  const keyPrefix = `mc${Date.now().toString(36)}:`
  beforeAll(async () => {
    if (!await reachable(host, Number(port))) return
    connection = await open(host, Number(port))
    store = connection.store({ keyPrefix })
  })
  afterAll(() => connection?.close())

  it('refuses a client with several servers: it picks one at random, which would split the counts', () => {
    const client = new MemcacheClient({ server: { servers: [{ server: 'a:1' }, { server: 'b:1' }] } })
    expect(() => memcachedStore({ client })).toThrow(ConfigError)
    expect(() => memcachedStore({ client })).toThrow('several servers')
  })

  it('refuses a missing client, a keyPrefix Memcached cannot hold and a bad timeout', () => {
    const client = new MemcacheClient({ server: 'a:1' })
    expect(() => memcachedStore({} as any)).toThrow(ConfigError)
    for (const keyPrefix of ['a b', 'é', 'x'.repeat(101), 5 as any]) expect(() => memcachedStore({ client, keyPrefix })).toThrow('keyPrefix')
    for (const timeout of [0, -1, NaN, '5' as any]) expect(() => memcachedStore({ client, timeout })).toThrow('timeout')
  })

  it('a count that no longer fits is held at the limit side, never wrapped round', async () => {
    if (!connection) return
    const MAX = 2 ** 23
    const first = await store.hit('huge', 60_000, 5, MAX - 1)
    expect(first.count).toBe(MAX - 1)
    for (let i = 0; i < 4; i++) {
      const r = await store.hit('huge', 60_000, 5, MAX - 1)
      expect(r.count).toBeGreaterThan(5)
      expect(r.resetAt).toBe(first.resetAt)
    }
    expect((await store.hit('huge', 60_000, 5)).count).toBeGreaterThan(5)
  })

  it('limits and costs above 8,388,607 count exactly too, and share the key with small ones', async () => {
    if (!connection) return
    const { resetAt } = await store.hit('big', 60_000, 100)
    expect(await store.hit('big', 60_000, 1e9, 5e8)).toEqual({ count: 500_000_001, resetAt })
    expect(await store.hit('big', 60_000, 1e9, -1)).toEqual({ count: 500_000_000, resetAt })
    expect(await store.hit('big', 60_000, 1e9)).toEqual({ count: 500_000_001, resetAt })
    expect(await store.hit('big', 60_000, 100)).toEqual({ count: 500_000_002, resetAt })
    expect(await store.peek!('big')).toEqual({ count: 500_000_002, resetAt })
  })

  it('a fixed-window request is one command: incr', async () => {
    if (!connection) return
    const sent: string[] = []
    const client = new MemcacheClient({ server: `${host}:${port}` })
    const spy = new Proxy(client, { get: (target: any, name) => typeof target[name] === 'function' ? (...a: any[]) => { sent.push(String(name)); return target[name](...a) } : target[name] })
    try {
      const s = memcachedStore({ client: spy, keyPrefix })
      await s.hit('one', 60_000, 10)
      sent.length = 0
      await s.hit('one', 60_000, 10)
      await s.hit('one', 60_000, 10, 3)
      expect(sent).toEqual(['incr', 'incr'])
    } finally { client.shutdown() }
  })
})
