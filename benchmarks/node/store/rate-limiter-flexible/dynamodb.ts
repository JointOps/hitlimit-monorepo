import { runKv } from '../../../lib/kv.js'

await runKv('dynamodb', 'rate-limiter-flexible', 'node')
