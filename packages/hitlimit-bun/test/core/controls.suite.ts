// Shared tests for limiter.get(keyOrRequest) / limiter.reset(keyOrRequest), run through
// the core on the memory store with a fake clock. The test framework is passed in so the
// Node (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitOptions, HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { limiterControls } from '../../src/core/controls.js'
import { settleResult } from '../../src/core/refund.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface ControlsTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
  beforeEach: (fn: () => void) => void
  afterEach: (fn: () => void) => void
  setNow: (ms: number) => void
  realTime: () => void
}

type Req = { user: string; tier?: string; team?: string }

const START = Date.UTC(2026, 0, 1, 0, 0, 0)

export function describeControls(t: ControlsTestApi): void {
  const { describe, it, expect, beforeEach, afterEach } = t
  let now = START
  const at = (ms: number) => { now = START + ms; t.setNow(now) }
  const advance = (ms: number) => { now += ms; t.setNow(now) }

  beforeEach(() => at(0))
  afterEach(() => t.realTime())

  const make = (options: HitLimitOptions<Req>, store: HitLimitStore = memoryStore()) => {
    const config = resolveConfig<Req>({ key: (req) => req.user, ...options }, store, (req) => req.user)
    const controls = limiterControls(config)
    const hit = async (req: Req = { user: 'u1' }, n = 1) => {
      let last
      for (let i = 0; i < n; i++) last = await checkLimit(config, req)
      return last!
    }
    return { config, store, ...controls, hit }
  }

  describe('get', () => {
    it('reads without counting (fixed window)', async () => {
      const l = make({ limit: 5, window: '1m' })
      await l.hit({ user: 'u1' }, 2)
      advance(10_000)
      const info = await l.get('u1')
      expect(info).toEqual({ limit: 5, remaining: 3, resetIn: 50, resetAt: START + 60_000, key: 'u1' })
      expect(await l.get('u1')).toEqual(info)
      expect((await l.hit()).info.remaining).toBe(2)
    })

    it('null for an unknown or expired key', async () => {
      const l = make({ limit: 5, window: '1m' })
      expect(await l.get('nobody')).toBeNull()
      await l.hit()
      advance(60_001)
      expect(await l.get('u1')).toBeNull()
    })

    it('null once everything counted was refunded, the same for every algorithm and store', async () => {
      const inner = memoryStore()
      // The same memory store without its own hitSliding: the sliding window is built from peek + hit
      const generic: HitLimitStore = {
        supportsCost: true,
        hit: (k, w, l, c) => inner.hit(k, w, l, c),
        peek: (k) => inner.peek!(k),
        hitBucket: (k, c, r, n) => inner.hitBucket!(k, c, r, n),
        reset: (k) => inner.reset(k)
      }
      const cases: Array<[string, HitLimitOptions<Req>, () => HitLimitStore]> = [
        ['fixed window', {}, memoryStore],
        ['cost', { cost: 2 }, memoryStore],
        ['sliding window (native)', { algorithm: 'sliding-window' }, memoryStore],
        ['sliding window (generic)', { algorithm: 'sliding-window' }, () => generic],
        ['token bucket', { algorithm: 'token-bucket' }, memoryStore],
        ['limits', { limits: [{ limit: 5, window: '1m' }, { limit: 50, window: '1h' }] }, memoryStore]
      ]
      for (const [name, options, store] of cases) {
        const base = options.limits ? options : { limit: 5, window: '1m', ...options }
        const l = make({ ...base, skipFailedRequests: true }, store())
        const counted = await l.hit({ user: name })
        expect(await l.get(name)).not.toBeNull()
        await settleResult(l.config, counted, 500)
        expect([name, await l.get(name)]).toEqual([name, null])
      }
    })

    it('a request goes through key, tier and group like the middleware', async () => {
      const l = make({ tiers: { free: { limit: 2, window: '10s' }, pro: { limit: 50 } }, tier: (req) => req.tier ?? 'free', group: (req) => req.team ?? 'none' })
      const req = { user: 'u1', tier: 'free', team: 'acme' }
      const counted = await l.hit(req)
      const info = await l.get(req)
      expect(info).toMatchObject({ limit: 2, remaining: 1, key: counted.info.key, tier: 'free', group: 'acme' })
      expect(info!.key).toBe('group:acme:u1')
      // A string is the stored key when group is a function; without a request there is no
      // tier, so the numbers are against the top-level limit (default 100)
      expect(await l.get('group:acme:u1')).toMatchObject({ limit: 100, remaining: 99, key: 'group:acme:u1' })
    })

    it('a string gets the static group prefix', async () => {
      const l = make({ limit: 3, group: 'api' })
      await l.hit()
      expect(await l.get('u1')).toMatchObject({ key: 'group:api:u1', group: 'api', remaining: 2 })
    })

    it('a string with tiers is reported against the top-level limit', async () => {
      const l = make({ limit: 7, tiers: { pro: { limit: 50 } }, tier: () => 'pro' })
      await l.hit()
      expect(await l.get('u1')).toMatchObject({ limit: 7, remaining: 6 })
      expect(await l.get({ user: 'u1' })).toMatchObject({ limit: 50, remaining: 49, tier: 'pro' })
    })

    it('cost: remaining after the cost counted', async () => {
      const l = make({ limit: 10, cost: 3 })
      await l.hit()
      expect(await l.get('u1')).toMatchObject({ remaining: 7 })
    })

    it('sliding window: the weighted estimate, without counting', async () => {
      const l = make({ limit: 10, window: '1m', algorithm: 'sliding-window' })
      at(30_000)
      await l.hit({ user: 'u1' }, 6)
      at(90_000) // half of the previous window still weighs: 6 * 0.5 = 3
      expect(await l.get('u1')).toMatchObject({ limit: 10, remaining: 7, resetAt: START + 120_000 })
      expect(await l.get('u1')).toMatchObject({ remaining: 7 })
      expect(await l.get('nobody')).toBeNull()
      at(200_000)
      expect(await l.get('u1')).toBeNull()
    })

    it('token bucket: tokens left, never takes one; a full bucket is null', async () => {
      const l = make({ limit: 4, window: '4s', algorithm: 'token-bucket' })
      expect(await l.get('u1')).toBeNull()
      await l.hit({ user: 'u1' }, 3)
      expect(await l.get('u1')).toMatchObject({ limit: 4, remaining: 1, resetIn: 3 })
      expect(await l.get('u1')).toMatchObject({ remaining: 1 })
      expect((await l.hit()).allowed).toBe(true)
      advance(4_000)
      expect(await l.get('u1')).toBeNull()
    })

    it('limits: the rule with the least left', async () => {
      const l = make({ limits: [{ limit: 2, window: '1s', name: 'second' }, { limit: 5, window: '1m', name: 'minute' }] })
      await l.hit()
      expect(await l.get('u1')).toMatchObject({ limit: 2, remaining: 1, policy: 'second' })
      at(1_000)
      await l.hit()
      at(2_000)
      await l.hit()
      at(3_000)
      expect(await l.get('u1')).toMatchObject({ limit: 5, remaining: 2, policy: 'minute' })
    })

    it('reports an active ban', async () => {
      const l = make({ limit: 1, ban: { threshold: 1, duration: '1h' } })
      await l.hit({ user: 'u1' }, 2)
      expect(await l.get('u1')).toMatchObject({ banned: true, remaining: 0, resetIn: 3600 })
    })

    it('a store without peek: ConfigError when get() is called, not at start-up', async () => {
      const inner = memoryStore()
      const store: HitLimitStore = { hit: (k, w, l) => inner.hit(k, w, l), reset: (k) => inner.reset(k) }
      const l = make({ limit: 5 }, store)
      await l.hit()
      await expect(l.get('u1')).rejects.toThrow(ConfigError)
      await expect(l.get('u1')).rejects.toThrow('get() needs a store that supports reading a key without consuming it')
    })
  })

  describe('reset', () => {
    it('clears the counter: get is null, the next request starts fresh', async () => {
      const l = make({ limit: 2 })
      await l.hit({ user: 'u1' }, 3)
      await l.reset('u1')
      expect(await l.get('u1')).toBeNull()
      expect((await l.hit()).info.remaining).toBe(1)
    })

    it('a request resolves the same key the middleware used', async () => {
      const l = make({ limit: 2, group: (req) => req.team ?? 'none' })
      const req = { user: 'u1', team: 'acme' }
      await l.hit(req, 2)
      expect((l.store.peek!('group:acme:u1') as StoreResult).count).toBe(2)
      await l.reset(req)
      expect(l.store.peek!('group:acme:u1')).toBeNull()
    })

    it('clears a ban and the violation count', async () => {
      const l = make({ limit: 1, ban: { threshold: 1, duration: '1h' } })
      await l.hit({ user: 'u1' }, 2)
      expect((await l.hit()).allowed).toBe(false)
      await l.reset('u1')
      expect(await l.get('u1')).toBeNull()
      expect((await l.hit()).allowed).toBe(true)
    })

    const cases: Array<[string, HitLimitOptions<Req>]> = [
      ['sliding window', { limit: 1, window: '1m', algorithm: 'sliding-window' }],
      ['token bucket', { limit: 1, window: '1h', algorithm: 'token-bucket' }],
      ['limits', { limits: [{ limit: 1, window: '1s' }, { limit: 3, window: '1m' }] }],
      ['tiers', { tiers: { free: { limit: 1, window: '10s' } }, tier: () => 'free' }]
    ]
    for (const [name, options] of cases) {
      it(`clears ${name}`, async () => {
        const l = make(options)
        await l.hit({ user: 'u1' }, 2)
        expect((await l.hit()).allowed).toBe(false)
        await l.reset({ user: 'u1' })
        expect(await l.get({ user: 'u1' })).toBeNull()
        expect((await l.hit()).allowed).toBe(true)
      })
    }
  })

  describe('consume', () => {
    // A store whose every call fails, for onStoreError and fallback
    const broken = (): HitLimitStore => {
      const fail = () => { throw new Error('store down') }
      return { supportsCost: true, isSync: true, hit: fail, peek: fail, hitBucket: fail, reset: fail }
    }

    it('counts the key: allowed until the limit, then refused', async () => {
      const l = make({ limit: 3, window: '1m' })
      const results = []
      for (let i = 0; i < 4; i++) results.push(await l.consume('u1'))
      expect(results.map(r => r.allowed)).toEqual([true, true, true, false])
      expect(results.map(r => r.info!.remaining)).toEqual([2, 1, 0, 0])
      for (const r of results) expect(r.info).toMatchObject({ limit: 3, resetIn: 60, resetAt: START + 60_000, key: 'u1' })
    })

    it('a request and consume with the same key share one count, in both orders', async () => {
      const l = make({ limit: 3, window: '1m' })
      await l.hit()
      expect((await l.consume('u1')).info!.remaining).toBe(1)
      expect((await l.hit()).info.remaining).toBe(0)
      expect((await l.consume('u1')).allowed).toBe(false)
      expect((await l.hit()).allowed).toBe(false)
    })

    it('two keys are counted apart', async () => {
      const l = make({ limit: 1 })
      expect((await l.consume('a')).allowed).toBe(true)
      expect((await l.consume('b')).allowed).toBe(true)
      expect((await l.consume('a')).allowed).toBe(false)
    })

    it('cost: counts what is passed; default is the limiter\'s static cost', async () => {
      const l = make({ limit: 5 })
      expect((await l.consume('u1', { cost: 2 })).info).toMatchObject({ remaining: 3, cost: 2 })
      expect(await l.get('u1')).toMatchObject({ remaining: 3 })
      // More than what is left: refused, nothing counted
      expect((await l.consume('u1', { cost: 4 })).allowed).toBe(false)
      expect((await l.consume('u1', { cost: 3 })).info!.remaining).toBe(0)

      const fixed = make({ limit: 10, cost: 3 })
      expect((await fixed.consume('u1')).info!.remaining).toBe(7)
      expect((await fixed.consume('u1', { cost: 1 })).info!.remaining).toBe(6)
    })

    it('a cost that is not a whole number of at least 1 is a ConfigError, before anything is counted', async () => {
      const l = make({ limit: 5 })
      for (const cost of [0, -1, 1.5, NaN, Infinity, '2' as unknown as number]) {
        await expect(l.consume('u1', { cost })).rejects.toThrow(ConfigError)
      }
      await expect(l.consume('u1', { cost: 0 })).rejects.toThrow('consume(): cost must be a whole number of at least 1 (got 0)')
      expect(await l.get('u1')).toBeNull()
    })

    it('never runs key, skip, tier or a cost function, and reports against the top-level limit', async () => {
      const boom = () => { throw new Error('needs a request') }
      const l = make({ limit: 4, key: boom, skip: boom, cost: boom, tiers: { pro: { limit: 50 } }, tier: boom })
      expect((await l.consume('u1')).info).toMatchObject({ limit: 4, remaining: 3 })
    })

    it('get sees the count and reset clears it', async () => {
      const l = make({ limit: 3 })
      await l.consume('u1')
      await l.consume('u1')
      expect(await l.get('u1')).toMatchObject({ remaining: 1 })
      await l.reset('u1')
      expect(await l.get('u1')).toBeNull()
      expect((await l.consume('u1')).info!.remaining).toBe(2)
    })

    it('sliding window: the weighted estimate, shared with requests', async () => {
      const l = make({ limit: 10, window: '1m', algorithm: 'sliding-window' })
      at(30_000)
      await l.hit({ user: 'u1' }, 6)
      at(90_000) // 6 * 0.5 = 3 still weighs
      expect((await l.consume('u1')).info).toMatchObject({ limit: 10, remaining: 6 })
      expect(await l.get('u1')).toMatchObject({ remaining: 6 })
    })

    it('token bucket: takes a token, refused when the bucket is empty', async () => {
      const l = make({ limit: 2, window: '2s', algorithm: 'token-bucket' })
      expect((await l.consume('u1')).allowed).toBe(true)
      expect((await l.consume('u1')).allowed).toBe(true)
      expect((await l.consume('u1')).allowed).toBe(false)
      advance(1_000)
      expect((await l.consume('u1')).allowed).toBe(true)
    })

    it('limits: every rule counts; the answer names the rule with the least left', async () => {
      const l = make({ limits: [{ limit: 2, window: '1s', name: 'second' }, { limit: 3, window: '1m', name: 'minute' }] })
      expect((await l.consume('u1')).info).toMatchObject({ limit: 2, remaining: 1, policy: 'second' })
      expect((await l.consume('u1')).allowed).toBe(true)
      expect((await l.consume('u1')).info).toMatchObject({ policy: 'second', remaining: 0 })
      at(1_000)
      expect((await l.consume('u1')).info).toMatchObject({ limit: 3, remaining: 0, policy: 'minute' })
      expect((await l.consume('u1')).allowed).toBe(false)
    })

    it('ban: violations by consume ban the key; consume is then refused and get reports it', async () => {
      const l = make({ limit: 1, ban: { threshold: 2, duration: '1h' } })
      expect((await l.consume('u1')).allowed).toBe(true)
      expect((await l.consume('u1')).info!.banned).toBeUndefined()
      const banning = await l.consume('u1')
      expect(banning).toMatchObject({ allowed: false, info: { banned: true, resetIn: 3600 } })
      advance(60_001)
      expect(await l.consume('u1')).toMatchObject({ allowed: false, info: { banned: true, remaining: 0 } })
      expect(await l.get('u1')).toMatchObject({ banned: true, remaining: 0 })
      // A request with the same key is banned too
      expect((await l.hit()).info.banned).toBe(true)
    })

    it('a static group adds its prefix, as for a request', async () => {
      const l = make({ limit: 3, group: 'api' })
      await l.hit()
      expect((await l.consume('u1')).info).toMatchObject({ key: 'group:api:u1', group: 'api', remaining: 1 })
    })

    it('a store that fails: allowed with no info by default', async () => {
      const l = make({ limit: 3, store: broken() })
      expect(await l.consume('u1')).toEqual({ allowed: true, info: null })
    })

    it('onStoreError passed to consume decides, and receives the error and the key', async () => {
      const l = make({ limit: 3, store: broken() })
      const seen: Array<[string, string]> = []
      const deny = await l.consume('u1', { onStoreError: (error, key) => { seen.push([error.message, key]); return 'deny' } })
      expect(deny).toEqual({ allowed: false, info: null })
      expect(seen).toEqual([['store down', 'u1']])
      expect(await l.consume('u1', { onStoreError: async () => 'allow' })).toEqual({ allowed: true, info: null })
    })

    it('a limiter with its own onStoreError: consume needs one of its own (that handler takes a request)', async () => {
      const l = make({ limit: 3, onStoreError: () => 'deny' })
      await expect(l.consume('u1')).rejects.toThrow(ConfigError)
      await expect(l.consume('u1')).rejects.toThrow('consume() cannot call the onStoreError option')
      expect(await l.get('u1')).toBeNull()
      expect((await l.consume('u1', { onStoreError: () => 'deny' })).allowed).toBe(true)
    })

    it('fallback: keeps counting in memory while the store fails', async () => {
      const l = make({ limit: 2, store: broken(), fallback: true })
      const first = await l.consume('u1')
      expect(first).toMatchObject({ allowed: true, info: { remaining: 1, fallback: true } })
      expect((await l.consume('u1')).allowed).toBe(true)
      expect((await l.consume('u1')).allowed).toBe(false)
    })

    it('a custom store without cost support: ConfigError for a cost above 1', async () => {
      const inner = memoryStore()
      const store: HitLimitStore = { hit: (k, w, l) => inner.hit(k, w, l), peek: (k) => inner.peek!(k), reset: (k) => inner.reset(k) }
      const l = make({ limit: 5 }, store)
      expect((await l.consume('u1')).info!.remaining).toBe(4)
      await expect(l.consume('u1', { cost: 2 })).rejects.toThrow('consume() with a cost needs a store that supports the cost argument on hit()')
    })
  })

  describe('IPv6 address strings with the default key', () => {
    type IpReq = { ip: string }
    const group = (ip: string, bits: number) => ip.startsWith('2001:db8:abcd:12') ? `2001:db8:abcd:1200::/${bits}` : ip
    const makeDefault = (options: HitLimitOptions<IpReq>) => {
      // What an adapter passes: a default key that already groups IPv6 addresses
      const config = resolveConfig<IpReq>({ limit: 5, window: '1m', ...options }, memoryStore(), (req) => options.ipv6Subnet === false ? req.ip : group(req.ip, 56))
      return { config, ...limiterControls(config) }
    }

    it('get and reset take the raw address and find the network it is counted under', async () => {
      const l = makeDefault({})
      await checkLimit(l.config, { ip: '2001:db8:abcd:12ff::1' })
      await checkLimit(l.config, { ip: '2001:db8:abcd:1201::9' })

      const info = await l.get('2001:db8:abcd:12aa::7')
      expect(info!.key).toBe('2001:db8:abcd:1200::/56')
      expect(info!.remaining).toBe(3)
      // The stored key itself still works
      expect((await l.get('2001:db8:abcd:1200::/56'))!.remaining).toBe(3)

      await l.reset('2001:db8:abcd:12ff::1')
      expect(await l.get('2001:db8:abcd:1200::/56')).toBeNull()
    })

    it('consume counts a raw address under its network, with the requests from it', async () => {
      const l = makeDefault({})
      await checkLimit(l.config, { ip: '2001:db8:abcd:12ff::1' })
      expect((await l.consume('2001:db8:abcd:12aa::7')).info).toMatchObject({ key: '2001:db8:abcd:1200::/56', remaining: 3 })
    })

    it('IPv4 addresses and keys that are not addresses are used as they are', async () => {
      const l = makeDefault({})
      await checkLimit(l.config, { ip: '203.0.113.7' })
      expect((await l.get('203.0.113.7'))!.key).toBe('203.0.113.7')
      await checkLimit(l.config, { ip: '::ffff:203.0.113.7' })
      expect((await l.get('::ffff:203.0.113.7'))!.key).toBe('::ffff:203.0.113.7')
      expect(await l.get('user:42')).toBeNull()
    })

    it('ipv6Subnet: false and a custom key leave the string alone', async () => {
      const off = makeDefault({ ipv6Subnet: false })
      await checkLimit(off.config, { ip: '2001:db8:abcd:12ff::1' })
      expect((await off.get('2001:db8:abcd:12ff::1'))!.key).toBe('2001:db8:abcd:12ff::1')
      expect(await off.get('2001:db8:abcd:12aa::7')).toBeNull()

      const custom = makeDefault({ key: (req) => req.ip })
      await checkLimit(custom.config, { ip: '2001:db8:abcd:12ff::1' })
      expect((await custom.get('2001:db8:abcd:12ff::1'))!.key).toBe('2001:db8:abcd:12ff::1')
      expect(await custom.get('2001:db8:abcd:12aa::7')).toBeNull()
    })
  })

  describe('ban on a custom store', () => {
    const bare = (): HitLimitStore => {
      const inner = memoryStore()
      return { hit: (key, windowMs, limit) => inner.hit(key, windowMs, limit) as StoreResult, reset: (key) => inner.reset(key) }
    }

    it('a store that cannot ban is refused at start-up instead of never banning', () => {
      expect(() => make({ limit: 1, window: '1m', ban: { threshold: 1, duration: '1m' } }, bare())).toThrow(ConfigError)
      expect(() => make({ limit: 1, window: '1m', ban: { threshold: 1, duration: '1m' } }, bare()))
        .toThrow('ban needs a store with isBanned(), recordViolation() and ban()')
      // Without ban the same store is fine
      expect(() => make({ limit: 1, window: '1m' }, bare())).not.toThrow()
    })

    it('hitWithBan alone is enough for the plain fixed window', () => {
      const store: HitLimitStore = { ...bare(), hitWithBan: () => ({ count: 1, resetAt: START + 60_000, banned: false, violations: 0 }) }
      expect(() => make({ limit: 1, window: '1m', ban: { threshold: 1, duration: '1m' } }, store)).not.toThrow()
      expect(() => make({ limit: 1, window: '1m', algorithm: 'sliding-window', ban: { threshold: 1, duration: '1m' } }, store)).toThrow(ConfigError)
    })
  })
}
