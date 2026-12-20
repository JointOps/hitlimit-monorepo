import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { ConfigError } from '@joint-ops/hitlimit-types'
import {
  durableObjectStore,
  HitLimitDurableObject,
  type HitLimitDurableObjectNamespace,
  type HitLimitDurableObjectState
} from '../../src/stores/cloudflare.js'
import { describeTokenBucket } from './bucket.suite.js'
import { describeCostAndPeek } from './cost-peek.suite.js'
import { describeStore } from './store.suite.js'
import { describeBanExpiry, describeSliding } from './sliding.suite.js'

const t = { describe, it, expect, beforeAll, afterAll }

// ---------------------------------------------------------------------------
// The real runtime: the store module bundled into a Worker and run by Miniflare
// (workerd, the open-source Workers runtime). The tests call the Durable Object
// namespace from Node through Miniflare's proxy, exactly as a Worker would.
// ---------------------------------------------------------------------------

let mf: Miniflare | undefined
let namespace: HitLimitDurableObjectNamespace | undefined
let otherNamespace: HitLimitDurableObjectNamespace | undefined
let probeNamespace: HitLimitDurableObjectNamespace | undefined

// Miniflare's local HTTP bridge sometimes drops a socket when many requests start at once
// ("fetch failed", cause EPIPE, ECONNRESET, or on Node 18's undici UND_ERR_SOCKET "other
// side closed"). That is the emulator's transport, not the store, so those sends are
// retried. A retry cannot hide an over-admitting store: if the dropped request had been
// applied, the resend only consumes more, so the tests see fewer admits, never more.
function retryingTransport(ns: HitLimitDurableObjectNamespace): HitLimitDurableObjectNamespace {
  const dropped = (e: any) => e instanceof TypeError && /EPIPE|ECONNRESET|UND_ERR_SOCKET|other side closed/.test(`${e?.cause?.code ?? ''} ${e?.cause?.message ?? ''}`)
  return {
    idFromName: (name: string) => ns.idFromName(name),
    get: (id: any) => {
      const stub = ns.get(id)
      return {
        fetch: async (...args: any[]) => {
          for (let attempt = 0; ; attempt++) {
            try { return await (stub.fetch as any)(...args) } catch (e) { if (attempt >= 3 || !dropped(e)) throw e }
          }
        }
      }
    }
  } as unknown as HitLimitDurableObjectNamespace
}

async function startMiniflare(): Promise<void> {
  if (mf) return
  const source = fileURLToPath(new URL('../../src/stores/cloudflare.ts', import.meta.url))
  const bundle = await build({
    stdin: {
      contents: [
        `import { HitLimitDurableObject } from ${JSON.stringify(source)}`,
        'export { HitLimitDurableObject }',
        // HitLimitDurableObject plus a way to look at its storage from the tests
        'export class Probe extends HitLimitDurableObject {',
        '  constructor(state, env) { super(state, env); this.probeState = state }',
        '  async fetch(request) {',
        '    const path = new URL(request.url).pathname',
        '    if (path === "/__state") return Response.json((await this.probeState.storage.get("hitlimit")) ?? null)',
        '    if (path !== "/__storage") return super.fetch(request)',
        '    const keys = [...(await this.probeState.storage.list()).keys()]',
        '    return Response.json({ keys, alarm: await this.probeState.storage.getAlarm() })',
        '  }',
        '}',
        // A Durable Object that is not hitlimit's, to test the wrong-binding error
        'export class Other { fetch() { return new Response("not hitlimit") } }',
        'export default { fetch() { return new Response("ok") } }'
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    write: false
  })
  mf = new Miniflare({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2024-09-23',
    durableObjects: { HITLIMIT: 'HitLimitDurableObject', OTHER: 'Other', PROBE: 'Probe' }
  })
  namespace = retryingTransport(await mf.getDurableObjectNamespace('HITLIMIT') as unknown as HitLimitDurableObjectNamespace)
  otherNamespace = await mf.getDurableObjectNamespace('OTHER') as unknown as HitLimitDurableObjectNamespace
  probeNamespace = retryingTransport(await mf.getDurableObjectNamespace('PROBE') as unknown as HitLimitDurableObjectNamespace)
}

afterAll(async () => {
  await mf?.dispose()
})

describeStore(t, {
  name: 'DurableObjectStore (Miniflare)',
  setup: startMiniflare,
  create: () => durableObjectStore(namespace!)
})

describeCostAndPeek(t, {
  name: 'DurableObjectStore (Miniflare)',
  setup: startMiniflare,
  create: () => durableObjectStore(namespace!)
})

describeSliding(t, {
  name: 'DurableObjectStore (Miniflare)',
  setup: startMiniflare,
  create: () => durableObjectStore(namespace!)
})

describeBanExpiry(t, {
  name: 'DurableObjectStore (Miniflare)',
  setup: startMiniflare,
  create: () => durableObjectStore(namespace!)
})

// The probe namespace runs the same object, and lets the tests read the stored bucket.
describeTokenBucket(t, {
  name: 'DurableObjectStore (Miniflare)',
  setup: startMiniflare,
  create: () => durableObjectStore(probeNamespace!),
  bucketExpiresAt: async (_store, key) => {
    const stub = probeNamespace!.get(probeNamespace!.idFromName(key))
    const state = await (await stub.fetch('https://hitlimit.do/__state')).json() as { bf?: number } | null
    return state?.bf ? state.bf : null
  }
})

describe('durableObjectStore: errors', () => {
  it('throws a ConfigError that says how to bind the namespace', () => {
    expect(() => durableObjectStore(undefined as any)).toThrow(ConfigError)
    expect(() => durableObjectStore(undefined as any)).toThrow(/durableObjectStore\(env\.HITLIMIT\)/)
    expect(() => durableObjectStore({} as any)).toThrow(/HitLimitDurableObject/)
  })

  it('says so when the namespace is bound to another class', async () => {
    // No quiet skip here: Miniflare is a dev dependency, so a failure to start it is a failure.
    await startMiniflare()
    const store = durableObjectStore(otherNamespace!)
    await expect(store.hit('k', 60_000, 10)).rejects.toThrow(/not bound to HitLimitDurableObject/)
  }, 15_000)
})

describe('HitLimitDurableObject in workerd: storage and alarm', () => {
  const storageOf = async (key: string) => {
    const stub = probeNamespace!.get(probeNamespace!.idFromName(key))
    return await (await stub.fetch('https://hitlimit.do/__storage')).json() as { keys: string[]; alarm: number | null }
  }

  it('stores the counter with a cleanup alarm, and the alarm deletes it after expiry', async () => {
    await startMiniflare()
    const store = durableObjectStore(probeNamespace!)
    const key = `alarm-${Date.now()}`
    const hit = await store.hit(key, 300, 10)
    const before = await storageOf(key)
    expect(before.keys.length).toBe(1)
    expect(before.alarm).toBe(hit.resetAt)
    const deadline = Date.now() + 5000
    let after = before
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200))
      after = await storageOf(key)
      if (after.keys.length === 0) break
    }
    expect(after).toEqual({ keys: [], alarm: null })
    expect(await store.peek!(key)).toBeNull()
  }, 15_000)

  it('stores nothing for reads of an unknown key', async () => {
    await startMiniflare()
    const store = durableObjectStore(probeNamespace!)
    const key = `read-${Date.now()}`
    expect(await store.peek!(key)).toBeNull()
    expect((await store.hit(key, 60_000, 10, 0)).count).toBe(0)
    expect(await storageOf(key)).toEqual({ keys: [], alarm: null })
  }, 15_000)
})

// ---------------------------------------------------------------------------
// The object's storage and alarm handling, against an in-memory fake of
// DurableObjectState. A new HitLimitDurableObject on the same storage stands in for
// the runtime evicting the object and starting it again.
// ---------------------------------------------------------------------------

class FakeStorage {
  data = new Map<string, unknown>()
  alarm: number | null = null
  /** storage writes (each one is billed): put, delete, setAlarm, deleteAlarm */
  writes = 0
  async get<T>(key: string) { return structuredClone(this.data.get(key)) as T | undefined }
  async put<T>(key: string, value: T) { this.writes++; this.data.set(key, structuredClone(value)) }
  async delete(key: string) { this.writes++; return this.data.delete(key) }
  async getAlarm() { return this.alarm }
  async setAlarm(time: number | Date) { this.writes++; this.alarm = typeof time === 'number' ? time : time.getTime() }
  async deleteAlarm() { this.writes++; this.alarm = null }
}

function fakeState(storage = new FakeStorage()): HitLimitDurableObjectState & { storage: FakeStorage } {
  return { storage, blockConcurrencyWhile: fn => fn() }
}

// The runtime clears an alarm when it fires, then calls alarm()
async function fireAlarm(object: HitLimitDurableObject, state: { storage: FakeStorage }): Promise<void> {
  state.storage.alarm = null
  await object.alarm()
}

async function send(object: HitLimitDurableObject, message: unknown): Promise<any> {
  const response = await object.fetch(new Request('https://hitlimit.do/', { method: 'POST', body: JSON.stringify(message) }))
  return response.json()
}

describe('HitLimitDurableObject: storage and alarms', () => {
  it('keeps the count when the object is evicted and started again', async () => {
    const state = fakeState()
    const first = new HitLimitDurableObject(state)
    await send(first, { op: 'hit', w: 60_000, cost: 1 })
    await send(first, { op: 'hit', w: 60_000, cost: 4 })
    await send(first, { op: 'ban', d: 60_000 })
    const second = new HitLimitDurableObject(state)
    expect((await send(second, { op: 'hit', w: 60_000, cost: 1 })).count).toBe(6)
    expect(await send(second, { op: 'isBanned' })).toBe(true)
  })

  it('sets one alarm and deletes everything when it fires after expiry', async () => {
    const state = fakeState()
    const object = new HitLimitDurableObject(state)
    const r = await send(object, { op: 'hit', w: 100, cost: 1 })
    expect(state.storage.alarm).toBe(r.resetAt)
    await send(object, { op: 'hit', w: 100, cost: 1 })
    expect(state.storage.alarm).toBe(r.resetAt)
    await new Promise(resolve => setTimeout(resolve, 150))
    await fireAlarm(object, state)
    expect(state.storage.data.size).toBe(0)
    expect(state.storage.alarm).toBeNull()
  })

  it('reschedules the alarm when the key is still live', async () => {
    const state = fakeState()
    const object = new HitLimitDurableObject(state)
    await send(object, { op: 'hit', w: 60_000, cost: 1 })
    await send(object, { op: 'ban', d: 120_000 })
    await fireAlarm(object, state)
    expect(state.storage.data.size).toBe(1)
    expect(state.storage.alarm).toBeGreaterThan(Date.now() + 100_000)
  })

  it('reset deletes the stored state and the alarm', async () => {
    const state = fakeState()
    const object = new HitLimitDurableObject(state)
    await send(object, { op: 'hitWithBan', w: 60_000, l: 1, t: 1, d: 60_000 })
    await send(object, { op: 'hitWithBan', w: 60_000, l: 1, t: 1, d: 60_000 })
    expect(state.storage.data.size).toBe(1)
    await send(object, { op: 'reset' })
    expect(state.storage.data.size).toBe(0)
    expect(state.storage.alarm).toBeNull()
  })

  it('reads and refunds do not store anything for an unknown key', async () => {
    const state = fakeState()
    const object = new HitLimitDurableObject(state)
    expect(await send(object, { op: 'peek' })).toBeNull()
    expect((await send(object, { op: 'hit', w: 60_000, cost: 0 })).count).toBe(0)
    expect((await send(object, { op: 'hit', w: 60_000, cost: -2 })).count).toBe(0)
    expect(state.storage.data.size).toBe(0)
    expect(state.storage.alarm).toBeNull()
  })

  it('keeps a token bucket across eviction, with an alarm at the time it is full again', async () => {
    const state = fakeState()
    const first = new HitLimitDurableObject(state)
    expect(await send(first, { op: 'bucket', cap: 10, rate: 0.001, cost: 0 })).toEqual({ allowed: true, tokens: 10, retryAfterMs: 0 })
    expect(state.storage.data.size).toBe(0)
    const r = await send(first, { op: 'bucket', cap: 10, rate: 0.001, cost: 4 })
    expect(r.allowed).toBe(true)
    expect(state.storage.data.size).toBe(1)
    const alarm = state.storage.alarm!
    expect(alarm).toBeGreaterThanOrEqual(Date.now() + 3900)
    expect(alarm).toBeLessThanOrEqual(Date.now() + 4000)
    const second = new HitLimitDurableObject(state)
    const read = await send(second, { op: 'bucket', cap: 10, rate: 0.001, cost: 0 })
    expect(read.tokens).toBeLessThan(6.1)
    // Refunded to full: the bucket is dropped, and with nothing else live so is the state.
    await send(second, { op: 'bucket', cap: 10, rate: 0.001, cost: -10 })
    expect(state.storage.data.size).toBe(0)
    expect(state.storage.alarm).toBeNull()
  })

  it('deletes a bucket once the alarm fires after it is full again', async () => {
    const state = fakeState()
    const object = new HitLimitDurableObject(state)
    await send(object, { op: 'bucket', cap: 2, rate: 1 / 20, cost: 2 })
    expect(state.storage.alarm).not.toBeNull()
    await new Promise(resolve => setTimeout(resolve, 60))
    await fireAlarm(object, state)
    expect(state.storage.data.size).toBe(0)
    expect(state.storage.alarm).toBeNull()
  })

  it('read-only operations write nothing to storage', async () => {
    const state = fakeState()
    const first = new HitLimitDurableObject(state)
    await send(first, { op: 'hit', w: 60_000, cost: 3 })
    await send(first, { op: 'hit', w: 50, cost: 1 })
    await send(first, { op: 'violation', w: 60_000 })
    await send(first, { op: 'ban', d: 60_000 })
    await send(first, { op: 'bucket', cap: 10, rate: 0.001, cost: 9 })
    await send(first, { op: 'sliding', w: 60_000, l: 5, cost: 5 })
    const writes = state.storage.writes
    expect(writes).toBeGreaterThan(0)
    const reads = async (object: HitLimitDurableObject) => {
      expect((await send(object, { op: 'peek' })).count).toBe(4)
      expect(await send(object, { op: 'isBanned' })).toBe(true)
      expect(await send(object, { op: 'banExpiresAt' })).toBeGreaterThan(Date.now())
      expect((await send(object, { op: 'hit', w: 60_000, cost: 0 })).count).toBe(4)
      expect((await send(object, { op: 'bucket', cap: 10, rate: 0.001, cost: 0 })).allowed).toBe(true)
      // denied: nothing is taken
      expect((await send(object, { op: 'bucket', cap: 10, rate: 0.001, cost: 5 })).allowed).toBe(false)
      expect(await send(object, { op: 'sliding', w: 60_000, l: 5, cost: 0 })).toMatchObject({ current: 5 })
      expect(await send(object, { op: 'sliding', w: 60_000, l: 5, cost: 1 })).toMatchObject({ allowed: false, current: 5 })
      // while banned, hitWithBan counts nothing
      expect((await send(object, { op: 'hitWithBan', w: 60_000, l: 1, t: 1, d: 60_000 })).banned).toBe(true)
    }
    await reads(first)
    expect(state.storage.writes).toBe(writes)
    // the same after the object is evicted and started again
    await reads(new HitLimitDurableObject(state))
    expect(state.storage.writes).toBe(writes)
    // and a write still happens when something changes
    await send(first, { op: 'hit', w: 60_000, cost: 1 })
    expect(state.storage.writes).toBe(writes + 1)
  })

  it('reads after part of the state expired write nothing; the alarm still cleans up', async () => {
    const state = fakeState()
    const object = new HitLimitDurableObject(state)
    await send(object, { op: 'hit', w: 50, cost: 2 })
    await send(object, { op: 'ban', d: 150 })
    const writes = state.storage.writes
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(await send(object, { op: 'peek' })).toBeNull()
    expect(await send(object, { op: 'isBanned' })).toBe(true)
    expect(state.storage.writes).toBe(writes)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await send(object, { op: 'isBanned' })).toBe(false)
    expect(state.storage.writes).toBe(writes)
    await fireAlarm(object, state)
    expect(state.storage.data.size).toBe(0)
    expect(state.storage.alarm).toBeNull()
  })

  it('answers 400 to a body it does not understand', async () => {
    const object = new HitLimitDurableObject(fakeState())
    const bad = await object.fetch(new Request('https://hitlimit.do/', { method: 'POST', body: 'nope' }))
    expect(bad.status).toBe(400)
    const unknown = await object.fetch(new Request('https://hitlimit.do/', { method: 'POST', body: '{"op":"nope"}' }))
    expect(unknown.status).toBe(400)
  })
})
