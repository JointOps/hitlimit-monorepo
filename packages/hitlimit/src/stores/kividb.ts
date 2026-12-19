import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { RedisStore } from './redis.js'
import type { RedisStoreOptions } from './redis.js'

/** Same options as the Redis store: `url`, `keyPrefix`, `redisOptions`, `client`. */
export type KiviDBStoreOptions = RedisStoreOptions

/**
 * KiviDB store. KiviDB speaks the Redis protocol, so this reuses the Redis store.
 * The server must be a Lua-enabled build (the `-lua` or `-full` image): the default
 * build rejects EVAL and every hit would fail.
 */
export function kividbStore(options?: KiviDBStoreOptions): HitLimitStore {
  return new RedisStore(options)
}
