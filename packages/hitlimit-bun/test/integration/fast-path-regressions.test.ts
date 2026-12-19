import { describe, it, expect } from 'bun:test'
import { hitlimit } from '../../src/index'

const server = { requestIP: () => ({ address: '1.1.1.1' }) }
const req = () => new Request('http://localhost/')

describe('Bun.serve fast paths', () => {
  it('uses a custom response formatter for the 429 body (sync path)', async () => {
    const h = hitlimit(
      { limit: 1, response: info => ({ custom: true, left: info.remaining }) },
      () => new Response('ok')
    )
    await h(req(), server)
    const res = await h(req(), server)
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ custom: true, left: 0 })
  })

  it('uses a custom response formatter for the 429 body (async path)', async () => {
    const h = hitlimit(
      { limit: 1, key: () => 'k', response: info => ({ custom: true, left: info.remaining }) },
      () => new Response('ok')
    )
    await h(req(), server)
    const res = await h(req(), server)
    expect(await res.json()).toEqual({ custom: true, left: 0 })
  })

  it('returns the same 429 body and reset header on the fast and full paths', async () => {
    const fast = hitlimit({ limit: 1 }, () => new Response('ok'))
    // tiers force the full (checkLimit) path; skip alone now stays on the simple path
    const full = hitlimit({ tier: () => 'free', tiers: { free: { limit: 1 } } }, () => new Response('ok'))
    await fast(req(), server)
    await full(req(), server)
    const a = await fast(req(), server)
    const b = await full(req(), server)

    expect(await a.json()).toEqual(await b.json())
    const nowSec = Date.now() / 1000
    for (const res of [a, b]) {
      const reset = Number(res.headers.get('RateLimit-Reset'))
      expect(reset).toBeGreaterThan(nowSec)
      expect(reset).toBe(Number(res.headers.get('X-RateLimit-Reset')))
    }
  })

  for (const [name, options] of [
    ['simple path, custom key', { limit: 10, key: () => 'k' }],
    ['simple path, skip', { limit: 10, skip: () => false }],
    ['full path', { tier: () => 'free', tiers: { free: { limit: 10 } } }]
  ] as const) {
    it(`calls a throwing handler once and propagates its error (${name})`, async () => {
      let calls = 0
      let storeErrors = 0
      const h = hitlimit(
        { ...options, onStoreError: () => { storeErrors++; return 'allow' } },
        async () => { calls++; throw new Error('boom') }
      )
      await expect(Promise.resolve(h(req(), server))).rejects.toThrow('boom')
      expect(calls).toBe(1)
      expect(storeErrors).toBe(0)
    })
  }

  it('keeps each response\'s own headers when async handlers overlap (sync path)', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const h = hitlimit({ limit: 10 }, async () => { await gate; return new Response('ok') })

    const first = h(req(), server)
    const second = h(req(), server)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a.headers.get('RateLimit-Remaining')).toBe('9')
    expect(b.headers.get('RateLimit-Remaining')).toBe('8')
  })
})
