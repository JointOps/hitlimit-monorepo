// @upstash/ratelimit, each algorithm, over the Upstash REST API (a local
// Upstash-compatible front). Compared with node/upstash/store/hitlimit/upstash.ts;
// see lib/upstash.ts for exactly what each side does.
import Redis from 'ioredis'
import { Ratelimit } from '@upstash/ratelimit'
import { Redis as UpstashRedis } from '@upstash/redis'
import { runVariants } from '../../../../lib/runner.js'
import { deletePrefix } from '../../../../lib/algorithms.js'
import { requireUpstash, upstashRatelimitVariants, UPSTASH_ITERATIONS } from '../../../../lib/upstash.js'
import { depVersion } from '../../../../lib/pkg.js'

await requireUpstash()
const PREFIX = 'bench:node-upstash-url:'

await runVariants({
  suite: 'upstash',
  framework: 'store',
  library: 'upstash-ratelimit',
  store: 'upstash',
  runtime: 'node',
  versions: { '@upstash/ratelimit': depVersion('@upstash/ratelimit'), '@upstash/redis': depVersion('@upstash/redis') },
  variants: upstashRatelimitVariants(Ratelimit, UpstashRedis, PREFIX),
  scenarios: ['multi-ip-10k'],
  iterations: UPSTASH_ITERATIONS,
  // The REST front stores into the `redis` service (port 6379)
  cleanup: () => deletePrefix(Redis, 6379, PREFIX)
})
