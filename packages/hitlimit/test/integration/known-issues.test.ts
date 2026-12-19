import { describe, it, expect, vi, afterEach } from 'vitest'
import { hitlimit } from '../../src/index'
import { memoryStore } from '../../src/stores/memory'

const req = (): any => ({ ip: '1.1.1.1', headers: {}, socket: {} })
const res = (): any => ({
  statusCode: 200,
  setHeader: () => {},
  status(c: number) { this.statusCode = c; return this },
  json() { return this },
  send() { return this }
})

// Express 4 does not look at the promise a middleware returns, so a rejection
// has to reach next(err) or the request hangs.
describe('Express: rejected promises reach next(err)', () => {
  const boom = new Error('boom')

  it('async skip that rejects (simple path)', async () => {
    const store = memoryStore()
    const mw = hitlimit({ store, skip: () => Promise.reject(boom) })
    const next = vi.fn()
    await mw(req(), res(), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith(boom)
    store.shutdown?.()
  })

  it('async skip that rejects (full path, ban configured)', async () => {
    const store = memoryStore()
    const mw = hitlimit({ store, ban: { threshold: 3, duration: '1m' }, skip: () => Promise.reject(boom) })
    const next = vi.fn()
    await mw(req(), res(), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith(boom)
    store.shutdown?.()
  })

  it('onStoreError that rejects', async () => {
    const store: any = { isSync: true, hit: () => { throw new Error('store down') }, reset: () => {} }
    const mw = hitlimit({ store, onStoreError: () => Promise.reject(boom) as any })
    const next = vi.fn()
    await mw(req(), res(), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith(boom)
  })

  it('a normal request still calls next() once with no argument', async () => {
    const store = memoryStore()
    const mw = hitlimit({ store, skip: async () => false })
    const next = vi.fn()
    await mw(req(), res(), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith()
    store.shutdown?.()
  })
})

// Cloudflare Workers refuse timers outside a request handler.
describe('memoryStore: runtime that refuses timers at creation', () => {
  const real = globalThis.setInterval
  afterEach(() => { globalThis.setInterval = real })

  it('is created without a timer and starts the sweep on the first hit', () => {
    let allowed = false
    const spy = vi.fn((...args: Parameters<typeof setInterval>) => {
      if (!allowed) throw new Error('Disallowed operation called within global scope')
      return real(...args)
    })
    globalThis.setInterval = spy as any

    const store = memoryStore()
    expect(spy).toHaveBeenCalledTimes(1)

    allowed = true
    expect((store.hit('a', 60_000, 10) as any).count).toBe(1)
    expect(spy).toHaveBeenCalledTimes(2)
    expect((store.hit('a', 60_000, 10) as any).count).toBe(2)
    expect(spy).toHaveBeenCalledTimes(2)
    store.shutdown?.()
  })

  it('still counts when timers are never available', () => {
    globalThis.setInterval = (() => { throw new Error('no timers') }) as any
    const store = memoryStore()
    expect((store.hit('a', 60_000, 10) as any).count).toBe(1)
    expect((store.hit('a', 60_000, 10) as any).count).toBe(2)
    store.shutdown?.()
  })
})
