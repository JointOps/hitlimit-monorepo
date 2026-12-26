import type { HitLimitLogger, HitLimitResult, ResolvedConfig } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { counterFor, receiptOf, ruleKey, usesDefaultCounting, type Receipt } from './strategy.js'
import type { FallbackStore } from './fallback.js'

// skipSuccessfulRequests / skipFailedRequests.
//
// A request is counted when it arrives, so concurrent requests are limited as usual. When
// the config refunds, the full check (checkLimit) keeps a small receipt for each allowed
// request: the key, window, limit and cost it counted, and when. Once the adapter sees the
// response status it calls `settle()`, which gives the cost back when the status says the
// request should not have counted. Blocked requests (429 from hitlimit), skipped requests
// and requests let through after a store error have no receipt and are never refunded.
//
// Configs without the options never reach this file: they keep the adapters' simple path.

export type { Receipt }
export { receiptOf }

const isThenable = (value: unknown): value is Promise<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as Promise<unknown>).then === 'function'

function warn(logger: HitLimitLogger | undefined, message: string, meta: Record<string, unknown>): void {
  if (logger === undefined) return
  try {
    const returned = logger.warn(message, meta) as unknown
    if (isThenable(returned)) returned.then(undefined, () => {})
  } catch {
    // logging must never fail the request
  }
}

/**
 * Gives back what `receipt` counted, for every algorithm:
 * - fixed window: `hit(key, window, limit, -cost)`, unless the counted window has ended
 *   (a new window must not be credited for a request it never counted);
 * - sliding window: the same window that was counted, even if the window has moved on
 *   (with the store's `hitSliding`, the window index the store reported, so a store on its
 *   own clock is refunded in the right window);
 * - token bucket: the tokens go back into the bucket (never above its size);
 * - `limits`: every rule.
 *
 * With `fallback`, the refund goes to the store that counted the request, even if the
 * limiter has switched stores since; it is dropped when that store is the failing one, or
 * when the switch happened while the request was being counted (which store counted it is
 * then unknown). A dropped refund leaves the request counted.
 *
 * Never rejects: a failing store is logged with `logger.warn('hitlimit: refund failed', ...)`.
 */
export function refund(config: ResolvedConfig<any>, receipt: Receipt): Promise<void> {
  const via = receipt.via
  if (via !== undefined && config.fallback) {
    // Every store call below is made synchronously, so all of them reach the pinned store
    return (config.fallback as FallbackStore).pinned(via[0], via[1], () => giveBack(config, receipt)) ?? Promise.resolve()
  }
  return giveBack(config, receipt)
}

function giveBack(config: ResolvedConfig<any>, receipt: Receipt): Promise<void> {
  const logger = config.logger
  const report = (error: unknown) => warn(logger, 'hitlimit: refund failed', { key: receipt.key, error })
  try {
    const now = Date.now()
    const fixed = (config.algorithm ?? 'fixed-window') === 'fixed-window'
    const pending: unknown[] = []
    if (usesDefaultCounting(config)) {
      if (!fixed || now < receipt.resetAt[0]) {
        pending.push(config.store.hit(receipt.key, receipt.windowMs, receipt.limit, -receipt.cost))
      }
    } else {
      const counter = counterFor(config)
      const rules = receipt.rules !== undefined ? receipt.rules : config.limits
      if (rules) {
        rules.forEach((rule, i) => {
          if (fixed && now >= receipt.resetAt[i]) return
          pending.push(counter.refund(ruleKey(receipt.key, rule), rule.windowMs, rule.limit, receipt.cost, receipt.at, receipt.windows?.[i]))
        })
      } else if (!fixed || now < receipt.resetAt[0]) {
        pending.push(counter.refund(receipt.key, receipt.windowMs, receipt.limit, receipt.cost, receipt.at, receipt.windows?.[0]))
      }
    }
    const waits = pending.filter(isThenable)
    if (waits.length === 0) return Promise.resolve()
    return Promise.all(waits).then(() => undefined, report)
  } catch (error) {
    report(error)
    return Promise.resolve()
  }
}

/**
 * The response for a request with `receipt` has been sent with `status`: refunds it when
 * the config says so (`skipSuccessfulRequests`: not a failure; `skipFailedRequests`: a
 * failure). Never throws or rejects; an `isFailure` that throws is logged and nothing is refunded.
 */
export function settle(config: ResolvedConfig<any>, receipt: Receipt, status: number): Promise<void> {
  let give: boolean
  try {
    give = config.refundWhen!(status)
  } catch (error) {
    warn(config.logger, 'hitlimit: isFailure threw', { key: receipt.key, status, error })
    return Promise.resolve()
  }
  return give ? refund(config, receipt) : Promise.resolve()
}

/** {@link settle} for a result from checkLimit; nothing happens when it has no receipt. */
export function settleResult(config: ResolvedConfig<any>, result: HitLimitResult, status: number): Promise<void> {
  const receipt = receiptOf(result)
  return receipt === undefined ? Promise.resolve() : settle(config, receipt, status)
}

/** The parts of a Node `ServerResponse` (or any `EventEmitter` with a status code) used here. */
export interface FinishableResponse {
  statusCode: number
  writableFinished?: boolean
  once(event: 'finish' | 'close', listener: () => void): unknown
  removeListener(event: 'finish' | 'close', listener: () => void): unknown
}

/**
 * Settles `receipt` when a Node response finishes. A response closed before it finished
 * (the client disconnected) is not refunded. Either way both listeners are removed.
 * (Mock responses, such as the one h3 v1 uses for web requests, may emit 'close' before
 * 'finish'; `writableFinished` tells a finished response from an aborted one.)
 */
export function settleOnFinish(config: ResolvedConfig<any>, receipt: Receipt, res: FinishableResponse): void {
  const onFinish = () => {
    res.removeListener('close', onClose)
    settle(config, receipt, res.statusCode)
  }
  const onClose = () => {
    res.removeListener('finish', onFinish)
    if (res.writableFinished === true) settle(config, receipt, res.statusCode)
  }
  res.once('finish', onFinish)
  res.once('close', onClose)
}

/** Records receipts by request for adapters that see the request and the response at different times. */
export function receiptBook<TKey extends object>(): {
  keep(request: TKey, result: HitLimitResult): void
  take(request: TKey): Receipt | undefined
} {
  const book = new WeakMap<TKey, Receipt>()
  return {
    keep(request, result) {
      const receipt = receiptOf(result)
      if (receipt !== undefined) book.set(request, receipt)
    },
    take(request) {
      const receipt = book.get(request)
      if (receipt !== undefined) book.delete(request)
      return receipt
    }
  }
}

const NO_REFUNDS =
  'refund() needs skipSuccessfulRequests or skipFailedRequests: without them requests are not tracked for refunds. ' +
  'Add one of the options, or use skip to let requests through without counting them.'

/**
 * `refund(request, status?)` for APIs that never see the response (`createHitLimit().check()`):
 * `keep` records the receipt of an allowed request, `refund` settles it with a status, or
 * refunds it unconditionally without one. A request is refunded at most once.
 */
export function refundControl<TRequest extends object>(config: ResolvedConfig<any>): {
  keep(request: TRequest, result: HitLimitResult): void
  refund(request: TRequest, status?: number): Promise<void>
} {
  if (!config.refundWhen) {
    return {
      keep() {},
      refund() { throw new ConfigError(NO_REFUNDS) }
    }
  }
  const book = receiptBook<TRequest>()
  return {
    keep: book.keep,
    refund(request, status) {
      const receipt = book.take(request)
      if (receipt === undefined) return Promise.resolve()
      return status === undefined ? refund(config, receipt) : settle(config, receipt, status)
    }
  }
}

/** The status an error thrown by a handler stands for: its own `status`/`statusCode`, else 500. */
export function statusOfError(error: unknown): number {
  const e = error as { status?: unknown; statusCode?: unknown } | null
  const status = e != null && typeof e === 'object' ? (e.status ?? e.statusCode) : undefined
  return typeof status === 'number' && status >= 100 && status <= 599 ? status : 500
}
