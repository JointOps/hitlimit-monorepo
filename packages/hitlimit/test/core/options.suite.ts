// Shared tests for the 2.1 options (limit as a function, allow and block lists), run through
// the core on the memory store with a fake clock. The test framework is passed in so the
// Node (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'
import { simpleCounter } from '../../src/core/strategy.js'
import { settleResult } from '../../src/core/refund.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface OptionsTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
  beforeEach: (fn: () => void) => void
  afterEach: (fn: () => void) => void
  setNow: (ms: number) => void
  realTime: () => void
}

export type Req = { user?: string; ip?: string; plan?: number; tier?: string }

export const START = Date.UTC(2026, 0, 1, 0, 0, 0)

/** A memory store that counts every call that reaches it. */
export function spyStore(inner: HitLimitStore = memoryStore()): HitLimitStore & { calls: string[] } {
  const calls: string[] = []
  return new Proxy(inner as any, {
    get(target, name) {
      if (name === 'calls') return calls
      const value = target[name]
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => { calls.push(String(name)); return value.apply(target, args) }
    }
  })
}

export function describeOptions(t: OptionsTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t
  let now = START
  const at = (ms: number) => { now = START + ms; t.setNow(now) }

  beforeEach(() => at(0))
  afterEach(() => t.realTime())

  const make = (options: HitLimitOptions<Req>, store: HitLimitStore = memoryStore()) => {
    const config = resolveConfig<Req>({ key: (r) => r.user ?? 'k', ...options }, store, (r) => r.ip ?? 'unknown', (r) => r.ip)
    const check = (req: Req = {}) => checkLimit(config, req)
    const allowed = async (n: number, req: Req = {}) => {
      const out: boolean[] = []
      for (let i = 0; i < n; i++) out.push((await check(req)).allowed)
      return out
    }
    return { config, store, check, allowed, ...limiterControls(config) }
  }
  const configError = (fn: () => unknown, text: string | RegExp) => {
    expect(fn).toThrow(ConfigError)
    expect(fn).toThrow(text)
  }
  const rejectsConfig = async (promise: Promise<unknown>, text: string) => {
    let error: any
    try { await promise } catch (e) { error = e }
    expect(error).toBeInstanceOf(ConfigError)
    expect(error.message).toContain(text)
  }

  describe('limit as a function', () => {
    it('decides per request; the store, headers and info use the number', async () => {
      const l = make({ limit: (r) => r.plan!, window: '1m' })
      expect(await l.allowed(3, { user: 'a', plan: 2 })).toEqual([true, true, false])
      const r = await l.check({ user: 'b', plan: 5 })
      expect(r.info).toMatchObject({ limit: 5, remaining: 4 })
      expect(r.headers['RateLimit-Limit']).toBe('5')
    })

    it('an async function is awaited, and called once, after the key', async () => {
      const order: string[] = []
      const l = make({
        key: () => { order.push('key'); return 'k' },
        limit: async () => { order.push('limit'); return 1 }
      })
      expect((await l.check()).allowed).toBe(true)
      expect(order).toEqual(['key', 'limit'])
    })

    it('Infinity: no limit, the store is not called', async () => {
      const store = spyStore()
      const l = make({ limit: () => Infinity }, store)
      const r = await l.check()
      expect(r).toMatchObject({ allowed: true, headers: {}, info: { limit: Infinity, remaining: Infinity } })
      expect(store.calls).toEqual([])
    })

    it('0 blocks, with every algorithm; a fraction is rounded down', async () => {
      for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
        const l = make({ limit: () => 0, algorithm })
        const r = await l.check()
        expect([algorithm, r.allowed, r.info.limit, Number.isFinite(r.info.resetAt)]).toEqual([algorithm, false, 0, true])
        expect(Number(r.headers['Retry-After'])).toBeGreaterThan(0)
      }
      expect(await make({ limit: () => 1.9 }).allowed(2)).toEqual([true, false])
    })

    it('NaN, a negative number or a non-number rejects, so onStoreError decides; nothing is counted', async () => {
      for (const bad of [NaN, -1, '5', undefined, null]) {
        const store = spyStore()
        const l = make({ limit: () => bad as any }, store)
        let error: any
        try { await l.check() } catch (e) { error = e }
        expect(error?.message).toContain('limit')
        expect(store.calls).toEqual([])
      }
    })

    it('on a tier and on a rule of limits', async () => {
      const tiers = make({ tiers: { pro: { limit: (r: Req) => r.plan!, window: '10s' }, free: { limit: 1 } }, tier: (r) => r.tier! })
      expect(await tiers.allowed(3, { user: 'p', tier: 'pro', plan: 2 })).toEqual([true, true, false])
      expect(await tiers.allowed(2, { user: 'f', tier: 'free' })).toEqual([true, false])
      const rules = make({ limits: [{ limit: (r: Req) => r.plan!, window: '1s' }, { limit: 10, window: '1m' }] })
      expect(await rules.allowed(3, { plan: 2 })).toEqual([true, true, false])
      expect((await rules.check({ plan: 2 })).info).toMatchObject({ limit: 2, policy: '1s' })
      // A rule that is Infinity for this request drops out; all of them: no limit
      expect((await rules.check({ plan: Infinity })).info).toMatchObject({ limit: 10, remaining: 7, policy: '1m' })
      expect((await make({ limits: [{ limit: () => Infinity, window: '1s' }] }).check()).info.limit).toBe(Infinity)
    })

    it('token bucket: the limit sets the refill rate, burst stays the bucket size', async () => {
      const l = make({ limit: (r) => r.plan!, window: '10s', algorithm: 'token-bucket', burst: 3 })
      expect(await l.allowed(4, { plan: 10 })).toEqual([true, true, true, false])
      at(1000) // 10 per 10s: one token
      expect(await l.allowed(2, { plan: 10 })).toEqual([true, false])
      const slow = make({ limit: () => 2, window: '10s', algorithm: 'token-bucket', burst: 3 })
      expect((await slow.check()).info).toMatchObject({ limit: 3, remaining: 2 })
      expect(await slow.allowed(3)).toEqual([true, true, false])
      at(5900)
      expect(await slow.allowed(1)).toEqual([false])
      at(6000) // 2 per 10s: one token each 5s
      expect(await slow.allowed(2)).toEqual([true, false])
    })

    it('works with ban, cost, sliding window, queue-free refunds', async () => {
      const ban = make({ limit: () => 1, ban: { threshold: 2, duration: '1h' } })
      await ban.allowed(3)
      expect((await ban.check()).info.banned).toBe(true)
      expect(await make({ limit: () => 5, cost: 2 }).allowed(3)).toEqual([true, true, false])
      expect(await make({ limit: () => 2, algorithm: 'sliding-window' }).allowed(3)).toEqual([true, true, false])
      const refund = make({ limits: [{ limit: () => 1, window: '1m' }], skipFailedRequests: true })
      const r = await refund.check()
      await settleResult(refund.config, r, 500)
      expect((await refund.check()).allowed).toBe(true)
    })

    it('get and reset with the request; a string cannot know the limit', async () => {
      const l = make({ limit: (r) => r.plan! })
      await l.check({ user: 'u', plan: 5 })
      expect(await l.get({ user: 'u', plan: 5 })).toMatchObject({ limit: 5, remaining: 4 })
      await rejectsConfig(l.get('u'), 'limit is a function')
      await rejectsConfig(l.consume('u'), 'limit is a function')
      await l.reset('u')
      expect(await l.get({ user: 'u', plan: 5 })).toBeNull()
    })

    it('leaves the synchronous path; a number does not', () => {
      expect(simpleCounter(make({ limit: () => 1 }).config)).toBeNull()
      const plain = make({ limit: 1 })
      expect(simpleCounter(plain.config)).toBe(plain.store)
    })
  })

  describe('allowList and blockList', () => {
    it('allowed: not counted, no headers, no store call', async () => {
      const store = spyStore()
      const l = make({ limit: 1, allowList: ['10.0.0.0/8', 'vip'] }, store)
      for (const req of [{ ip: '10.1.2.3', user: 'x' }, { user: 'vip' }]) {
        const r = await l.check(req)
        expect(r).toMatchObject({ allowed: true, headers: {}, body: {} })
        expect(r.status).toBeUndefined()
      }
      expect(store.calls).toEqual([])
      expect(await l.allowed(2, { ip: '11.0.0.1', user: 'x' })).toEqual([true, false])
    })

    it('blocked: 403 at once, not counted, no store call', async () => {
      const store = spyStore()
      const l = make({ blockList: ['203.0.113.7'] }, store)
      const r = await l.check({ ip: '203.0.113.7' })
      expect(r).toMatchObject({ allowed: false, status: 403, headers: {}, body: { hitlimit: true } })
      expect(store.calls).toEqual([])
      expect((await l.check({ ip: '203.0.113.8' })).allowed).toBe(true)
    })

    it('a denied request over the limit has status 429', async () => {
      const l = make({ limit: 0 })
      expect((await l.check()).status).toBe(429)
    })

    it('matches addresses in any spelling, IPv4 and IPv6 ranges, and mapped addresses', async () => {
      const l = make({ blockList: ['2001:DB8:0:0::1', '2001:db8:1::/48', '192.168.0.0/16', '172.16.5.4/12'] })
      const status = async (ip: string) => (await l.check({ ip, user: ip })).status ?? 200
      expect(await status('2001:db8::1')).toBe(403)
      expect(await status('2001:db8::2')).toBe(200)
      expect(await status('2001:db8:1:ffff::9')).toBe(403)
      expect(await status('2001:db8:2::9')).toBe(200)
      expect(await status('192.168.255.1')).toBe(403)
      expect(await status('192.169.0.1')).toBe(200)
      expect(await status('::ffff:192.168.0.9')).toBe(403)
      expect(await status('172.31.0.1')).toBe(403)
      expect(await status('172.32.0.1')).toBe(200)
      expect(await status('unknown')).toBe(200)
    })

    it('/0 matches its own family only, /32 and /128 one address', async () => {
      const v4 = make({ blockList: ['0.0.0.0/0'] })
      expect((await v4.check({ ip: '8.8.8.8' })).allowed).toBe(false)
      expect((await v4.check({ ip: '2001:db8::1' })).allowed).toBe(true)
      const one = make({ blockList: ['1.2.3.4/32', '2001:db8::5/128'] })
      expect((await one.check({ ip: '1.2.3.4' })).allowed).toBe(false)
      expect((await one.check({ ip: '1.2.3.5' })).allowed).toBe(true)
      expect((await one.check({ ip: '2001:db8::5' })).allowed).toBe(false)
      expect((await one.check({ ip: '2001:db8::4' })).allowed).toBe(true)
    })

    it('other strings match the key exactly, before the group prefix', async () => {
      const l = make({ blockList: ['user:1'], group: 'api' })
      expect((await l.check({ user: 'user:1' })).status).toBe(403)
      expect((await l.check({ user: 'user:10' })).allowed).toBe(true)
    })

    it('a function gets the request and the key, sync or async', async () => {
      const seen: unknown[] = []
      const l = make({
        allowList: async (r, key) => { seen.push([r.ip, key]); return r.ip === 'a' },
        blockList: (r) => r.ip === 'b'
      })
      expect((await l.check({ ip: 'a', user: 'u' })).headers).toEqual({})
      expect(seen).toEqual([['a', 'u']])
      expect((await l.check({ ip: 'b' })).status).toBe(403)
    })

    it('on both lists: blocked', async () => {
      const l = make({ allowList: ['10.0.0.0/8'], blockList: ['10.0.0.1'] })
      expect((await l.check({ ip: '10.0.0.1' })).status).toBe(403)
      expect((await l.check({ ip: '10.0.0.2' })).headers).toEqual({})
    })

    it('blockResponse changes the status and the body', async () => {
      const l = make({ blockList: ['1.1.1.1'], blockResponse: { status: 451, body: { error: 'no' } } })
      expect(await l.check({ ip: '1.1.1.1' })).toMatchObject({ status: 451, body: { error: 'no' } })
      const fn = make({ blockList: ['1.1.1.1'], blockResponse: { body: (info) => ({ who: info.key }) } })
      expect(await fn.check({ ip: '1.1.1.1', user: 'u' })).toMatchObject({ status: 403, body: { who: 'u' } })
    })

    it('the lists come before limit, tier and ban', async () => {
      const l = make({
        allowList: ['ok'], blockList: ['bad'], limit: 1,
        tier: () => { throw new Error('tier called') }, tiers: { a: { limit: 1 } }, ban: { threshold: 1, duration: '1h' }
      })
      expect((await l.check({ user: 'ok' })).allowed).toBe(true)
      expect((await l.check({ user: 'bad' })).status).toBe(403)
    })

    it('consume(key) applies array entries, as an address when the key is one; functions need a request', async () => {
      const l = make({ limit: 1, allowList: ['vip', '10.0.0.0/8'], blockList: ['bad'] })
      expect((await l.consume('bad')).allowed).toBe(false)
      for (let i = 0; i < 3; i++) expect((await l.consume('vip')).allowed).toBe(true)
      for (let i = 0; i < 3; i++) expect((await l.consume('10.0.0.1')).allowed).toBe(true)
      expect((await l.consume('u')).allowed).toBe(true)
      expect((await l.consume('u')).allowed).toBe(false)
    })

    it('wrong entries are refused at start-up', () => {
      for (const entry of ['10.0.0.0/33', '2001:db8::/129', '10.0.0.0/', '10.0.0.0/a', '10.0.0/8', '300.1.1.1/8', '', 5, null]) {
        configError(() => make({ blockList: [entry as string] }), 'blockList')
        configError(() => make({ allowList: [entry as string] }), 'allowList')
      }
      configError(() => make({ allowList: '10.0.0.1' as any }), 'allowList')
      configError(() => make({ blockList: ['a'], blockResponse: { status: 200 } }), 'blockResponse.status')
      configError(() => make({ blockResponse: { status: 403 } }), 'blockList')
    })

    it('an entry with a slash that is not an address range is a key', async () => {
      const l = make({ blockList: ['team/42'] })
      expect((await l.check({ user: 'team/42' })).status).toBe(403)
    })

    it('leaves the synchronous path', () => {
      expect(simpleCounter(make({ allowList: ['x'] }).config)).toBeNull()
      expect(simpleCounter(make({ blockList: ['x'] }).config)).toBeNull()
    })
  })
}
