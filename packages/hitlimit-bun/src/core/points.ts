import type { ResolvedConfig } from '@joint-ops/hitlimit-types'
import { StoreError } from '@joint-ops/hitlimit-types'
import { everyMember } from './members.js'

// penalty and reward on one key and window, with the store calls requests use. A store that
// fails rejects here (nothing is being decided, so there is nothing to fall back to).

// How often to look again when other requests take the room between reading and taking it
const ATTEMPTS = 20

/** Uses up `points`. Sliding window and token bucket: at most what is left, so the key ends at its limit. */
export async function takePoints(config: ResolvedConfig<any>, key: string, limit: number, windowMs: number, points: number): Promise<void> {
  const store = config.store
  const every = everyMember(store)
  if (every !== undefined) return every(member => takePoints({ ...config, store: member }, key, limit, windowMs, points))
  const algorithm = config.algorithm ?? 'fixed-window'
  if (algorithm === 'fixed-window') {
    await store.hit(key, windowMs, limit, points)
    return
  }
  if (limit === 0) return // nothing is ever left
  if (algorithm === 'sliding-window' && typeof store.hitSliding !== 'function') {
    // Counted like a request, then whatever went over the limit is given back
    const now = Date.now()
    const w = Math.floor(now / windowMs)
    const previous = await store.peek!(`${key}:${w - 1}`)
    const weighted = previous === null ? 0 : previous.count * (1 - (now - w * windowMs) / windowMs)
    const { count } = await store.hit(`${key}:${w}`, windowMs * 2, limit, points)
    const over = Math.min(points, Math.floor(weighted + count) - limit)
    if (over > 0) await store.hit(`${key}:${w}`, windowMs * 2, limit, -over)
    return
  }
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (algorithm === 'token-bucket') {
      const rate = limit / windowMs
      const take = Math.min(points, Math.floor((await store.hitBucket!(key, limit, rate, 0)).tokens))
      if (take <= 0 || (await store.hitBucket!(key, limit, rate, take)).allowed) return
    } else {
      const r = await store.hitSliding!(key, windowMs, limit, 0)
      const take = Math.min(points, limit - Math.floor(r.previous * (1 - r.elapsedMs / windowMs) + r.current))
      if (take <= 0 || (await store.hitSliding!(key, windowMs, limit, take)).allowed) return
    }
  }
  throw new StoreError(`penalty: the count for '${key}' kept changing; nothing was taken. Try again.`)
}

/** Gives back `points`, never below nothing used. Sliding window: from the current window first, then the previous one. */
export async function givePoints(config: ResolvedConfig<any>, key: string, limit: number, windowMs: number, points: number): Promise<void> {
  const store = config.store
  const every = everyMember(store)
  if (every !== undefined) return every(member => givePoints({ ...config, store: member }, key, limit, windowMs, points))
  const algorithm = config.algorithm ?? 'fixed-window'
  if (algorithm === 'fixed-window') {
    await store.hit(key, windowMs, limit, -points)
    return
  }
  if (algorithm === 'token-bucket') {
    if (limit > 0) await store.hitBucket!(key, limit, limit / windowMs, -points)
    return
  }
  if (typeof store.hitSliding === 'function') {
    const r = await store.hitSliding(key, windowMs, limit, 0)
    const fromCurrent = Math.min(points, r.current)
    if (fromCurrent > 0) await store.hitSliding(key, windowMs, limit, -fromCurrent, r.window)
    const rest = Math.min(points - fromCurrent, r.previous)
    if (rest > 0) await store.hitSliding(key, windowMs, limit, -rest, r.window - 1)
    return
  }
  const w = Math.floor(Date.now() / windowMs)
  const current = await store.peek!(`${key}:${w}`)
  const fromCurrent = Math.min(points, current === null ? 0 : current.count)
  if (fromCurrent > 0) await store.hit(`${key}:${w}`, windowMs * 2, limit, -fromCurrent)
  if (points > fromCurrent) await store.hit(`${key}:${w - 1}`, windowMs * 2, limit, -(points - fromCurrent))
}
