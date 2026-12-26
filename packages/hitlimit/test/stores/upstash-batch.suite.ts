// upstashStore sends calls made in the same turn as one HTTP request. Runs against a small
// REST server in this process that records what it is sent. The test framework is passed in
// so the Node (vitest) and Bun (bun:test) packages run this exact file.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { upstashStore } from '../../src/stores/upstash.js'

export interface UpstashBatchTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
  beforeAll: (fn: () => Promise<void> | void) => void
  afterAll: (fn: () => Promise<void> | void) => void
  beforeEach: (fn: () => void) => void
}

type Command = Array<string | number>
type Reply = { result?: unknown; error?: string }

export function describeUpstashBatch({ describe, it, expect, beforeAll, afterAll, beforeEach }: UpstashBatchTestApi): void {
  describe('upstashStore: calls made together', () => {
    let server: Server
    let url: string
    let requests: Array<{ path: string; commands: Command[] }>
    let answer: (command: Command) => Reply
    let whole: ((commands: Command[]) => { status: number; body: string } | null) | null

    beforeAll(async () => {
      server = createServer((req, res) => {
        let text = ''
        req.on('data', chunk => { text += chunk })
        req.on('end', () => {
          const body = JSON.parse(text)
          const batch = req.url === '/pipeline'
          const commands: Command[] = batch ? body : [body]
          requests.push({ path: req.url!, commands })
          const instead = whole?.(commands)
          res.setHeader('Content-Type', 'application/json')
          if (instead) {
            res.statusCode = instead.status
            res.end(instead.body)
            return
          }
          const replies = commands.map(answer)
          if (!batch && replies[0].error) res.statusCode = 400
          res.end(JSON.stringify(batch ? replies : replies[0]))
        })
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    afterAll(() => {
      server.closeAllConnections()
      server.close()
    })
    beforeEach(() => {
      requests = []
      whole = null
      // The count is the number in the key, so each caller can tell its answer from the others'
      answer = command => ({ result: [Number(/\d+/.exec(String(command[3]))![0]), 1000] })
    })

    const make = (timeout = 2000) => upstashStore({ url, token: 't', keyPrefix: 'p:', timeout })
    const hits = (store: ReturnType<typeof make>, n: number) =>
      Promise.all(Array.from({ length: n }, (_, i) => store.hit(`k${i}`, 60_000, 100)))

    it('one call is one plain request', async () => {
      expect((await make().hit('k7', 60_000, 100)).count).toBe(7)
      expect(requests.map(r => r.path)).toEqual(['/'])
    })

    it('share one request, in order, and each gets its own answer', async () => {
      expect((await hits(make(), 5)).map(r => r.count)).toEqual([0, 1, 2, 3, 4])
      expect(requests.length).toBe(1)
      expect(requests[0].path).toBe('/pipeline')
      expect(requests[0].commands.map(c => c[3])).toEqual(['p:{k0}:hits', 'p:{k1}:hits', 'p:{k2}:hits', 'p:{k3}:hits', 'p:{k4}:hits'])
    })

    it('are split into requests of a limited size', async () => {
      expect((await hits(make(), 100)).map(r => r.count)).toEqual(Array.from({ length: 100 }, (_, i) => i))
      expect(requests.length).toBeGreaterThan(1)
      expect(requests.length).toBeLessThan(10)
      expect(requests.reduce((n, r) => n + r.commands.length, 0)).toBe(100)
    })

    it('a call made later does not wait for, or join, one that was sent', async () => {
      const store = make()
      const first = store.hit('k1', 60_000, 100)
      await new Promise(resolve => setTimeout(resolve, 0))
      const second = store.hit('k2', 60_000, 100)
      expect([(await first).count, (await second).count]).toEqual([1, 2])
      expect(requests.map(r => r.path)).toEqual(['/', '/'])
    })

    it('two stores never share a request', async () => {
      await Promise.all([make().hit('k1', 60_000, 100), make().hit('k2', 60_000, 100)])
      expect(requests.map(r => r.path)).toEqual(['/', '/'])
    })

    it('one that fails does not fail the others', async () => {
      const store = make()
      const usual = answer
      answer = command => String(command[3]).includes('k1') ? { error: 'WRONGTYPE nope' } : usual(command)
      const results = await Promise.allSettled([0, 1, 2].map(i => Promise.resolve(store.hit(`k${i}`, 60_000, 100))))
      expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
      expect(String((results[1] as PromiseRejectedResult).reason)).toContain('upstashStore: WRONGTYPE nope')
    })

    it('are all counted once when the server has not cached the script', async () => {
      const usual = answer
      const counted: string[] = []
      answer = command => {
        if (command[0] === 'EVALSHA') return { error: 'NOSCRIPT No matching script' }
        counted.push(String(command[3]))
        return usual(command)
      }
      expect((await hits(make(), 3)).map(r => r.count)).toEqual([0, 1, 2])
      expect(counted.sort()).toEqual(['p:{k0}:hits', 'p:{k1}:hits', 'p:{k2}:hits'])
    })

    it('all fail with the reason when the request fails', async () => {
      const reasons = async (store: ReturnType<typeof make>) =>
        (await Promise.allSettled([0, 1].map(i => Promise.resolve(store.hit(`k${i}`, 60_000, 100))))).map(r => String((r as PromiseRejectedResult).reason))
      whole = () => ({ status: 401, body: '{"error":"Unauthorized"}' })
      for (const reason of await reasons(make())) expect(reason).toMatch(/rejected the token \(HTTP 401\)/)
      whole = () => ({ status: 400, body: '{"error":"ERR max request size exceeded"}' })
      for (const reason of await reasons(make())) expect(reason).toContain('upstashStore: ERR max request size exceeded')
      whole = () => ({ status: 200, body: '[{"result":[1,1000]}]' })
      for (const reason of await reasons(make())) expect(reason).toMatch(/answered 2 commands with/)
    })
  })
}
