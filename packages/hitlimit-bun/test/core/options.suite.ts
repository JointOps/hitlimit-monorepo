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
import { ipv6Subnet } from '../../src/core/client-ip.js'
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

  for (const algorithm of ['token-bucket', 'leaky-bucket'] as const) {
    it(`${algorithm}: a rule of limits whose limit is 0 blocks for its window`, async () => {
      const l = make({ algorithm, limits: [{ limit: 5, window: '1s' }, { limit: () => 0, window: '10s' }] })
      const r = await l.check()
      expect(r.allowed).toBe(false)
      expect(r.info).toMatchObject({ limit: 0, remaining: 0, resetIn: 10, resetAt: START + 10_000 })
      expect(r.headers['Retry-After']).toBe('10')
    })
  }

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

  describe('penalty and reward', () => {
    const algorithms = ['fixed-window', 'sliding-window', 'token-bucket'] as const
    // The memory store without its own hitSliding: the sliding window is built from peek + hit
    const generic = (): HitLimitStore => {
      const inner = memoryStore()
      return { supportsCost: true, hit: (k, w, l, c) => inner.hit(k, w, l, c), peek: (k) => inner.peek!(k), reset: (k) => inner.reset(k) }
    }

    it('penalty takes points without a request, reward gives them back, for every algorithm', async () => {
      const cases: Array<[any, HitLimitStore]> = [...algorithms.map((a): [any, HitLimitStore] => [a, memoryStore()]), ['sliding-window', generic()]]
      for (const [algorithm, store] of cases) {
        const l = make({ limit: 10, algorithm }, store)
        await l.penalty('u', 4)
        expect([algorithm, (await l.get('u'))!.remaining]).toEqual([algorithm, 6])
        await l.reward('u', 3)
        expect([algorithm, (await l.get('u'))!.remaining]).toEqual([algorithm, 9])
        await l.reward('u', 50)
        expect([algorithm, await l.get('u')]).toEqual([algorithm, null])
        await l.penalty({ user: 'u' })
        expect([algorithm, (await l.get('u'))!.remaining]).toEqual([algorithm, 9])
      }
    })

    it('a penalty larger than what is left ends at the limit: the next request is blocked', async () => {
      for (const algorithm of algorithms) {
        const l = make({ limit: 5, algorithm })
        await l.check({ user: 'u' })
        await l.penalty('u', 100)
        expect([algorithm, (await l.check({ user: 'u' })).allowed]).toEqual([algorithm, false])
        expect((await l.check({ user: 'other' })).allowed).toBe(true)
      }
      const over = make({ limit: 5 })
      await over.penalty('u', 8)
      await over.reward('u', 2) // a fixed window goes over the limit: 8 - 2 is still over
      expect((await over.check({ user: 'u' })).allowed).toBe(false)
    })

    it('reward reaches the previous sliding window', async () => {
      for (const store of [memoryStore(), generic()]) {
        const l = make({ limit: 10, window: '10s', algorithm: 'sliding-window' }, store)
        at(9000)
        await l.penalty('u', 10)
        at(10_000)
        expect((await l.check({ user: 'u' })).allowed).toBe(false)
        await l.reward('u', 10)
        expect(await l.get('u')).toBeNull()
      }
    })

    it('a penalty is not a violation', async () => {
      const l = make({ limit: 1, ban: { threshold: 1, duration: '1h' } })
      await l.penalty('u', 5)
      expect((await l.get('u'))!.banned).toBeUndefined()
      expect((await l.check({ user: 'u' })).info.banned).toBe(true)
    })

    it('limits: every rule', async () => {
      const l = make({ limits: [{ limit: 5, window: '1s' }, { limit: 10, window: '1m', name: 'm' }] })
      await l.penalty('u', 3)
      at(1500)
      expect(await l.get('u')).toMatchObject({ policy: 'm', remaining: 7 })
      await l.reward('u', 3)
      expect(await l.get('u')).toBeNull()
    })

    it('tiers: a request resolves its own, a string needs { tier }', async () => {
      const l = make({ algorithm: 'token-bucket', tiers: { pro: { limit: 50 }, free: { limit: 2 } }, tier: (r) => r.tier! })
      await l.penalty({ user: 'u', tier: 'pro' }, 10)
      expect((await l.get({ user: 'u', tier: 'pro' }))!.remaining).toBe(40)
      await l.reward('u', 5, { tier: 'pro' })
      expect((await l.get({ user: 'u', tier: 'pro' }))!.remaining).toBe(45)
      await rejectsConfig(l.penalty('u'), 'tier')
      await rejectsConfig(l.penalty('u', 1, { tier: 'nope' }), 'nope')
    })

    it('points must be a whole number of at least 1; the store must support cost', async () => {
      const l = make({})
      for (const bad of [0, -1, 1.5, NaN, '2' as any]) await rejectsConfig(l.penalty('u', bad), 'points')
      const bare = make({}, { hit: () => ({ count: 1, resetAt: now + 1000 }), reset() {} })
      await rejectsConfig(bare.penalty('u'), 'penalty()')
      await rejectsConfig(bare.reward('u'), 'reward()')
    })

    it('an unlimited key is left alone; a store failure rejects', async () => {
      const store = spyStore()
      const l = make({ tiers: { free: { limit: Infinity } }, tier: () => 'free' }, store)
      await l.penalty({ user: 'u' }, 5)
      expect(store.calls).toEqual([])
      const down = make({}, { supportsCost: true, hit: async () => { throw new Error('down') }, reset() {} })
      let error: any
      try { await down.reward('u') } catch (e) { error = e }
      expect(error?.message).toBe('down')
    })
  })

  describe('block', () => {
    const ban = { threshold: 3, duration: '10m' }
    const strategies: Array<[string, HitLimitOptions<Req>]> = [
      ['fixed window', {}],
      ['sliding window', { algorithm: 'sliding-window' }],
      ['token bucket', { algorithm: 'token-bucket' }],
      ['leaky bucket', { algorithm: 'leaky-bucket' }],
      ['limits', { limit: undefined, window: undefined, limits: [{ limit: 5, window: '1s' }, { limit: 50, window: '1h' }] }],
      ['queue', { queue: true }],
      ['fallback', { fallback: memoryStore() }],
      ['blockCache', { blockCache: true }]
    ]
    for (const [name, options] of strategies) {
      it(`refuses the key until the block ends: ${name}`, async () => {
        const l = make({ limit: 5, window: '1m', ban, ...options })
        await l.block('u', '1h')
        const refused = await l.check({ user: 'u' })
        expect([refused.allowed, refused.status, refused.info.banned, refused.info.banExpiresAt, refused.info.resetIn]).toEqual([false, 429, true, START + 3_600_000, 3600])
        expect((await l.consume('u')).allowed).toBe(false)
        expect(await l.allowed(1, { user: 'v' })).toEqual([true])
        at(3_599_999)
        expect(await l.allowed(1, { user: 'u' })).toEqual([false])
        at(3_600_000)
        expect(await l.allowed(1, { user: 'u' })).toEqual([true])
      })
    }

    it('lasts ban.duration by default, and takes a number of ms', async () => {
      const l = make({ limit: 5, ban })
      await l.block('u')
      expect((await l.get('u'))!.banExpiresAt).toBe(START + 600_000)
      await l.block('u', 1500)
      expect((await l.get('u'))!.banExpiresAt).toBe(START + 1500)
    })

    it('reset lifts it, also with blockCache', async () => {
      const l = make({ limit: 5, ban, blockCache: true })
      await l.block('u', '1h')
      expect(await l.allowed(2, { user: 'u' })).toEqual([false, false])
      await l.reset('u')
      expect(await l.allowed(1, { user: 'u' })).toEqual([true])
    })

    it('a shorter block replaces a longer one, also with blockCache', async () => {
      const l = make({ limit: 5, ban, blockCache: true })
      await l.block('u', '1h')
      expect(await l.allowed(1, { user: 'u' })).toEqual([false])
      await l.block('u', '1s')
      at(1000)
      expect(await l.allowed(1, { user: 'u' })).toEqual([true])
    })

    it('uses the key requests are counted under: a request, a group, an IPv6 network', async () => {
      const grouped = make({ limit: 5, ban, group: 'api' })
      await grouped.block({ user: 'u' })
      expect(await grouped.allowed(1, { user: 'u' })).toEqual([false])
      await grouped.block('w')
      expect(await grouped.allowed(1, { user: 'w' })).toEqual([false])
      const byAddress = make({ limit: 5, ban, key: undefined })
      await byAddress.block('2001:db8::1')
      expect(await byAddress.allowed(1, { ip: ipv6Subnet('2001:db8::2', 56) })).toEqual([false])
    })

    it('is not a ban the client earned: no onBan, and the next ban is not longer', async () => {
      const bans: number[] = []
      const l = make({ limit: 1, window: '1h', ban: { threshold: 1, duration: '1m', backoff: 2, maxDuration: '1h' }, onBan: (info) => { bans.push(info.duration) } })
      await l.block('u', '1s')
      expect(bans).toEqual([])
      at(1000)
      expect(await l.allowed(2, { user: 'u' })).toEqual([true, false])
      expect(bans).toEqual([60_000])
    })

    it('allowList comes first', async () => {
      const l = make({ limit: 5, ban, allowList: ['u'] })
      await l.block('u')
      expect(await l.allowed(1, { user: 'u' })).toEqual([true])
    })

    it('is refused without ban, with a wrong duration, and on a store without ban()', async () => {
      await rejectsConfig(make({ limit: 5 }).block('u', '1h'), 'block() needs the ban option')
      const l = make({ limit: 5, ban })
      for (const bad of ['soon', 0, -1, NaN, null as any]) await rejectsConfig(l.block('u', bad), 'block(): duration')
      const { hit, reset, hitWithBan } = memoryStore()
      const bare: HitLimitStore = { hit, reset, hitWithBan }
      await rejectsConfig(make({ limit: 5, ban }, bare).block('u'), 'block() needs a store with ban()')
    })

    it('a store failure rejects', async () => {
      const down = Object.assign(memoryStore(), { ban: () => Promise.reject(new Error('down')) })
      let error: any
      try { await make({ limit: 5, ban }, down).block('u') } catch (e) { error = e }
      expect(error.message).toBe('down')
    })
  })

  describe('blockCache', () => {
    it('a blocked key is answered from memory until the block ends', async () => {
      for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
        const store = spyStore()
        const l = make({ limit: 2, window: '10s', algorithm, blockCache: true }, store)
        const first = (await l.allowed(3), store.calls.length)
        const r = await l.check()
        expect([algorithm, r.allowed, r.status, store.calls.length]).toEqual([algorithm, false, 429, first])
        expect(Number(r.headers['Retry-After'])).toBeGreaterThan(0)
        expect(r.info).toMatchObject({ limit: 2, remaining: 0, key: 'k' })
        at(20_000)
        expect([algorithm, (await l.check()).allowed]).toEqual([algorithm, true])
        at(0)
      }
    })

    it('the same decisions as without it, over a long run', async () => {
      for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
        const cached = make({ limit: 3, window: '10s', algorithm, blockCache: true })
        const plain = make({ limit: 3, window: '10s', algorithm })
        for (let ms = 0; ms < 40_000; ms += 137) {
          at(ms)
          expect([algorithm, ms, (await cached.check()).allowed]).toEqual([algorithm, ms, (await plain.check()).allowed])
        }
        at(0)
      }
    })

    it('with ban, only a banned key is remembered: rejections before it still count towards the ban', async () => {
      const store = spyStore()
      const l = make({ limit: 1, ban: { threshold: 3, duration: '1h' }, blockCache: true }, store)
      expect(await l.allowed(3)).toEqual([true, false, false])
      const r = await l.check()
      expect(r.info).toMatchObject({ banned: true, violations: 3 })
      const calls = store.calls.length
      const again = await l.check()
      expect(again.info).toMatchObject({ banned: true, banExpiresAt: START + 3_600_000 })
      expect(again.headers['X-RateLimit-Ban']).toBe('true')
      expect(store.calls.length).toBe(calls)
      at(3_600_001)
      expect((await l.check()).allowed).toBe(true)
    })

    it('a request rejected for its high cost is not remembered; a free request is not blocked', async () => {
      const l = make({ limit: 10, cost: (r) => r.plan!, blockCache: true })
      expect((await l.check({ plan: 8 })).allowed).toBe(true)
      expect((await l.check({ plan: 5 })).allowed).toBe(false)
      expect((await l.check({ plan: 1 })).allowed).toBe(true)
      expect((await l.check({ plan: 1 })).allowed).toBe(true)
      expect((await l.check({ plan: 1 })).allowed).toBe(false)
      expect((await l.check({ plan: 0 })).allowed).toBe(true)
    })

    it('a higher limit for the same key asks the store again', async () => {
      const l = make({ limit: (r) => r.plan!, blockCache: true })
      expect([(await l.check({ plan: 1 })).allowed, (await l.check({ plan: 1 })).allowed]).toEqual([true, false])
      expect((await l.check({ plan: 5 })).allowed).toBe(true)
    })

    it('reset, reward and penalty clear the entry', async () => {
      const l = make({ limit: 1, blockCache: true })
      await l.allowed(2)
      await l.reset('k')
      expect((await l.check()).allowed).toBe(true)
      expect((await l.check()).allowed).toBe(false)
      await l.reward('k', 2)
      expect((await l.check()).allowed).toBe(true)
    })

    it('consume shares the cache', async () => {
      const store = spyStore()
      const l = make({ limit: 1, blockCache: true }, store)
      await l.allowed(2)
      const calls = store.calls.length
      expect((await l.consume('k')).allowed).toBe(false)
      expect(store.calls.length).toBe(calls)
    })

    it('keeps at most maxKeys, dropping the oldest', async () => {
      const store = spyStore()
      const l = make({ limit: 0, blockCache: { maxKeys: 2 } }, store)
      for (const user of ['a', 'b', 'c']) await l.check({ user })
      expect(store.calls.length).toBe(3)
      await l.check({ user: 'b' }); await l.check({ user: 'c' })
      expect(store.calls.length).toBe(3)
      await l.check({ user: 'a' })
      expect(store.calls.length).toBe(4)
    })

    it('a decision made on the fallback store is not remembered', async () => {
      let down = true
      const inner = memoryStore()
      const flaky: HitLimitStore = { supportsCost: true, hit: (k, w, n, c) => { if (down) throw new Error('down'); return inner.hit(k, w, n, c) }, reset: (k) => inner.reset(k) }
      const l = make({ limit: 1, window: '1h', store: flaky, fallback: true, blockCache: true }, flaky)
      expect(await l.allowed(2)).toEqual([true, false])
      down = false
      at(5000)
      expect((await l.check()).allowed).toBe(true)
    })

    it('a store that cannot say when a ban ends: only the ban this limiter set is remembered', async () => {
      const inner = memoryStore()
      const store: HitLimitStore = {
        hit: (k, w, n) => inner.hit(k, w, n), reset: (k) => inner.reset(k),
        isBanned: (k) => inner.isBanned!(k), ban: (k, ms) => inner.ban!(k, ms), recordViolation: (k, w) => inner.recordViolation!(k, w)
      }
      store.ban!('k', 1000)
      const l = make({ limit: 5, ban: { threshold: 1, duration: '1h' }, blockCache: true }, store)
      expect((await l.check()).allowed).toBe(false)
      at(1001)
      expect((await l.check()).allowed).toBe(true)
    })

    // A network store, as the race needs: answers and resets that take their time
    const slowStore = () => {
      const inner = memoryStore()
      const gates: Record<string, Promise<void> | undefined> = {}
      const wait = (name: string): (() => void) => {
        let open = () => {}
        gates[name] = new Promise<void>(resolve => { open = () => { gates[name] = undefined; resolve() } })
        return open
      }
      const store = new Proxy(inner as any, {
        get: (o, n) => {
          if (typeof o[n] !== 'function') return n === 'isSync' ? false : o[n]
          return async (...args: unknown[]) => {
            // The hit and the ban are done at once and answered late; the reset is carried out late
            if (n === 'reset') await gates.reset
            const value = o[n](...args)
            const copy = value !== null && typeof value === 'object' ? { ...value } : value
            if (n !== 'reset') await gates[n as string]
            return copy
          }
        }
      }) as HitLimitStore
      // Calls from now on are answered at once; the one already waiting still waits
      const later = (name: string) => { gates[name] = undefined }
      return { store, wait, later }
    }

    it('a request refused while a reset is on its way is not remembered', async () => {
      const { store, wait } = slowStore()
      const l = make({ limit: 1, window: '1h', blockCache: true }, store)
      await l.allowed(1)
      const open = wait('reset')
      const reset = l.reset('k')
      expect((await l.check()).allowed).toBe(false)
      open()
      await reset
      expect((await l.check()).allowed).toBe(true)
    })

    for (const [name, lift] of [
      ['reset', (l: any) => l.reset('k')], ['reward', (l: any) => l.reward('k', 2)]
    ] as [string, (l: any) => Promise<void>][]) {
      it(`a refusal that arrives after ${name}() is not remembered`, async () => {
        const { store, wait, later } = slowStore()
        const l = make({ limit: 1, window: '1h', blockCache: true }, store)
        await l.allowed(1)
        const open = wait('hit')
        const late = l.check()
        await new Promise<void>(resolve => queueMicrotask(resolve))
        for (let i = 0; i < 20; i++) await null
        later('hit')
        await lift(l)
        open()
        expect((await late).allowed).toBe(false)
        expect((await l.check()).allowed).toBe(true)
      })
    }

    it('refused with options that can free room early, and for wrong values', () => {
      configError(() => make({ blockCache: true, queue: true }), 'queue')
      configError(() => make({ blockCache: true, limits: [{ limit: 1, window: '1s' }] }), 'limits')
      configError(() => make({ blockCache: true, skipFailedRequests: true }), 'skipFailedRequests')
      configError(() => make({ blockCache: true, skipSuccessfulRequests: true }), 'skipSuccessfulRequests')
      for (const bad of [{ maxKeys: 0 }, { maxKeys: 1.5 }, 5, 'yes', null]) configError(() => make({ blockCache: bad as any }), 'blockCache')
      expect(make({ blockCache: false }).config.blockCache).toBeNull()
    })
  })

  describe('ban escalation and onBan', () => {
    const MIN = 60_000
    // Trips the ban and answers how long it lasts; then moves to `after` ms past its end
    const trip = async (l: ReturnType<typeof make>, after = 1) => {
      let r = await l.check()
      while (!r.info.banned) r = await l.check()
      const duration = r.info.banExpiresAt! - now
      at(now - START + duration + after)
      return duration
    }
    // hitWithBan stores and stores with only the separate ban methods
    const stores: Array<[string, () => HitLimitStore, HitLimitOptions<Req>]> = [
      ['hitWithBan', memoryStore, {}],
      ['strategy', memoryStore, { algorithm: 'sliding-window' }],
      ['separate calls', () => { const s = spyStore(); return new Proxy(s, { get: (o: any, n) => n === 'hitWithBan' ? undefined : o[n] }) }, {}]
    ]

    for (const [name, store, extra] of stores) {
      it(`${name}: each further ban lasts longer, up to maxDuration, and stays there`, async () => {
        const l = make({ ...extra, limit: 1, window: '1s', ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } }, store())
        const durations: number[] = []
        for (let i = 0; i < 6; i++) durations.push(await trip(l) / MIN)
        expect(durations).toEqual([10, 20, 40, 60, 60, 60])
      })

      it(`${name}: forgotten maxDuration after the last ban ended, not before`, async () => {
        const l = make({ ...extra, limit: 1, window: '1s', ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } }, store())
        expect(await trip(l, 59 * MIN) / MIN).toBe(10)
        expect(await trip(l, 61 * MIN) / MIN).toBe(20)
        expect(await trip(l) / MIN).toBe(10)
      })

      it(`${name}: onBan is called once per ban with the final duration`, async () => {
        const seen: any[] = []
        const l = make({ ...extra, limit: 1, window: '1s', ban: { threshold: 2, duration: '10m', backoff: 3, maxDuration: '1h' }, onBan: (info, req) => { seen.push([info, req]) } }, store())
        await trip(l)
        const start = now
        await trip(l)
        expect(seen).toHaveLength(2)
        expect(seen[1]).toEqual([{ key: 'k', duration: 30 * MIN, expiresAt: start + 30 * MIN }, {}])
        const once = make({ ...extra, limit: 1, ban: { threshold: 2, duration: '10m' }, onBan: () => { seen.push('x') } }, store())
        await once.allowed(8)
        expect(seen.filter(x => x === 'x')).toHaveLength(1)
      })
    }

    it('the ban in the store is the longer one', async () => {
      const l = make({ limit: 1, window: '1s', ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } })
      await trip(l)
      let r = await l.check()
      while (!r.info.banned) r = await l.check()
      expect(await l.store.banExpiresAt!('k')).toBe(now + 20 * MIN)
      expect(r.headers['Retry-After']).toBe(String(20 * 60))
    })

    it('reset forgets the repeats', async () => {
      const l = make({ limit: 1, window: '1s', ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } })
      await trip(l); await trip(l)
      await l.reset('k')
      expect(await trip(l) / MIN).toBe(10)
    })

    it('200 requests at once: one onBan call', async () => {
      let calls = 0
      const l = make({ limit: 1, ban: { threshold: 5, duration: '1h' }, onBan: () => { calls++ } })
      await Promise.all(Array.from({ length: 200 }, () => l.check()))
      expect(calls).toBe(1)
    })

    it('a hook that throws or rejects is logged and changes nothing', async () => {
      const warnings: unknown[] = []
      const logger = { debug() {}, info() {}, warn: (m: string) => { warnings.push(m) }, error() {} }
      for (const onBan of [() => { throw new Error('x') }, async () => { throw new Error('x') }]) {
        warnings.length = 0
        const l = make({ limit: 0, ban: { threshold: 1, duration: '1h' }, onBan, logger })
        expect((await l.check()).info.banned).toBe(true)
        await Promise.resolve(); await Promise.resolve()
        expect(warnings).toContain('hitlimit: onBan failed')
      }
    })

    it('a store that fails while a ban is made longer keeps the base ban', async () => {
      const inner = memoryStore()
      const store: HitLimitStore = new Proxy(inner as any, {
        get: (o, n) => n === 'ban' ? (key: string, ms: number) => { if (key.startsWith('ban-repeat:')) throw new Error('down'); return o.ban(key, ms) }
          : typeof o[n] === 'function' ? o[n].bind(o) : o[n]
      })
      const l = make({ limit: 0, ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } }, store)
      expect((await l.check()).info).toMatchObject({ banned: true, banExpiresAt: START + 10 * MIN })
      expect((await l.check()).allowed).toBe(false)
    })

    it('a short block() after an automatic ban does not keep the client from being banned again', async () => {
      const l = make({ limit: 0, ban: { threshold: 2, duration: '1h' }, onBan: () => {} })
      await l.allowed(2)
      expect((await l.check()).info.banned).toBe(true)
      await l.block('k', 1000)
      at(1001)
      await l.check()
      expect((await l.check()).info.banned).toBe(true)
    })

    it('a store that fails while it bans: the client is banned soon after it is back', async () => {
      const inner = memoryStore()
      let down = true
      const store: HitLimitStore = new Proxy(inner as any, {
        get: (o, n) => typeof o[n] !== 'function' ? o[n] : (...args: unknown[]) => {
          if (down && (n === 'ban' || n === 'reset')) throw new Error('down')
          return o[n](...args)
        }
      })
      const l = make({ limit: 0, ban: { threshold: 1, duration: '1h' }, onBan: () => {} }, store)
      await l.check().catch(() => {})
      down = false
      at(11_000)
      expect((await l.check()).info.banned).toBe(true)
    })

    it('blockCache remembers the longer ban', async () => {
      const store = spyStore()
      const l = make({ limit: 1, window: '1s', blockCache: true, ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } }, store)
      await trip(l)
      let r = await l.check()
      while (!r.info.banned) r = await l.check()
      const calls = store.calls.length
      at(now - START + 15 * MIN)
      expect((await l.check()).info.banned).toBe(true)
      expect(store.calls.length).toBe(calls)
    })

    it('wrong values are refused at start-up', () => {
      const ban = (extra: object) => () => make({ ban: { threshold: 1, duration: '10m', ...extra } as any })
      configError(ban({ backoff: 2 }), 'maxDuration')
      configError(ban({ maxDuration: '1h' }), 'backoff')
      configError(ban({ backoff: 1, maxDuration: '1h' }), 'backoff')
      configError(ban({ backoff: '2', maxDuration: '1h' }), 'backoff')
      configError(ban({ backoff: 2, maxDuration: '5m' }), 'maxDuration')
      configError(ban({ backoff: 1.001, maxDuration: '30d' }), 'backoff')
      configError(() => make({ onBan: () => {} }), 'ban')
      configError(() => make({ onBan: 5 as any, ban: { threshold: 1, duration: 1 } }), 'onBan')
      const noBan: HitLimitStore = { hit: () => ({ count: 1, resetAt: now }), reset() {}, hitWithBan: () => ({ count: 1, resetAt: now, banned: false, violations: 0, banExpiresAt: 0 }) }
      configError(() => make({ ban: { threshold: 1, duration: '10m', backoff: 2, maxDuration: '1h' } }, noBan), 'backoff')
    })
  })
}
