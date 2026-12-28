import { runKv } from '../../../lib/kv.js'

await runKv('memcached', 'hitlimit', 'node')
