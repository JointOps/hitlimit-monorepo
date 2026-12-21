import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import { rateLimit } from 'express-rate-limit'

const pkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/express-rate-limit/package.json', import.meta.url), 'utf-8'))

const limiter = rateLimit({
  windowMs: 60_000,
  max: 1_000_000,
  standardHeaders: false,
  legacyHeaders: false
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

const keyLimiter = rateLimit({
  windowMs: 60_000,
  max: 1_000_000,
  keyGenerator: (req) => req.headers['x-api-key'] as string,
  standardHeaders: false,
  legacyHeaders: false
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

const blockedLimiter = rateLimit({
  windowMs: 60_000,
  max: 1,
  standardHeaders: false,
  legacyHeaders: false
})
// Separate response mock so the blocked scenario can see the 429
const blockedRes: any = { ...res }

await run({
  framework: 'express',
  library: 'express-rate-limit',
  store: 'memory',
  runtime: 'node',
  versions: { 'express-rate-limit': pkg.version },
  fn: (key) => limiter(getReq(key), res, next),
  isSync: false, // express-rate-limit uses internal async store
  blocked: {
    fn: async (key) => {
      blockedRes.statusCode = 200
      await blockedLimiter(getReq(key), blockedRes, next)
      return blockedRes.statusCode === 429
    },
    isSync: false
  },
  customKey: {
    fn: (key) => keyLimiter(getKeyReq(key), res, next),
    isSync: false
  },
  cleanup: () => {}
})
