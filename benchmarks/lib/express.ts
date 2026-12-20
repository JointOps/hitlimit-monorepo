// Mock Express request/response objects, the same ones the core Express benchmarks use
// (node/express/*/memory.ts): requests are built once per IP before timing starts.

export const res: any = {
  statusCode: 200,
  headersSent: false,
  setHeader: () => {},
  getHeader: () => undefined,
  status: function (c: number) { this.statusCode = c; return this },
  json: function () { return this },
  send: function () { return this },
  set: () => {},
  end: () => {},
  on: () => {},
  once: () => {},
  off: () => {},
  removeListener: () => {}
}
export const next = () => {}

const reqCache = new Map<string, any>()
export function getReq(ip: string) {
  let r = reqCache.get(ip)
  if (!r) {
    r = {
      ip,
      socket: { remoteAddress: ip },
      headers: {},
      path: '/api/test',
      method: 'GET',
      url: '/api/test',
      app: { get: (s: string) => (s === 'trust proxy' ? false : undefined) },
      on: () => {},
      once: () => {},
      off: () => {},
      removeListener: () => {}
    }
    reqCache.set(ip, r)
  }
  return r
}

/** Calls an Express middleware the way the core benchmarks do; returns what it returns (undefined or a promise) */
export function callMiddleware(mw: any) {
  return (key: string) => mw(getReq(key), res, next)
}

/** For a limiter with a limit of 1: true when the middleware answered 429 */
export function blockedMiddleware(mw: any) {
  const blockedRes: any = { ...res }
  return (key: string): boolean | Promise<boolean> => {
    blockedRes.statusCode = 200
    const r = mw(getReq(key), blockedRes, next)
    if (r && typeof r.then === 'function') return r.then(() => blockedRes.statusCode === 429)
    return blockedRes.statusCode === 429
  }
}
