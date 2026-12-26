import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import { Etcd3 } from 'etcd3'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { etcdStore } from '../../src/stores/etcd.js'
import { describeKvStore, reachable, type KvConnection } from './kv.suite.js'

const url = new URL(process.env.ETCD_URL || 'http://127.0.0.1:2379')
const host = url.hostname
const port = Number(url.port)

const open = async (h: string, p: number): Promise<KvConnection> => {
  const client = new Etcd3({ hosts: `http://${h}:${p}` })
  return {
    store: options => etcdStore({ client, ...options }),
    raw: async (prefix, kind, key) => {
      const value = await client.get(`${prefix}${kind}:${key}`).string()
      return value === null ? null : JSON.parse(value)
    },
    ping: () => client.maintenance.status(),
    close: () => client.close()
  }
}

describeKvStore({ describe, it, expect, beforeAll, afterAll }, {
  name: 'etcdStore', host, port, required: process.env.ETCD_URL !== undefined, open
})

describe('etcdStore', () => {
  it('refuses missing or wrong options', () => {
    expect(() => etcdStore({} as any)).toThrow(ConfigError)
    const client = new Etcd3({ hosts: 'http://127.0.0.1:1' })
    expect(() => etcdStore({ client, timeout: -1 })).toThrow('timeout')
    expect(() => etcdStore({ client, keyPrefix: 5 as any })).toThrow('keyPrefix')
    client.close()
  })

  it('100,000 keys share a handful of leases, and every key has one', async () => {
    if (!await reachable(host, port)) return
    const client = new Etcd3({ hosts: url.origin })
    // This store's own: other test files create leases on the same server meanwhile
    const leases = client.leaseClient
    const grant = leases.leaseGrant.bind(leases)
    let granted = 0
    leases.leaseGrant = (...args: Parameters<typeof grant>) => {
      granted++
      return grant(...args)
    }
    const keyPrefix = `many${Date.now()}:`
    try {
      const store = etcdStore({ client, keyPrefix, timeout: 30_000 })
      const KEYS = 100_000
      let next = 0
      const errors: unknown[] = []
      await Promise.all(Array.from({ length: 400 }, async () => {
        while (next < KEYS) {
          const r = await Promise.resolve(store.hit(`k${next++}`, 600_000, 10)).catch(err => { errors.push(err); return { count: 1 } })
          if (r.count !== 1) errors.push(r)
        }
      }))
      expect(errors).toEqual([])
      expect(await client.getAll().prefix(keyPrefix).count()).toBe(KEYS)
      expect(granted).toBeGreaterThan(0)
      expect(granted).toBeLessThanOrEqual(5)
      const { kvs } = await client.getAll().prefix(keyPrefix).limit(1000).exec()
      expect(kvs.filter(kv => String(kv.lease) === '0')).toEqual([])
    } finally {
      await client.delete().prefix(keyPrefix)
      client.close()
    }
  }, 120_000)

  it('a lease that is gone is replaced, and the request is still counted', async () => {
    if (!await reachable(host, port)) return
    const client = new Etcd3({ hosts: url.origin })
    const keyPrefix = `gone${Date.now()}:`
    try {
      const store = etcdStore({ client, keyPrefix })
      await store.hit('a', 60_000, 10)
      const { kvs } = await client.get(`${keyPrefix}h:a`).exec()
      await client.leaseClient.leaseRevoke({ ID: kvs[0].lease })
      expect((await store.hit('a', 60_000, 10)).count).toBe(1)
      expect((await store.hit('a', 60_000, 10)).count).toBe(2)
    } finally { client.close() }
  })
})
