import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import { memoryStore } from '../../src/stores/memory.js'
import { redisStore } from '../../src/stores/redis.js'
import { sqliteStore } from '../../src/stores/sqlite.js'
import { describeMultiRegionSuites, type MemberKind } from './multi-region.suite.js'
import { reachable } from './kv.suite.js'

const url = new URL(process.env.REDIS_URL || 'redis://127.0.0.1:6379')
const redis = await reachable(url.hostname, Number(url.port || 6379))
if (process.env.REDIS_URL && !redis) throw new Error('REDIS_URL is set but Redis does not answer')

const prefix = `mr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
let seq = 0
// Without Redis, a second SQLite database takes its place
const kinds: MemberKind[] = [
  { name: 'memory', create: () => memoryStore() },
  redis
    ? { name: 'redis', create: () => redisStore({ url: url.href, keyPrefix: `${prefix}:${seq++}:` }) }
    : { name: 'sqlite', create: () => sqliteStore({ path: ':memory:' }) },
  { name: 'sqlite', create: () => sqliteStore({ path: ':memory:' }) }
]

const t = { describe, it, expect, beforeAll, afterAll }
const bucketExpiresAt = (first: any, key: string) => first.buckets.get(key)?.fullAt ?? null
// Its own file, so that it runs beside the two-member suites
describeMultiRegionSuites(t, kinds, [3], bucketExpiresAt)
