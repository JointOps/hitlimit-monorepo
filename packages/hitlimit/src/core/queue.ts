import type { ResolvedConfig } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

// The `queue` option: a request that would be blocked waits in this process until it fits.
//
// Waiters are kept per limiter and per key, in arrival order. Only the first one (the head)
// re-checks the limit: it sleeps until the time its blocked check said it would fit
// (`retryAt`, exact to the ms for the token bucket and the sliding window; the window's end
// for the fixed window), checks again, and either goes through or sleeps again within what
// is left of its `maxWait`. When the head leaves, the next waiter checks straight away.
// Waiters behind the head only hold a timer for their own `maxWait`.
//
// Whether a request may wait at all is decided up front: fewer than `maxQueue` requests may
// be waiting for the key, and a request that is certain not to fit within `maxWait` is
// rejected straight away. Certain means: its own blocked check says so, or the head's does,
// or (token bucket, fixed window) the head's wait plus the room every waiter ahead needs
// says so. Otherwise it may still wait up to `maxWait` and be rejected then (others may
// take the room first, such as other processes sharing the store).
//
// Blocked checks count nothing (the counters give back what a blocked request counted), so
// a request is counted once: by the check that lets it through. Configs without `queue`
// never reach this file.
//
// `algorithm: 'leaky-bucket'` also holds back requests that do fit (`pause`): each one leaves
// when the requests before it have drained, so they go on evenly spaced.

/**
 * Lets the adapter tell the queue that the client went away: called with `cancel` when a
 * request starts to wait, it arranges for `cancel()` to run on disconnect and returns a
 * function that stops listening.
 */
export type AbortHook = (cancel: () => void) => () => void

/** What the queue reads from a check. Blocked when `count > limit`. */
export interface QueueDecision {
  count: number
  limit: number
  /** When the counter resets (whole seconds for a blocked sliding window or token bucket) */
  resetAt: number
  /** When a blocked request would fit, to the ms, when the counter knows it (else `resetAt`) */
  retryAt?: number
}

export interface QueueOutcome<D> {
  /** The last check: allowed, or the decision to reject with */
  decision: D
  /** True when the request waited in the queue */
  waited: boolean
  /** True when the client went away while waiting */
  dropped: boolean
}

/**
 * The earliest time a request could fit, when the algorithm can tell from its place in the
 * line: the head fits at `retryAt` with cost `headCost`; `units` is the cost of every other
 * waiter ahead plus the request's own.
 */
export type QueueEstimate = (retryAt: number, headCost: number, units: number) => number

/** How a waiting request is checked again. */
export interface QueueCheck<D extends QueueDecision> {
  /** Counts the request again and returns the new decision */
  check: () => Promise<D>
  /** What the request costs (for `estimate`) */
  cost: number
  /** Gives back what an allowed `check` counted, when the client left while it ran */
  release?: (decision: D) => unknown
  /** See {@link QueueEstimate}; without it only the head's wait is known */
  estimate?: QueueEstimate
}

type Timer = ReturnType<typeof setTimeout>

interface Waiter<D extends QueueDecision> {
  check: () => Promise<D>
  release: ((decision: D) => unknown) | undefined
  cost: number
  deadline: number
  retryAt: number
  last: D
  timer: Timer | undefined
  stop: (() => void) | undefined
  checking: boolean
  aborted: boolean
  settled: boolean
  /** Leaves the line (clears the timer and the abort listener; the next waiter moves up) */
  remove: () => void
  /** Leaves the line and resolves */
  finish: (decision: D, dropped: boolean) => void
  reject: (error: unknown) => void
}

type Line = Waiter<any>[]

const lines = new WeakMap<object, Map<string, Line>>()

// setTimeout keeps at most 2^31 - 1 ms; a longer wait is re-armed when it fires
const MAX_DELAY = 2147483647

function later(fn: () => void, ms: number): Timer {
  const timer = setTimeout(fn, Math.min(MAX_DELAY, Math.max(0, ms)))
  // Waiting requests keep their own sockets open; the timer alone must not keep a process alive
  const t = timer as unknown as { unref?: () => void }
  if (typeof t === 'object' && t !== null && typeof t.unref === 'function') t.unref()
  return timer
}

const noop = () => {}

const waitUntil = (d: QueueDecision) => d.retryAt ?? d.resetAt
const allowed = (d: QueueDecision) => d.count <= d.limit

/** Leaky bucket: how many requests are counted and paused, per key */
const paused = new WeakMap<object, Map<string, number>>()

/** Requests that do not fit yet and wait in line for `key`; a new one must not overtake them. */
export function inLine(config: ResolvedConfig<any>, key: string): number {
  return lines.get(config)?.get(key)?.length ?? 0
}

/** Number of requests held back for `key` (or for every key) on this config's queue. */
export function waiting(config: ResolvedConfig<any>, key?: string): number {
  if (key !== undefined) return inLine(config, key) + (paused.get(config)?.get(key) ?? 0)
  let n = 0
  for (const line of lines.get(config)?.values() ?? []) n += line.length
  for (const count of paused.get(config)?.values() ?? []) n += count
  return n
}

/**
 * Leaky bucket: holds a request that was counted until `until` (ms timestamp). Resolves with
 * true when the client went away first.
 */
export function pause(config: ResolvedConfig<any>, key: string, until: number, abort?: AbortHook): Promise<boolean> {
  let byKey = paused.get(config)
  if (byKey === undefined) paused.set(config, byKey = new Map())
  const counts = byKey
  counts.set(key, (counts.get(key) ?? 0) + 1)
  return new Promise(resolve => {
    let timer: Timer | undefined
    let stop: (() => void) | undefined
    let done = false
    const finish = (left: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      stop?.()
      const rest = counts.get(key)! - 1
      if (rest === 0) counts.delete(key)
      else counts.set(key, rest)
      resolve(left)
    }
    const sleep = () => {
      timer = later(() => { if (Date.now() < until) sleep(); else finish(false) }, until - Date.now())
    }
    stop = abort?.(() => finish(true))
    if (done) stop?.() // the client had left already
    else sleep()
  })
}

/**
 * Waits until a request that `first` blocked fits, or decides up front that it cannot.
 * `first` is null when the request did not check because others are already waiting for
 * `key` (it must not overtake them). `how.check` counts the request again and returns the
 * new decision. Resolves with the decision that lets the request through or rejects it;
 * rejects only when `check` does (a store error). A decision with `retryAt: Infinity` ends
 * the wait at once (a ban).
 */
export function waitForSlot<D extends QueueDecision>(
  config: ResolvedConfig<any>,
  key: string,
  first: D | null,
  how: QueueCheck<D>,
  abort?: AbortHook,
  /** Leaky bucket: less than the option, for the pause that follows and the requests paused already */
  { maxWaitMs, maxQueue } = config.queue!
): Promise<QueueOutcome<D>> {
  let byKey = lines.get(config)
  if (byKey === undefined) lines.set(config, byKey = new Map())
  const queue = byKey
  const existing = queue.get(key)
  const now = Date.now()
  const deadline = now + maxWaitMs

  // Up front: wait only when the wait fits in maxWait and the line has room
  if (existing !== undefined && existing.length > 0) {
    const head = existing[0] as Waiter<D>
    const decision = first ?? head.last
    if (existing.length >= maxQueue || head.retryAt > deadline || (first !== null && waitUntil(first) > deadline)) {
      return Promise.resolve({ decision, waited: false, dropped: false })
    }
    if (how.estimate !== undefined) {
      let units = how.cost
      for (let i = 1; i < existing.length; i++) units += existing[i].cost
      if (how.estimate(head.retryAt, head.cost, units) > deadline) {
        return Promise.resolve({ decision, waited: false, dropped: false })
      }
    }
  } else if (first === null || waitUntil(first) > deadline || maxQueue < 1) {
    return Promise.resolve({ decision: first as D, waited: false, dropped: false })
  }

  return new Promise<QueueOutcome<D>>((resolve, reject) => {
    let line = queue.get(key)
    if (line === undefined) queue.set(key, line = [])
    const head = line.length === 0
    const w: Waiter<D> = {
      check: how.check,
      release: how.release,
      cost: how.cost,
      deadline,
      retryAt: first !== null ? waitUntil(first) : (line[0] as Waiter<D>).retryAt,
      last: first ?? (line[0] as Waiter<D>).last,
      timer: undefined,
      stop: undefined,
      checking: false,
      aborted: false,
      settled: false,
      remove: noop,
      finish: noop,
      reject
    }
    const ownLine = line
    line.push(w)

    w.remove = () => {
      w.settled = true
      if (w.timer !== undefined) { clearTimeout(w.timer); w.timer = undefined }
      if (w.stop !== undefined) { w.stop(); w.stop = undefined }
      const i = ownLine.indexOf(w)
      if (i === -1) return
      ownLine.splice(i, 1)
      if (ownLine.length === 0) {
        if (queue.get(key) === ownLine) queue.delete(key)
      } else if (i === 0) {
        // The next waiter is now first: it checks straight away
        promote(ownLine[0])
      }
    }
    w.finish = (decision, dropped) => {
      w.remove()
      resolve({ decision, waited: true, dropped })
    }

    if (abort !== undefined) {
      w.stop = abort(() => {
        if (w.settled) return
        if (w.checking) { w.aborted = true; return }
        w.finish(w.last, true)
      })
    }
    if (w.settled) return
    if (head) sleep(w)
    else expireAt(w)
  })
}

// Behind the head: leave with a 429 once maxWait is used up
function expireAt(w: Waiter<any>): void {
  w.timer = later(() => {
    w.timer = undefined
    if (Date.now() < w.deadline) { expireAt(w); return }
    w.finish(w.last, false)
  }, w.deadline - Date.now())
}

// The head: sleep until it should fit, then check
function sleep(w: Waiter<any>): void {
  w.timer = later(() => {
    w.timer = undefined
    if (Date.now() < w.retryAt) { sleep(w); return }
    recheck(w)
  }, w.retryAt - Date.now())
}

function promote(w: Waiter<any>): void {
  if (w.timer !== undefined) { clearTimeout(w.timer); w.timer = undefined }
  recheck(w)
}

function recheck<D extends QueueDecision>(w: Waiter<D>): void {
  w.checking = true
  let pending: Promise<D>
  try {
    pending = w.check()
  } catch (error) {
    pending = Promise.reject(error)
  }
  pending.then(decision => {
    w.checking = false
    if (w.aborted) {
      // The client left while this check ran: what it counted goes back
      if (allowed(decision) && w.release !== undefined) {
        try { w.release(decision) } catch { /* a failed refund is the release's to report */ }
      }
      w.finish(allowed(decision) ? w.last : decision, true)
      return
    }
    if (allowed(decision)) { w.finish(decision, false); return }
    const at = waitUntil(decision)
    w.last = decision
    if (at > w.deadline) { w.finish(decision, false); return }
    w.retryAt = at
    sleep(w)
  }, error => {
    w.checking = false
    w.remove()
    w.reject(error)
  })
}

const dropped = new WeakSet<object>()

/** Marks a result whose client went away while it waited (the adapters do not log it as blocked). */
export function markDropped(result: object): void {
  dropped.add(result)
}

/** True for a result whose client went away while it waited in the queue. */
export function wasDropped(result: object): boolean {
  return dropped.has(result)
}

/** An {@link AbortHook} for a Node response: the client went away when it closes before finishing. */
export function closeHook(res: {
  once(event: 'close', listener: () => void): unknown
  removeListener(event: 'close', listener: () => void): unknown
  destroyed?: boolean
} | null | undefined): AbortHook | undefined {
  if (res == null || typeof res.once !== 'function') return undefined
  return (cancel) => {
    if (res.destroyed === true) { cancel(); return noop }
    res.once('close', cancel)
    return () => { res.removeListener('close', cancel) }
  }
}

/** An {@link AbortHook} for a Web `Request`'s `signal`. */
export function signalHook(signal: AbortSignal | null | undefined): AbortHook | undefined {
  if (signal == null || typeof signal.addEventListener !== 'function') return undefined
  return (cancel) => {
    if (signal.aborted) { cancel(); return noop }
    signal.addEventListener('abort', cancel, { once: true })
    return () => { signal.removeEventListener('abort', cancel) }
  }
}

/**
 * For APIs that return a decision instead of handling the request (`check()`): `queue`
 * needs an adapter that can hold the request, so it fails at start-up naming one.
 */
export function rejectQueue(config: ResolvedConfig<any>, api: string, alternative: string): void {
  if (config.queue) {
    throw new ConfigError(`queue is not available on ${api}, which returns a decision instead of handling the request. ${alternative}`)
  }
}
