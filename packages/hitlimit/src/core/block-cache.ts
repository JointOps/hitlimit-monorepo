import type { HitLimitInfo, HitLimitOptions, HitLimitResult, ResolvedConfig } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'

// blockCache: keys the store has said are blocked, kept in this process until the block
// ends, so a client that keeps knocking costs no store call.

interface Entry {
  /** When the block ends, to the ms: from then on the store is asked again */
  until: number
  /** What Retry-After and the reset headers say */
  resetAt: number
  limit: number
  windowMs: number
  banned: boolean
}

export interface BlockCache {
  /** The live block that also applies to a request of `cost` under `limit` per `windowMs`. */
  find(key: string, limit: number, windowMs: number, cost: number): Entry | undefined
  /**
   * Call before asking the store about a key, and the function it returns once with the
   * answer (`entry` when it is a block to remember). Nothing is remembered when the key was
   * deleted in between: the answer may be from before a reset.
   */
  ask(key: string): (entry?: Entry) => void
  /** Forgets the key, and every answer about it still on its way. */
  delete(key: string): void
}

export function resolveBlockCache(options: HitLimitOptions<any>): BlockCache | null {
  const option = options.blockCache
  if (option === undefined || option === false) return null
  if (option !== true && (option === null || typeof option !== 'object')) {
    throw new ConfigError(`blockCache must be true or { maxKeys } (got ${typeof option === 'string' ? `'${option}'` : String(option)})`)
  }
  const maxKeys = option === true ? 10_000 : option.maxKeys ?? 10_000
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new ConfigError(`blockCache.maxKeys must be a whole number of at least 1 (got ${String(maxKeys)})`)
  }
  // Each of these can free room, or needs the store's answer, before a remembered block ends
  for (const other of ['queue', 'limits', 'skipSuccessfulRequests', 'skipFailedRequests'] as const) {
    if (options[other]) throw new ConfigError(`blockCache cannot be used with ${other}: a request could fit again before the remembered block ends. Remove one of them.`)
  }

  const entries = new Map<string, Entry>()
  // Keys being asked about; delete() drops the record, so that the answers to it are ignored
  const asking = new Map<string, { calls: number }>()
  return {
    find(key, limit, windowMs, cost) {
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      if (Date.now() >= entry.until) {
        entries.delete(key)
        return undefined
      }
      if (entry.banned) return entry
      // The key can have a higher limit now (a limit function, another tier): ask the store
      return cost >= 1 && limit <= entry.limit && windowMs === entry.windowMs ? entry : undefined
    },
    ask(key) {
      let record = asking.get(key)
      if (record === undefined) asking.set(key, (record = { calls: 0 }))
      const mine = record
      mine.calls++
      return (entry) => {
        const current = asking.get(key) === mine
        if (--mine.calls === 0 && current) asking.delete(key)
        if (entry !== undefined && current) add(key, entry)
      }
    },
    delete(key) {
      entries.delete(key)
      asking.delete(key)
    }
  }

  function add(key: string, entry: Entry): void {
    entries.delete(key)
    if (entries.size >= maxKeys) entries.delete(entries.keys().next().value as string)
    entries.set(key, entry)
  }
}

const blockEnds = new WeakMap<HitLimitResult, number>()

/** Records when a blocked result's request would fit, to the ms (`resetAt` is rounded up to seconds). */
export function noteBlockEnd(result: HitLimitResult, at: number): void {
  blockEnds.set(result, at)
}

/** What to remember of a rejection: an entry when it holds for every later request of the key until it ends. */
export function blockOf(config: ResolvedConfig<any>, result: HitLimitResult, limit: number, windowMs: number, cost: number): Entry | undefined {
  const { info } = result
  // The primary store knows nothing of a block decided on the fallback
  if (config.fallback?.usingFallback) return
  if (config.ban) {
    // Rejections before a ban must reach the store: they count towards it. A store without
    // banExpiresAt() cannot say when an existing ban ends, only the request that set it can
    if (!info.banned) return
    if (typeof config.store.banExpiresAt !== 'function' && info.violations === undefined) return
    return { until: info.banExpiresAt!, resetAt: info.banExpiresAt!, limit, windowMs, banned: true }
  }
  if (cost !== 1) return
  return { until: blockEnds.get(result) ?? info.resetAt, resetAt: info.resetAt, limit, windowMs, banned: false }
}

/** The info for a request answered from the cache. */
export function cachedInfo(entry: Entry, limit: number): Pick<HitLimitInfo, 'limit' | 'remaining' | 'resetIn' | 'resetAt' | 'banned' | 'banExpiresAt'> {
  const base = { limit, remaining: 0, resetIn: Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000)), resetAt: entry.resetAt }
  return entry.banned ? { ...base, banned: true, banExpiresAt: entry.resetAt } : base
}
