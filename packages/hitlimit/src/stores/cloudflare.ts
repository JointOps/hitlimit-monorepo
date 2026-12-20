import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

// Cloudflare Durable Objects: one object per rate limit key (idFromName), so every
// count is made by a single thread in a single place — exact and strongly consistent.
// No dependency on @cloudflare/workers-types: the few shapes used are declared here.

/** The part of a Durable Object's `state.storage` this store uses. */
export interface HitLimitDurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  getAlarm(): Promise<number | null>
  setAlarm(scheduledTime: number | Date): Promise<void>
  deleteAlarm(): Promise<void>
}

/** The part of `DurableObjectState` this store uses. */
export interface HitLimitDurableObjectState {
  storage: HitLimitDurableObjectStorage
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
}

interface StubResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  text(): Promise<string>
}

/** The part of a `DurableObjectNamespace` binding (`env.HITLIMIT`) this store uses. */
export interface HitLimitDurableObjectNamespace {
  idFromName(name: string): any
  get(id: any): { fetch(input: string, init?: { method?: string; body?: string; headers?: Record<string, string> }): Promise<StubResponse> }
}

/** What one object keeps: the window, the ban, the violation count, the token bucket and the sliding window. 0 means none. */
interface Counter {
  /** count */ c: number
  /** window reset time (ms epoch) */ r: number
  /** ban expiry (ms epoch) */ b: number
  /** violations */ v: number
  /** violations reset time (ms epoch) */ vr: number
  /** bucket tokens at `bu`, unrounded */ bt: number
  /** bucket last update (ms epoch) */ bu: number
  /** when the bucket is full again (ms epoch); a missing bucket is a full one */ bf: number
  /** sliding window: index of the current window */ sw: number
  /** sliding window: window length (ms), 0 when there is no sliding state */ sm: number
  /** sliding window: current window's count */ sc: number
  /** sliding window: previous window's count */ sp: number
}

const empty = (): Counter => ({ c: 0, r: 0, b: 0, v: 0, vr: 0, bt: 0, bu: 0, bf: 0, sw: 0, sm: 0, sc: 0, sp: 0 })

type Message =
  | { op: 'hit'; w: number; cost: number }
  | { op: 'peek' }
  | { op: 'bucket'; cap: number; rate: number; cost: number }
  | { op: 'hitWithBan'; w: number; l: number; t: number; d: number }
  | { op: 'sliding'; w: number; l: number; cost: number; win?: number }
  | { op: 'isBanned' }
  | { op: 'banExpiresAt' }
  | { op: 'ban'; d: number }
  | { op: 'violation'; w: number }
  | { op: 'reset' }

const MARKER = 'hitlimit-do'
const STORAGE_KEY = 'hitlimit'

/**
 * The Durable Object that holds one rate limit key. Re-export it from your Worker and
 * bind it in your wrangler config; then pass the binding to {@link durableObjectStore}.
 *
 * @example
 * ```ts
 * export { HitLimitDurableObject } from '@joint-ops/hitlimit/stores/cloudflare'
 * ```
 */
export class HitLimitDurableObject {
  private state: HitLimitDurableObjectState
  private counter: Counter = empty()
  /** When the scheduled cleanup alarm fires (ms epoch), 0 when none is set. */
  private alarmAt = 0
  private ready: Promise<void>

  constructor(state: HitLimitDurableObjectState, _env?: unknown) {
    this.state = state
    this.ready = state.blockConcurrencyWhile(async () => {
      const saved = await state.storage.get<Counter>(STORAGE_KEY)
      if (saved) this.counter = { ...empty(), ...saved }
      this.alarmAt = (await state.storage.getAlarm()) ?? 0
    })
  }

  async fetch(request: { json(): Promise<unknown> }): Promise<Response> {
    let message: Message
    try {
      message = await request.json() as Message
    } catch {
      return reply({ error: 'hitlimit: expected a JSON body from durableObjectStore()' }, 400)
    }
    await this.ready
    // Everything from here to persist() is synchronous, so requests never interleave
    // inside an update even where the runtime would let them.
    const now = Date.now()
    this.expire(now)
    const before = { ...this.counter }
    let result: unknown
    try {
      result = this.apply(message, now)
    } catch (error) {
      return reply({ error: error instanceof Error ? error.message : String(error) }, 400)
    }
    // Storage writes are billed: a read, a denial or a refund of nothing changes nothing,
    // so it writes nothing. (Parts that merely expired need no write either: they read as
    // expired when loaded again, and the alarm deletes the state once all of it has.)
    if (!sameCounter(before, this.counter)) await this.persist(now)
    return reply(result, 200)
  }

  /** Deletes the stored state once everything in it has expired. */
  async alarm(): Promise<void> {
    await this.ready
    this.alarmAt = 0
    await this.persist(Date.now())
  }

  /** Clears the parts of the state that have expired by `now`. */
  private expire(now: number): void {
    const s = this.counter
    if (s.r <= now) { s.c = 0; s.r = 0 }
    if (s.b <= now) s.b = 0
    if (s.vr <= now) { s.v = 0; s.vr = 0 }
    if (s.bf <= now) { s.bt = 0; s.bu = 0; s.bf = 0 }
    if (s.sm !== 0 && (s.sw + 2) * s.sm <= now) { s.sw = 0; s.sm = 0; s.sc = 0; s.sp = 0 }
  }

  private apply(m: Message, now: number): unknown {
    const s = this.counter
    switch (m.op) {
      case 'hit': {
        if (m.cost > 0) {
          if (s.r === 0) s.r = now + m.w
          s.c += m.cost
          return { count: s.c, resetAt: s.r }
        }
        if (s.r === 0) return { count: 0, resetAt: now + m.w }
        if (m.cost < 0) s.c = Math.max(0, s.c + m.cost)
        return { count: s.c, resetAt: s.r }
      }
      case 'peek':
        return s.r === 0 ? null : { count: s.c, resetAt: s.r }
      case 'bucket': {
        // The memory store's token bucket, with the state kept in this object.
        let tokens = m.cap
        if (s.bf !== 0) {
          tokens = s.bt + (now - s.bu) * m.rate
          if (tokens > m.cap) tokens = m.cap
        }
        if (tokens < m.cost) {
          // Denied: nothing is taken (a cost above capacity never fits; it waits a full refill).
          const retryAfterMs = m.cost > m.cap
            ? Math.ceil(m.cap / m.rate)
            : Math.max(1, Math.ceil((m.cost - tokens) / m.rate))
          return { allowed: false, tokens, retryAfterMs }
        }
        if (m.cost === 0) return { allowed: true, tokens, retryAfterMs: 0 }
        tokens -= m.cost
        if (tokens >= m.cap) {
          // Full again (a refund): keep nothing.
          s.bt = 0; s.bu = 0; s.bf = 0
          return { allowed: true, tokens: m.cap, retryAfterMs: 0 }
        }
        s.bt = tokens
        s.bu = now
        s.bf = now + Math.ceil((m.cap - tokens) / m.rate)
        return { allowed: true, tokens, retryAfterMs: 0 }
      }
      case 'hitWithBan': {
        if (s.b !== 0) return { count: 0, resetAt: s.b, banned: true, violations: 0, banExpiresAt: s.b }
        if (s.r === 0) s.r = now + m.w
        s.c += 1
        let banned = false
        let violations = 0
        if (s.c > m.l) {
          if (s.vr === 0) s.vr = now + m.d
          violations = ++s.v
          if (violations >= m.t) {
            s.b = now + m.d
            banned = true
          }
        }
        return { count: s.c, resetAt: s.r, banned, violations, banExpiresAt: banned ? s.b : 0 }
      }
      case 'sliding': {
        // The memory store's sliding window, with the state kept in this object.
        const w = Math.floor(now / m.w)
        const elapsedMs = now - w * m.w
        const known = s.sm === m.w
        let current = known && s.sw === w ? s.sc : 0
        let previous = known && s.sw === w ? s.sp : known && s.sw === w - 1 ? s.sc : 0
        if (m.cost < 0) {
          if (known) {
            const target = m.win ?? w
            if (target === s.sw) s.sc = Math.max(0, s.sc + m.cost)
            else if (target === s.sw - 1) s.sp = Math.max(0, s.sp + m.cost)
            current = s.sw === w ? s.sc : 0
            previous = s.sw === w ? s.sp : s.sw === w - 1 ? s.sc : 0
          }
          return { allowed: true, current, previous, window: w, elapsedMs } satisfies SlidingResult
        }
        const allowed = Math.floor(previous * (1 - elapsedMs / m.w) + (current + m.cost)) <= m.l
        if (allowed && m.cost > 0) {
          current += m.cost
          s.sw = w; s.sm = m.w; s.sc = current; s.sp = previous
        }
        return { allowed, current, previous, window: w, elapsedMs } satisfies SlidingResult
      }
      case 'isBanned':
        return s.b !== 0
      case 'banExpiresAt':
        return s.b !== 0 ? s.b : null
      case 'ban':
        s.b = now + m.d
        return null
      case 'violation':
        if (s.vr === 0) s.vr = now + m.w
        return ++s.v
      case 'reset':
        this.counter = empty()
        return null
      default:
        throw new Error(`hitlimit: unknown operation ${JSON.stringify((m as { op?: unknown }).op)}`)
    }
  }

  /** Saves the state, or deletes it when nothing in it is live; keeps one cleanup alarm. */
  private persist(now: number): Promise<unknown> {
    const s = this.counter
    const expires = Math.max(s.r, s.b, s.vr, s.bf, (s.sw + 2) * s.sm)
    const storage = this.state.storage
    // All calls are issued before any is awaited, so they are applied in this order.
    if (expires <= now) {
      const ops: Promise<unknown>[] = [storage.delete(STORAGE_KEY)]
      if (this.alarmAt !== 0) {
        ops.push(storage.deleteAlarm())
        this.alarmAt = 0
      }
      return Promise.all(ops)
    }
    const ops: Promise<unknown>[] = [storage.put(STORAGE_KEY, { ...s })]
    if (this.alarmAt === 0) {
      // Fires once the latest expiry passes; alarm() reschedules if the key was used since.
      ops.push(storage.setAlarm(expires))
      this.alarmAt = expires
    }
    return Promise.all(ops)
  }
}

function sameCounter(a: Counter, b: Counter): boolean {
  for (const field in a) {
    if (a[field as keyof Counter] !== b[field as keyof Counter]) return false
  }
  return true
}

function reply(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', [MARKER]: '1' }
  })
}

const BINDING_HELP =
  'Bind HitLimitDurableObject in your wrangler config ' +
  '(durable_objects.bindings: [{ name: "HITLIMIT", class_name: "HitLimitDurableObject" }] plus a migration with new_sqlite_classes: ["HitLimitDurableObject"]), ' +
  "re-export it from your Worker (export { HitLimitDurableObject } from '@joint-ops/hitlimit/stores/cloudflare') " +
  'and pass the binding: durableObjectStore(env.HITLIMIT).'

export class DurableObjectStore implements HitLimitStore {
  readonly supportsCost = true
  private namespace: HitLimitDurableObjectNamespace

  constructor(namespace: HitLimitDurableObjectNamespace) {
    if (!namespace || typeof namespace.idFromName !== 'function' || typeof namespace.get !== 'function') {
      throw new ConfigError(`durableObjectStore: expected a Durable Object namespace binding, got ${namespace === undefined ? 'undefined' : typeof namespace}. ${BINDING_HELP}`)
    }
    this.namespace = namespace
  }

  private async call<T>(key: string, message: Message): Promise<T> {
    const stub = this.namespace.get(this.namespace.idFromName(key))
    const response = await stub.fetch('https://hitlimit.do/', {
      method: 'POST',
      body: JSON.stringify(message),
      headers: { 'content-type': 'application/json' }
    })
    if (response.headers.get(MARKER) !== '1') {
      throw new Error(`durableObjectStore: the namespace answered without hitlimit's marker (HTTP ${response.status}), so it is not bound to HitLimitDurableObject. ${BINDING_HELP}`)
    }
    const body = await response.json() as T | { error: string }
    if (!response.ok) {
      throw new Error(`durableObjectStore: ${(body as { error?: string })?.error ?? `HTTP ${response.status}`}`)
    }
    return body as T
  }

  hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    return this.call<StoreResult>(key, { op: 'hit', w: windowMs, cost: cost ?? 1 })
  }

  peek(key: string): Promise<StoreResult | null> {
    return this.call<StoreResult | null>(key, { op: 'peek' })
  }

  hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    return this.call<BucketResult>(key, { op: 'bucket', cap: capacity, rate: refillPerMs, cost })
  }

  hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    return this.call<HitWithBanResult>(key, { op: 'hitWithBan', w: windowMs, l: limit, t: banThreshold, d: banDurationMs })
  }

  hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    // `win` is left out of the JSON when undefined
    return this.call<SlidingResult>(key, { op: 'sliding', w: windowMs, l: limit, cost, win: window })
  }

  isBanned(key: string): Promise<boolean> {
    return this.call<boolean>(key, { op: 'isBanned' })
  }

  banExpiresAt(key: string): Promise<number | null> {
    return this.call<number | null>(key, { op: 'banExpiresAt' })
  }

  async ban(key: string, durationMs: number): Promise<void> {
    await this.call(key, { op: 'ban', d: durationMs })
  }

  recordViolation(key: string, windowMs: number): Promise<number> {
    return this.call<number>(key, { op: 'violation', w: windowMs })
  }

  async reset(key: string): Promise<void> {
    await this.call(key, { op: 'reset' })
  }

  shutdown(): void {
    // Nothing to close: the objects clean up after themselves with an alarm.
  }
}

/**
 * Rate limit store backed by Cloudflare Durable Objects: one object per key, so counts
 * are exact and strongly consistent across every Worker location. Pass the namespace
 * binding of {@link HitLimitDurableObject}.
 *
 * @example
 * ```ts
 * import { createHitLimit } from '@joint-ops/hitlimit/web'
 * import { durableObjectStore } from '@joint-ops/hitlimit/stores/cloudflare'
 * export { HitLimitDurableObject } from '@joint-ops/hitlimit/stores/cloudflare'
 *
 * let limiter
 * export default {
 *   async fetch(request, env) {
 *     limiter ??= createHitLimit({ limit: 100, window: '1m', store: durableObjectStore(env.HITLIMIT) })
 *     return (await limiter.check(request)) ?? new Response('ok')
 *   }
 * }
 * ```
 */
export function durableObjectStore(namespace: HitLimitDurableObjectNamespace): HitLimitStore {
  return new DurableObjectStore(namespace)
}
