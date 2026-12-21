import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import { hitlimit } from '../../../../packages/hitlimit/dist/index.js'
import { memoryStore } from '../../../../packages/hitlimit/dist/stores/memory.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()
const store = memoryStore()
const mw = hitlimit({
  limit: 1_000_000,
  window: '1m',
  store,
  headers: { standard: false, legacy: false }
})

const res: any = {
  statusCode: 200,
  headersSent: false,
  setHeader: () => {},
  getHeader: () => undefined,
  status: function(c: number) { this.statusCode = c; return this },
  json: function() { return this },
  send: function() { return this },
  set: () => {},
  end: () => {}
}
const next = () => {}

const reqCache = new Map<string, any>()
function getReq(ip: string) {
  let r = reqCache.get(ip)
  if (!r) {
    r = {
      ip,
      socket: { remoteAddress: ip },
      headers: {},
      path: '/api/test',
      method: 'GET',
      url: '/api/test',
      app: { get: (s: string) => s === 'trust proxy' ? false : undefined }
    }
    reqCache.set(ip, r)
  }
  return r
}

const keyStore = memoryStore()
const keyMw = hitlimit({
  limit: 1_000_000,
  window: '1m',
  store: keyStore,
  key: (req) => req.headers['x-api-key'] as string,
  headers: { standard: false, legacy: false }
})
const keyReqCache = new Map<string, any>()
function getKeyReq(apiKey: string) {
  let r = keyReqCache.get(apiKey)
  if (!r) {
    r = { ...getReq('10.0.0.1'), headers: { 'x-api-key': apiKey } }
    keyReqCache.set(apiKey, r)
  }
  return r
}

const blockedMw = hitlimit({
  limit: 1,
  window: '1m',
  store: memoryStore(),
  headers: { standard: false, legacy: false, retryAfter: false }
})
// Separate response mock so the blocked scenario can see the 429
const blockedRes: any = { ...res }

await run({
  framework: 'express',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'node',
  versions: { hitlimit: version },
  fn: (key) => mw(getReq(key), res, next),
  isSync: true, // memory store + default key + no features = sync fast path
  blocked: {
    fn: (key) => {
      blockedRes.statusCode = 200
      blockedMw(getReq(key), blockedRes, next)
      return blockedRes.statusCode === 429
    },
    isSync: true
  },
  customKey: {
    fn: (key) => keyMw(getKeyReq(key), res, next),
    isSync: true
  },
  cleanup: () => { store.shutdown?.(); keyStore.shutdown?.() }
})
