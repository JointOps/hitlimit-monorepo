import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { RedisStore } from './redis.js'
import type { RedisStoreOptions } from './redis.js'

/** Same options as the Redis store: `url`, `keyPrefix`, `redisOptions`, `client`. */
export type DragonflyStoreOptions = RedisStoreOptions

export function dragonflyStore(options?: DragonflyStoreOptions): HitLimitStore {
  return new RedisStore(options)
}
