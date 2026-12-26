import cluster from 'node:cluster'
import type { HitLimitStore, HitWithBanResult, BucketResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { memoryStore } from './memory.js'

// Several processes of one app on one machine, counting together without a database. One
// process keeps the counts in a memory store: the cluster's primary, or under PM2 (whose
// primary is PM2 itself) a separate small process. The workers send it every store call
// over Node's IPC channel and wait for the answer. It works through the calls one at a
// time, so counts are exact.
//
// Messages are { type, data } because that is the shape PM2 passes on.

const CALL = 'hitlimit:call'
const REPLY = 'hitlimit:reply'

const METHODS = ['hit', 'peek', 'hitBucket', 'hitSliding', 'reset', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation', 'hitWithBan'] as const
type Method = typeof METHODS[number]

interface CallData { id: string, method: Method, args: unknown[] }
interface ReplyData { id: string, value?: unknown, error?: string }

export interface ClusterStoreOptions {
  /**
   * How long a call waits for the primary's answer, in ms. After that it fails with a
   * `StoreError`, so `onStoreError` and `fallback` apply. Default: 1000
   */
  timeout?: number
  /** Put in front of every key. Limiters that must not share counts for the same key need different ones. Default: '' */
  keyPrefix?: string
}

/** The part of the `pm2` package that is used. */
export interface Pm2 {
  connect(callback: (err: Error | null) => void): void
  launchBus(callback: (err: Error | null, bus: any) => void): void
  sendDataToProcessId(id: number, packet: object, callback: (err: Error | null, result: unknown) => void): void
  disconnect(): void
}

export interface ClusterPrimaryOptions {
  /** Under PM2: the `pm2` module (`import pm2 from 'pm2'`), in one separate process that does only this. */
  pm2?: Pm2
  /** Most keys kept at once, as in `memoryStore`. Default: 100,000 */
  maxKeys?: number
}

export interface ClusterPrimary {
  /** Resolves when calls are answered: at once, or under PM2 when it is connected. */
  ready: Promise<void>
  /** Stops answering and forgets every count. */
  stop(): void
}

/** This process's store, while it is the one that keeps the counts. On globalThis: the package may be loaded twice. */
const HERE = Symbol.for('hitlimit.clusterPrimary')
const here = globalThis as { [HERE]?: HitLimitStore }

/**
 * Keeps the counts for every `clusterStore()` of the app. Call it once, in the primary
 * process, before or after forking:
 *
 *     if (cluster.isPrimary) {
 *       clusterPrimary()
 *       for (const _ of os.cpus()) cluster.fork()
 *     } else {
 *       app.use(hitlimit({ store: clusterStore() }))
 *     }
 *
 * Under PM2, start one more process (not in cluster mode) that calls `clusterPrimary({ pm2 })`.
 * The counts are in this process's memory: they are lost when it restarts.
 */
export function clusterPrimary(options: ClusterPrimaryOptions = {}): ClusterPrimary {
  const { pm2, maxKeys } = options
  if (pm2 !== undefined && (typeof pm2?.launchBus !== 'function' || typeof pm2.sendDataToProcessId !== 'function')) {
    throw new ConfigError("clusterPrimary: pm2 must be the module of the pm2 package: import pm2 from 'pm2'")
  }
  if (pm2 === undefined && cluster.isWorker) {
    throw new ConfigError('clusterPrimary() was called in a cluster worker. Call it in the primary process (cluster.isPrimary). Under PM2, call clusterPrimary({ pm2 }) in a separate process.')
  }
  if (here[HERE] !== undefined) throw new ConfigError('clusterPrimary() was already called in this process')

  const own = memoryStore({ maxKeys })
  here[HERE] = own
  // Under PM2 each app (by its PM2 name) has its own counts
  const apps = new Map<string, HitLimitStore>()
  const storeFor = (app: string | undefined): HitLimitStore => {
    if (app === undefined) return own
    let store = apps.get(app)
    if (store === undefined) apps.set(app, store = memoryStore({ maxKeys }))
    return store
  }

  const answer = (data: CallData, app: string | undefined): ReplyData => {
    try {
      if (!METHODS.includes(data.method)) throw new Error(`unknown call '${String(data.method)}': do all processes run the same version of hitlimit?`)
      const value = (storeFor(app)[data.method] as (...args: unknown[]) => unknown)(...data.args)
      // Copied: the memory store uses its result object again for the next call, and a message
      // that waits in the IPC channel is only turned into text when its turn comes
      return { id: data.id, value: typeof value === 'object' && value !== null ? { ...value } : value }
    } catch (err) {
      return { id: data.id, error: (err as Error).message }
    }
  }

  let stopListening: () => void
  let ready: Promise<void> = Promise.resolve()
  if (pm2 === undefined) {
    const onMessage = (worker: { send(message: object, callback?: (err: Error | null) => void): unknown }, message: any) => {
      if (message?.type !== CALL) return
      // A worker that is gone needs no answer
      try { worker.send({ type: REPLY, data: answer(message.data, undefined) }, () => {}) } catch { /* disconnected */ }
    }
    cluster.on('message', onMessage)
    stopListening = () => { cluster.removeListener('message', onMessage) }
  } else {
    let stopped = false
    stopListening = () => { stopped = true; pm2.disconnect() }
    ready = new Promise((resolve, reject) => {
      pm2.connect(err => {
        if (err) return reject(new StoreError(`clusterPrimary: could not connect to PM2: ${err.message}`, err))
        pm2.launchBus((err, bus) => {
          if (err) return reject(new StoreError(`clusterPrimary: could not listen to PM2: ${err.message}`, err))
          bus.on(CALL, (packet: { data: CallData, process: { pm_id: number, name: string } }) => {
            if (stopped) return
            pm2.sendDataToProcessId(packet.process.pm_id, { type: REPLY, topic: 'hitlimit', data: answer(packet.data, packet.process.name) }, () => {})
          })
          resolve()
        })
      })
    })
  }

  return {
    ready,
    stop() {
      if (here[HERE] !== own) return
      delete here[HERE]
      stopListening()
      void own.shutdown?.()
      for (const store of apps.values()) void store.shutdown?.()
    }
  }
}

interface Pending { resolve(value: any): void, reject(err: Error): void, timer: ReturnType<typeof setTimeout> }

// One set of waiting calls per process, for all of its stores. The listener is there only
// while a call waits, so the IPC channel keeps no process alive.
const pending = new Map<string, Pending>()
let calls = 0
let answered = false

function onReply(message: any): void {
  if (message?.type !== REPLY) return
  const { id, value, error } = message.data as ReplyData
  const call = pending.get(id)
  if (call === undefined) return // too late
  answered = true
  settle(id, call)
  if (error !== undefined) call.reject(new StoreError(`clusterStore: ${error}`))
  else call.resolve(value)
}

function settle(id: string, call: Pending): void {
  clearTimeout(call.timer)
  pending.delete(id)
  if (pending.size === 0) process.removeListener('message', onReply)
}

class ClusterStore implements HitLimitStore {
  readonly supportsCost = true

  constructor(private readonly timeout: number, private readonly prefix: string) {}

  private call<T>(method: Method, key: string, ...args: unknown[]): Promise<T> {
    // An argument left out would arrive as null
    while (args.length > 0 && args[args.length - 1] === undefined) args.pop()
    const own = here[HERE]
    if (own !== undefined) {
      // This is the process that keeps the counts. Copied: the memory store reuses its result
      return new Promise(resolve => {
        const value = (own[method] as (...args: unknown[]) => any)(this.prefix + key, ...args)
        resolve(value !== null && typeof value === 'object' ? { ...value } : value)
      })
    }
    return new Promise<T>((resolve, reject) => {
      if (typeof process.send !== 'function' || process.connected === false) {
        reject(new StoreError('clusterStore: this process is not a cluster worker, and clusterPrimary() was not called in it'))
        return
      }
      const id = `${process.pid}:${++calls}`
      const fail = (message: string, cause?: Error) => {
        const call = pending.get(id)
        if (call === undefined) return
        settle(id, call)
        reject(new StoreError(`clusterStore: ${message}`, cause))
      }
      const timer = setTimeout(() => {
        fail(answered
          ? `the process that called clusterPrimary() did not answer within ${this.timeout} ms`
          : `no answer within ${this.timeout} ms: clusterPrimary() was not called in the primary process (under PM2: no process that calls clusterPrimary({ pm2 }) is running)`)
      }, this.timeout)
      if (pending.size === 0) process.on('message', onReply)
      pending.set(id, { resolve, reject, timer })
      try {
        process.send({ type: CALL, data: { id, method, args: [this.prefix + key, ...args] } satisfies CallData }, undefined, undefined, err => {
          if (err) fail(`could not reach the primary process: ${err.message}`, err)
        })
      } catch (err) {
        fail(`could not reach the primary process: ${(err as Error).message}`, err as Error)
      }
    })
  }

  hit(key: string, windowMs: number, limit: number, cost?: number): Promise<StoreResult> {
    return this.call('hit', key, windowMs, limit, cost)
  }

  peek(key: string): Promise<StoreResult | null> {
    return this.call('peek', key)
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    return this.call('hitBucket', key, capacity, refillPerMs, cost)
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    return this.call('hitSliding', key, windowMs, limit, cost, window)
  }

  isBanned(key: string): Promise<boolean> {
    return this.call('isBanned', key)
  }

  banExpiresAt(key: string): Promise<number | null> {
    return this.call('banExpiresAt', key)
  }

  async ban(key: string, durationMs: number): Promise<void> {
    await this.call('ban', key, durationMs)
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.call('recordViolation', key, windowMs)
  }

  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    return this.call('hitWithBan', key, windowMs, limit, banThreshold, banDurationMs)
  }

  async reset(key: string): Promise<void> {
    await this.call('reset', key)
  }

  shutdown(): void {
    // Nothing is open while no call is waiting
  }
}

/**
 * Counts together with the app's other processes on this machine (Node's `cluster`, or PM2
 * in cluster mode). One process has to call {@link clusterPrimary}. The counts are in that
 * process's memory; processes on other machines are not included.
 */
export function clusterStore(options: ClusterStoreOptions = {}): HitLimitStore {
  const { timeout = 1000, keyPrefix = '' } = options
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new ConfigError('clusterStore: timeout must be a number of ms above 0')
  }
  if (typeof keyPrefix !== 'string') throw new ConfigError('clusterStore: keyPrefix must be a string')
  return new ClusterStore(timeout, keyPrefix)
}
