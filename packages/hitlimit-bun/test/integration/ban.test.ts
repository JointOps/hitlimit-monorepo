import { describe, it, expect, afterEach, setSystemTime } from 'bun:test'
import { hitlimit } from '../../src/index'
import { memoryStore } from '../../src/stores/memory'
import { sqliteStore } from '../../src/stores/sqlite'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

const server = { requestIP: () => ({ address: '127.0.0.1' }) } as any
const stores: Array<[string, () => HitLimitStore]> = [
  ['memory', () => memoryStore()],
  ['sqlite', () => sqliteStore()]
]

for (const [name, makeStore] of stores) {
  describe(`ban on the ${name} store`, () => {
    let store: HitLimitStore | undefined

    afterEach(() => {
      setSystemTime()
      store?.shutdown?.()
      store = undefined
    })

    function limiter(s: HitLimitStore) {
      const fetch = hitlimit(
        { store: s, limit: 1, window: '1m', key: () => 'client', ban: { threshold: 1, duration: '10m' } },
        () => new Response('OK')
      )
      return () => Promise.resolve(fetch(new Request('http://localhost/'), server))
    }

    it('reports the remaining ban time, not the full duration from now', async () => {
      setSystemTime(new Date('2026-01-01T00:00:00Z'))
      store = makeStore()
      const send = limiter(store)

      expect((await send()).status).toBe(200)
      const banning = await send()
      expect(banning.status).toBe(429)
      expect(banning.headers.get('x-ratelimit-ban')).toBe('true')
      // The request that triggers the ban already reports the ban, not the hit window.
      expect(Number(banning.headers.get('retry-after'))).toBe(600)

      setSystemTime(new Date('2026-01-01T00:04:00Z'))
      const banned = await send()
      expect(banned.status).toBe(429)
      expect(banned.headers.get('x-ratelimit-ban')).toBe('true')
      const retryAfter = Number(banned.headers.get('retry-after'))
      expect(retryAfter).toBeGreaterThanOrEqual(359)
      expect(retryAfter).toBeLessThanOrEqual(361)
      const banEnd = Date.parse('2026-01-01T00:10:00Z')
      expect(Number(banned.headers.get('ratelimit-reset'))).toBe(Math.ceil(banEnd / 1000))
      expect(Number(banned.headers.get('x-ratelimit-ban-expires'))).toBe(Math.ceil(banEnd / 1000))
    })

    it('lets the client back in once the ban has expired', async () => {
      setSystemTime(new Date('2026-01-01T00:00:00Z'))
      store = makeStore()
      const send = limiter(store)

      await send()
      expect((await send()).status).toBe(429)

      setSystemTime(new Date('2026-01-01T00:10:01Z'))
      const after = await send()
      expect(after.status).toBe(200)
      expect(after.headers.get('x-ratelimit-ban')).toBeNull()
    })

    it('does not count hits or violations while banned', async () => {
      setSystemTime(new Date('2026-01-01T00:00:00Z'))
      store = makeStore()
      const send = limiter(store)

      await send()
      await send() // banned
      for (let i = 0; i < 5; i++) {
        expect((await send()).status).toBe(429)
      }

      // Ban over and the hit window long gone: a fresh start, one request allowed.
      setSystemTime(new Date('2026-01-01T00:10:01Z'))
      const res = await send()
      expect(res.status).toBe(200)
      expect(res.headers.get('ratelimit-remaining')).toBe('0')
    })
  })
}
