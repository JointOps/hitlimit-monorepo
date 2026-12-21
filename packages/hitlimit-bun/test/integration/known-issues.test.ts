import { describe, it, expect, afterEach } from 'bun:test'
import { hitlimit, createHitLimit } from '../../src/index'
import { memoryStore } from '../../src/stores/memory'

const serverFor = (address: string): any => ({ requestIP: () => ({ address }) })
const tick = () => new Promise(r => setTimeout(r, 5))

// One limiter shared by two servers, on the full path (ban configured) with an
// async skip: each request must be keyed by the server it arrived on.
describe('shared limiter across servers (full path)', () => {
  const recordingStore = () => {
    const inner = memoryStore()
    const keys: string[] = []
    const store: any = {
      hit: (k: string, w: number, l: number) => { keys.push(k); return inner.hit(k, w, l) },
      reset: (k: string) => inner.reset(k),
      isBanned: (k: string) => inner.isBanned!(k),
      recordViolation: (k: string, d: number) => inner.recordViolation!(k, d),
      ban: (k: string, d: number) => inner.ban!(k, d),
      shutdown: () => inner.shutdown?.()
    }
    return { store, keys }
  }

  it('hitlimit(): default key uses the right server', async () => {
    const { store, keys } = recordingStore()
    const fetch = hitlimit(
      { store, ban: { threshold: 100, duration: '1m' }, skip: async () => { await tick(); return false } },
      () => new Response('ok')
    )
    const a = fetch(new Request('http://localhost/a'), serverFor('10.0.0.1'))
    const b = fetch(new Request('http://localhost/b'), serverFor('10.0.0.2'))
    await Promise.all([a, b])
    expect(keys.some(k => k.includes('10.0.0.1'))).toBe(true)
    expect(keys.some(k => k.includes('10.0.0.2'))).toBe(true)
    store.shutdown()
  })

  it('createHitLimit().check: default key uses the right server', async () => {
    const { store, keys } = recordingStore()
    const limiter = createHitLimit({ store, ban: { threshold: 100, duration: '1m' }, skip: async () => { await tick(); return false } })
    await Promise.all([
      limiter.check(new Request('http://localhost/a'), serverFor('10.0.0.1')),
      limiter.check(new Request('http://localhost/b'), serverFor('10.0.0.2'))
    ])
    expect(keys.some(k => k.includes('10.0.0.1'))).toBe(true)
    expect(keys.some(k => k.includes('10.0.0.2'))).toBe(true)
    store.shutdown()
  })
})

describe('memoryStore: runtime that refuses timers at creation', () => {
  const real = globalThis.setInterval
  afterEach(() => { globalThis.setInterval = real })

  it('is created without a timer and starts the sweep on the first hit', () => {
    let allowed = false
    let calls = 0
    globalThis.setInterval = ((...args: any[]) => {
      calls++
      if (!allowed) throw new Error('Disallowed operation called within global scope')
      return (real as any)(...args)
    }) as any

    const store = memoryStore()
    expect(calls).toBe(1)
    allowed = true
    expect((store.hit('a', 60_000, 10) as any).count).toBe(1)
    expect(calls).toBe(2)
    expect((store.hit('a', 60_000, 10) as any).count).toBe(2)
    expect(calls).toBe(2)
    store.shutdown?.()
  })
})
