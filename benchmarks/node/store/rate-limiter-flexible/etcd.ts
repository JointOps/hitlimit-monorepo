import { runKv } from '../../../lib/kv.js'

await runKv('etcd', 'rate-limiter-flexible', 'node')
