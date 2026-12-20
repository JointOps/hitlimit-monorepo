// hitlimit-bun's Bun.serve wrapper with each algorithm on Redis. Same request/server mocks,
// limit, window and header settings (all off) as bun/bun-serve/hitlimit/redis.ts; only
// `algorithm` changes. Each variant has its own store and key prefix.
import Redis from 'ioredis'
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { ALGORITHM_LABELS, LIMIT, requireRedis, deletePrefix } from '../../../../lib/algorithms.js'
import { handler, callFetch } from '../../../../lib/bun-serve.js'
import { hitlimitModule, hitlimitVersion, depVersion } from '../../../../lib/pkg.js'

await requireRedis(Redis, { port: 6379, label: 'Redis' })
const { hitlimit } = await hitlimitModule('hitlimit-bun', 'index.js')
const { redisStore } = await hitlimitModule('hitlimit-bun', 'stores/redis.js')
const PREFIX = 'bench:bun-algo-serve-hl:'

const algorithms = ['fixed-window', 'sliding-window', 'token-bucket'] as const

const variants: Variant[] = algorithms.map((algorithm) => {
  const store = redisStore({ url: 'redis://localhost:6379', keyPrefix: `${PREFIX}${algorithm}:` })
  return {
    id: algorithm,
    label: ALGORITHM_LABELS[algorithm],
    setup: `hitlimit({ algorithm: '${algorithm}', limit: 1000000, window: '1m', store: redisStore(), headers off }, handler)`,
    fn: callFetch(hitlimit({ algorithm, limit: LIMIT, window: '1m', store, headers: { standard: false, legacy: false } }, handler)),
    cleanup: () => store.shutdown?.()
  }
})

await runVariants({
  suite: 'algorithms',
  framework: 'bun-serve',
  library: 'hitlimit',
  store: 'redis',
  runtime: 'bun',
  versions: { 'hitlimit-bun': hitlimitVersion('hitlimit-bun'), ioredis: depVersion('ioredis') },
  variants,
  scenarios: ['multi-ip-10k'],
  cleanup: () => deletePrefix(Redis, 6379, PREFIX)
})
