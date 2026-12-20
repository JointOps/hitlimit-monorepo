// hitlimit's Express middleware with each algorithm, Redis store. Same mocks, limit,
// window and header settings (all off) as node/express/hitlimit/redis.ts; only
// `algorithm` changes. Each variant has its own store and key prefix.
import Redis from 'ioredis'
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { ALGORITHM_LABELS, LIMIT, requireRedis, deletePrefix } from '../../../../lib/algorithms.js'
import { callMiddleware } from '../../../../lib/express.js'
import { hitlimitModule, hitlimitVersion, depVersion } from '../../../../lib/pkg.js'

await requireRedis(Redis, { port: 6379, label: 'Redis' })
const { hitlimit } = await hitlimitModule('hitlimit', 'index.js')
const { redisStore } = await hitlimitModule('hitlimit', 'stores/redis.js')
const PREFIX = 'bench:node-algo-express-hl:'

const algorithms = ['fixed-window', 'sliding-window', 'token-bucket'] as const

const variants: Variant[] = algorithms.map((algorithm) => {
  const store = redisStore({ url: 'redis://localhost:6379', keyPrefix: `${PREFIX}${algorithm}:` })
  return {
    id: algorithm,
    label: ALGORITHM_LABELS[algorithm],
    setup: `hitlimit({ algorithm: '${algorithm}', limit: 1000000, window: '1m', store: redisStore(), headers off })`,
    fn: callMiddleware(hitlimit({ algorithm, limit: LIMIT, window: '1m', store, headers: { standard: false, legacy: false } })),
    cleanup: () => store.shutdown?.()
  }
})

await runVariants({
  suite: 'algorithms',
  framework: 'express',
  library: 'hitlimit',
  store: 'redis',
  runtime: 'node',
  versions: { hitlimit: hitlimitVersion('hitlimit'), ioredis: depVersion('ioredis') },
  variants,
  scenarios: ['multi-ip-10k'],
  cleanup: () => deletePrefix(Redis, 6379, PREFIX)
})
