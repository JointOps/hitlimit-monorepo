// rate-limiter-flexible's RateLimiterRedis on the same 3-master Redis Cluster, with an
// ioredis Cluster client (the client hitlimit's store creates too). rate-limiter-flexible
// implements a fixed window only, so only that variant is measured; it pairs with
// hitlimit's fixed-window variant in node/cluster/store/hitlimit/redis-cluster.ts.
// Same limit and window as every other benchmark: 1,000,000 points per 60 s.
import Redis, { Cluster } from 'ioredis'
import { RateLimiterRedis } from 'rate-limiter-flexible'
import { runVariants } from '../../../../lib/runner.js'
import { ALGORITHM_LABELS, LIMIT, requireCluster, deletePrefixCluster, CLUSTER_NODES } from '../../../../lib/algorithms.js'
import { depVersion } from '../../../../lib/pkg.js'

await requireCluster(Redis)
const PREFIX = 'bench:node-cluster-rlf'
const cluster = new Cluster(CLUSTER_NODES)
const limiter = new RateLimiterRedis({ storeClient: cluster, points: LIMIT, duration: 60, keyPrefix: PREFIX })

await runVariants({
  suite: 'cluster',
  framework: 'store',
  library: 'rate-limiter-flexible',
  store: 'redis-cluster',
  runtime: 'node',
  versions: { 'rate-limiter-flexible': depVersion('rate-limiter-flexible'), ioredis: depVersion('ioredis') },
  variants: [{
    id: 'fixed-window',
    label: ALGORITHM_LABELS['fixed-window'],
    setup: 'new RateLimiterRedis({ storeClient: new Cluster(nodes), points: 1000000, duration: 60 }).consume(key)',
    fn: (key) => limiter.consume(key)
  }],
  scenarios: ['single-ip', 'multi-ip-10k'],
  cleanup: async () => {
    await cluster.quit()
    await deletePrefixCluster(Redis, PREFIX)
  }
})
