// penalty / reward, ban escalation, onBan and blockCache on real stores, with several
// limiters sharing one store as several processes would. The Node and Bun packages run this file.
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'

export function describeOptionsOnStore(
  t: { describe: any; it: any; expect: any; beforeAll: any; afterAll: any },
  name: string,
  connect: () => Promise<{ store: HitLimitStore; close?: () => unknown }>,
  available: () => Promise<boolean>
): void {
  const { describe, it, expect, beforeAll, afterAll } = t
  const run = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  describe(`2.1 options on ${name}`, () => {
    let store: HitLimitStore | null = null
    let close: (() => unknown) | undefined
    beforeAll(async () => { if (await available()) ({ store, close } = await connect()) }, 15_000)
    afterAll(async () => { await store?.shutdown?.(); await close?.() })

    const limiter = (key: string, options: HitLimitOptions<unknown>) => {
      const config = resolveConfig<unknown>({ ...options, key: () => key }, store!, () => key)
      return { ...limiterControls(config), check: () => checkLimit(config, {}) }
    }
    const test = (title: string, fn: (key: string) => Promise<void>) => it(title, async () => {
      if (store === null) { console.warn(`${name} not available, skipping`); return }
      await fn(`opt-${title.replace(/\W+/g, '-')}-${run}`)
    }, 20_000)

    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      test(`penalty and reward: ${algorithm}`, async (key) => {
        const l = limiter(key, { limit: 10, window: '1h', algorithm })
        await l.penalty(key, 7)
        expect((await l.get(key))!.remaining).toBe(3)
        await l.reward(key, 5)
        expect((await l.get(key))!.remaining).toBe(8)
        await Promise.all(Array.from({ length: 6 }, () => l.penalty(key, 4)))
        expect((await l.check()).allowed).toBe(false)
        if (algorithm !== 'fixed-window') {
          await l.reward(key, 1) // the penalties ended exactly at the limit
          expect([(await l.check()).allowed, (await l.check()).allowed]).toEqual([true, false])
        }
        await l.reward(key, 1000)
        expect(await l.get(key)).toBeNull()
      })
    }

    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      test(`block by hand: ${algorithm}`, async (key) => {
        // A threshold no client reaches: only block() bans
        const options = { limit: 10, window: '1h', algorithm, ban: { threshold: 1_000_000, duration: '10m' } }
        const [a, b] = [limiter(key, options), limiter(key, options)]
        expect((await b.check()).allowed).toBe(true)
        await a.block(key, '1h')
        const refused = await Promise.all(Array.from({ length: 20 }, () => b.check()))
        expect(refused.filter(r => r.allowed).length).toBe(0)
        const left = refused[0].info.banExpiresAt! - Date.now()
        expect(left).toBeGreaterThan(3_580_000)
        expect(left).toBeLessThanOrEqual(3_601_000)
        await a.reset(key)
        expect((await b.check()).allowed).toBe(true)
        await a.block(key, 1500)
        expect((await b.check()).allowed).toBe(false)
        await new Promise(resolve => setTimeout(resolve, 2600))
        expect((await b.check()).allowed).toBe(true)
      })
    }

    test('leaky bucket with queue: two limiters keep one even pace', async (key) => {
      const options = { limit: 10, window: '1s', algorithm: 'leaky-bucket', queue: true } as const
      const limiters = [limiter(key, options), limiter(key, options)]
      const times = await Promise.all(Array.from({ length: 6 }, (_, i) => limiters[i % 2].check().then(result => {
        expect(result.allowed).toBe(true)
        return Date.now()
      })))
      times.sort((a, b) => a - b)
      // One per 100 ms from the first; less only by how long the first store call took to answer
      times.forEach((at, i) => expect(at - times[0]).toBeGreaterThanOrEqual(i * 100 - 75))
    })

    test('200 requests through two limiters: one onBan, one ban, of the right length', async (key) => {
      const bans: number[] = []
      const options = { limit: 1, window: '1h', ban: { threshold: 5, duration: '10m', backoff: 2, maxDuration: '1h' }, onBan: (info: { duration: number }) => { bans.push(info.duration) } }
      const limiters = [limiter(key, options), limiter(key, options)]
      for (const expected of [600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000]) {
        bans.length = 0
        const results = await Promise.all(Array.from({ length: 200 }, (_, i) => limiters[i % 2].check()))
        expect(results.filter(r => r.allowed).length).toBeLessThanOrEqual(1)
        expect(bans).toEqual([expected])
        const left = (await limiters[0].get(key))!.banExpiresAt! - Date.now()
        expect(left).toBeGreaterThan(expected - 20_000)
        expect(left).toBeLessThanOrEqual(expected + 1000)
        // End this ban early the way time would: the key's own state goes, the repeats stay
        await store!.reset(key)
        await store!.reset('ban-claim:' + key)
      }
      await limiters[0].reset(key)
      bans.length = 0
      for (let i = 0; i < 6; i++) await limiters[1].check()
      expect(bans).toEqual([600_000])
    })

    test('blockCache: a blocked key is answered without the store, and again after the window', async (key) => {
      const l = limiter(key, { limit: 1, window: 1500, blockCache: true })
      expect((await l.check()).allowed).toBe(true)
      const blocked = await l.check()
      expect(blocked.allowed).toBe(false)
      await store!.reset(key) // behind the limiter's back: not seen
      expect((await l.check()).allowed).toBe(false)
      await new Promise(resolve => setTimeout(resolve, blocked.info.resetAt - Date.now() + 5))
      expect((await l.check()).allowed).toBe(true)
    })
  })
}
