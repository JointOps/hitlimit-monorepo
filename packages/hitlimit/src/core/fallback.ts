import type { HitLimitLogger, HitLimitOptions, HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { memoryStore } from '../stores/memory.js'
import { logFallback, logRecovered } from './log.js'

// The `fallback` option: a store that wraps the configured one and counts on a second store
// while the first is failing.
//
// Circuit breaker, per limiter:
// - closed: every call goes to the primary store. A call that throws or rejects (a timeout
//   is a rejection) is answered by the fallback instead, and opens the circuit.
// - open: calls go straight to the fallback for `retryMs`, so a dead primary does not cost
//   every request its timeout.
// - probing: after `retryMs`, the next call tries the primary (one call: calls made while it
//   is in flight use the fallback). Success closes the circuit; failure opens it again.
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

/** A store that counts on `fallback` while `primary` fails. */
export interface FallbackStore extends HitLimitStore {
  /** True while calls go to the fallback (the circuit is open, or a probe is in flight). */
  readonly usingFallback: boolean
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
  // Bumped on every switch, so a call that started before the last recovery and fails
  // afterwards is still answered by the fallback but does not reopen the circuit by itself.
  let epoch = 0

  const onFallback = (name: string, args: unknown[]): unknown =>
    (fallback as unknown as Record<string, AnyFn>)[name].apply(fallback, args)

  const failed = (error: unknown, startedIn: number, probe: boolean, name: string, args: unknown[]): unknown => {
    if (probe) {
      state = OPEN
      retryAt = Date.now() + retryMs
    } else if (state === CLOSED && startedIn === epoch) {
      state = OPEN
      retryAt = Date.now() + retryMs
      epoch++
      logFallback(logger, error, retryMs)
    }
    return onFallback(name, args)
  }

  const recovered = (): void => {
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
        (value) => { if (probe) recovered(); return value },
        (error) => failed(error, startedIn, probe, name, args)
      )
    }
    if (probe) recovered()
    return result
  }

  const route = (name: string, args: unknown[]): any => {
    if (state === CLOSED) return onPrimary(name, args, false)
    if (state === OPEN && Date.now() >= retryAt) {
      state = PROBING
      return onPrimary(name, args, true)
    }
    return onFallback(name, args)
  }

  const wrapper: FallbackStore = {
    get usingFallback() { return state !== CLOSED },
    hit: (...args: unknown[]) => route('hit', args),
    /**
     * Clears the key on the store in use and, always, on the fallback, so counts from an
     * earlier outage cannot come back in the next one.
     */
    reset(key: string) {
      const done = route('reset', [key])
      let also: unknown
      try {
        also = fallback.reset(key)
      } catch {
        // the store in use was reset; a failing fallback reset is not the caller's problem
      }
      if (isThenable(also)) also = also.then(undefined, () => {})
      if (isThenable(done) || isThenable(also)) return Promise.all([done, also]).then(() => undefined)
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
  return wrapper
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
