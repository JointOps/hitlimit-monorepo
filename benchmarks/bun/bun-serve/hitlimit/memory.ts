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

const keyStore = memoryStore()
const keyMw = hitlimit(
  {
    limit: 1_000_000,
    window: '1m',
    store: keyStore,
    key: (r: Request) => r.headers.get('x-api-key') ?? 'unknown',
    headers: { standard: false, legacy: false }
  },
  handler
)
const keyReqCache = new Map<string, Request>()
function getKeyReq(apiKey: string) {
  let r = keyReqCache.get(apiKey)
  if (!r) {
    r = new Request('http://localhost/test', { headers: { 'x-api-key': apiKey } })
    keyReqCache.set(apiKey, r)
  }
  return r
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
  customKey: {
    fn: (key) => keyMw(getKeyReq(key), server),
    isSync: true
  },
  cleanup: () => { store.shutdown?.(); keyStore.shutdown?.() }
})
