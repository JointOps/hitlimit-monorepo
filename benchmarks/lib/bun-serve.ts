// The Bun.serve setup the core bun-serve benchmarks use (bun/bun-serve/*/*.ts): one
// Request object, and a server mock whose requestIP() returns the scenario's IP, so the
// limiter's default key (server.requestIP) sees a different client per key.

export const handler = (_req: Request) => new Response('ok')
const req = new Request('http://localhost/test')
let currentIp = '127.0.0.1'
const server: any = { requestIP: () => ({ address: currentIp }) }

/** Calls a hitlimit(options, handler) fetch function; returns its Response or Promise<Response> */
export function callFetch(fetchFn: (req: Request, server: any) => any) {
  return (key: string) => {
    currentIp = key
    return fetchFn(req, server)
  }
}

/** For a limiter with a limit of 1: true when it answered 429 */
export function blockedFetch(fetchFn: (req: Request, server: any) => any) {
  return (key: string): boolean | Promise<boolean> => {
    currentIp = key
    const r = fetchFn(req, server)
    if (r && typeof r.then === 'function') return r.then((resp: Response) => resp.status === 429)
    return (r as Response).status === 429
  }
}
