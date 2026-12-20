// What each 2.0 option costs on hitlimit-bun's Bun.serve wrapper, memory store: the same
// request/server mocks and header settings (all off) as bun/bun-serve/hitlimit/memory.ts,
// one option switched on per variant (see lib/features.ts). hitlimit only, not a comparison.
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { FEATURE_VARIANTS, type FeatureId } from '../../../../lib/features.js'
import { handler, callFetch } from '../../../../lib/bun-serve.js'
import { hitlimitModule, hitlimitVersion } from '../../../../lib/pkg.js'

const { hitlimit } = await hitlimitModule('hitlimit-bun', 'index.js')
const { memoryStore } = await hitlimitModule('hitlimit-bun', 'stores/memory.js')

const ids: FeatureId[] = ['default', 'cost', 'cost-fn', 'limits', 'queue']

const variants: Variant[] = ids.map((id) => {
  const f = FEATURE_VARIANTS[id]
  const store = memoryStore()
  return {
    id,
    label: f.label,
    setup: `hitlimit({ ${f.setup}, store: memoryStore(), headers off }, handler)`,
    fn: callFetch(hitlimit({ ...f.options, store, headers: { standard: false, legacy: false } }, handler)),
    cleanup: () => store.shutdown?.()
  }
})

await runVariants({
  suite: 'features',
  framework: 'bun-serve',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'hitlimit-bun': hitlimitVersion('hitlimit-bun') },
  variants
})
