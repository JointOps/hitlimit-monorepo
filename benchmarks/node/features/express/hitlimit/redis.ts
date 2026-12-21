// What each 2.0 option costs on hitlimit's Express middleware, Redis store: the same
// mocks and header settings (all off) as node/express/hitlimit/redis.ts, one option
// switched on per variant (see lib/features.ts). hitlimit only, not a comparison.
import Redis from 'ioredis'
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { FEATURE_VARIANTS, type FeatureId } from '../../../../lib/features.js'
import { requireRedis, deletePrefix } from '../../../../lib/algorithms.js'
import { callMiddleware } from '../../../../lib/express.js'
import { hitlimitModule, hitlimitVersion, depVersion } from '../../../../lib/pkg.js'

await requireRedis(Redis, { port: 6379, label: 'Redis' })
const { hitlimit } = await hitlimitModule('hitlimit', 'index.js')
const { redisStore } = await hitlimitModule('hitlimit', 'stores/redis.js')
const PREFIX = 'bench:node-feat-express-hl:'

const ids: FeatureId[] = ['default', 'cost', 'limits', 'fallback', 'queue']

const variants: Variant[] = ids.map((id) => {
  const f = FEATURE_VARIANTS[id]
  const store = redisStore({ url: 'redis://localhost:6379', keyPrefix: `${PREFIX}${id}:` })
  return {
    id,
    label: f.label,
    setup: `hitlimit({ ${f.setup}, store: redisStore(), headers off })`,
    fn: callMiddleware(hitlimit({ ...f.options, store, headers: { standard: false, legacy: false } })),
    cleanup: () => store.shutdown?.()
  }
})

await runVariants({
  suite: 'features',
  framework: 'express',
  library: 'hitlimit',
  store: 'redis',
  runtime: 'node',
  versions: { hitlimit: hitlimitVersion('hitlimit'), ioredis: depVersion('ioredis') },
  variants,
  scenarios: ['multi-ip-10k'],
  cleanup: () => deletePrefix(Redis, 6379, PREFIX)
})
