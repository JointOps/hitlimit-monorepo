import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import { hitlimit } from '../../../../packages/hitlimit-bun/dist/index.js'
import { memoryStore } from '../../../../packages/hitlimit-bun/dist/stores/memory.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()
const store = memoryStore()

const handler = (_req: Request) => new Response('ok')
const mw = hitlimit(
  { limit: 1_000_000, window: '1m', store, headers: { standard: false, legacy: false } },
  handler
)

const req = new Request('http://localhost/test')
let currentIp = '127.0.0.1'
const server: any = {
  requestIP: () => ({ address: currentIp })
}

const blockedMw = hitlimit(
  { limit: 1, window: '1m', store: memoryStore(), headers: { standard: false, legacy: false, retryAfter: false } },
  handler
)

await run({
  framework: 'bun-serve',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'hitlimit-bun': version },
  fn: (key) => {
    currentIp = key
    return mw(req, server)
  },
  isSync: true, // memory store + sync fast path
  blocked: {
    fn: (key) => {
      currentIp = key
      return (blockedMw(req, server) as Response).status === 429
    },
    isSync: true
  },
  cleanup: () => store.shutdown?.()
})
