// The h3 adapter against h3 v1 (installed as the `h3-v1` alias of h3@^1): the shared suite
// through toWebHandler, plus a real Node server as Nitro 2 / Nuxt run it.
import { describe, it, expect, afterEach } from 'vitest'
import http from 'http'
import net from 'net'
import type { AddressInfo } from 'net'
import request from 'supertest'
import {
  createApp, createRouter, createEvent, eventHandler, defineEventHandler,
  getRequestHeader, setResponseStatus, toNodeListener, toWebHandler
} from 'h3-v1'
import { hitlimit } from '../../src/h3.js'
import { memoryStore } from '../../src/stores/memory.js'
import { describeH3 } from './h3.suite.js'

function appWith(setup: (router: ReturnType<typeof createRouter>) => void, limiter?: unknown) {
  const app = createApp()
  if (limiter) app.use(limiter as any)
  const router = createRouter()
  setup(router)
  app.use(router)
  return app
}

describeH3('h3 v1', {
  app(limiter, handler) {
    return toWebHandler(appWith((router) => {
      router.get('/', eventHandler((handler ?? (() => 'OK')) as any))
      router.get('/health', eventHandler(() => 'OK'))
    }, limiter))
  },
  request(web, path = '/', headers = {}, clientAddress) {
    return (web as ReturnType<typeof toWebHandler>)(new Request(`http://localhost${path}`, { headers }), clientAddress ? { clientAddress } : undefined)
  },
  event(path = '/', options = {}) {
    const req = new http.IncomingMessage(new net.Socket())
    req.method = 'GET'
    req.url = path
    req.headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    const event = createEvent(req, new http.ServerResponse(req))
    if (options.clientAddress) event.context.clientAddress = options.clientAddress
    return event
  },
  header: (event, name) => getRequestHeader(event, name),
  path: (event) => event.path.split('?')[0],
  status: (event, code) => { setResponseStatus(event, code) },
  // v1 route hooks (onRequest) ignore return values, so a route calls the limiter itself
  routeMiddleware(limiter) {
    const limit = limiter as (event: any) => unknown
    return toWebHandler(appWith((router) => {
      router.get('/limited', defineEventHandler(async (event) => (await limit(event)) ?? 'OK'))
      router.get('/free', eventHandler(() => 'free'))
    }))
  }
})

describe('h3 v1 on a Node server (Nitro 2 / Nuxt)', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => { while (closers.length) await closers.pop()!() })

  it('limits, sets headers on the Node response and keys on the socket address', async () => {
    const app = appWith((router) => { router.get('/', eventHandler(() => 'OK')) }, hitlimit({ limit: 1, store: memoryStore() }))
    const server = toNodeListener(app)
    const first = await request(server).get('/')
    expect(first.status).toBe(200)
    expect(first.headers['ratelimit-remaining']).toBe('0')
    expect(first.headers['x-ratelimit-limit']).toBe('1')
    const second = await request(server).get('/')
    expect(second.status).toBe(429)
    expect(second.body).toMatchObject({ hitlimit: true, limit: 1 })
    expect(second.headers['retry-after']).toBe('60')
  })

  it('skipFailedRequests refunds when the Node response finishes', async () => {
    const app = appWith((router) => {
      router.get('/', eventHandler((event) => { setResponseStatus(event, Number(getRequestHeader(event, 'x-status'))); return 'x' }))
    }, hitlimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
    const server = toNodeListener(app)
    expect((await request(server).get('/').set('x-status', '500')).status).toBe(500)
    expect((await request(server).get('/').set('x-status', '500')).status).toBe(500)
    expect((await request(server).get('/').set('x-status', '200')).status).toBe(200)
    expect((await request(server).get('/').set('x-status', '200')).status).toBe(429)
  })

  it('an aborted response is not refunded and leaves no listener', async () => {
    let seen: http.ServerResponse | undefined
    let baseline = 0
    const app = createApp()
    app.use(eventHandler((event) => { if (!seen) { seen = event.node.res; baseline = seen.listenerCount('finish') } }))
    app.use(hitlimit({ limit: 1, key: () => 'k', skipFailedRequests: true }))
    const router = createRouter()
    router.get('/', eventHandler(async (event) => {
      if (getRequestHeader(event, 'x-status') === '500') {
        await new Promise(resolve => event.node.res.once('close', () => setTimeout(resolve, 10)))
        setResponseStatus(event, 500)
      }
      return 'x'
    }))
    app.use(router)
    const server = http.createServer(toNodeListener(app))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }))
    const port = (server.address() as AddressInfo).port
    await new Promise<void>(resolve => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', headers: { 'x-status': '500' } })
      req.on('error', () => resolve())
      setTimeout(() => { req.destroy(); resolve() }, 50)
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const status = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)) }).on('error', reject)
    })
    expect(status).toBe(429)
    expect(seen!.listenerCount('finish')).toBeLessThanOrEqual(baseline)
  })

  it('passing the limiter to app.use() does not trigger v1\'s implicit-handler warning', () => {
    const warnings: unknown[] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      createApp().use(hitlimit({ limit: 1 }) as any)
    } finally {
      console.warn = original
    }
    expect(warnings).toEqual([])
  })
})
