// hitlimit's three algorithms on Redis, store.* called directly. Each algorithm is one
// Lua script call (EVALSHA) per request. See lib/algorithms.ts for the exact calls.
import Redis from 'ioredis'
import { runVariants } from '../../../../lib/runner.js'
import { storeAlgorithmVariants, requireRedis, deletePrefix } from '../../../../lib/algorithms.js'
import { hitlimitModule, hitlimitVersion, depVersion } from '../../../../lib/pkg.js'

await requireRedis(Redis, { port: 6379, label: 'Redis' })
const { redisStore } = await hitlimitModule('hitlimit-bun', 'stores/redis.js')
const PREFIX = 'bench:bun-algo-store-hl:'

await runVariants({
  suite: 'algorithms',
  framework: 'store',
  library: 'hitlimit',
  store: 'redis',
  runtime: 'bun',
  versions: { 'hitlimit-bun': hitlimitVersion('hitlimit-bun'), ioredis: depVersion('ioredis') },
  variants: storeAlgorithmVariants((tag) => redisStore({ url: 'redis://localhost:6379', keyPrefix: `${PREFIX}${tag}:` }), { blocked: false }),
  // One call at a time is a Redis round-trip each; the 10K-key scenario (with 16 and 64
  // calls in flight) carries the comparison, so the network files skip the other two.
  scenarios: ['multi-ip-10k'],
  cleanup: () => deletePrefix(Redis, 6379, PREFIX)
})
