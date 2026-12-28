import { runKv } from '../../../lib/kv.js'

await runKv('memcached', 'rate-limiter-flexible', 'node')
