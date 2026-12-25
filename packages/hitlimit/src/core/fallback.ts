import type { HitLimitLogger, HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { memoryStore } from '../stores/memory.js'
import { EVERY_MEMBER, everyMember, type EveryMember } from './members.js'
import { logFallback, logRecovered, logResetFailed } from './log.js'

// The `fallback` option: a store that wraps the configured one and counts on a second store
// while the first is failing.
//
// Circuit breaker, per limiter:
// - closed: every call goes to the primary store. A call that throws or rejects (a timeout
//   is a rejection) is answered by the fallback instead, and opens the circuit.
// - open: calls go straight to the fallback for `retryMs`, so a dead primary does not cost
//   every request its timeout.
// - probing: after `retryMs`, the next call tries the primary (one call: calls made while it
//   is in flight use the fallback). Success closes the circuit; failure opens it again. A
//   probe that has not settled after another `retryMs` is given up on: the next call probes
//   again, and the late answer of the old probe changes nothing.
//
// Refunds (a negative cost: what a blocked or refunded request counted is handed back)
// belong to the store that counted the request, so they follow two extra rules:
// - a refund that fails on the primary is not replayed on the fallback, which never counted
//   the request: it still opens the circuit, and the error goes to the caller (the counters
//   log `hitlimit: refund failed` and leave the request counted);
// - a refund is never the probe: while the circuit is open it goes to the fallback, where
//   the request it belongs to was counted, and the next call that counts probes the primary.
//
// The wrapper only exists when `fallback` is set, so the default configuration never runs
// any of this. A synchronous primary and fallback (memory, SQLite) stay synchronous: a call
// returns a plain value, and a primary that throws is answered by the fallback in the same call.

const CLOSED = 0
const OPEN = 1
const PROBING = 2

// Called through the wrapper when both stores have them. `hit` and `reset` always are.
const OPTIONAL = [
  'peek', 'hitBucket', 'hitSliding', 'hitWithBan', 'isBanned', 'banExpiresAt', 'ban', 'recordViolation'
] as const

type AnyFn = (...args: unknown[]) => unknown

const isThenable = (value: unknown): value is Promise<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as Promise<unknown>).then === 'function'

// hit, hitBucket and hitSliding all take the cost as their 4th argument
const isRefund = (name: string, args: unknown[]): boolean =>
  typeof args[3] === 'number' && args[3] < 0 && (name === 'hit' || name === 'hitBucket' || name === 'hitSliding')

// A fallback answer handed on through a promise: a store may reuse one result object for
// every call (the memory store does), and another request's call could change it before
// the promise's reader runs. Store results are plain { count, resetAt }-style objects.
const detach = (value: unknown): unknown =>
  value !== null && typeof value === 'object' && !isThenable(value) ? { ...(value as object) } : value

/** A store that counts on `fallback` while `primary` fails. */
export interface FallbackStore extends HitLimitStore {
  /** True while calls go to the fallback (the circuit is open, or a probe is in flight). */
  readonly usingFallback: boolean
  /**
   * Where calls go right now, as a number that changes on every switch. Taken before and
   * after counting a request, two equal stamps say which store counted it (see `pinned`).
   */
  stamp(): number
  /**
   * Runs `fn` with every call it makes synchronously sent to the store that counted a
   * request between stamps `from` and `to`: the fallback, or the primary while the circuit
   * is closed. Returns `undefined` without running `fn` when that cannot be known (the
   * routing changed while the request was counted) or the primary counted it and is not in
   * use now. Used for refunds, so they reach the store that counted the request.
   */
  pinned<T>(from: number, to: number, fn: () => T): T | undefined
}

/**
 * Wraps `primary` so that a failing call is answered by `fallback` (see the comment at the
 * top of this file). Every method is offered only when both stores have it, so the start-up
 * capability checks see what both can do.
 */
export function fallbackStore(
  primary: HitLimitStore,
  fallback: HitLimitStore,
  retryMs: number,
  logger?: HitLimitLogger
): FallbackStore {
  let state = CLOSED
  let retryAt = 0
  // Bumped on every switch and on every probe, so a call that started before the last
  // switch and fails afterwards is still answered by the fallback but does not reopen the
  // circuit by itself, and the late answer of a superseded probe is ignored.
  let epoch = 0
  // Set while `pinned` runs: every call goes to this store
  let forced: HitLimitStore | null = null

  const onFallback = (name: string, args: unknown[]): unknown =>
    (fallback as unknown as Record<string, AnyFn>)[name].apply(fallback, args)

  const failed = (error: unknown, startedIn: number, probe: boolean, name: string, args: unknown[]): unknown => {
    if (probe) {
      // A superseded probe changes nothing; the current one reopens the circuit
      if (startedIn === epoch) {
        state = OPEN
        retryAt = Date.now() + retryMs
      }
    } else if (state === CLOSED && startedIn === epoch) {
      state = OPEN
      retryAt = Date.now() + retryMs
      epoch++
      logFallback(logger, error, retryMs)
    }
    // The fallback never counted what this refund gives back
    if (isRefund(name, args)) throw error
    return onFallback(name, args)
  }

  const recovered = (startedIn: number): void => {
    if (startedIn !== epoch) return
    state = CLOSED
    epoch++
    logRecovered(logger)
  }

  const onPrimary = (name: string, args: unknown[], probe: boolean): unknown => {
    const startedIn = epoch
    let result: unknown
    try {
      result = (primary as unknown as Record<string, AnyFn>)[name].apply(primary, args)
    } catch (error) {
      return failed(error, startedIn, probe, name, args)
    }
    if (isThenable(result)) {
      return result.then(
        (value) => { if (probe) recovered(startedIn); return value },
        (error) => detach(failed(error, startedIn, probe, name, args))
      )
    }
    if (probe) recovered(startedIn)
    return result
  }

  const route = (name: string, args: unknown[]): any => {
    if (forced !== null) return (forced as unknown as Record<string, AnyFn>)[name].apply(forced, args)
    if (state === CLOSED) return onPrimary(name, args, false)
    const now = Date.now()
    if (now >= retryAt && !isRefund(name, args)) {
      // First probe, or one in flight for longer than retryMs: (re)try the primary
      state = PROBING
      retryAt = now + retryMs
      epoch++
      return onPrimary(name, args, true)
    }
    return onFallback(name, args)
  }

  const wrapper: FallbackStore = {
    get usingFallback() { return state !== CLOSED },
    // Even while the circuit is closed: the primary answers every call of the epoch
    stamp: () => epoch * 2 + (state === CLOSED ? 0 : 1),
    pinned<T>(from: number, to: number, fn: () => T): T | undefined {
      if (from !== to) return undefined
      let target: HitLimitStore
      if ((from & 1) === 1) target = fallback
      else if (state === CLOSED) target = primary
      else return undefined
      const previous = forced
      forced = target
      try {
        return fn()
      } finally {
        forced = previous
      }
    },
    hit: (...args: unknown[]) => route('hit', args),
    /**
     * Clears the key on both stores, so counts from an earlier outage cannot come back in
     * the next one and counts from before an outage cannot come back after it. While the
     * circuit is closed the primary is called as usual (a failure opens the circuit); while it
     * is open the primary is still tried, outside the circuit breaker, and a failure is
     * logged. Rejects only when every store that was tried failed.
     */
    reset(key: string) {
      let primaryError: unknown
      let fallbackFailed = false
      // Closed: the breaker answers a failing primary with the fallback, as for any call
      const closed = state === CLOSED && forced === null
      const onPrimary = attempt(() => closed ? route('reset', [key]) : primary.reset(key), (error) => { primaryError = error })
      const onFallback = attempt(() => fallback.reset(key), () => { fallbackFailed = true })
      const finish = (first: unknown): void => {
        if (first !== FAILED) return
        // The caller hears about a failure only when nothing was cleared
        if (fallbackFailed) throw primaryError
        logResetFailed(logger, key, primaryError)
      }
      if (isThenable(onPrimary) || isThenable(onFallback)) {
        return Promise.all([onPrimary, onFallback]).then(([first]) => finish(first))
      }
      finish(onPrimary)
    },
    shutdown() {
      const pending = [primary.shutdown?.(), fallback.shutdown?.()].filter(isThenable)
      if (pending.length > 0) return Promise.all(pending).then(() => undefined)
    }
  } as FallbackStore

  if (primary.isSync === true && fallback.isSync === true) (wrapper as { isSync?: boolean }).isSync = true
  if (primary.supportsCost === true && fallback.supportsCost === true) wrapper.supportsCost = true
  for (const name of OPTIONAL) {
    if (typeof primary[name] === 'function' && typeof fallback[name] === 'function') {
      (wrapper as unknown as Record<string, AnyFn>)[name] = (...args: unknown[]) => route(name, args)
    }
  }
  const every = everyMember(primary)
  if (every !== undefined) {
    // Every member of the primary, or, when it is failing, one run through the breaker as usual
    const viaBreaker: HitLimitStore = { ...wrapper }
    ;(wrapper as { [EVERY_MEMBER]?: EveryMember })[EVERY_MEMBER] = run =>
      state === CLOSED ? every(run).catch(() => run(viaBreaker)) : run(viaBreaker)
  }
  return wrapper
}

const FAILED = Symbol('failed')

/** Runs `run`; a throw or rejection is passed to `onError` and turns into `FAILED`. */
function attempt(run: () => unknown, onError: (error: unknown) => void): unknown {
  const fail = (error: unknown) => { onError(error); return FAILED }
  try {
    const done = run()
    return isThenable(done) ? done.then(() => undefined, fail) : done
  } catch (error) {
    return fail(error)
  }
}

const show = (value: unknown) => typeof value === 'string' ? `'${value}'` : String(value)

/**
 * The `fallback` and `fallbackRetry` options: the fallback store and the retry delay, or
 * null when there is no fallback. Throws a `ConfigError` for a value that cannot work.
 * `parseRetry` turns `fallbackRetry` into ms (throwing a `ConfigError` itself).
 */
export function resolveFallbackOption(
  options: HitLimitOptions<any>,
  primary: HitLimitStore,
  parseRetry: (value: string | number) => number
): { store: HitLimitStore; retryMs: number } | null {
  const option = options.fallback
  const off = option === undefined || option === false
  if (off) {
    if (options.fallbackRetry !== undefined) {
      throw new ConfigError('fallbackRetry only applies with fallback. Add fallback: true, or remove fallbackRetry.')
    }
    return null
  }
  const inMemory = option === true || option === 'memory'
  if (!inMemory && !(option !== null && typeof option === 'object' && typeof option.hit === 'function' && typeof option.reset === 'function')) {
    throw new ConfigError(`fallback must be true, 'memory' or a store such as memoryStore() (got ${show(option)})`)
  }
  if (option === primary) {
    throw new ConfigError('fallback is the same store as store, so it would fail at the same time. Use fallback: true for an in-process memory store.')
  }
  const retryMs = parseRetry(options.fallbackRetry ?? '1s')
  // Without a store option the limiter counts in memory already: nothing to fall back from
  if (options.store === undefined) return null
  return { store: inMemory ? memoryStore() : option as HitLimitStore, retryMs }
}
