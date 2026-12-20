import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import { Hono } from 'hono'
import { hitlimit } from '../../../../packages/hitlimit-bun/dist/hono.js'
import { memoryStore } from '../../../../packages/hitlimit-bun/dist/stores/memory.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()
const store = memoryStore()
const app = new Hono()

app.use(hitlimit({
  // Same key source as the hono-rate-limiter benchmark's keyGenerator. Since 2.0 the
  // default key no longer trusts X-Forwarded-For (and app.request() has no connection
  // address), so without this every scenario would collapse to one key.
  key: (c) => c.req.header('x-forwarded-for') || 'unknown',
  limit: 1_000_000,
  window: '1m',
  store,
  headers: { standard: false, legacy: false }
}))
app.get('/test', (c) => c.text('ok'))

const blockedApp = new Hono()
blockedApp.use(hitlimit({
  key: (c) => c.req.header('x-forwarded-for') || 'unknown',
  limit: 1,
  window: '1m',
  store: memoryStore(),
  headers: { standard: false, legacy: false, retryAfter: false }
}))
blockedApp.get('/test', (c) => c.text('ok'))

await run({
  framework: 'hono',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'hitlimit-bun': version, hono: JSON.parse(fs.readFileSync(new URL('../../../node_modules/hono/package.json', import.meta.url), 'utf-8')).version },
  fn: (key) => app.request('/test', { headers: { 'x-forwarded-for': key } }),
  isSync: false, // Hono middleware is always async (uses createMiddleware)
  blocked: {
    fn: async (key) => (await blockedApp.request('/test', { headers: { 'x-forwarded-for': key } })).status === 429,
    isSync: false
  },
  cleanup: () => store.shutdown?.()
})
