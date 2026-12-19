// The h3 adapter against h3 v2 (the shared suite is in h3.suite.ts; h3-v1.test.ts runs it on v1).
import { H3, H3Event, defineHandler, mockEvent } from 'h3'
import { describeH3 } from './h3.suite.js'

describeH3('h3 v2', {
  app(limiter, handler) {
    const app = new H3({ silent: true } as any)
    app.use(limiter as any)
    app.get('/', (handler ?? (() => 'OK')) as any)
    app.get('/health', () => 'OK')
    return app
  },
  request(app, path = '/', headers = {}, clientAddress) {
    return Promise.resolve((app as H3).request(path, { headers }, clientAddress ? { clientAddress } : undefined))
  },
  event(path = '/', options = {}) {
    if (options.clientAddress) {
      return new H3Event(new Request(`http://localhost${path}`, { headers: options.headers }), { clientAddress: options.clientAddress } as any)
    }
    return mockEvent(path, { headers: options.headers })
  },
  header: (event, name) => event.req.headers.get(name),
  path: (event) => event.url.pathname,
  status: (event, code) => { event.res.status = code },
  routeMiddleware(limiter) {
    const app = new H3({ silent: true } as any)
    app.get('/limited', defineHandler({ middleware: [limiter as any], handler: () => 'OK' }))
    app.get('/free', () => 'free')
    return app
  }
})
