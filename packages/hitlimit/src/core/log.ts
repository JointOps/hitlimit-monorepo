import type { HitLimitLogger } from '@joint-ops/hitlimit-types'

// Logger calls. These run only on the blocked path, the store-error path and when a
// ban is applied, never for an allowed request. A logger that throws (or returns a
// promise that rejects) must not break the request, so its errors are swallowed.

function swallow(): void {}

function call(logger: HitLimitLogger, level: 'info' | 'warn', message: string, meta: Record<string, any>): void {
  try {
    const returned = logger[level](message, meta) as unknown
    if (returned !== undefined && typeof (returned as Promise<unknown>).then === 'function') {
      (returned as Promise<unknown>).then(undefined, swallow)
    }
  } catch {
    // ignore: logging must never fail the request
  }
}

/** `info('hitlimit: limit exceeded', { key, limit, resetIn })` on a 429 */
export function logBlocked(logger: HitLimitLogger | undefined, key: string, limit: number, resetIn: number): void {
  if (logger !== undefined) call(logger, 'info', 'hitlimit: limit exceeded', { key, limit, resetIn })
}

/** `warn('hitlimit: store error', { error, action })` whenever `onStoreError` decided */
export function logStoreError(logger: HitLimitLogger | undefined, error: unknown, action: 'allow' | 'deny'): void {
  if (logger !== undefined) call(logger, 'warn', 'hitlimit: store error', { error, action })
}

/** `warn('hitlimit: banned', { key, banExpiresAt })` when a request causes a ban */
export function logBan(logger: HitLimitLogger | undefined, key: string, banExpiresAt: number): void {
  if (logger !== undefined) call(logger, 'warn', 'hitlimit: banned', { key, banExpiresAt })
}

// Set-up warnings printed with console.warn (no logger configured), once per process each
const printed = new Set<string>()

/**
 * A warning about how hitlimit is set up (not about one request). Goes to
 * `logger.warn(message, meta)` when a logger is configured; otherwise it is printed with
 * `console.warn` once per process. Callers send it once per limiter.
 */
export function logSetupWarning(logger: HitLimitLogger | undefined, message: string, meta: Record<string, any> = {}): void {
  if (logger !== undefined) {
    call(logger, 'warn', message, meta)
    return
  }
  if (printed.has(message)) return
  printed.add(message)
  console.warn(message)
}
