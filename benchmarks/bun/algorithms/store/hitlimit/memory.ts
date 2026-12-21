// hitlimit's three algorithms on the memory store, store.* called directly.
// See lib/algorithms.ts for exactly what each variant calls.
import { runVariants } from '../../../../lib/runner.js'
import { storeAlgorithmVariants } from '../../../../lib/algorithms.js'
import { hitlimitModule, hitlimitVersion } from '../../../../lib/pkg.js'

const { memoryStore } = await hitlimitModule('hitlimit-bun', 'stores/memory.js')

await runVariants({
  suite: 'algorithms',
  framework: 'store',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'hitlimit-bun': hitlimitVersion('hitlimit-bun') },
  variants: storeAlgorithmVariants(() => memoryStore(), { blocked: true })
})
