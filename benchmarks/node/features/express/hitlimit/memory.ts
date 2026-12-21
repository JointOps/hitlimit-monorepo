// What each 2.0 option costs on hitlimit's Express middleware, memory store: the same
// mocks and header settings (all off) as node/express/hitlimit/memory.ts, one option
// switched on per variant (see lib/features.ts). hitlimit only, not a comparison.
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { FEATURE_VARIANTS, type FeatureId } from '../../../../lib/features.js'
import { callMiddleware } from '../../../../lib/express.js'
import { hitlimitModule, hitlimitVersion } from '../../../../lib/pkg.js'

const { hitlimit } = await hitlimitModule('hitlimit', 'index.js')
const { memoryStore } = await hitlimitModule('hitlimit', 'stores/memory.js')

const ids: FeatureId[] = ['default', 'cost', 'cost-fn', 'limits', 'queue']

const variants: Variant[] = ids.map((id) => {
  const f = FEATURE_VARIANTS[id]
  const store = memoryStore()
  return {
    id,
    label: f.label,
    setup: `hitlimit({ ${f.setup}, store: memoryStore(), headers off })`,
    fn: callMiddleware(hitlimit({ ...f.options, store, headers: { standard: false, legacy: false } })),
    cleanup: () => store.shutdown?.()
  }
})

await runVariants({
  suite: 'features',
  framework: 'express',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'node',
  versions: { hitlimit: hitlimitVersion('hitlimit') },
  variants
})
