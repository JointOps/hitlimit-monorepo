// hitlimit's Express middleware with each algorithm, memory store. Same mocks, limit,
// window and header settings (all off) as node/express/hitlimit/memory.ts; only
// `algorithm` changes. Each variant has its own store.
import { runVariants, type Variant } from '../../../../lib/runner.js'
import { ALGORITHM_LABELS, LIMIT } from '../../../../lib/algorithms.js'
import { callMiddleware, blockedMiddleware } from '../../../../lib/express.js'
import { hitlimitModule, hitlimitVersion } from '../../../../lib/pkg.js'

const { hitlimit } = await hitlimitModule('hitlimit', 'index.js')
const { memoryStore } = await hitlimitModule('hitlimit', 'stores/memory.js')

const algorithms = ['fixed-window', 'sliding-window', 'token-bucket'] as const

const variants: Variant[] = algorithms.map((algorithm) => {
  const store = memoryStore()
  const blockedStore = memoryStore()
  return {
    id: algorithm,
    label: ALGORITHM_LABELS[algorithm],
    setup: `hitlimit({ algorithm: '${algorithm}', limit: 1000000, window: '1m', store: memoryStore(), headers off })`,
    fn: callMiddleware(hitlimit({ algorithm, limit: LIMIT, window: '1m', store, headers: { standard: false, legacy: false } })),
    blocked: {
      fn: blockedMiddleware(hitlimit({ algorithm, limit: 1, window: '1m', store: blockedStore, headers: { standard: false, legacy: false, retryAfter: false } }))
    },
    cleanup: () => { store.shutdown?.(); blockedStore.shutdown?.() }
  }
})

await runVariants({
  suite: 'algorithms',
  framework: 'express',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'node',
  versions: { hitlimit: hitlimitVersion('hitlimit') },
  variants
})
