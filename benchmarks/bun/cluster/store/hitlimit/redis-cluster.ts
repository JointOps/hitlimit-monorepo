// hitlimit's Redis store on a 3-master Redis Cluster (127.0.0.1:7000-7002), each
// algorithm, store.* called directly (see lib/algorithms.ts). The store creates its own
// ioredis Cluster client from redisStore({ cluster: { nodes } }); every key of one client
// shares a hash tag, so each call is one script on the node that owns the key's slot.
import Redis from 'ioredis'
import { runVariants } from '../../../../lib/runner.js'
import { storeAlgorithmVariants, requireCluster, deletePrefixCluster, CLUSTER_NODES } from '../../../../lib/algorithms.js'
import { hitlimitModule, hitlimitVersion, depVersion } from '../../../../lib/pkg.js'

await requireCluster(Redis)
const { redisStore } = await hitlimitModule('hitlimit-bun', 'stores/redis.js')
const PREFIX = 'bench:bun-cluster-hl:'

await runVariants({
  suite: 'cluster',
  framework: 'store',
  library: 'hitlimit',
  store: 'redis-cluster',
  runtime: 'bun',
  versions: { 'hitlimit-bun': hitlimitVersion('hitlimit-bun'), ioredis: depVersion('ioredis') },
  variants: storeAlgorithmVariants((tag) => redisStore({ cluster: { nodes: CLUSTER_NODES }, keyPrefix: `${PREFIX}${tag}:` }), { blocked: false }),
  scenarios: ['single-ip', 'multi-ip-10k'],
  cleanup: () => deletePrefixCluster(Redis, PREFIX)
})
