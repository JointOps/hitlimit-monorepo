// clusterStore in real worker processes: the test talks HTTP to two workers, which make
// every store call over IPC to the primary. Runs the shared store suites and the
// definition of done. The test framework is passed in so the Node (vitest) and Bun
// (bun:test) packages run this exact file.
import { spawn, type ChildProcess } from 'node:child_process'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { clusterPrimary, clusterStore } from '../../src/stores/cluster.js'
import { describeStore } from './store.suite.js'
import { describeAlgorithms } from './algorithms.suite.js'
import { describeTokenBucket } from './bucket.suite.js'
import { describeSliding, describeBanExpiry } from './sliding.suite.js'
import { describeCostAndPeek, type TestApi } from './cost-peek.suite.js'
import { describeDone } from './done.suite.js'

export interface ClusterApp {
  child: ChildProcess
  output: () => string
  /** Waits for a line of output that matches. */
  line(pattern: RegExp): Promise<string>
}

export function startApp(command: string, args: string[], env: Record<string, string>): ClusterApp {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  child.stdout!.on('data', chunk => { output += chunk })
  child.stderr!.on('data', chunk => { output += chunk })
  return {
    child,
    output: () => output,
    async line(pattern) {
      for (let i = 0; i < 2000; i++) {
        const found = output.split('\n').slice(0, -1).find(l => pattern.test(l))
        if (found !== undefined) return found
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      throw new Error(`no line matching ${pattern} in:\n${output}`)
    }
  }
}

const METHODS = ['hit', 'peek', 'hitBucket', 'hitSliding', 'reset', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation', 'hitWithBan'] as const
const unique = () => `cl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}:`

/** A store whose calls a worker makes. JSON keeps every value the contract uses. */
function remote(port: number, prefix: string, primary = 0): HitLimitStore {
  const store: any = { supportsCost: true, shutdown() {} }
  for (const method of [...METHODS, 'bucketExpiresAt']) {
    store[method] = async (key: string, ...args: unknown[]) => {
      while (args.length > 0 && args[args.length - 1] === undefined) args.pop()
      const res = await fetch(`http://127.0.0.1:${method === 'bucketExpiresAt' ? primary : port}/`, { method: 'POST', body: JSON.stringify({ method, args: [prefix + key, ...args] }) })
      const { value, error } = await res.json() as any
      if (error) throw error.name === 'StoreError' ? new StoreError(error.message) : new Error(error.message)
      return value
    }
  }
  return store
}

export function describeClusterStore(t: TestApi, name: string, start: (env: Record<string, string>) => ClusterApp): void {
  const { describe, it, expect, beforeAll, afterAll } = t

  describe(name, () => {
    let app: ClusterApp
    let ports: number[]
    let primary = 0
    beforeAll(async () => {
      app = start({ MODE: 'rpc' })
      ports = JSON.parse(await app.line(/^\[/))
      primary = Number((await app.line(/^primary /)).split(' ')[1])
    }, 20_000)
    afterAll(() => { app.child.stdin!.end() })

    const create = () => remote(ports[0], unique(), primary)
    // Both workers' stores on one prefix
    let shared = ''

    describeStore(t, { name, create })
    describeAlgorithms(t, { name, create })
    describeSliding(t, { name, create, tolerance: 100 })
    describeBanExpiry(t, { name, create, tolerance: 100 })
    describeCostAndPeek(t, { name, create })
    describeTokenBucket(t, {
      name, create,
      // Read in the primary, from the memory store that keeps the bucket
      bucketExpiresAt: (store, key) => (store as any).bucketExpiresAt(key)
    })
    describeDone(t, {
      name,
      algorithms: ['hit', 'hitSliding', 'hitBucket'],
      available: () => true,
      create: () => { shared = unique(); return remote(ports[0], shared) },
      createPeer: () => remote(ports[1], shared),
      outage: {
        stop: async () => { app.child.stdin!.write('stop\n'); await app.line(/^done stop/) },
        start: async () => { app.child.stdin!.write('start\n'); await app.line(/^done start/) }
      }
    })

    it('the primary\'s own clusterStore() counts with the workers', async () => {
      const prefix = unique()
      expect((await remote(ports[0], prefix).hit('k', 60_000, 10)).count).toBe(1)
      expect((await remote(primary, prefix).hit('k', 60_000, 10)).count).toBe(2)
      expect((await remote(ports[1], prefix).hit('k', 60_000, 10)).count).toBe(3)
    })

    it('many clients at once on a port the workers share: each key gets its own count', async () => {
      const busy = start({ MODE: 'shared' })
      try {
        const [port] = JSON.parse(await busy.line(/^\[/))
        const store = remote(port, unique())
        const counts = new Map<number, number[]>()
        await Promise.all(Array.from({ length: 1000 }, async (_, i) => {
          const key = i % 2 === 0 ? 0 : i
          const { count } = await store.hit(`k${key}`, 60_000, 10)
          counts.set(key, [...(counts.get(key) ?? []), count])
        }))
        expect(counts.get(0)!.sort((a, b) => a - b)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1))
        counts.delete(0)
        expect([...counts.values()].filter(c => c.length !== 1 || c[0] !== 1)).toEqual([])
      } finally { busy.child.stdin!.end() }
    }, 30_000)

    it('without clusterPrimary() a call fails with a StoreError that says so, within the timeout', async () => {
      const lonely = start({ MODE: 'rpc', NO_PRIMARY: '1', TIMEOUT: '300' })
      try {
        const [port] = JSON.parse(await lonely.line(/^\[/))
        const started = Date.now()
        const error = await (remote(port, '').hit('k', 1000, 1) as Promise<unknown>).catch(err => err)
        expect(error).toBeInstanceOf(StoreError)
        expect(error.message).toContain('clusterPrimary()')
        expect(error.message).toContain('300 ms')
        expect(Date.now() - started).toBeLessThan(2000)
      } finally { lonely.child.stdin!.end() }
    }, 20_000)

    it('leaves nothing open: worker and primary end by themselves', async () => {
      const done = start({ MODE: 'exit', WORKERS: '1' })
      const code = await new Promise(resolve => done.child.once('exit', resolve))
      expect(done.output()).toContain('count 1')
      expect(done.output()).toContain('worker exit 0')
      expect(code).toBe(0)
    }, 20_000)

    it('wrong options and wrong places fail with a ConfigError', () => {
      expect(() => clusterStore({ timeout: 0 })).toThrow(ConfigError)
      expect(() => clusterStore({ keyPrefix: 5 as any })).toThrow('keyPrefix')
      expect(() => clusterPrimary({ pm2: {} as any })).toThrow('pm2')
      const one = clusterPrimary()
      expect(() => clusterPrimary()).toThrow('already')
      one.stop()
      clusterPrimary().stop()
    })

    it('in a process that is neither worker nor primary, calls count here only after clusterPrimary()', async () => {
      const handle = clusterPrimary()
      const store = clusterStore()
      const first = await store.hit('own', 60_000, 5)
      const second = await store.hit('own', 60_000, 5)
      expect([first.count, second.count]).toEqual([1, 2])
      handle.stop()
    })
  })
}
