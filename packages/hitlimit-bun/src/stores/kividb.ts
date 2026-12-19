import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { RedisStore } from './redis.js'

export interface KiviDBStoreOptions {
  /** KiviDB connection URL. Default: 'redis://localhost:6379' (KiviDB itself listens on 6380 by default) */
  url?: string
  /** Key prefix for all rate limit keys. Default: 'hitlimit:' */
  keyPrefix?: string
}

/**
 * KiviDB store. KiviDB speaks the Redis protocol, so this reuses the Redis store.
 * The server must be a Lua-enabled build (the `-lua` or `-full` image): the default
 * build rejects EVAL and every hit would fail.
 */
export function kividbStore(options?: KiviDBStoreOptions): HitLimitStore {
  return new RedisStore(options)
}
