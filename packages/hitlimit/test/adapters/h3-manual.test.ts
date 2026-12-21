// h3 v2 refunds (skipSuccessfulRequests / skipFailedRequests) run the rest of the chain
// through the `next` h3 passes to middleware. Called by hand without `next`, the limiter
// cannot see the response, so it says so once instead of skipping refunds silently.
import { describe, it, expect, vi } from 'vitest'
import { H3 } from 'h3'
import { hitlimit } from '../../src/h3.js'

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })

describe('h3 v2: limiter called by hand without next', () => {
  it('with skipFailedRequests: warns once how to wire it', async () => {
    const log = logger()
    const limiter = hitlimit({ limit: 5, key: () => 'k', skipFailedRequests: true, logger: log })
    const app = new H3({ silent: true } as any)
    app.get('/', async (event) => (await limiter(event)) ?? 'ok')
    for (let i = 0; i < 3; i++) expect((await app.request('/')).status).toBe(200)
    const warnings = log.warn.mock.calls.filter(([message]) => String(message).includes('next'))
    expect(warnings).toHaveLength(1)
    expect(String(warnings[0][0])).toMatch(/app\.use|middleware/)
  })

  it('without a skip option: no warning', async () => {
    const log = logger()
    const limiter = hitlimit({ limit: 5, key: () => 'k', logger: log })
    const app = new H3({ silent: true } as any)
    app.get('/', async (event) => (await limiter(event)) ?? 'ok')
    await app.request('/')
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('as middleware (next passed): no warning, and refunds work', async () => {
    const log = logger()
    const limiter = hitlimit({ limit: 1, key: () => 'k', skipFailedRequests: true, logger: log })
    const app = new H3({ silent: true } as any)
    app.use(limiter)
    app.get('/', () => new Response('fail', { status: 500 }))
    expect((await app.request('/')).status).toBe(500)
    expect((await app.request('/')).status).toBe(500)
    expect(log.warn).not.toHaveBeenCalled()
  })
})
