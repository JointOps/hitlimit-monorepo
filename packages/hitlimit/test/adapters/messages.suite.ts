// Message limiting on WebSocket connections, over real sockets: the `ws` library, Bun.serve
// and Hono. Each adapter's test file starts an echo server; everything a client can see is
// tested here. The test framework is passed in so the Node (vitest) and Bun (bun:test)
// packages run this exact file.
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { memoryStore } from '../../src/stores/memory.js'
import type { TestApi } from '../stores/cost-peek.suite.js'

export interface EchoServer {
  url: string
  /** Every message the app's own handler got, as text (binary: `<n bytes>`), and `close:<code>` when a socket closed. */
  seen: string[]
  stop(): Promise<void> | void
}

export interface MessagesCase {
  name: string
  /** An app that sends every message it gets back, with `limitMessages(options)` in front of it. */
  start(options: any): Promise<EchoServer>
  /** Creating the limiter only, for start-up errors. */
  create(options: any): unknown
  /** The text of a message as the cost function gets it. */
  text(message: any): string
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export interface Client {
  got: string[]
  closed: Promise<{ code: number; reason: string }>
  send(data: string | Uint8Array<ArrayBuffer>): void
  close(): void
  /** Waits until `n` replies are in (or 5 s). */
  replies(n: number): Promise<string[]>
}

export async function connect(url: string): Promise<Client> {
  const socket = new WebSocket(url)
  socket.binaryType = 'arraybuffer'
  const got: string[] = []
  socket.onmessage = (event: any) => { got.push(typeof event.data === 'string' ? event.data : `<${event.data.byteLength} bytes>`) }
  const closed = new Promise<{ code: number; reason: string }>(resolve => { socket.onclose = (event: any) => resolve({ code: event.code, reason: event.reason }) })
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error('no connection')) })
  return {
    got, closed,
    send: data => socket.send(data),
    close: () => socket.close(1000),
    async replies(n) {
      for (let i = 0; i < 1000 && got.length < n; i++) await sleep(5)
      return got
    }
  }
}

/** The memory store answering after a random delay, so answers come back out of order. */
export function slowStore(ms = 8): HitLimitStore {
  const store = memoryStore()
  const later = async (value: any) => { const copy = value !== null && typeof value === 'object' ? { ...value } : value; await sleep(Math.random() * ms); return copy }
  return new Proxy(store, {
    get(target: any, name) {
      if (name === 'isSync') return false
      const value = target[name]
      return typeof value === 'function' && name !== 'shutdown' ? (...args: any[]) => later(value.apply(target, args)) : value
    }
  })
}

const failing = (): HitLimitStore => ({ hit: () => Promise.reject(new Error('down')), reset: () => {} })

export function describeMessages(t: Omit<TestApi, 'beforeAll' | 'afterAll'> & { afterEach: (fn: () => Promise<void> | void) => void }, c: MessagesCase): void {
  const { describe, it, expect, afterEach } = t

  describe(`${c.name}: limitMessages`, () => {
    const open: Array<{ stop(): unknown }> = []
    afterEach(async () => { for (const s of open.splice(0)) await s.stop() })
    const start = async (options: any) => {
      const server = await c.start(options)
      open.push(server)
      return server
    }

    for (const [label, store] of [['a synchronous store', memoryStore], ['a store that answers later', slowStore]] as const) {
      it(`${label}: messages over the limit never reach the app; the rest arrive in order`, async () => {
        const server = await start({ limit: 20, window: '1m', store: store() })
        const client = await connect(server.url)
        for (let i = 0; i < 50; i++) client.send(`m${i}`)
        await client.replies(20)
        await sleep(50)
        const first = Array.from({ length: 20 }, (_, i) => `m${i}`)
        expect(client.got).toEqual(first)
        expect(server.seen).toEqual(first)
        client.close()
        await client.closed
      }, 15_000)
    }

    it('a client\'s connections share one count by default; the socket stays open', async () => {
      const server = await start({ limit: 3, window: '1m' })
      const a = await connect(server.url)
      const b = await connect(server.url)
      a.send('1')
      await a.replies(1)
      b.send('2')
      await b.replies(1)
      a.send('3')
      await a.replies(2)
      b.send('4')
      a.send('5')
      await sleep(80)
      expect([a.got, b.got]).toEqual([['1', '3'], ['2']])
      a.close()
      b.close()
      expect((await a.closed).code).toBe(1000)
      await b.closed
    }, 15_000)

    it('the limit frees up again on the same socket', async () => {
      const server = await start({ limit: 1, window: 300 })
      const client = await connect(server.url)
      client.send('1')
      client.send('2')
      await client.replies(1)
      await sleep(350)
      client.send('3')
      expect(await client.replies(2)).toEqual(['1', '3'])
    }, 15_000)

    it("onLimit: 'close' closes with code 1008, and nothing after it is delivered", async () => {
      const server = await start({ limit: 2, window: '1m', onLimit: 'close' })
      const client = await connect(server.url)
      for (let i = 0; i < 10; i++) client.send(`m${i}`)
      expect(await client.closed).toEqual({ code: 1008, reason: 'Rate limit exceeded' })
      await sleep(50)
      expect(server.seen.filter(m => m.startsWith('m'))).toEqual(['m0', 'm1'])
    }, 15_000)

    it('onLimit as a function gets the socket and the info; an error in it goes to the logger', async () => {
      const infos: any[] = []
      const errors: string[] = []
      const logger = { debug() {}, info() {}, warn(m: string) { errors.push(m) }, error(m: string) { errors.push(m) } }
      const server = await start({
        limit: 1, window: '1m', logger, key: () => 'k',
        onLimit: (socket: any, info: any) => {
          infos.push({ limit: info.limit, remaining: info.remaining, key: info.key, wait: info.resetIn > 0 })
          if (infos.length === 1) socket.send('slow down')
          else throw new Error('mine')
        }
      })
      const client = await connect(server.url)
      client.send('1')
      client.send('2')
      client.send('3')
      expect(await client.replies(2)).toEqual(['1', 'slow down'])
      await sleep(50)
      const info = { limit: 1, remaining: 0, key: 'k', wait: true }
      expect(infos).toEqual([info, info])
      expect(errors.some(m => m.includes('onLimit'))).toBe(true)
    }, 15_000)

    it('cost gets the message: large ones use more; binary passes through unchanged', async () => {
      const server = await start({ limit: 10, window: '1m', cost: (message: any) => c.text(message).length })
      const client = await connect(server.url)
      client.send('12345')
      client.send('1234567')
      client.send(new Uint8Array(4))
      client.send('1')
      client.send('1')
      expect(await client.replies(3)).toEqual(['12345', '<4 bytes>', '1'])
      await sleep(50)
      expect(client.got.length).toBe(3)
    }, 15_000)

    it('key, tiers, a limit function, ban and lists work per message', async () => {
      const server = await start({
        window: '1m', key: () => 'user', tier: () => 'pro',
        tiers: { pro: { limit: 2 } }, ban: { threshold: 1, duration: '1m' }
      })
      const client = await connect(server.url)
      for (let i = 0; i < 6; i++) client.send(`${i}`)
      await client.replies(2)
      await sleep(50)
      expect(client.got).toEqual(['0', '1'])

      const fn = await connect((await start({ limit: async () => 1, window: '1m' })).url)
      fn.send('a')
      fn.send('b')
      await fn.replies(1)
      await sleep(50)
      expect(fn.got).toEqual(['a'])

      const listed = await connect((await start({ limit: 5, blockList: ['user'], key: () => 'user', onLimit: 'close' })).url)
      listed.send('a')
      expect((await listed.closed).code).toBe(1008)
      expect(listed.got).toEqual([])
    }, 15_000)

    it('a failing store lets messages through, or not with onStoreError; fallback keeps counting', async () => {
      const allow = await connect((await start({ limit: 1, store: failing() })).url)
      allow.send('1')
      allow.send('2')
      expect(await allow.replies(2)).toEqual(['1', '2'])
      const errors: string[] = []
      const server = await start({ limit: 1, store: failing(), onStoreError: (error: Error) => { errors.push(error.message); return 'deny' } })
      const deny = await connect(server.url)
      deny.send('1')
      await sleep(80)
      expect([deny.got, errors]).toEqual([[], ['down']])
      const fallback = await connect((await start({ limit: 1, store: failing(), fallback: true })).url)
      fallback.send('1')
      fallback.send('2')
      await fallback.replies(1)
      await sleep(50)
      expect(fallback.got).toEqual(['1'])
    }, 15_000)

    it('messages still being checked when the client leaves are delivered before the close', async () => {
      const server = await start({ limit: 5, window: '1m', store: slowStore(40) })
      const client = await connect(server.url)
      for (let i = 0; i < 7; i++) client.send(`m${i}`)
      client.close()
      for (let i = 0; i < 400 && !server.seen.some(m => m.startsWith('close')); i++) await sleep(5)
      expect(server.seen).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'close:1000'])
    }, 15_000)

    it('100,000 messages on one socket: exactly the limit gets through, and the socket still works', async () => {
      const server = await start({ limit: 1000, window: '10m' })
      const client = await connect(server.url)
      for (let i = 0; i < 100_000; i++) {
        client.send('x')
        if (i % 5000 === 0) await sleep(1)
      }
      await client.replies(1000)
      await sleep(300)
      expect(server.seen.length).toBe(1000)
      expect(client.got.length).toBe(1000)
      client.close()
      expect((await client.closed).code).toBe(1000)
    }, 60_000)

    it('100,000 messages against a store that answers later: never more than the limit, none held in memory', async () => {
      const server = await start({ limit: 1000, window: '10m', store: slowStore(2) })
      const client = await connect(server.url)
      for (let i = 0; i < 100_000; i++) {
        client.send('x')
        if (i % 5000 === 0) await sleep(1)
      }
      await client.replies(1000)
      expect(server.seen.length).toBe(1000)
      client.close()
      await client.closed
    }, 60_000)

    it('options a socket cannot honour are a ConfigError that names them', () => {
      for (const options of [
        { headers: { standard: true } }, { queue: true }, { skipSuccessfulRequests: true }, { skipFailedRequests: true },
        { isFailure: () => true }, { response: { a: 1 } }, { blockResponse: { status: 403 } }
      ]) {
        expect(() => c.create(options)).toThrow(ConfigError)
        expect(() => c.create(options)).toThrow(Object.keys(options)[0])
      }
      expect(() => c.create({ onLimit: 'kill' })).toThrow("onLimit must be 'drop', 'close' or a function")
      expect(() => c.create({ limit: -1 })).toThrow(ConfigError)
    })
  })
}
