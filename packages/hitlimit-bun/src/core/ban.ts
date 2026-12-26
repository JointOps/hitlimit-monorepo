import type { HitLimitInfo, ResolvedConfig } from '@joint-ops/hitlimit-types'
import { logBan, logHook } from './log.js'
import { banEnd } from './strategy.js'

// What happens to a rejected request with `ban`: its violation is recorded and, at the
// threshold, the key is banned. The plain option uses the calls 2.0.0 made. With `backoff`
// or `onBan` exactly one request must set each ban (a second write could shorten a longer
// ban, or call the hook twice), so the request that sets it claims it first, with the
// store's atomic violation counter.
//
// Repeats: each ban leaves a marker for its place in the row (1st, 2nd, ...), stored as a
// ban on a key of its own that lasts `maxDuration` longer than the ban itself. The next ban
// goes one past the highest marker still there.

// How long a claim holds: long enough for the requests of the same burst, and short, so that
// when the store fails while the ban is set, a later rejection sets it
const CLAIM_MS = 10_000
const claimKey = (key: string) => 'ban-claim:' + key
const repeatKey = (key: string, level: number) => `ban-repeat:${level}:${key}`

/** Every extra key a banned `key` uses, for reset(). Empty without `backoff` and `onBan`. */
export function banKeys(config: ResolvedConfig<any>, key: string): string[] {
  if (!config.ban || !usesBanPolicy(config)) return []
  const keys = [claimKey(key)]
  for (let level = 1; level <= (config.ban.levels ?? 0); level++) keys.push(repeatKey(key, level))
  return keys
}

/** True with `ban.backoff` or `onBan`: the limiter then sets bans itself, not the store's `hitWithBan`. */
export function usesBanPolicy(config: ResolvedConfig<any>): boolean {
  return !!config.ban && (config.ban.levels !== undefined || !!config.onBan)
}

/** After a ban set by hand, which may end before the claim of an earlier ban: the next one can be set again. */
export async function releaseClaim(config: ResolvedConfig<any>, key: string): Promise<void> {
  if (usesBanPolicy(config)) await config.store.reset(claimKey(key))
}

/** Records the violation of a rejected request and bans the key at the threshold, filling in `info`. */
export async function recordRejection<TRequest>(
  config: ResolvedConfig<TRequest>, req: TRequest, key: string, info: HitLimitInfo, now: number
): Promise<void> {
  const store = config.store
  const ban = config.ban
  if (!ban || !store.recordViolation) return
  const violations = await store.recordViolation(key, ban.durationMs)
  info.violations = violations
  if (violations < ban.threshold || !store.ban) return

  let duration = ban.durationMs
  if (usesBanPolicy(config)) {
    if (await store.recordViolation(claimKey(key), Math.min(CLAIM_MS, ban.durationMs)) !== 1) {
      // Another request of the same burst is setting this ban
      const ends = await banEnd(store, key, ban.durationMs)
      if (ends !== null) setBanned(info, ends, now)
      return
    }
    try {
      const level = ban.levels === undefined ? 0 : await nextLevel(config, key, ban.levels)
      if (level > 0) duration = durationAt(ban, level)
      await store.ban(key, duration)
      if (level > 0) await leaveMarker(config, key, level, duration + ban.maxDurationMs!)
    } catch (error) {
      // Not banned: let the next violation try again
      try { await store.reset(claimKey(key)) } catch { /* the first error is the one to report */ }
      throw error
    }
  } else {
    await store.ban(key, duration)
  }
  setBanned(info, now + duration, now)
  logBan(config.logger, key, now + duration)
  if (config.onBan) callHook(config, req, { key, duration, expiresAt: now + duration })
}

function setBanned(info: HitLimitInfo, ends: number, now: number): void {
  info.banned = true
  info.banExpiresAt = ends
  info.resetAt = ends
  info.resetIn = Math.max(0, Math.ceil((ends - now) / 1000))
}

const durationAt = (ban: NonNullable<ResolvedConfig['ban']>, level: number): number =>
  Math.min(Math.round(ban.durationMs * ban.backoff! ** (level - 1)), ban.maxDurationMs!)

// 1 for a first ban. A store that fails here must not cost the ban itself: it gets the base duration
async function nextLevel(config: ResolvedConfig<any>, key: string, levels: number): Promise<number> {
  try {
    const markers = await Promise.all(Array.from({ length: levels }, (_, i) => banEnd(config.store, repeatKey(key, i + 1), 0)))
    let highest = 0
    markers.forEach((ends, i) => { if (ends !== null) highest = i + 1 })
    return Math.min(highest + 1, levels)
  } catch (error) {
    logHook(config.logger, 'hitlimit: could not read earlier bans', { key, error })
    return 1
  }
}

async function leaveMarker(config: ResolvedConfig<any>, key: string, level: number, durationMs: number): Promise<void> {
  try {
    await config.store.ban!(repeatKey(key, level), durationMs)
  } catch (error) {
    logHook(config.logger, 'hitlimit: could not remember this ban', { key, error })
  }
}

function callHook<TRequest>(config: ResolvedConfig<TRequest>, req: TRequest, info: { key: string; duration: number; expiresAt: number }): void {
  const failed = (error: unknown) => logHook(config.logger, 'hitlimit: onBan failed', { key: info.key, error })
  try {
    const done = config.onBan!(info, req) as unknown
    if (done !== null && typeof done === 'object' && typeof (done as Promise<unknown>).then === 'function') (done as Promise<unknown>).then(undefined, failed)
  } catch (error) {
    failed(error)
  }
}
