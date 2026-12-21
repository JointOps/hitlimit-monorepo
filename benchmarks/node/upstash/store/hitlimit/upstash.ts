// hitlimit's upstashStore, each algorithm, over the Upstash REST API (a local
// Upstash-compatible front). Compared with node/upstash/store/upstash-ratelimit/upstash.ts;
// see lib/upstash.ts for exactly what each side does.
import Redis from 'ioredis'
import { runVariants } from '../../../../lib/runner.js'
import { deletePrefix } from '../../../../lib/algorithms.js'
import { requireUpstash, hitlimitUpstashVariants, UPSTASH_ITERATIONS } from '../../../../lib/upstash.js'
import { hitlimitModule, hitlimitVersion } from '../../../../lib/pkg.js'

await requireUpstash()
const { upstashStore } = await hitlimitModule('hitlimit', 'stores/upstash.js')
const PREFIX = 'bench:node-upstash-hl:'

await runVariants({
  suite: 'upstash',
  framework: 'store',
  library: 'hitlimit',
  store: 'upstash',
  runtime: 'node',
  versions: { hitlimit: hitlimitVersion('hitlimit') },
  variants: hitlimitUpstashVariants(upstashStore, PREFIX),
  scenarios: ['multi-ip-10k'],
  iterations: UPSTASH_ITERATIONS,
  // The REST front stores into the `redis` service (port 6379)
  cleanup: () => deletePrefix(Redis, 6379, PREFIX)
})
