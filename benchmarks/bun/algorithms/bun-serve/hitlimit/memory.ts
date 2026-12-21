// hitlimit-bun's Bun.serve wrapper, hitlimit(options, handler), with each algorithm on the
// memory store. Same request/server mocks, limit, window and header settings (all off) as
// bun/bun-serve/hitlimit/memory.ts; only `algorithm` changes. Each variant has its own store.
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { ALGORITHM_LABELS, LIMIT } from '../../../../lib/algorithms.js'
import { handler, callFetch, blockedFetch } from '../../../../lib/bun-serve.js'
import { hitlimitModule, hitlimitVersion } from '../../../../lib/pkg.js'

const { hitlimit } = await hitlimitModule('hitlimit-bun', 'index.js')
const { memoryStore } = await hitlimitModule('hitlimit-bun', 'stores/memory.js')

const algorithms = ['fixed-window', 'sliding-window', 'token-bucket'] as const

const variants: Variant[] = algorithms.map((algorithm) => {
  const store = memoryStore()
  const blockedStore = memoryStore()
  return {
    id: algorithm,
    label: ALGORITHM_LABELS[algorithm],
    setup: `hitlimit({ algorithm: '${algorithm}', limit: 1000000, window: '1m', store: memoryStore(), headers off }, handler)`,
    fn: callFetch(hitlimit({ algorithm, limit: LIMIT, window: '1m', store, headers: { standard: false, legacy: false } }, handler)),
    blocked: {
      fn: blockedFetch(hitlimit({ algorithm, limit: 1, window: '1m', store: blockedStore, headers: { standard: false, legacy: false, retryAfter: false } }, handler))
    },
    cleanup: () => { store.shutdown?.(); blockedStore.shutdown?.() }
  }
})

await runVariants({
  suite: 'algorithms',
  framework: 'bun-serve',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'hitlimit-bun': hitlimitVersion('hitlimit-bun') },
  variants
})
