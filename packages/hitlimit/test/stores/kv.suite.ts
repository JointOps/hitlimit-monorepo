// Everything a compare-and-swap store (DynamoDB, etcd, Memcached) has to pass: the shared
// store suites, the definition of done with a second client and an outage (a TCP proxy in
// front of the real server is closed and opened again), expiry with the server's own
// cleanup outrun, contention from several clients, and the errors a caller sees. The test
// framework is passed in so the Node (vitest) and Bun (bun:test) packages run this file.
import net from 'node:net'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { StoreError } from '@joint-ops/hitlimit-types'
import { describeStore } from './store.suite.js'
import { describeAlgorithms } from './algorithms.suite.js'
import { describeTokenBucket } from './bucket.suite.js'
import { describeSliding, describeBanExpiry } from './sliding.suite.js'
import { describeCostAndPeek, type TestApi } from './cost-peek.suite.js'
import { describeDone } from './done.suite.js'

export interface KvOptions { keyPrefix?: string; timeout?: number }

/** One client connection to the server. */
export interface KvConnection {
  store(options: KvOptions): HitLimitStore
  /** What the server holds for `key`: `h` hits, `b` bans, `v` violations, `t` token bucket, `s` sliding window. The state's last number is when it expires. */
  raw(keyPrefix: string, kind: string, key: string): Promise<number[] | null>
  /** A query on the client itself. */
  ping(): Promise<unknown>
  close(): Promise<unknown> | unknown
}

export interface KvCase {
  name: string
  host: string
  port: number
  /** The server must be there: set in CI, where a missing server is a failure and not a skip. */
  required: boolean
  open(host: string, port: number): Promise<KvConnection>
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const unique = () => `kv${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}:`

export function reachable(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    const done = (up: boolean) => { socket.destroy(); resolve(up) }
    socket.once('connect', () => done(true)).once('error', () => done(false)).setTimeout(2000, () => done(false))
  })
}

/** A TCP proxy that can be taken away and put back on the same port. */
export async function tcpProxy(host: string, port: number) {
  const sockets = new Set<net.Socket>()
  let server: net.Server
  let own = 0
  const start = () => new Promise<void>((resolve, reject) => {
    server = net.createServer(client => {
      const upstream = net.connect({ host, port })
      for (const [a, b] of [[client, upstream], [upstream, client]]) {
        sockets.add(a)
        a.on('data', chunk => { b.write(chunk) })
        a.on('error', () => {})
        a.on('close', () => { sockets.delete(a); b.destroy() })
      }
    })
    server.once('error', reject)
    server.listen(own, '127.0.0.1', () => { own = (server.address() as net.AddressInfo).port; resolve() })
  })
  const stop = () => new Promise<void>(resolve => {
    server.close(() => resolve())
    for (const socket of sockets) socket.destroy()
  })
  await start()
  return { port: own, start, stop }
}

export function describeKvStore(t: TestApi, c: KvCase): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(c.name, () => {
    let up = false
    let proxy: Awaited<ReturnType<typeof tcpProxy>>
    let main: KvConnection
    let peer: KvConnection
    const prefixes = new Map<HitLimitStore, string>()

    beforeAll(async () => {
      up = await reachable(c.host, c.port)
      if (!up) return
      proxy = await tcpProxy(c.host, c.port)
      main = await c.open(c.host, c.port)
      peer = await c.open('127.0.0.1', proxy.port)
    }, 30_000)

    afterAll(async () => {
      await main?.close()
      await peer?.close()
      await proxy?.stop()
    }, 30_000)

    it('the server the environment names is there', () => {
      if (c.required) expect(up).toBe(true)
    })

    const name = c.name
    const setup = () => { if (!up) throw new Error('not available') }
    const create = (): HitLimitStore => {
      const keyPrefix = unique()
      const store = main.store({ keyPrefix })
      prefixes.set(store, keyPrefix)
      return store
    }

    describeStore(t, { name, setup, create })
    describeAlgorithms(t, { name, setup, create })
    describeTokenBucket(t, {
      name, setup, create,
      bucketExpiresAt: async (store, key) => (await main.raw(prefixes.get(store)!, 't', key))?.at(-1) ?? null
    })
    describeSliding(t, { name, setup, create })
    describeBanExpiry(t, { name, setup, create })
    describeCostAndPeek(t, { name, setup, create })

    // The definition of done, through the proxy, with a peer on its own client.
    let shared = ''
    describeDone(t, {
      name,
      algorithms: ['hit', 'hitSliding', 'hitBucket'],
      available: () => up,
      create: () => { shared = unique(); return peer.store({ keyPrefix: shared }) },
      createPeer: () => main.store({ keyPrefix: shared }),
      outage: { stop: () => proxy.stop(), start: () => proxy.start() },
      clientAlive: async () => { await peer.ping(); return true }
    })

    it('expired state still on the server counts as absent, for every kind', async () => {
      if (!up) return
      const W = 300
      // DynamoDB Local deletes expired items every 10 seconds: when that falls between the
      // writes and the reads there is nothing left to test, so start again with new keys.
      let store!: ReturnType<typeof main.store>
      let states: Awaited<ReturnType<typeof main.raw>>[] = []
      for (let attempt = 0; attempt < 3 && (attempt === 0 || states.includes(null)); attempt++) {
        const keyPrefix = unique()
        store = main.store({ keyPrefix })
        await store.hit('k', W, 10, 7)
        await store.recordViolation!('k', W)
        await store.ban!('k', W)
        await store.hitSliding!('k', W, 10, 7)
        await store.hitBucket!('k', 10, 10 / W, 10)
        await sleep(W * 2 + 50)
        states = await Promise.all((['h', 'v', 'b', 's', 't'] as const).map(kind => main.raw(keyPrefix, kind, 'k')))
      }
      for (const state of states) {
        expect(state).not.toBeNull()
        expect(state!.at(-1)! < Date.now()).toBe(true)
      }
      expect(await store.peek!('k')).toBeNull()
      expect(await store.isBanned!('k')).toBe(false)
      expect(await store.banExpiresAt!('k')).toBeNull()
      expect(await store.recordViolation!('k', W)).toBe(1)
      expect((await store.hit('k', W, 10, 0)).count).toBe(0)
      expect((await store.hit('k', W, 10, -1)).count).toBe(0)
      expect((await store.hit('k', 60_000, 10)).count).toBe(1)
      expect(await store.hitSliding!('k', W, 10, 1)).toMatchObject({ allowed: true, current: 1, previous: 0 })
      expect((await store.hitBucket!('k', 10, 10 / W, 10)).allowed).toBe(true)
    }, 20_000)

    it('counts stay exact when four clients refund, count and read one key at once', async () => {
      if (!up) return
      const keyPrefix = unique()
      const clients = await Promise.all([0, 1, 2, 3].map(() => c.open(c.host, c.port)))
      try {
        const stores = clients.map(client => client.store({ keyPrefix, timeout: 10_000 }))
        await stores[0].hit('k', 60_000, 1000, 100)
        await Promise.all(stores.flatMap(store => Array.from({ length: 25 }, (_, i) => i % 5 === 4 ? store.hit('k', 60_000, 1000, -2) : store.hit('k', 60_000, 1000, 3))))
        expect((await stores[1].peek!('k'))!.count).toBe(100 + 4 * (20 * 3 - 5 * 2))
        const violations = await Promise.all(stores.flatMap(store => Array.from({ length: 10 }, () => store.recordViolation!('k', 60_000))))
        expect([...violations].sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
      } finally {
        await Promise.all(clients.map(client => client.close()))
      }
    }, 30_000)

    it('a window of 45 days is kept, and ends when it should', async () => {
      if (!up) return
      const keyPrefix = unique()
      const store = main.store({ keyPrefix })
      const window = 45 * 86_400_000
      const first = await store.hit('k', window, 10)
      await store.ban!('k', window)
      await sleep(1100)
      expect(await store.hit('k', window, 10)).toEqual({ count: 2, resetAt: first.resetAt })
      expect(await store.isBanned!('k')).toBe(true)
      expect(Math.abs(first.resetAt - Date.now() - window)).toBeLessThan(3000)
    }, 20_000)

    it('a call fails with StoreError within the timeout when the server does not answer', async () => {
      if (!up) return
      // Accepts connections and never says anything.
      const open = new Set<net.Socket>()
      const silent = net.createServer(socket => { open.add(socket); socket.on('error', () => {}) })
      await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
      const client = await c.open('127.0.0.1', (silent.address() as net.AddressInfo).port)
      try {
        const store = client.store({ timeout: 300 })
        const started = Date.now()
        const results = await Promise.allSettled([store.hit('k', 1000, 1), store.hitSliding!('k', 1000, 1, 1), store.peek!('k')])
        for (const r of results) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(StoreError)
        expect(Date.now() - started).toBeLessThan(1500)
      } finally {
        await client.close()
        for (const socket of open) socket.destroy()
        await new Promise(resolve => silent.close(resolve))
      }
    }, 20_000)
  })
}
